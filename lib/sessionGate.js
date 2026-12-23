/**
 * 现场闸接线（2026-12-06 · P26）
 *
 * 判定在 `lib/gate.js`（纯函数、可单测）；这里只做三件可能伤到宿主的接线：
 *   ① `tools/pre-execute`  waterfall —— 只返回 deny，其余一律 `next()`；
 *   ② `agent/created`      serial   —— **2026-12-07 起只留痕、不注入**（开工头废除）；
 *   ③ `agent/turn-stopping` serial  —— 每 turn 最多 steer 1 次。
 *
 * 三条纪律（抄 practices.md / 本仓踩坑记录）：
 *   · 不改变别人的请求：非本插件决定的调用一律 `return next()`；
 *   · **不在会话建立时去读方寸**（废除开工头就是为这个：那时用户还没说要干什么，读了也是猜）；
 *   · 不因钩子失败拖死插件：每个 `on` 各自 try/catch，返回的 disposer 统一收在 effect 里。
 */

import {
  gateToolCall, bindProject, TurnStopTracker,
  CONTEXT_TOOL_SHORTS, MEMORY_TOOL_SHORTS, shortToolName,
} from './gate.js'
import { repairToolPairing } from './toolPairing.js'
import { projectReposOf } from './dispatch.js'
import { makePipeCallTool } from './tool.js'
import { toolResultToJson } from './mcp-pipe.js'
import { sessionIdOf } from './scopes.js'
import { shapeBindingOfSession, shapeToolDenied } from './shape.js'
import {
  PLANNING_INTERNAL_TOOLS,
  PLANNING_WRITE_TOOLS,
  fetchPlanningState,
  planningBindingOf,
  planningGateDecision,
  planningRoundOf,
  planningTurnStopText,
} from './planningRounds.js'
import {
  fetchInterrogationState,
  interrogationBindingOf,
  interrogationGateDecision,
  interrogationStateText,
  interrogationTargetOf,
  interrogatorDenyReason,
  observedRefsOfToolCall,
} from './interrogationRounds.js'

/**
 * 自愈计数器（模块级，给 health 看）。
 *
 * 为什么要有：修掉的消息是**用户看不见的**。如果只是静默丢弃，用户会觉得
 * "有时候好有时候不好"，而没人能说清到底修了几条、什么时候修的。
 * 计数器让"这个会话被救过几次"变成可查的数字。
 */
export const liveRepairCounters = {
  droppedToolMessages: 0,
  droppedToolCallBlocks: 0,
  lastAt: '',
  lastIds: [],
}

