/**
 * 方寸拷问系统 · DSH 插件侧（2026-12-21 · 第一刀）
 *
 * 只做四件小事：
 *   ① 认出一条工具调用是否要改“待验收”状态、改哪张卡；
 *   ② 去方寸取拷问回合状态（interrogation_round_state）；
 *   ③ 纯判定：没有 accepted 回合就 deny（不猜、不自己批）；
 *   ④ 给模型/steer 的可读文本。
 *
 * 不在这里做：不调模型、不自己出题、不自己给 accepted、不写方寸 task-data。
 * 真正的证据核验与状态机在方寸侧（shared/interrogationControl.ts + main/data/interrogationRounds.ts）。
 */
import { shortToolName } from './gate.js'
import { toolResultToJson } from './mcp-pipe.js'
import * as fs from 'node:fs'
import * as path from 'node:path'

export const INTERROGATION_MCP = Object.freeze({
  state: 'interrogation_round_state',
  submit: 'interrogation_answer_submit',
})

export const INTERROGATION_TOOLS = Object.freeze({
  state: 'fangcun_interrogation_state',
  answer: 'fangcun_interrogation_answer',
})

export const INTERROGATION_BINDINGS_FILE = path.join('.dsh-chat', 'interrogation-sessions.json')

export function interrogationBindingsPath(dataDir) {
  const dir = String(dataDir || '').trim()
  return dir ? path.join(dir, INTERROGATION_BINDINGS_FILE) : ''
}

export function readInterrogationBindings(dataDir) {
  const file = interrogationBindingsPath(dataDir)
  if (!file) return []
  try {
    if (!fs.existsSync(file)) return []
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Array.isArray(rows) ? rows.filter((r) => r && typeof r === 'object' && r.sessionId) : []
  } catch { return [] }
}

export function interrogationBindingOf(dataDir, sessionId) {
  const sid = String(sessionId || '').trim()
  if (!sid) return null
  return readInterrogationBindings(dataDir).find((r) => String(r.sessionId || '') === sid) || null
}

/** 把会话绑成“深入拷问方”（只读、二次意见）；同一会话重绑覆盖。 */
export function bindInterrogationSession(dataDir, binding = {}) {
  const sid = String(binding.sessionId || '').trim()
  if (!sid) return false
  const file = interrogationBindingsPath(dataDir)
  if (!file) return false
  const rows = readInterrogationBindings(dataDir).filter((r) => String(r.sessionId || '') !== sid)
  rows.push({
    sessionId: sid,
    project: String(binding.project || '').trim(),
    cardId: String(binding.cardId || '').trim(),
    role: String(binding.role || 'interrogator').trim() || 'interrogator',
    title: String(binding.title || ''),
    at: String(binding.at || new Date().toISOString()),
  })
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(rows.slice(-240), null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, file)
    return true
  } catch { return false }
}

/** 从派单正文里认“深入拷问”标记：单独一行 `fc-interrogate card:<id>`。 */
export function parseDeepInterrogationMarker(body) {
  const m = /^fc-interrogate\s+card:(.+)$/m.exec(String(body || ''))
  if (!m) return null
  const cardId = String(m[1] || '').trim()
  return cardId ? { cardId } : null
}

/**
 * 深入拷问会话的只读闸：不能写卡/改状态/改文件/提交回答/走规划回合/出问卷；
 * 只能读、跑命令核对。返回拒绝理由字符串；允许则返回 ''。
 */
export function interrogatorDenyReason(tool, rawArgs) {
  const short = shortToolName(String(tool || ''))
  const a = argsOf(rawArgs)
  const stateTools = new Set([
    'move_status', 'update_task', 'create_task', 'delete_task', 'intake_task',
    'fangcun_write',
    'interrogation_answer_submit', 'fangcun_interrogation_answer',
    'planning_round_submit', 'fangcun_plan_submit', 'planning_export',
    'qn_propose', 'decision_propose', 'stage_plan_propose', 'smap_propose', 'fangcun_qn_propose',
    'flag_add',
  ])
  if (FILE_WRITE_TOOLS.has(short)) {
    return '你是独立拷问会话（二次意见），只读：不能改文件。只交问题和带定位的批评，不替它收尾。'
  }
  if (stateTools.has(short)) {
    return '你是独立拷问会话（二次意见），只读：不能写卡、改状态、提交回答或出问卷（' + short + ' 被拒）。'
      + '把问题/批评发在对话里，由用户决定怎么处理。'
  }
  // 兜底：fangcun_write 之外，任何显式带 status/字段写入的调用都不放
  if (a && typeof a === 'object' && (a.fields || a.status) && /^(fangcun_|update_|move_|create_)/.test(short)) {
    return '你是独立拷问会话（二次意见），只读：这次写入被拒。'
  }
  return ''
}

