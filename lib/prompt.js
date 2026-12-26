/**
 * 提示词：**规则段**（稳定）+ **一行现状**（动态）。
 *
 * 为什么规则放段、状态放 context（契约 ④）：
 *  · 段是静态文本，稳定 ⇒ 不破坏提示词缓存；
 *  · context 是每轮重算的动态事实，有快照语义，变了才重记 ⇒ 只放"现在有几张卡"这种一行事实。
 *
 * 为什么只要一行（契约 ③#4）：把 13 个项目的待办全塞进上下文是噪音，不是引导。
 * 段里负责"什么时候该去查"，行里只负责"现在有多少张"。
 *
 * 宿主侧用法（index.js）：`ctx.get('systemPrompt')` 拿到服务后 `registerPrompt(sp, { line })`。
 * 服务不存在（老宿主）就跳过 —— 提示词是锦上添花，不能因为它把插件整体拖死。
 */

import { sessionIdOf } from './scopes.js'

export const RULES_SECTION_NAME = 'dsh-fangcun:rules'
export const STATUS_CONTEXT_NAME = 'dsh-fangcun:status'
export const MEMORY_CONTEXT_NAME = 'dsh-fangcun:memory'

/** 放在核心段之后：规则是"附加纪律"，不该抢在系统核心指令前面 */
export const RULES_ORDER = 850
export const STATUS_ORDER = 900

/**
 * 「该问的必须问」（2026-12-06 · P24）。
 *
 * 由来：卡 91f13342 实测 500 条插件日志 / 14 个会话，问卷类调用 **0 次**。
 * 原因不是模型坏，是规则段只教「怎么改东西」，从没告诉它「什么时候该停下来问」；
 * 工具面也只有 `fangcun_write` 的 action 枚举，没有一等问卷工具。
 *
 * 三条触发条件必须短、硬、可判：
 *   ① ≥2 件要用户拍板；② 决定不可逆；③ 依赖外部条件（别人/别的系统）。
 * 同时挡住反面：能自决的写「自决：依据 + 怎么退」，**不许拿“问你”当不动脑的借口**。
 */
export const QN_RULE = '- **该问的必须问（2026-12-06）**：有 ≥2 件要你拍板 / 决定不可逆 / 依赖外部条件 → 先 `fangcun_qn_propose` 出**方寸问卷**再停手，别在聊天里问完就忘；能自决的写「自决：依据 + 怎么退」进卡，别拿它当借口去问。\n- **问卷不是聊天里的提问**：先 `fangcun_qn_list` 看有没有待答卷；要问就用 `fangcun_qn_get` / `fangcun_qn_propose`。**在聊天里抛一堆选项不算拍板** —— 答案不进决策、不进上下文，下一轮就丢。'

/**
 * 规则段正文。四条触发点对应验收 ②⑦–⑩：
 * 开工先查（⑦）/ 收工回写（⑧）/ 新问题建卡（⑨）/ 不过度触发（⑩，写进"什么时候不查"）。
 * 「失败要说」是第 5 条，防的是"模型自称写成功"——那会让账本比没写更糟。
 *
 * ⚠ 2026-11-17 改：原来只写 `mcp__fangcun__*`。那批属于方寸 MCP 客户端，
 *   它断开时（卡 140864fa）这些名字**在工具表里不存在**，于是这段指引变成死指令 ——
 *   模型照着调会报"没有这个工具"。现在两条路径都写，并说明掉线时用哪个。
 */