function messageOf(text, idPrefix) {
  return {
    id: `${idPrefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    content: [{ type: 'text', text: String(text || '') }],
    source: { kind: 'user' },
  }
}

/** 2026-12-23（卡 0840a7c8）：这些终态卡已被放弃/办完，拷问 stale 回合不该再催 steer */
const CLOSED_CARD_STATUSES = new Set(['已取消', '完成', '驳回'])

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
  /** 读卡当前状态（get_task）；读不到返回空串，调用方按原逻辑继续，不因查询失败吞掉催办。 */
  const cardStatusOf = async (cardId) => {
    try {
      const raw = await callTool('get_task', { id: String(cardId || '') })
      const data = toolResultToJson(raw)
      return String((data && data.status) || '').trim()
    } catch {
      return ''
    }
  }
  const contextLoaded = new Set()
  // 记忆三刀 A（2026-12-14）：本会话是否**按本项目**读过规矩记忆。
  // 只认 `tool/call` 里参数 project == 绑定项目 id 的 briefing 调用 —— 读别的项目不算。
  const briefingLoaded = new Set()
  const tracker = new TurnStopTracker({ maxPerSession: 3 })
  const planningSteered = new Map()
  // 拷问系统第一刀（2026-12-21）：本会话被拷问闸拦住的卡 + 同一回合 id 只 steer 一次。
  const pendingInterrogation = new Map()
  const interrogationSteered = new Map()
  // 拷问系统第二刀（2026-12-21）：本会话待推给方寸的观察事实（tool/call 的 file/cmd 摘要）。
  const pendingObserved = new Map()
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

  /**
   * 把攒下的观察事实推给方寸（audit_observe，带 project）。
   * 不阻塞工具调用；失败把 refs 放回队列（最多保留 50 条）等下次再推，绝不假称已记。
   */
  const flushObserved = async (sid) => {
    const key = String(sid || '').trim()
    const state = pendingObserved.get(key)
    if (!key || !state || !state.project || !state.refs.length) return
    if (state.running) { state.again = true; return }
    state.running = true
    const refs = state.refs.splice(0, state.refs.length)
    try {
      await callTool('audit_observe', { session_id: key, project: state.project, refs })
    } catch (e) {
      state.refs = refs.concat(state.refs).slice(-50)
      state.running = false
      log('audit_observe push failed: ' + String((e && e.message) || e))
      return
    }
    state.running = false
    if (state.refs.length || state.again) {
      state.again = false
      void flushObserved(key)
    } else if (pendingObserved.get(key) === state && !state.refs.length) {
      pendingObserved.delete(key)
    }
  }

  // ── ⓪ 发出前修孤儿 tool 消息（2026-12-07）───────────────────────────
  //
  // 这是 400「The model server refused the request as malformed」的自愈。
  // 完整来龙去脉在 `lib/toolPairing.js` 的文件头；这里只说接线要点：
  //
  //   · `agent/pre-step` 是 **waterfall**，`{ messages }` 就是即将进请求的那批消息；
  //   · 必须 `{ ...decision, messages }` 地回，否则会丢掉 `startsRequestSeries` 之类的字段
  //     （practices.md 明写的坑）；
  //   · 修不了就原样放行 —— 自愈失败不该让正常轮次也发不出去。
  on('agent/pre-step', async (payload, next) => {
    let repaired = null
    try {
      const messages = payload && payload.messages
      if (Array.isArray(messages) && messages.length) {
        repaired = repairToolPairing(messages)
        if (repaired.dropped > 0 || repaired.droppedAssistantBlocks > 0) {
          log(`pre-step 修复：丢掉 ${repaired.dropped} 条孤儿 tool 消息`
            + `（${repaired.droppedIds.slice(0, 3).join(', ') || '-'}），`
            + `删掉 ${repaired.droppedAssistantBlocks} 个残缺 tool-call 块`)
          if (liveRepairCounters) {
            liveRepairCounters.droppedToolMessages += repaired.dropped
            liveRepairCounters.droppedToolCallBlocks += repaired.droppedAssistantBlocks
            liveRepairCounters.lastAt = new Date().toISOString()
            liveRepairCounters.lastIds = repaired.droppedIds.slice(0, 10)
          }
        }
      }
    } catch (e) {
      log('pre-step 修复失败（原样放行）：' + String((e && e.message) || e))
      repaired = null
    }
    const decision = await (typeof next === 'function' ? next() : { kind: 'enter' })
    if (!repaired || repaired.dropped === 0 && repaired.droppedAssistantBlocks === 0) return decision
    if (!decision || decision.kind !== 'enter') return decision
    // ⚠ 展开 decision，只换 messages —— 别把 startsRequestSeries 等字段抹掉。
    return { ...decision, messages: repaired.messages }
  })

  // ── ① 写前闸：只 deny；其余一律放回 waterfall 的下一棒 ────────────────
  on('tools/pre-execute', async (exec, next) => {
    try {
      const tool = String(exec?.name || '')
      const agent = exec?.agent
      const sid = sidOf(agent)
      // ── 深入拷问会话（2026-12-21 · 第二刀）：只读、二次意见 ──
      // 用户点“深入拷问”开的会话绑定为 interrogator：不能写文件/改卡/改状态/提交回答/出问卷。
      try {
        const iqBind = interrogationBindingOf(dataDir, sid)
        if (iqBind && String(iqBind.role || '') === 'interrogator') {
          const denied = interrogatorDenyReason(tool, exec?.arguments)
          if (denied) {
            log(`deny ${tool}（interrogator-readonly）session=${sid}`)
            return { kind: 'deny', reason: denied, info: { code: 'interrogator-readonly', cardId: iqBind.cardId || '' } }
          }
        }
      } catch (e) {
        log('interrogator gate error: ' + String((e && e.message) || e))
      }
      // ── 筹划会话（2026-12-22）：不读卡 / 问卷 / 旧答，不建卡，不自己写文件 ──
      try {
        const shapeBind = shapeBindingOfSession(dataDir, sid)
        if (shapeBind) {
          const why = shapeToolDenied(tool)
          if (why) {
            log(`deny ${tool}（shape-no-cards）session=${sid} record=${shapeBind.recordId}`)
            return {
              kind: 'deny',
              reason: why,
              info: { code: 'shape-no-cards', recordId: shapeBind.recordId || '' },
            }
          }
        }
      } catch (e) {
        log('shape gate error: ' + String((e && e.message) || e))
      }
      const decision = gateToolCall({
        tool,
        args: exec?.arguments,
        cwd: cwdOf(agent),
        projects,
        contextLoaded: contextLoaded.has(sid),
        briefingLoaded: briefingLoaded.has(sid),
      })
      if (decision.kind === 'deny') {
        log(`deny ${tool}（${decision.info?.code || ''}）project=${decision.project}`)
        return { kind: 'deny', reason: decision.reason, info: decision.info }
      }
      // ── 规划控制面 v0.2（2026-12-18 · 第二刀 A-2）：回合边界也在工具前闸 ──
      // 只对规划控制工具/规划提交口生效；别的工具一行不动。
      // 模型必须通过 `fangcun_plan_submit` 提交，且方寸必须有一个打开中的回合。
      const short = shortToolName(tool)
      if (PLANNING_INTERNAL_TOOLS.has(short) || PLANNING_WRITE_TOOLS.has(short)) {
        try {
          const binding = planningBindingOf(dataDir, sid)
          let state = null
          if (binding && PLANNING_WRITE_TOOLS.has(short)) {
            try {
              state = await fetchPlanningState(callTool, binding.project)
            } catch (e) {
              state = { ok: false, error: String((e && e.message) || e) }
            }
          }
          const planningDecision = planningGateDecision({ tool, binding, state })
          if (planningDecision.kind === 'deny') {
            log(`deny ${tool}（${planningDecision.info?.code || ''}）session=${sid}`)
            return { kind: 'deny', reason: planningDecision.reason, info: planningDecision.info }
          }
        } catch (e) {
          log('planning gate error: ' + String((e && e.message) || e))
          return {
            kind: 'deny',
            reason: '方寸规划现场闸：这次没算出回合边界（判定失败），先不提交。稍后重试 `fangcun_plan_state`。',
            info: { code: 'planning-gate-error' },
          }
        }
      }
      // ── 拷问系统第一刀（2026-12-21）：进“待验收”前必须有 accepted 的方寸拷问回合 ──
      // 只拦绑定项目里「改待验收」这一刀；其余工具不动。读不到状态按 fail-closed 处理（宁可不放行）。
      const iqTarget = interrogationTargetOf(tool, exec?.arguments)
      if (iqTarget) {
        try {
          const state = await fetchInterrogationState(callTool, iqTarget.cardId)
          const iqDecision = interrogationGateDecision({ tool, args: exec?.arguments, state })
          if (iqDecision.kind === 'deny') {
            pendingInterrogation.set(sid, {
              cardId: iqTarget.cardId,
              roundId: iqDecision.info?.roundId || '',
              at: Date.now(),
            })
            log(`deny ${tool}（${iqDecision.info?.code || ''}）card=${iqTarget.cardId} session=${sid}`)
            return { kind: 'deny', reason: iqDecision.reason, info: iqDecision.info }
          }
        } catch (e) {
          log('interrogation gate error: ' + String((e && e.message) || e))
          return {
            kind: 'deny',
            reason: '方寸拷问现场闸：这次读不到拷问回合状态（方寸未连接/读取失败），先不提交「待验收」。',
            info: { code: 'interrogation-gate-error', cardId: iqTarget.cardId },
          }
        }
      }
    } catch (e) {
      // 判定本身坏了：不许把整轮工具调用打挂；放行，但留日志
      log('gate error: ' + String((e && e.message) || e))
    }
    return typeof next === 'function' ? next() : { kind: 'allow' }
  })

  // ── ② 会话头注入：【2026-12-07 废除】──────────────────────────────
  //
  // 暮雨原话：「开工头直接废除吧，感觉没什么用。」
  //
  // 为什么连"只留上轮交接"也不留 —— 三版都试过了，问题不是内容不够好，是**时机根本不成立**：
  //   · 会话刚建立时，用户**还没说这个会话要干什么**；
  //   · 插件却拿「项目最新一条日志的下一步」去注入 —— 用户在问 OB35 修改建议，
  //     收到的是「来自 OB37扩写 · 下一步：开始逐章扩写…」。模型会把别的活的指令当成本次目标。
  //   · 这是**语义错位**，不是措辞问题：项目级状态 ≠ 会话级上下文。
  //   而真正该读上下文的时机是「用户提出任务之后」—— 那时用 `fangcun_context`，它按需返回，
  //   由 agent 自己判断要不要读，比在开口前猜一百倍都准。
  //
  // 保留 `agent/created` 这个钩子**只做一件事**：记一行日志（证明钩子还在、便于以后排查）。
  // **不再 inject 任何东西** —— 不再调 list_logs / get_log / project_charter，
  // 也不再因为要取 70 字 `nextSteps` 而去同步拉整篇日志正文（那本身是个隐患）。
  on('agent/created', async (payload) => {
    const agent = payload && payload.agent
    if (!agent) return
    const cwd = cwdOf(agent)
    const bound = bindProject({ cwd, projects })
    if (!bound.bound) return
    // 只留痕，不注入：废除后这条日志是"确实没注入"的证据
    log(`agent header disabled (废除) project=${bound.project} source=${String(payload.source)}`)
  })

  // ── ③ turn-stopping：每 turn ≤1 次；只查“改文件没回写/没 organize” ─────
  on('agent/turn-stopping', async (payload) => {
    const agent = payload && payload.agent
    if (!agent || typeof agent.steer !== 'function') return
    const sid = sidOf(agent)
    const turn = Number(payload?.turn) || 0
    // 规划会话优先：同一回合只催提交一次；提交后回合关闭/新回合有新 id，才会再催。
    try {
      const binding = planningBindingOf(dataDir, sid)
      if (binding) {
        const state = await fetchPlanningState(callTool, binding.project)
        const round = planningRoundOf(state)
        if (state && state.ok === true && round && planningSteered.get(sid) !== round.id) {
          planningSteered.set(sid, round.id)
          const text = planningTurnStopText(binding, state)
          try {
            agent.steer(messageOf(text, 'fangcun-plan-steer'))
            log(`planning steer session=${sid} turn=${turn} round=${round.id}`)
          } catch (e) {
            log('planning agent.steer failed: ' + String((e && e.message) || e))
          }
          return
        }
      }
    } catch (e) {
      log('planning turn-stop check failed: ' + String((e && e.message) || e))
    }
    // 拷问系统第一刀：有被拷问闸拦住的卡时，收尾前把问题清单 steer 一次。
    try {
      const pending = pendingInterrogation.get(sid)
      if (pending) {
        // 2026-12-23（卡 0840a7c8）：已取消 / 完成 / 驳回的卡是被放弃或办完的，
        // 它的 stale 回合不再催 steer；直接清掉条目。
        const cardStatus = await cardStatusOf(pending.cardId)
        if (CLOSED_CARD_STATUSES.has(cardStatus)) {
          pendingInterrogation.delete(sid)
          interrogationSteered.delete(sid)
          log(`interrogation steer skipped: card=${pending.cardId} status=${cardStatus}`)
        } else {
          const state = await fetchInterrogationState(callTool, pending.cardId)
          if (state && state.ok === true && state.accepted === true) {
            pendingInterrogation.delete(sid)
            interrogationSteered.delete(sid)
          } else if (state && state.ok === true) {
            // 有些状态形状只给 questions / blocking、不给 round_id；用卡 id 兜底，
            // 保证同一张卡的同一份问题只 steer 一次，不会每轮重复催。
            const rid = String(state.round_id || (state.round && state.round.id) || pending.roundId || pending.cardId || 'open')
            if (rid && interrogationSteered.get(sid) !== rid) {
              interrogationSteered.set(sid, rid)
              const text = interrogationStateText(state)
                + '\n先调 fangcun_interrogation_state 看题，再用 fangcun_interrogation_answer 按题提交回答 + 可核证据；'
                + '卡正文需要改（如去掉待真机/TODO）就先改卡再重试。'
              try {
                agent.steer(messageOf(text, 'fangcun-iq-steer'))
                log(`interrogation steer session=${sid} turn=${turn} card=${pending.cardId} round=${rid}`)
              } catch (e) {
                log('interrogation agent.steer failed: ' + String((e && e.message) || e))
              }
              return
            }
          }
        }
      }
    } catch (e) {
      log('interrogation turn-stop check failed: ' + String((e && e.message) || e))
    }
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
        // 拷问第二刀（2026-12-21）：把 tool/call 的 file/cmd 摘要攒起来推给方寸（带 project）。
        // 只推“改文件/跑命令”两类；推失败留在队列，不假称已经记上。
        try {
          const refs = observedRefsOfToolCall(event?.data?.name, event?.data?.arguments)
          if (refs.length) {
            const cwd = String(session?.header?.cwd || session?.cwd || '').trim()
            const bound = bindProject({ cwd, projects })
            let project = bound.bound ? bound.project : ''
            if (!project) {
              try { project = String(planningBindingOf(dataDir, sid)?.project || '').trim() } catch { project = '' }
            }
            if (project) {
              let st = pendingObserved.get(sid)
              if (!st) { st = { project, refs: [], running: false, again: false }; pendingObserved.set(sid, st) }
              st.project = project
              st.refs.push(...refs)
              if (st.refs.length > 200) st.refs = st.refs.slice(-200)
              void flushObserved(sid)
            }
          }
        } catch (e) {
          log('observe refs failed: ' + String((e && e.message) || e))
        }
        // 记忆三刀 A：briefing 要“传到本项目”才算数。
        // 参数在 `event.data.arguments` 里（与 lib/cards.js / lib/scopes.js 同一处实测来源）；
        // 老宿主偶尔给 JSON 字符串，按 cards.js 的做法兜一次。
        if (MEMORY_TOOL_SHORTS.has(short)) {
          let args = event?.data?.arguments
          if (typeof args === 'string') {
            try { args = JSON.parse(args) } catch { args = null }
          }
          const asked = args && typeof args === 'object' ? String(args.project || '').trim() : ''
          // cwd 取 session.header.cwd（宿主 SessionHeader 字段，index.js 的 workspace 比较也用它）；
          // 老宿主/桩对象可能直接把 cwd 摆在 session 上，兜一下（取不到就是未绑定，宁可不记）。
          const cwd = String(session?.header?.cwd || session?.cwd || '').trim()
          const bound = bindProject({ cwd, projects })
          if (bound.bound && asked && asked === bound.project) briefingLoaded.add(sid)
          // 读不出绑定项目 = 这次 briefing 记不上账。写一条日志，别让它变成“永远被拒”查无实据。
          else if (asked) log(`briefing 未记账：session=${sid} project=${asked} cwd=${cwd || '(空)'} bound=${bound.project || '(未绑定)'}`)
        }
      }
      if (event?.type === 'turn/end') void flushObserved(sid)
    } catch { /* 观察失败不影响会话 */ }
  }
  const forget = (session) => {
    const sid = sessionIdOf(session) || String(session?.id || '')
    if (!sid) return
    contextLoaded.delete(sid)
    briefingLoaded.delete(sid)
    tracker.forget(sid)
    planningSteered.delete(sid)
    pendingInterrogation.delete(sid)
    interrogationSteered.delete(sid)
    pendingObserved.delete(sid)
  }

  return {
    installed: true,
    reasons,
    projects: projects.length,
    observe,
    forget,
    flushObserved,
    dispose() {
      for (const off of offs) { try { off() } catch { /* ignore */ } }
      offs.length = 0
    },
  }
}