/** 会改文件的工具（宿主内置名）——与方寸 shared/interrogationControl 的声称抽取对齐。 */
const FILE_WRITE_TOOLS = new Set(['write', 'edit', 'multi_edit', 'multiedit', 'apply_patch', 'notebook_edit'])
/** 会跑命令的工具：只记命令文本，不判断成功与否（call 时刻只有入参）。 */
const SHELL_TOOLS = new Set(['pwsh', 'bash', 'sh', 'shell', 'exec', 'run_command'])

function argsOf(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const v = JSON.parse(raw)
      return v && typeof v === 'object' ? v : {}
    } catch { return {} }
  }
  return {}
}

function patchPaths(text) {
  const out = []
  const s = String(text || '')
  const re = /^(?:\*\*\* (?:Add|Update|Delete) File:\s*|diff --git a\/)(.+?)(?:\s+b\/.*)?$/gm
  let m
  while ((m = re.exec(s)) !== null) {
    const p = String(m[1] || '').trim()
    if (p && !out.includes(p)) out.push(p)
  }
  return out
}

/**
 * 从一次 `tool/call` 抽可对账的观察事实（2026-12-21 · 第二刀）。
 * 只认“改文件”和“跑命令”的两类：其余工具不记（不放大噪声）。
 */
export function observedRefsOfToolCall(tool, rawArgs) {
  const short = shortToolName(String(tool || ''))
  const a = argsOf(rawArgs)
  const refs = []
  if (FILE_WRITE_TOOLS.has(short)) {
    const paths = []
    for (const key of ['file_path', 'filePath', 'path', 'notebook_path', 'target_file']) {
      const v = a[key]
      if (typeof v === 'string' && v.trim()) paths.push(v.trim())
    }
    if (!paths.length && typeof a.patch === 'string') paths.push(...patchPaths(a.patch))
    if (!paths.length && typeof a.input === 'string') paths.push(...patchPaths(a.input))
    for (const p of paths) refs.push({ kind: 'file', id: p })
    return refs
  }
  if (SHELL_TOOLS.has(short)) {
    const cmd = a.command ?? a.cmd ?? a.code ?? a.script
    if (typeof cmd === 'string' && cmd.trim()) refs.push({ kind: 'cmd', id: cmd.trim().slice(0, 2000) })
    return refs
  }
  return refs
}

/**
 * 从工具名与参数里认“这张卡要进待验收”。不是这个动作返回 null。
 * 覆盖：MCP `move_status` / `update_task`，插件 `fangcun_write` 的 move/update。
 */
export function interrogationTargetOf(tool, args) {
  const short = shortToolName(String(tool || ''))
  const a = (args && typeof args === 'object') ? args : {}
  let id = ''
  let status = ''
  if (short === 'move_status') {
    id = String(a.id || '').trim()
    status = String(a.status || a.状态 || '').trim()
  } else if (short === 'update_task') {
    const fields = a.fields && typeof a.fields === 'object' ? a.fields : {}
    id = String(a.id || '').trim()
    status = String(fields.status || fields.状态 || '').trim()
  } else if (short === 'fangcun_write') {
    const action = String(a.action || '').trim()
    id = String(a.id || '').trim()
    if (action === 'move') status = String(a.status || '').trim()
    else if (action === 'update') {
      const fields = a.fields && typeof a.fields === 'object' ? a.fields : {}
      status = String(fields.status || a.status || '').trim()
    }
  }
  if (!id || status !== '待验收') return null
  return { cardId: id, status }
}

/** 取方寸当前回合状态；解析失败/抛错由调用方 fail-closed。 */
export async function fetchInterrogationState(callTool, cardId) {
  const id = String(cardId || '').trim()
  if (!id) return { ok: false, error: 'cardId 必填' }
  const raw = await callTool(INTERROGATION_MCP.state, { id })
  const data = toolResultToJson(raw)
  return data && typeof data === 'object' ? data : { ok: false, error: '方寸返回了读不懂的拷问状态' }
}

function questionLines(state, max = 6) {
  const qs = Array.isArray(state && state.questions) ? state.questions.filter((q) => q && q.blocking !== false) : []
  return qs.slice(0, max).map((q) => `- ${q.id || '?'}：${String(q.text || '').replace(/\s+/g, ' ').slice(0, 180)}`)
}