const RULES_LINES = [
  '## 方寸（tegula）任务看板',
  '',
  '方寸是本机正在运行的任务看板。**两条访问路径，任取其一**：',
  '',
  '- 插件工具（推荐，装了就有、**不依赖 MCP 客户端**）：`fangcun_context` / `fangcun_tasks` / `fangcun_search` / `fangcun_card` / `fangcun_write` / `fangcun_logs` / `fangcun_log`',
  '- MCP 工具（只在方寸 MCP 客户端连上时才有）：`mcp__fangcun__list_tasks` / `get_task` / `create_task` / `update_task` / `move_status`',
  '',
  '先看工具表里有哪个就用哪个；**两个都有时优先插件工具**（少一跳、掉线也不受影响）。',
  '它只在**动手改某个东西**的时候有用；闲聊、问答、纯只读查看不必调用。',
  '',
  '- **开工第一件事：`fangcun_context`**（不是 `list_tasks`）：一次给出章程四节 + 有效决策 + 在办卡 + **上次做到哪**（最新执行日志标题与下一步）。',
  '  MCP 那条路要 `project_charter` + `decision_list` + `list_tasks` + `list_logs` + `get_log` **五次**才凑齐 —— 别拆成五次。',
  '  章程缺哪节会明说「真没写」：不要替项目编目标，按现有卡和决策办事。',
  '- **接手没做完的活，从日志走**：`fangcun_logs` → `fangcun_log` 读正文 + 接力链；日志是**交接记录**，比卡正文更接近"现在该干什么"。',
  '  ⚠ 日志是用户的私人笔记本：**agent 没有日志写口**，只读；收工把结果写回**卡**（补正文 / 改状态）。',
  '- **先查再改，中间别插别的**：查完就动手；别"先看两眼代码、回头再查方寸"。',
  '- **读具体卡**：需要正文时用 `fangcun_card`（或 `get_task`），按 id 取，别一次拉一堆。',
  '- **不知道卡在哪，先用 `fangcun_search`**：按关键词搜**全部项目、全部状态**（含已完成/驳回）。',
  '  `fangcun_tasks` 只能列"某个项目 + 未结卡"，没有关键词能力 —— 拿它去找"我记得有张讲 XX 的卡"',
  '  只会烧掉上下文还找不到。搜索带空串会被拒（那等于把整张看板拉进来）。',
  '- **`delete_task` 永不使用**：删卡不是 agent 的动作，卡的去留是人的签字。插件也没有这条路。',
  '- **收工回写**：做完把结果写回卡 —— 补正文 / 结论，改状态；',
  '  状态与正文都走工具，**不要手改 `task-data/` 里的文件**。',
  '- **只到「待验收」**：把卡移到 `待验收` 就停手。`完成` / `驳回` 是用户的验收签字，',
  '  方寸会直接拒绝 agent 这么做 —— 不要试图绕过，也不要替用户宣布"已验收"。',
  '- **`待验收` 的意思是"验收项全部验过"，不是"差不多了"**（用户 2026-11-17 明确过：',
  '  "没做完的东西就不该这样放，我除了签完成只有驳回"）。所以：',
  '  · 只要卡上还留着"待复核 / 待真机 / 待重启 / TODO / 之一未验"这类字样，**就不许进 `待验收`**；',
  '  · 该去哪：**留在 `进行中`**，把"还差什么"写进正文，或拆一张小卡单独追；',
  '  · 没验完就送签 = 逼用户在「完成」和「驳回」里二选一，而两个都不对 —— 那是**我的错，不是他的**。',
  '- **驳回卡是 AI 的活，不是人的返工台**（用户 2026-11-26：「人不用看返工台，永远不用」）：',
  '  每次接手活先 `fangcun_tasks`（status=`驳回`）扫一遍，**不设数量上限** —— 有一堆就全部过一遍',
  '  （最老 / 最高优先级先来），不许因为多就只挑两张、也不许跳过；',
  '  · 列表里被驳回的卡带 `rework` + `rejectReason` 字段；**先 `fangcun_card` 读完整理由与「结果记录」，再决定** ——',
  '    不许不看理由就 move（`tegula next` 与 MCP `get_task` 也都会带驳回理由；读不到不是借口）。',
  '  · 能重做 → `fangcun_write` move 回 `进行中`，当场开工；',
  '  · 判定方向已错（`驳回理由` 写了「没必要做 / 方向错 / 大后期」这类）→ move 到 `已取消`，',
  '    并在卡正文补一句处置理由。不要等用户点返工台，也不要反复问。',
  '- **新问题建卡**：干活中冒出的新问题建卡（选对 project），不要只留在对话里；建卡必答 `waiting_on`（在等谁，可写“无”，不写会被拒收）。',
  '- **规划（在 DSH 里做；方寸只负责现实 + 闸 + 存卡）**：',
  '  · 规划前先拿证据：`fangcun_context`（续接原文）+ **真读仓库**（文件 / 命令输出）。',
  '    **不许凭印象列方案** —— 每条现状都要能指回路径 / 卡 id / 日志 id。',
  '  · 产物顺序：现状与证据 → 2–3 个方案与各自代价 → 推荐 + 为什么 → 明确不做什么 → 待用户拍板的问题（≤3）。',
  '  · 每个阶段必须有**可机检判据**（`cmd:` / `str:` / `num:` / `file:`）；写不出判据的条目不许提成阶段卡。',
  '  · 落卡：阶段用 `stage_plan_propose`（带已批准的卷）；最后一张 plan-memo 的正文必须带',
  '    `## 方案拷问` 六答（证据 / 会错条件 / 更小替代 / 失效条件 / 谁用 / 可逆），**缺一条方寸拒收**。',
  '  · **不许把规划写成散文**：没有判据的计划 = 感觉变好了，不是计划。',
  '- **记忆（按需读，不占每轮上下文）**：方寸记忆层回答「以前踩过什么坑 / 定过什么规矩 / 谁说过什么」。',
  '  · **动手改东西之前先问一句**：这件事有没有踩过坑？有就 `fangcun_memory_search` 搜关键词；',
  '    拿不准词就搜你正在动的那个工具名（`PowerShell` / `BOM` / `asar` / `contextBridge` 这类）。',
  '  · **写文件前两件事**：`fangcun_context` → `fangcun_memory_briefing`（传项目 id，含跨项目条目）；',
  '    缺一步会被现场闸拒（`need-context` / `need-briefing`），别试着手快。',
  '    只想看全局钉住的那几条 → `fangcun_memory_core`。要原文用 `fangcun_memory_read`。',
  '  · 项目整体到哪 → `fangcun_context` 已带「项目记忆（每个项目一页）」；草稿 / 缺页 / 过期会明说，',
  '    不要把草稿当用户拍板的规矩。',
  '  · **只用 claim 判断，不要凭印象说"我记得"**。',
  '  · **用户说"记住"时** → `fangcun_memory_write`：**永远落「待审批」**，用户点通过才生效。',
  '    你**不能自批**，也不许把事故记进任务卡（那是两类东西）。',
  '  · **只在六类痛点事件后提候选（触发白名单）**：事故 / 被驳回 / 用户明确纠偏 / 用户立规矩或偏好 / 踩到真坑 / 用户说“记住” —— 只有这类事件发生后才用 `fangcun_memory_write` 提候选；普通任务完成、每轮收尾不催记，没有事件就答“没有事件，不记”。',
  '  · **写前先看反例与硬闸**：需要整理包时用 `fangcun_memory_organize`（只读；内带已撤销清单 ≤60 条 + 7 类驳回原因规则）；候选必须填 `why`（为什么值得记 / 不记会怎样）+ 证据 + 来源，查重覆盖有效与已撤销；缺项 / 重复 / 命中驳回规则会被主进程拒收并返回原驳回理由。',
  '  · **写口只落待审批**：`fangcun_memory_write` 永远 pending，用户点通过才生效；AI 不能自批、不能自钉核心（传 `pinned:true` 会被拒，只能建议用户去记忆页钉住）。',
  '  · **记忆不是任务卡**：事故/教训/工具坑进记忆，要做的事进卡。记错地方本身就是事故。',
  '- **失败要说**：工具报错、方寸没开、写不进去，就在回复里说明"没写进去"，**不要声称已经改好**。',
  '- **工具回「方寸未连接」时**：那是**没连上**，不是"没有卡" —— 不要据此建重复的卡。',
  '  直接把 `hint` 那句话告诉用户（开方寸 / 去下载），然后等。',
  '- **缺什么说什么**（三件套各报自己那一环，别混说）：',
  '  · 方寸没装 → 给下载页 https://github.com/MUYU46548/fangcun/releases/latest',
  '  · 方寸装了没跑 → 让用户打开方寸，**不用重启 DSH**（打开就通）',
  '  · 方寸的 DSH 面板说"没装方寸插件" → 那要在方寸里装插件（方寸侧报的，别在这里替它装）',
]

