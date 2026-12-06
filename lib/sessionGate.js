/**
 * 现场闸接线（2026-12-06 · P26）
 *
 * 判定在 `lib/gate.js`（纯函数、可单测）；这里只做三件可能伤到宿主的接线：
 *   ① `tools/pre-execute`  waterfall —— 只返回 deny，其余一律 `next()`；
 *   ② `agent/created`      serial   —— 一次注入 ≤500 字，失败不阻断建会话；
 *   ③ `agent/turn-stopping` serial  —— 每 turn 最多 steer 1 次。
 *
 * 三条纪律（抄 practices.md / 本仓踩坑记录）：
 *   · 不改变别人的请求：非本插件决定的调用一律 `return next()`；
 *   · 不 await 会卡住建会话的东西：`agent/created` 里读方寸最多等 2 秒，超时就写“读不到”；
 *   · 不因钩子失败拖死插件：每个 `on` 各自 try/catch，返回的 disposer 统一收在 effect 里。
 */

import { gateToolCall, bindProject, buildHeaderInjection, TurnStopTracker, CONTEXT_TOOL_SHORTS, shortToolName } from './gate.js'
import { projectReposOf } from './dispatch.js'
import { makePipeCallTool } from './tool.js'
import { toolResultToJson } from './mcp-pipe.js'
import { sessionIdOf } from './scopes.js'

const HEADER_WAIT_MS = 2000

function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms)
    if (typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => { try { clearTimeout(timer) } catch { /* ignore */ } })
}