/** 纯判定：只看工具调用与方寸回来的 state；无 state/accepted=false 一律 deny。 */
export function interrogationGateDecision({ tool, args, state }) {
  const target = interrogationTargetOf(tool, args)
  if (!target) return { kind: 'allow', target: null }
  const ok = !!(state && state.ok === true && state.accepted === true)
  if (ok) return { kind: 'allow', target, info: { code: 'interrogation-accepted' } }
  // 2026-12-21：还没有拷问记录时**放给方寸主进程**——回合是在主进程状态闸里开的，
  // 插件先一步 deny 就永远开不出第一回合（实测自己把自己锁死）。主进程会先开回合再决定放/拒。
  if (state && state.ok === true && state.exists === false) {
    return { kind: 'allow', target, info: { code: 'interrogation-not-opened' } }
  }
  // 2026-12-23：改卡正文会让基准变化、旧回合变成 stale。stale 不是“已核”，但也不该由插件先 deny 死：
  // 放给方寸主进程按新基准开新回合（closureInterrogationGate 会重出题、重核证据，旧 accepted 不会蒙混过关）；
  // 否则改一次正文后 move → 待验收 每次都被旧 stale 挡回（2026-12-23 真机实测）。
  if (state && state.ok === true && state.stale === true) {
    return { kind: 'allow', target, info: { code: 'interrogation-base-changed' } }
  }
  const stale = !!(state && state.stale === true)
  const status = state && typeof state === 'object' ? String(state.status || '') : ''
  const lines = questionLines(state)
  const reason = [
    `方寸拷问闸：卡“${target.cardId}”现在不能进“待验收”——还没有被方寸核过的 accepted 拷问回合`,
    status ? `（当前回合状态：${status}${stale ? '，基准已变化' : ''}）` : '（还没有拷问记录）',
    lines.length ? `待答问题：\n${lines.join('\n')}` : '',
    '先调用 fangcun_interrogation_state（MCP: interrogation_round_state）看题，',
    '再用 fangcun_interrogation_answer（MCP: interrogation_answer_submit）按题提交回答 + 可核证据；',
    '卡正文需要改（如去掉待真机/TODO）就先改卡再重试。方寸核不到证据不会放行。',
  ].filter(Boolean).join('\n')
  return {
    kind: 'deny',
    target,
    reason,
    info: {
      code: stale ? 'interrogation-stale' : 'interrogation-required',
      cardId: target.cardId,
      status,
      roundId: String((state && (state.round_id || (state.round && state.round.id))) || ''),
      blocking: Number((state && state.blocking) || 0),
    },
  }
}

export function interrogationStateText(state) {
  const s = state && typeof state === 'object' ? state : {}
  if (s.ok === false) return '方寸 · 拷问状态读不到：' + String(s.error || '未知错误')
  if (!s.exists) {
    return `方寸 · 卡 ${s.card_id || ''} 还没有拷问回合（accepted=${s.accepted === true}）。`
      + '尝试 move_status → 待验收 会自动开回合并返回待答问题；先补证据再提交回答。'
  }
  const lines = [
    `方寸 · 拷问回合 · ${s.card_id || ''} · accepted=${s.accepted === true} · status=${s.status || ''}`
      + (s.stale ? '（基准已变化，旧回合作废）' : ''),
    `round=${s.round_id || ''} · blocking=${Number(s.blocking || 0)}`,
  ]
  const qs = questionLines(s, 12)
  if (qs.length) lines.push('待答问题：', ...qs)
  if (s.status === 'rejected' && s.reason) lines.push('上次拒因：' + String(s.reason))
  if (s.status === 'blocked' && s.reason) lines.push('阻塞原因：' + String(s.reason))
  return lines.join('\n')
}

export function interrogationSubmitText(result) {
  const r = result && typeof result === 'object' ? result : {}
  if (r.accepted === true) {
    return `方寸 · 拷问通过（accepted）。卡 ${r.round_id || ''} 现在可以进“待验收”。`
  }
  const lines = [
    `方寸 · 拷问未通过：${r.error || r.reason || '证据核不到（unknown/fail 都不算通过）'}`,
    `status=${r.status || ''} · round=${r.round_id || ''}`,
  ]
  const qs = Array.isArray(r.remaining_questions) ? r.remaining_questions : []
  if (qs.length) {
    lines.push('还要补：', ...qs.slice(0, 12).map((q) => `- ${q.id || '?'}：${String(q.text || '').replace(/\s+/g, ' ').slice(0, 180)}`))
  }
  return lines.join('\n')
}
