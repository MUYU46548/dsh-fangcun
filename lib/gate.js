/**
 * 现场闸（2026-12-06 · P26）
 *
 * 病根：方寸的闸都在“卡/备忘进状态”时点，agent 在会话里**先改文件、最后才回写卡**；
 * 而 `fangcun_context` 明明教了、工具也有，模型仍然可以不读就动手（卡 140864fa / 252bf521）。
 *
 * 这一层只做三件事，全部**可机检、零模型**：
 *   ① 绑定项目的会话，`write/edit/multi_edit` 前没调过 `fangcun_context` → deny；
 *   ② `stage_plan_propose` 没带 deck → deny（无卷不许落阶段卡）；
 *   ③ 会话头一次注入 ≤500 字；turn 关闭前最多 steer 1 次（按 turn 去重，session 上限 3）。
 *
 * 三条硬边界：
 *   · **只 deny，不 ask**：本机 approval: never 下 ask = 确定性失败，用户看不到问题；
 *   · **只拦绑定项目**：cwd 落在 registry.yaml 登记的 repo 下才算；未绑定显式标 unbound，不拦；
 *   · **不判质量**：这里只判“读没读 / 带没带卷 / 回写没回写”，不做评分、不调模型。
 *
 * 为什么纯函数：钩子本身在 `sessionGate.js` 里接线；判定放在这里，测试能直接喂假 ctx。
 */

import path from 'node:path'

/** 会改文件的工具（宿主内置名）。`pwsh`/`bash` 不算：分不出 ls 还是写文件，宁可漏也不误伤。 */
export const FILE_WRITE_TOOLS = new Set(['write', 'edit', 'multi_edit', 'apply_patch', 'notebook_edit'])

/** 算“读过方寸上下文”的工具短名（插件 + MCP 两条路） */
export const CONTEXT_TOOL_SHORTS = new Set(['fangcun_context', 'project_charter'])

/** 把工具名归一成方寸短名：`mcp__fangcun__get_task` → `get_task`；`fangcun_write` 原样。 */
export function shortToolName(name) {
  const s = String(name || '').trim()
  const p = 'mcp__fangcun__'
  return s.startsWith(p) ? s.slice(p.length) : s
}

/** 路径归一：Windows 大小写不敏感、反斜杠统一、去尾斜杠。 */
export function normalizePath(p) {
  let s = String(p || '').trim().replace(/\\/g, '/')
  s = s.replace(/\/+$/, '')
  return process.platform === 'win32' ? s.toLowerCase() : s
}

/** cwd 是否在 repo 下（含 repo 本身；用 `/` 边界，避免 `C:/foo` 命中 `C:/foobar`）。 */
export function isUnder(cwd, repo) {
  const c = normalizePath(cwd)
  const r = normalizePath(repo)
  if (!c || !r) return false
  return c === r || c.startsWith(r + '/')
}

/**
 * 绑定判定：派单显式 project 优先，其次 cwd 落在某个登记 repo 下。
 * @param {{cwd?: string, projects?: Array<{id:string, repo:string}>, dispatchedProject?: string}} input
 * @returns {{bound: boolean, project: string, via: 'dispatch'|'cwd'|''}}
 */
export function bindProject(input = {}) {
  const projects = Array.isArray(input.projects) ? input.projects : []
  const pid = String(input.dispatchedProject || '').trim()
  if (pid && projects.some((p) => String(p && p.id) === pid)) {
    return { bound: true, project: pid, via: 'dispatch' }
  }
  const cwd = String(input.cwd || '').trim()
  if (!cwd) return { bound: false, project: '', via: '' }
  for (const p of projects) {
    if (p && p.repo && isUnder(cwd, p.repo)) return { bound: true, project: String(p.id), via: 'cwd' }
  }
  return { bound: false, project: '', via: '' }
}

/**
 * 一次工具调用该不该 deny。
 *
 * @param {{
 *   tool?: string, args?: any, cwd?: string,
 *   projects?: Array<{id:string, repo:string}>,
 *   dispatchedProject?: string, contextLoaded?: boolean,
 * }} input
 * @returns {{kind:'allow'|'deny', reason?: string, info?: {code:string}, bound?: boolean, project?: string, via?: string}}
 */
export function gateToolCall(input = {}) {
  const b = bindProject(input)
  if (!b.bound) return { kind: 'allow', bound: false, project: '', via: '' }

  const tool = String(input.tool || '')
  const short = shortToolName(tool)
  const args = (input.args && typeof input.args === 'object') ? input.args : {}

  if (FILE_WRITE_TOOLS.has(short) && input.contextLoaded !== true) {
    return {
      kind: 'deny',
      reason: `方寸现场闸：这是绑定项目「${b.project}」的写操作，但你还没调用 \`fangcun_context\`。`
        + '先读一次项目背景（章程 / 决策 / 上轮做到哪），再动手；不读就写等于闭着眼改。',
      info: { code: 'need-context' },
      bound: true,
      project: b.project,
      via: b.via,
    }
  }

  // 阶段卡：无 deck 不许落（方寸侧也有同一道锁，这里提前拦，省一次撞墙）
  const isStagePropose = short === 'stage_plan_propose'
    || (short === 'fangcun_write' && String(args.action || '') === 'stage_plan_propose')
  if (isStagePropose && !String(args.deck || '').trim()) {
    return {
      kind: 'deny',
      reason: '方寸现场闸：`stage_plan_propose` 没带 deck（已批准的澄清卷）。'
        + '先 `fangcun_qn_propose` 出卷并停手；没有已批准卷就落阶段卡 = 把猜测当结论。',
      info: { code: 'need-deck' },
      bound: true,
      project: b.project,
      via: b.via,
    }
  }

  return { kind: 'allow', bound: true, project: b.project, via: b.via }
}