/**
 * 组装规则段（2026-12-06 · P24）。
 *
 * 抽成函数只为一个可机检的突变点：测试把 `qnRule` 置空，规则段里就不该再出现
 * `fangcun_qn_propose`；否则“加了 QN_RULE”与“没加”在测试里长得一样。
 * QN_RULE 放在最末：它只在“要不要停下来问”那一刻相关，不抢开工/收工那些每天都用的规矩。
 */
export function buildRulesText(qnRule = QN_RULE) {
  const tail = String(qnRule || '').trim()
  return [...RULES_LINES, ...(tail ? ['', tail] : [])].join('\n')
}

export const RULES_TEXT = buildRulesText()

/**
 * 普通会话（不是方寸派单 / 方寸相关会话）只拿到这一行工具提示（2026-12-23）。
 *
 * 由来：用户 2026-12-21 原话「有时候只是闲聊或者问简单问题，也要被卡半小时，花一堆钱」；
 * 2026-12-23 约束注入问卷 S1 选 A（按会话类型默认，不新增设置项）：
 * 方寸派单/方寸相关会话注入完整规则段；普通会话只保留工具提示一行（不含开工/收工硬闸文案）。
 *
 * 不能带「开工拷问 / 待验收 / 收工回写 / 不做就拒」这些硬闸词汇 —— 它们只该出现在完整规则段里。
 */
