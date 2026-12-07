/**
 * 孤儿 tool 消息的自愈（2026-12-07）。
 *
 * ## 背景：这是 400「request body did not arrive in time」的**真凶**
 *
 * 2026-12-07 实测（本机对 commandcode 复现 6/6，与工具数量、请求体积、reasoning 全无关）：
 *
 *   · assistant 带**非空** `tool_calls` + tool 结果 → **200**
 *   · assistant `tool_calls: []`（空数组）+ tool 结果 → **400**
 *   · assistant 无 `tool_calls` + tool 结果 → **400**
 *   · 只有 tool 结果、前面是 user → **400**
 *
 *   上游原文：`The model server refused the request as malformed.`
 *
 * 也就是说：**任何一条 `role:"tool"` 消息，只要它前面没有带对应 id 的非空 `tool_calls`
 * 的 assistant，上游就整轮拒收。**
 *
 * ## 孤儿是怎么产生的
 *
 * `@earendil-works/pi-ai` 的 openai-completions 转换里有一处：
 *
 * ```js
 * // Skip assistant messages that have no content and no tool calls.
 * // This handles aborted assistant responses that got no content.
 * if (!hasContent && !assistantMsg.tool_calls) { continue; }
 * ```
 *
 * 而 tool 结果那边是**无条件** `params.push(toolResultMsg)`。
 * 所以：**一条被中断（aborted）的 assistant 会被整条跳过，它发起的工具结果却照发** ——
 * 这就是孤儿。而一旦产生，它**永久留在会话历史里，每轮都跟着重发**，于是这个会话
 * 从此怎么问都 400（用户原话：「连总结都做不到」）。
 *
 * ## 为什么由方寸来修
 *
 * DSH 给了插件 `agent/pre-step` 这个 **waterfall** 水位（practices.md：
 * "When rewriting an `agent/pre-step` decision, spread it `{ ...decision, messages }`"），
 * 拿到的就是即将发出去的那批消息。在这里把孤儿修掉，**比改 DSH 本体小得多**，
 * 也不违反"不动安装目录与源码"的硬规则。
 *
 * ## 修法：只做减法，不做加法
 *
 * 对每条 `role:'tool'`：
 *   · 前面若有一条 assistant 的 `tool-call` 块带同 id → 保留；
 *   · 否则 → **丢弃这条 tool 消息**（连同它前面那串没有归属的 tool 消息）。
 *
 * 为什么不"补一条假 assistant"：补出来的 `tool_calls` 上游会拿它的 arguments 去配对，
 * 我们编不出合法 arguments，反而制造新的畸形。**丢掉一条读不到归属的工具结果，
 * 代价远小于整轮死掉。**
 *
 * 顺带清掉另一种畸形：assistant 的 `tool-call` 块后面**没有**任何 tool 结果。
 * 这种上游也拒（没有 result 的 tool_call 是残缺轮次），一并删掉那个块。
 */

/** 从一个 assistant 消息的 content 里取出 tool-call 的 id 列表 */
function toolCallIdsOf(message) {
  if (!message || message.role !== 'assistant') return []
  const content = Array.isArray(message.content) ? message.content : []
  const ids = []
  for (const block of content) {
    if (!block || block.type !== 'tool-call') continue
    const id = block.id ?? block.toolCallId ?? block.callId
    if (typeof id === 'string' && id) ids.push(id)
  }
  return ids
}

/** 从一条 tool 消息里取出它回答的 callId */
function toolResultCallIdOf(message) {
  const id = message && (message.toolCallId ?? (message.source && message.source.callId))
  return typeof id === 'string' ? id : ''
}

/**
 * 修复一批消息里的孤儿 tool 结果与残缺 tool-call 块。
 *
 * 纯函数：不改入参，返回 `{ messages, dropped, droppedAssistantBlocks }`。
 * `dropped` / `droppedAssistantBlocks` 是给 health 与日志看的证据 ——
 * **静默丢数据是不允许的**，得让人知道修了几条。
 *
 * @param {Array<object>} messages
 * @returns {{ messages: Array<object>, dropped: number, droppedIds: string[], droppedAssistantBlocks: number }}
 */
export function repairToolPairing(messages) {
  const input = Array.isArray(messages) ? messages : []
  const out = []
  const droppedIds = []
  let droppedAssistantBlocks = 0

  // 已"开账"、还没被回答的 tool-call id（跨多条 assistant 累积）
  let open = new Set()

  for (const message of input) {
    if (!message || typeof message !== 'object') { out.push(message); continue }

    if (message.role === 'assistant') {
      const ids = toolCallIdsOf(message)
      if (!ids.length) { out.push(message); continue }
      // 这些 id 现在"欠着结果"，等后面的 tool 消息来销
      for (const id of ids) open.add(id)
      out.push(message)
      continue
    }

    if (message.role === 'tool') {
      const id = toolResultCallIdOf(message)
      if (id && open.has(id)) {
        open.delete(id)
        out.push(message)
      } else {
        // 孤儿：前面没有对应的 tool-call。丢掉，并记账。
        droppedIds.push(id || '(无 id)')
      }
      continue
    }

    // 其它角色（user / system / developer）：出现即视为"工具轮次被切断了"，
    // 欠着的结果再也等不到 —— 但那些 tool 消息本来就已经被丢弃，这里只需清账。
    open = new Set()
    out.push(message)
  }

  // 收尾：还没被回答的 tool-call 块 = 残缺轮次，上游也拒。把块删掉（保留消息其余部分）。
  if (open.size > 0) {
    for (let i = 0; i < out.length; i++) {
      const message = out[i]
      if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) continue
      const ids = toolCallIdsOf(message)
      if (!ids.some((id) => open.has(id))) continue
      const kept = message.content.filter((block) => {
        if (!block || block.type !== 'tool-call') return true
        const id = block.id ?? block.toolCallId ?? block.callId
        if (open.has(id)) { droppedAssistantBlocks++; return false }
        return true
      })
      out[i] = { ...message, content: kept }
    }
  }

  return { messages: out, dropped: droppedIds.length, droppedIds, droppedAssistantBlocks }
}