/**
 * 会话头一次注入（≤500 字）。
 *
 * 口径：记忆核心 3 条 + 在办卡 3 张 + 最近决策 2 条 + 分支自证三连 + “≥2 件要拍板先出卷”。
 * 只给**能直接照做的下一步**，不复述整个方寸；超长先裁正文，绝不发给模型一堵墙。
 */
export function buildHeaderInjection(input = {}) {
  const project = String(input.project || '').trim()
  const memory = (Array.isArray(input.memory) ? input.memory : []).map((x) => String(x || '').trim()).filter(Boolean).slice(0, 3)
  const cards = (Array.isArray(input.cards) ? input.cards : []).map((x) => String(x || '').trim()).filter(Boolean).slice(0, 3)
  const decisions = (Array.isArray(input.decisions) ? input.decisions : []).map((x) => String(x || '').trim()).filter(Boolean).slice(0, 2)
  const unavailable = input.unavailable === true

  const lines = []
  lines.push(`【方寸 · 开工头】${project || '未绑定项目'}`)
  if (unavailable) {
    lines.push('项目背景：读不到（不是“没有数据”）—— 动手前先自己调一次 `fangcun_context`。')
  } else {
    if (memory.length) lines.push('记忆：' + memory.join('；'))
    if (cards.length) lines.push('在办：' + cards.join('；'))
    if (decisions.length) lines.push('已拍板：' + decisions.join('、'))
  }
  lines.push('先 `fangcun_context` 再改东西；写盘后回写卡；≥2 件要拍板先 `fangcun_qn_propose` 并停手。')
  const text = lines.join('\n')
  return text.length > 500 ? text.slice(0, 497) + '…' : text
}

/**
 * turn 关闭前的 steer 记账（P26）。
 *
 * 只查一件事：**这一轮改了文件，但没回写卡、也没调 `fangcun_memory_organize`**。
 * 同一 turn 最多 1 次；同一 session 最多 3 次 —— 不打断收尾，也不做死循环。
 */
export class TurnStopTracker {
  constructor(options = {}) {
    this.maxPerSession = Number.isFinite(options.maxPerSession) ? options.maxPerSession : 3
    this.open = new Map()   // `${sid}#${turn}` -> {edit, write, organize, steered}
    this.counts = new Map() // sid -> steered 次数
  }

  /** 喂一个 `session/event`（只认 `tool/call`；不看别的类型） */
  observe(sessionId, event) {
    const sid = String(sessionId || '').trim()
    if (!sid || !event || event.type !== 'tool/call') return
    const data = event.data || {}
    const tool = String(data.name || '')
    if (!tool) return
    const turn = Number(data.turn) || 0
    const key = sid + '#' + turn
    let st = this.open.get(key)
    if (!st) {
      st = { edit: false, write: false, organize: false, steered: false }
      this.open.set(key, st)
      while (this.open.size > 400) {
        const oldest = this.open.keys().next()
        if (oldest.done) break
        this.open.delete(oldest.value)
      }
    }
    const short = shortToolName(tool)
    if (FILE_WRITE_TOOLS.has(short)) st.edit = true
    if (short === 'fangcun_write' || ['create_task', 'update_task', 'move_status', 'intake_task'].includes(short)) st.write = true
    if (short === 'fangcun_memory_organize' || short === 'memory_organize') st.organize = true
  }

  /** 这一轮该不该 steer */
  shouldSteer(sessionId, turn) {
    const sid = String(sessionId || '').trim()
    if (!sid) return false
    const st = this.open.get(sid + '#' + (Number(turn) || 0))
    if (!st || !st.edit) return false
    if (st.write || st.organize || st.steered) return false
    if ((this.counts.get(sid) || 0) >= this.maxPerSession) return false
    return true
  }

  /** 记一次已 steer（同一 turn 不会第二次） */
  markSteered(sessionId, turn) {
    const sid = String(sessionId || '').trim()
    if (!sid) return 0
    const st = this.open.get(sid + '#' + (Number(turn) || 0))
    if (st) st.steered = true
    const n = (this.counts.get(sid) || 0) + 1
    this.counts.set(sid, n)
    return n
  }

  /** 会话结束时清掉（别让长进程里越攒越多） */
  forget(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return
    for (const key of [...this.open.keys()]) if (key.startsWith(sid + '#')) this.open.delete(key)
    this.counts.delete(sid)
  }
}