export const SHORT_RULES_TEXT = '方寸（tegula）是本机任务看板：只在动手改某个东西时才需要用 `fangcun_context` / `fangcun_tasks` / `fangcun_card` / `fangcun_search` / `fangcun_write` 等 fangcun_* 工具（MCP 连上时也可用 `mcp__fangcun__*`，两个都有时优先插件工具）；闲聊、问答、纯只读查看不必调用。'

/** 方寸创建 / 绑定的会话 id 一律带这个前缀：派单、聊项目、规划、筹划、问答 */
export const FANGCUN_SESSION_PREFIX = 'fangcun-'

/**
 * 这个会话算不算「方寸派单 / 方寸相关会话」。
 * 口径只有一句：会话 id 以 `fangcun-` 开头（插件自己建的会话全走 randomSessionId('fangcun-…')；
 * 方寸派单派的、规划对话、聊项目、筹划、问答都是）。用户手起的普通会话不会命中。
 */
export function isFangcunSession(ctx) {
  try {
    const sid = sessionIdOf(ctx && ctx.session)
    return !!sid && sid.startsWith(FANGCUN_SESSION_PREFIX)
  } catch {
    return false
  }
}

/** 按装配上下文取规则段正文（纯函数，测试直接钉它）：方寸会话 → 完整规则；其它 → 一行提示。 */
export function rulesTextForAssembly(ctx) {
  return isFangcunSession(ctx) ? RULES_TEXT : SHORT_RULES_TEXT
}

/**
 * 把段与 context 注册进宿主。返回一次性 disposer。
 *
 * `line()` 必须是同步、纯内存、不抛的（见 lib/status.js）；
 * 这里再包一层 try —— provider 抛错会影响整轮提示词装配，代价太大。
 *
 * @param {object} systemPrompt 宿主 `ctx.systemPrompt`（只用到 section / context）
 * @param {{ line?: () => string, sectionOrder?: number, contextOrder?: number }} [options]
 */
export function registerPrompt(systemPrompt, options = {}) {
  const sp = systemPrompt || {}
  const disposers = []
  const line = typeof options.line === 'function' ? options.line : () => ''
  // 记忆那一块（2026-11-24）：与"一行现状"分开注册，顺序略后。
  // 分开的理由：两者的"变不变"节奏不同 —— 现状随卡数微动，记忆只在记忆真的改了才动。
  const memoryLine = typeof options.memoryLine === 'function' ? options.memoryLine : () => ''
  const sectionOrder = Number.isFinite(options.sectionOrder) ? options.sectionOrder : RULES_ORDER
  const contextOrder = Number.isFinite(options.contextOrder) ? options.contextOrder : STATUS_ORDER

  if (typeof sp.section === 'function') {
    // text 可以是同步函数（宿主在装配时带 AssembleContext 调用）：
    // 方寸会话给完整规则段，普通会话只给一行工具提示（2026-12-23 · 问卷 S1=A）。
    const rulesFor = typeof options.rulesFor === 'function' ? options.rulesFor : rulesTextForAssembly
    disposers.push(sp.section({
      name: RULES_SECTION_NAME,
      order: sectionOrder,
      text: (ctx) => {
        try { return String(rulesFor(ctx) || SHORT_RULES_TEXT) } catch { return SHORT_RULES_TEXT }
      },
    }))
  }
  if (typeof sp.context === 'function') {
    disposers.push(sp.context({
      name: STATUS_CONTEXT_NAME,
      order: contextOrder,
      text: () => { try { return String(line() || '') } catch { return '' } },
    }))
    // 2026-12-07：**没接线就不注册**。以前无条件注册一块 memory context，
    // 不接线时它的 provider 返回空串 —— 那既占一个 context 位，也没人知道它为什么空。
    // 现在注入默认关闭（见 index.js 的 memory-inject-off）：只有调用方明确传 memoryLine
    // 才注册，恢复了才有块可看。
    if (typeof options.memoryLine === 'function') {
      disposers.push(sp.context({
        name: MEMORY_CONTEXT_NAME,
        order: contextOrder + 1,
        text: () => { try { return String(memoryLine() || '') } catch { return '' } },
      }))
    }
  }
  return () => {
    for (const d of disposers) {
      try { if (typeof d === 'function') d() } catch { /* 已注销 */ }
    }
  }
}