function messageOf(text, idPrefix) {
  return {
    id: `${idPrefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    content: [{ type: 'text', text: String(text || '') }],
    source: { kind: 'user' },
  }
}

/**
 * 装现场闸。返回 disposer；任何事件不存在都只是少一条能力，不抛。
 *
 * @param {object} root 插件上下文
 * @param {{dataDir?: string, log?: (msg: string) => void, version?: string, pipePath?: string}} opts
 */
export function installSessionGate(root, opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const dataDir = String(opts.dataDir || '').trim()
  if (!root || typeof root.on !== 'function') return { dispose() {}, installed: false, reasons: ['root.on missing'] }

  let projects = []
  try { projects = projectReposOf(dataDir) } catch { projects = [] }
  const callTool = typeof opts.callTool === 'function'
    ? opts.callTool
    : makePipeCallTool({ pipePath: opts.pipePath, version: opts.version })
  const contextLoaded = new Set()
  const tracker = new TurnStopTracker({ maxPerSession: 3 })
  const offs = []
  const reasons = []

  const on = (name, fn) => {
    try {
      const off = root.on(name, fn, { global: true })
      if (typeof off === 'function') offs.push(off)
      return true
    } catch {
      try {
        const off = root.on(name, fn)
        if (typeof off === 'function') offs.push(off)
        return true
      } catch (e) {
        reasons.push(`${name}: ${String((e && e.message) || e)}`)
        return false
      }
    }
  }

  const cwdOf = (agent) => String(agent?.session?.header?.cwd || '').trim()
  const sidOf = (agent) => sessionIdOf(agent?.session) || String(agent?.session?.id || '')

  // ── ① 写前闸：只 deny；其余一律放回 waterfall 的下一棒 ────────────────
  on('tools/pre-execute', async (exec, next) => {
    try {
      const tool = String(exec?.name || '')
      const agent = exec?.agent
      const sid = sidOf(agent)
      const decision = gateToolCall({
        tool,
        args: exec?.arguments,
        cwd: cwdOf(agent),
        projects,
        contextLoaded: contextLoaded.has(sid),
      })
      if (decision.kind === 'deny') {
        log(`deny ${tool}（${decision.info?.code || ''}）project=${decision.project}`)
        return { kind: 'deny', reason: decision.reason, info: decision.info }
      }
    } catch (e) {
      // 判定本身坏了：不许把整轮工具调用打挂；放行，但留日志
      log('gate error: ' + String((e && e.message) || e))
    }
    return typeof next === 'function' ? next() : { kind: 'allow' }
  })

  // ── ② 会话头一次注入：≤500 字，读不到就明说“读不到” ─────────────────
  on('agent/created', async (payload) => {
    const agent = payload && payload.agent
    if (!agent || typeof agent.inject !== 'function') return
    const sid = sidOf(agent)
    const cwd = cwdOf(agent)
    const bound = bindProject({ cwd, projects })
    if (!bound.bound) return // 未绑定会话零影响（只在 health/日志里可查）
    let memory = []
    let cards = []
    let decisions = []
    let unavailable = false
    try {
      const [charter, tasks, decs, brief] = await withTimeout(Promise.all([
        callTool('project_charter', { project: bound.project }),
        callTool('list_tasks', { project: bound.project, view: 'active' }),
        callTool('decision_list', { project: bound.project }),
        callTool('memory_briefing', { project: bound.project, limit: 3, force: true }),
      ]), HEADER_WAIT_MS)
      const cv = toolResultToJson(charter) || {}
      const tv = toolResultToJson(tasks)
      const dv = toolResultToJson(decs)
      const bv = toolResultToJson(brief) || {}
      // memory core 3 条：briefing 的 claim（没有就空）
      memory = (Array.isArray(bv?.items) ? bv.items : []).map((x) => String(x?.claim || '')).filter(Boolean).slice(0, 3)
      cards = (Array.isArray(tv) ? tv : (Array.isArray(tv?.items) ? tv.items : []))
        .slice(0, 3).map((t) => `${String(t?.id || '')} ${String(t?.title || '')}`.trim())
      const decRows = Array.isArray(dv) ? dv : (Array.isArray(dv?.items) ? dv.items : [])
      decisions = decRows.filter((d) => String(d?.状态 || d?.status || '') === '有效')
        .slice(0, 2).map((d) => String(d?.id || '')).filter(Boolean)
      // charter 读失败也算“读不到”：它可能是空项目，但 `ok:false` 要诚实标
      if (cv && cv.ok === false) unavailable = true
    } catch {
      unavailable = true
    }
    const text = buildHeaderInjection({ project: bound.project, memory, cards, decisions, unavailable })
    try {
      agent.inject(messageOf(text, 'fangcun-header'))
      log(`agent header injected project=${bound.project} chars=${text.length}`)
    } catch (e) {
      log('agent.inject failed: ' + String((e && e.message) || e))
    }
  })

  // ── ③ turn-stopping：每 turn ≤1 次；只查“改文件没回写/没 organize” ─────
  on('agent/turn-stopping', async (payload) => {
    const agent = payload && payload.agent
    if (!agent || typeof agent.steer !== 'function') return
    const sid = sidOf(agent)
    const turn = Number(payload?.turn) || 0
    if (!tracker.shouldSteer(sid, turn)) return
    // 先记一次再 steer：steer 抛错也不该在同一 turn 反复尝试
    tracker.markSteered(sid, turn)
    const text = '你这一轮改了文件，但没回写卡、也没调 `fangcun_memory_organize`。'
      + '收尾前补一件：用 `fangcun_write` 把结果写回卡，或调记忆整理；不然下一轮没人知道这轮干了什么。'
    try {
      agent.steer(messageOf(text, 'fangcun-steer'))
      log(`steer session=${sid} turn=${turn}`)
    } catch (e) {
      log('agent.steer failed: ' + String((e && e.message) || e))
    }
  })

  // ── 观察：context 读没读 / 这一轮改没改文件 ──────────────────────────
  // ⚠ 不在本模块再注册一个 `session/event`：宿主允许多个监听，但本仓的测试桩只留一个，
  // 多注册会把用量/自证那条挤掉。由 index.js 已有的那条转调 `observe()`。
  const observe = (session, event) => {
    const sid = sessionIdOf(session) || String(session?.id || '')
    if (!sid) return
    try {
      tracker.observe(sid, event)
      if (event?.type === 'tool/call') {
        const short = shortToolName(event?.data?.name)
        if (CONTEXT_TOOL_SHORTS.has(short)) contextLoaded.add(sid)
      }
    } catch { /* 观察失败不影响会话 */ }
  }
  const forget = (session) => {
    const sid = sessionIdOf(session) || String(session?.id || '')
    if (!sid) return
    contextLoaded.delete(sid)
    tracker.forget(sid)
  }

  return {
    installed: true,
    reasons,
    projects: projects.length,
    observe,
    forget,
    dispose() {
      for (const off of offs) { try { off() } catch { /* ignore */ } }
      offs.length = 0
    },
  }
}
