/**
 * 规划控制面 v0.2 · DSH 侧 A-2（2026-12-18）
 *
 * 钉住这一层的硬边界：
 *   ① 绑定：DSH 会话 id 只从绑定文件 / 旧 sessions.jsonl 的 kind=plan 行来，不猜项目；
 *   ② 前闸：没有绑定、没有开放回合、读不到状态时，fangcun_plan_submit 一律 deny；
 *      直接调方寸内部 planning_round_* 口一律 deny；
 *   ③ 工具面：fangcun_plan_state 只读控制面；fangcun_plan_submit 从方寸状态拿 roundId /
 *      baseRevision，按 MCP 的 snake_case 口提交；
 *   ④ 回止：开放回合没提交时，turn-stopping 每回合只催一次；提交后（回合关闭）不催。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  PLANNING_USER_MCP,
  bindPlanningSession,
  buildPlanningRoundPrompt,
  callPlanningExport,
  callPlanningUserAction,
  planningBindingsPath,
  planningBindingOf,
  planningExportText,
  planningGateDecision,
  planningRoundOf,
  planningSubmitText,
  planningUserActionText,
  readPlanningBindings,
  sessionIdOfAgent,
} from '../lib/planningRounds.js'
import { buildTools } from '../lib/tool.js'
import { installSessionGate } from '../lib/sessionGate.js'

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}
function wrap(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}
function roundOf(id = 'r1', baseRevision = 3) {
  return { id, kind: 'plan', baseRevision, openedAt: '2026-12-18T00:00:00.000Z', status: 'open' }
}
function makeState(round, nextAction = round ? 'await_round' : 'plan_round') {
  return {
    ok: true, exists: true, project: 'demo', nextAction, briefRevision: round ? round.baseRevision : 3,
    round: round || null, canConfirm: false, openWants: 0, blocking: 0, selectedQuestion: null,
    session: {
      project: 'demo', state: 'active', brief: { revision: 3, rows: [] },
      round: round || null, pack: { digest: 'sha256:test', path: 'task-data/现状包/demo.md' },
    },
  }
}
function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* noop */ }
}

test('① 规划会话绑定：新绑定优先，旧 sessions.jsonl 的 kind=plan 行兜底，chat 行不算', () => {
  const dir = tempDir('dsh-fangcun-plan-bind-')
  try {
    fs.mkdirSync(path.join(dir, '.dsh-chat'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.dsh-chat', 'sessions.jsonl'), [
      JSON.stringify({ sessionId: 'legacy-plan', project: 'demo', title: '旧规划', kind: 'plan', at: '2026-12-01T00:00:00Z' }),
      JSON.stringify({ sessionId: 'legacy-chat', project: 'demo', title: '旧聊天', kind: 'chat', at: '2026-12-01T00:00:00Z' }),
    ].join('\n') + '\n', 'utf8')

    assert.equal(planningBindingOf(dir, 'legacy-plan')?.project, 'demo')
    assert.equal(planningBindingOf(dir, 'legacy-chat'), null, 'chat 会话不是规划会话')
    assert.ok(planningBindingsPath(dir).endsWith(path.join('.dsh-chat', 'planning-sessions.json')))

    assert.equal(bindPlanningSession(dir, { sessionId: 's-plan', project: 'sitian', title: '规划' }), true)
    assert.equal(bindPlanningSession(dir, { sessionId: '', project: 'x' }), false)
    assert.equal(bindPlanningSession(dir, { sessionId: 's-plan', project: '' }), false)
    assert.equal(planningBindingOf(dir, 's-plan')?.project, 'sitian')

    // 重绑同一会话：覆盖为最新项目，不留下第二条
    assert.equal(bindPlanningSession(dir, { sessionId: 's-plan', project: 'fangcun-base' }), true)
    assert.equal(planningBindingOf(dir, 's-plan')?.project, 'fangcun-base')
    const rows = readPlanningBindings(dir)
    assert.equal(rows.filter((r) => r.sessionId === 's-plan').length, 1)
    assert.equal(rows.filter((r) => r.sessionId === 'legacy-plan').length, 1)
    assert.equal(rows.some((r) => r.sessionId === 'legacy-chat'), false)
    assert.ok(fs.existsSync(path.join(dir, '.dsh-chat', 'planning-sessions.json')))
  } finally {
    cleanup(dir)
  }
})

test('② 会话 id 只认明确来源：agent.id / agent.session.id；拿不到就空', () => {
  assert.equal(sessionIdOfAgent({ id: 's1' }), 's1')
  assert.equal(sessionIdOfAgent({ session: { id: 's2' } }), 's2')
  assert.equal(sessionIdOfAgent({ id: 's3', session: { id: 's4' } }), 's4', '有 session 时以 session 为准')
  assert.equal(sessionIdOfAgent({}), '')
  assert.equal(sessionIdOfAgent(null), '')
})

test('③ 前闸纯判定：直接内部控制口、无绑定、无回合、读不到状态都拒绝；只有开放回合才放', () => {
  const binding = { sessionId: 's-plan', project: 'demo' }
  const openState = makeState(roundOf())
  const noRoundState = makeState(null)

  let d = planningGateDecision({ tool: 'mcp__fangcun__planning_round_submit', binding, state: openState })
  assert.equal(d.kind, 'deny')
  assert.equal(d.info.code, 'planning-control-internal')
  d = planningGateDecision({ tool: 'planning_round_open', binding, state: openState })
  assert.equal(d.kind, 'deny')

  d = planningGateDecision({ tool: 'fangcun_plan_submit', binding: null, state: null })
  assert.equal(d.kind, 'deny')
  assert.equal(d.info.code, 'planning-session-required')

  d = planningGateDecision({ tool: 'fangcun_plan_submit', binding, state: null })
  assert.equal(d.kind, 'deny')
  assert.equal(d.info.code, 'planning-state-unavailable')

  d = planningGateDecision({ tool: 'fangcun_plan_submit', binding, state: noRoundState })
  assert.equal(d.kind, 'deny')
  assert.equal(d.info.code, 'planning-round-required')

  d = planningGateDecision({ tool: 'fangcun_plan_submit', binding, state: openState })
  assert.equal(d.kind, 'allow')
  assert.equal(d.info.roundId, 'r1')

  assert.equal(planningGateDecision({ tool: 'read_file', binding, state: null }).kind, 'allow')
  assert.equal(planningRoundOf(openState)?.id, 'r1')
  assert.equal(planningRoundOf(noRoundState), null)
})

test('④ 工具面：state 走 planning_session_get；submit 自动填回合号/基准并按 MCP snake_case 口提交', async () => {
  const calls = []
  const state = makeState(roundOf('r1', 3))
  const accepted = {
    ok: true, accepted: true, errors: [], nextAction: 'await_confirm', canConfirm: true, selectedQuestion: null,
    session: { project: 'demo', state: 'active', brief: { revision: 4, rows: [] }, round: null },
  }
  const deps = {
    async callTool(name, args) {
      calls.push({ name, args })
      if (name === 'planning_session_get') return wrap(state)
      if (name === 'planning_round_submit') return wrap(accepted)
      return wrap({ ok: true })
    },
    planningProjectOf: (sid) => (sid === 's-plan' ? 'demo' : ''),
  }
  const tools = Object.fromEntries(buildTools(deps).map((t) => [t.name, t]))
  const exec = { agent: { id: 's-plan' } }

  const stateOut = await tools.fangcun_plan_state.execute({}, exec)
  assert.equal(stateOut.ok, true)
  assert.equal(stateOut.connected, true)
  assert.match(stateOut.text, /当前回合：r1/)
  assert.match(stateOut.text, /baseRevision=3/)
  assert.equal(calls[0].name, 'planning_session_get')
  assert.deepEqual(calls[0].args, { project: 'demo' })

  const out = await tools.fangcun_plan_submit.execute({
    status: 'ok',
    ops: [{ id: 'f-1', kind: 'fact', text: '一条事实', evidence: ['file:README.md:1'] }],
    userQuestionCandidates: [],
    summary: '本轮补一条事实',
  }, exec)
  assert.equal(out.accepted, true)
  assert.equal(out.ok, true)
  assert.match(out.text, /方寸已接收本回合/)
  const submitCall = calls.find((c) => c.name === 'planning_round_submit')
  assert.ok(submitCall, '必须真提交到 MCP planning_round_submit')
  assert.equal(submitCall.args.round_id, 'r1', 'roundId 必须从方寸状态来，不靠模型猜')
  assert.equal(submitCall.args.base_revision, 3)
  assert.equal(submitCall.args.kind, 'plan')
  assert.equal(submitCall.args.status, 'ok')
  assert.equal(submitCall.args.ops.length, 1)
  assert.equal(submitCall.args.summary, '本轮补一条事实')
  assert.equal('roundId' in submitCall.args, false, '不能把 camelCase 原样送给方寸 MCP')
  assert.equal('baseRevision' in submitCall.args, false)

  const other = await tools.fangcun_plan_state.execute({}, { agent: { id: 's-other' } })
  assert.equal(other.ok, false)
  assert.match(other.text, /没有绑定规划项目/)
})

test('⑤ 工具面：没开放回合时不发提交；方寸拒绝时如实说 accepted=false', async () => {
  const calls = []
  let state = makeState(roundOf())
  let submitReply = { ok: false, accepted: false, errors: ['回合的基准版本已经过期'], nextAction: 'plan_round', session: null }
  const deps = {
    async callTool(name, args) {
      calls.push({ name, args })
      if (name === 'planning_session_get') return wrap(state)
      if (name === 'planning_round_submit') return wrap(submitReply)
      return wrap({ ok: true })
    },
    planningProjectOf: () => 'demo',
  }
  const tools = Object.fromEntries(buildTools(deps).map((t) => [t.name, t]))

  const rejected = await tools.fangcun_plan_submit.execute({ ops: [] }, { agent: { id: 's-plan' } })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.accepted, false)
  assert.match(rejected.text, /基准版本已经过期/)

  calls.length = 0
  state = makeState(null)
  const noRound = await tools.fangcun_plan_submit.execute({ ops: [] }, { agent: { id: 's-plan' } })
  assert.equal(noRound.ok, false)
  assert.equal(noRound.accepted, false)
  assert.match(noRound.text, /没有打开的规划回合/)
  assert.deepEqual(calls.map((c) => c.name), ['planning_session_get'], '无回合时不许发给 planning_round_submit')
})

test('⑥ 接线：假 ctx 里工具前闸真的 deny；turn-stopping 每回合只催一次', async () => {
  const dir = tempDir('dsh-fangcun-plan-gate-')
  try {
    const handlers = {}
    const root = { on(name, fn) { handlers[name] = fn; return () => { delete handlers[name] } } }
    let state = null
    const calls = []
    const callTool = async (name, args) => {
      calls.push({ name, args })
      if (name === 'planning_session_get') return wrap(state || { ok: false, error: '未连上' })
      return wrap({ ok: true })
    }
    const steered = []
    const session = { id: 's-plan-online' }
    const agent = { session, steer(message) { steered.push(message) } }
    const ctl = installSessionGate(root, { dataDir: dir, callTool, log: () => {} })
    assert.equal(typeof handlers['tools/pre-execute'], 'function')

    // 直接内部口：无论有没有绑定都拒
    const internal = await handlers['tools/pre-execute'](
      { name: 'mcp__fangcun__planning_round_open', agent },
      () => ({ kind: 'allow' }),
    )
    assert.equal(internal.kind, 'deny')
    assert.equal(internal.info.code, 'planning-control-internal')

    // 没绑定 → 拒
    const unbound = await handlers['tools/pre-execute'](
      { name: 'fangcun_plan_submit', agent },
      () => ({ kind: 'allow' }),
    )
    assert.equal(unbound.kind, 'deny')
    assert.equal(unbound.info.code, 'planning-session-required')

    bindPlanningSession(dir, { sessionId: session.id, project: 'demo' })
    state = makeState(null)
    const noRound = await handlers['tools/pre-execute'](
      { name: 'fangcun_plan_submit', agent },
      () => ({ kind: 'allow' }),
    )
    assert.equal(noRound.kind, 'deny')
    assert.equal(noRound.info.code, 'planning-round-required')

    state = makeState(roundOf('r-turn'))
    const allowed = await handlers['tools/pre-execute'](
      { name: 'fangcun_plan_submit', agent },
      () => ({ kind: 'allow' }),
    )
    assert.equal(allowed.kind, 'allow')

    // 回合没提交 → steer 一次；同一回合第二次不再催
    await handlers['agent/turn-stopping']({ agent, turn: 7 })
    assert.equal(steered.length, 1)
    assert.match(steered[0].content[0].text, /fangcun_plan_submit/)
    assert.match(steered[0].content[0].text, /r-turn/)
    await handlers['agent/turn-stopping']({ agent, turn: 8 })
    assert.equal(steered.length, 1, '同一回合只催一次，不能每轮重复')

    // 回合关闭后不再催
    state = makeState(null, 'await_confirm')
    await handlers['agent/turn-stopping']({ agent, turn: 9 })
    assert.equal(steered.length, 1)
    ctl.dispose()
  } finally {
    cleanup(dir)
  }
})

test('⑦ 回合启动消息：方寸状态带进 prompt，工具与提交规则说清；不再发旧 taskbook 链', () => {
  const state = makeState(roundOf('r-prompt', 5))
  const fresh = buildPlanningRoundPrompt(state, { focus: '先问清最小成品', continued: false })
  assert.match(fresh, /方寸规划回合/)
  assert.match(fresh, /方寸已经为你开了这一回合/)
  assert.match(fresh, /当前回合：r-prompt/)
  assert.match(fresh, /baseRevision=5/)
  assert.match(fresh, /fangcun_plan_state/)
  assert.match(fresh, /fangcun_plan_submit/)
  assert.match(fresh, /用户这轮关注：先问清最小成品/)
  assert.match(fresh, /不要为本回合自动创建 DSH 长期 goal/)
  assert.match(fresh, /也不要自动进入 \/plan 计划模式/)
  assert.match(fresh, /只回答一个 want 时给 id、answer 和 evidence/)
  assert.match(fresh, /quote:<用户原话片段>/, '证据口提示必须写方寸真能核的 quote: / card: / decision: 等')
  assert.match(fresh, /#sha256=<hex>/)
  assert.doesNotMatch(fresh, /planning_taskbook/)
  // 2026-12-19：旧双模式保留、只换旧产物 —— prompt 里写明定向 / 全项目范围与统一新产物
  const targetedState = makeState(roundOf('r-targeted', 5))
  targetedState.session.planningMode = 'targeted'
  targetedState.session.planningFocus = '只做规划页按钮'
  const targetedPrompt = buildPlanningRoundPrompt(targetedState, { focus: '只做规划页按钮', continued: false })
  assert.match(targetedPrompt, /定向规划/)
  assert.match(targetedPrompt, /只做规划页按钮/)
  assert.match(targetedPrompt, /施工任务卡/)
  assert.match(targetedPrompt, /不要写旧的规划备忘 \/ 阶段卡/)
  const fullState = makeState(roundOf('r-full', 5))
  fullState.session.planningMode = 'full'
  const fullPrompt = buildPlanningRoundPrompt(fullState, { focus: '', continued: false })
  assert.match(fullPrompt, /全项目规划/)
  assert.match(fullPrompt, /不要写旧的规划备忘 \/ 阶段卡/)

  const continued = buildPlanningRoundPrompt(state, { focus: '继续', continued: true })
  assert.match(continued, /这一棒回到一个已经打开的回合/)
  assert.match(continued, /用户这轮关注：继续/)
})

test('⑧ pack / gate / delivery：各自协议、状态文本与 MCP 字段转发', async () => {
  const packRound = { id: 'r-pack', kind: 'pack', baseRevision: 2, openedAt: '2026-12-19T00:00:00.000Z', status: 'open' }
  const packState = makeState(packRound, 'await_round')
  const packPrompt = buildPlanningRoundPrompt(packState, {
    focus: '刷新现状包', continued: true, dataDir: 'E:/CODE/CangKu/fangcun',
  })
  assert.match(packPrompt, /刷新现状包（pack）/)
  assert.match(packPrompt, /state-pack\.py" --project demo --data "E:\/CODE\/CangKu\/fangcun"/)
  assert.match(packPrompt, /只刷新现状包，不改账本/)
  assert.doesNotMatch(packPrompt, /只回答一个 want 时给 id、answer 和 evidence/, 'pack 回合不该给 ops 规则')

  const gateRound = { id: 'r-gate', kind: 'gate', baseRevision: 2, openedAt: '2026-12-19T00:00:00.000Z', status: 'open' }
  const gateState = makeState(gateRound, 'await_round')
  gateState.session.gates = [{
    id: 'g-1', node: 'row', rowId: 'f-1', question: '这条判断的依据文件在哪？', expected: 'file', status: 'open',
  }]
  const gatePrompt = buildPlanningRoundPrompt(gateState, {})
  assert.match(gatePrompt, /开放门禁题（1）/)
  assert.match(gatePrompt, /g-1/)
  assert.match(gatePrompt, /expected：file/)
  assert.match(gatePrompt, /这条判断的依据文件在哪/)
  assert.match(gatePrompt, /gateAnswers/)
  assert.match(gatePrompt, /只有用户明确要求时才用它们/)
  assert.match(gatePrompt, /不能改 ops/)

  const deliveryRound = { id: 'r-delivery', kind: 'delivery', baseRevision: 2, openedAt: '2026-12-19T00:00:00.000Z', status: 'open' }
  const deliveryState = makeState(deliveryRound, 'await_round')
  deliveryState.session.lastReceipt = {
    id: 'rcpt-1', at: '2026-12-19T00:00:00.000Z', source: 'test', summary: '已交付第一片',
    evidence: ['run:test'], receivedAt: '2026-12-19T00:00:00.000Z',
  }
  const deliveryText = buildPlanningRoundPrompt(deliveryState, {})
  assert.match(deliveryText, /待处理回执：rcpt-1 · 已交付第一片/)
  assert.match(deliveryText, /learnedCandidates/)
  assert.match(deliveryText, /reviewGaps/)
  assert.match(deliveryText, /不能改 ops \/ gateAnswers/)

  // 工具转发：gateAnswers → gate_answers；learnedCandidates / reviewGaps → 对应 snake_case
  const calls = []
  let state = gateState
  const deps = {
    async callTool(name, args) {
      calls.push({ name, args })
      if (name === 'planning_session_get') return wrap(state)
      if (name === 'planning_round_submit') {
        return wrap({ ok: true, accepted: true, errors: [], nextAction: 'await_confirm', session: { brief: { revision: 3, rows: [] } } })
      }
      return wrap({ ok: true })
    },
    planningProjectOf: () => 'demo',
  }
  const tools = Object.fromEntries(buildTools(deps).map((t) => [t.name, t]))
  const exec = { agent: { id: 's-plan' } }

  const gateOut = await tools.fangcun_plan_submit.execute({
    status: 'ok',
    gateAnswers: [{ demandId: 'g-1', answer: '在 README.md 第 3 行', evidence: ['file:README.md#L3'] }],
    summary: '门禁已答',
  }, exec)
  assert.equal(gateOut.accepted, true, gateOut.text)
  let submit = calls.find((c) => c.name === 'planning_round_submit')
  assert.equal(submit.args.kind, 'gate')
  assert.equal(submit.args.round_id, 'r-gate')
  assert.equal(submit.args.gate_answers.length, 1)
  assert.deepEqual(submit.args.gate_answers[0], {
    demandId: 'g-1', answer: '在 README.md 第 3 行', evidence: ['file:README.md#L3'],
  })
  assert.equal('gateAnswers' in submit.args, false, '不能把 camelCase 原样送给方寸 MCP')

  calls.length = 0
  state = deliveryState
  const deliveryOut = await tools.fangcun_plan_submit.execute({
    status: 'ok',
    learnedCandidates: [{ text: '现状包先摆再写简报', evidence: ['file:README.md#L1'] }],
    reviewGaps: ['漏了回执附件', '没检查证据时间'],
    summary: '回执已整理',
  }, exec)
  assert.equal(deliveryOut.accepted, true, deliveryOut.text)
  submit = calls.find((c) => c.name === 'planning_round_submit')
  assert.equal(submit.args.kind, 'delivery')
  assert.deepEqual(submit.args.learned_candidates, [{ text: '现状包先摆再写简报', evidence: ['file:README.md#L1'] }])
  assert.deepEqual(submit.args.review_gaps, ['漏了回执附件', '没检查证据时间'])
  assert.equal('learnedCandidates' in submit.args, false)
})

test('⑨ 用户动作口：模型不能直接调；helper 转发 answer / edit / confirm / resume 并给下一步提示', async () => {
  for (const name of Object.values(PLANNING_USER_MCP)) {
    const decision = planningGateDecision({
      tool: 'mcp__fangcun__' + name,
      binding: { sessionId: 's-plan', project: 'demo' },
      state: makeState(roundOf()),
    })
    assert.equal(decision.kind, 'deny', name + ' 必须被模型前闸拒绝')
    assert.equal(decision.info.code, 'planning-control-internal')
  }
  const exportDenied = planningGateDecision({
    tool: 'mcp__fangcun__planning_export',
    binding: { sessionId: 's-plan', project: 'demo' },
    state: makeState(roundOf()),
  })
  assert.equal(exportDenied.kind, 'deny', 'planning_export 也必须被模型前闸拒绝')
  assert.equal(exportDenied.info.code, 'planning-control-internal')

  const calls = []
  const callTool = async (name, args) => {
    calls.push({ name, args })
    return wrap({ ok: true, errors: [], nextAction: 'await_confirm', session: { brief: { revision: 4, rows: [] } } })
  }
  const answered = await callPlanningUserAction(callTool, 'answer', 'demo', { row_id: 'w-1', answer: '先做界面' })
  assert.equal(answered.ok, true)
  assert.deepEqual(calls[0], {
    name: 'planning_user_answer',
    args: { project: 'demo', row_id: 'w-1', answer: '先做界面' },
  })
  const text = planningUserActionText(answered, 'answer')
  assert.match(text, /方寸已接受用户动作：回答待答想要/)
  assert.match(text, /下一动作：await_confirm/)
  assert.match(text, /方寸规划控制台/)
  assert.match(text, /不要.*敲命令|不要让用户敲命令/)

  const unknownAction = await callPlanningUserAction(callTool, 'nope', 'demo')
  assert.equal(unknownAction.ok, false)
  const badProject = await callPlanningUserAction(callTool, 'answer', '', {})
  assert.equal(badProject.ok, false)
  const denied = await callPlanningUserAction(async () => wrap({ ok: false, errors: ['没有会话'] }), 'confirm', 'demo')
  assert.equal(denied.ok, false)
  assert.match(planningUserActionText(denied, 'confirm'), /方寸用户动作被拒或不可用：没有会话/)

  const edit = await callPlanningUserAction(async (name, args) => {
    calls.push({ name, args })
    return wrap({ ok: true, errors: [], nextAction: 'plan_round', session: { brief: { revision: 2, rows: [] } } })
  }, 'edit', 'demo', { op: { id: 'f-1', text: '改' } })
  assert.equal(edit.ok, true)
  assert.equal(calls[calls.length - 1].name, 'planning_user_edit')
  assert.deepEqual(calls[calls.length - 1].args, { project: 'demo', op: { id: 'f-1', text: '改' } })

  const askText = planningSubmitText({
    ok: true, accepted: true, nextAction: 'ask_user',
    selectedQuestion: { rowId: 'w-1', question: '先做哪个？' },
    session: { brief: { revision: 2 } },
  })
  assert.match(askText, /方寸规划控制台/)
  assert.match(askText, /提交回答/)
  assert.match(askText, /不要替用户回答/)
  const confirmText = planningSubmitText({
    ok: true, accepted: true, nextAction: 'await_confirm', session: { brief: { revision: 2 } },
  })
  assert.match(confirmText, /方寸规划控制台/)
  assert.match(confirmText, /确认/)
  assert.match(confirmText, /不要替用户确认/)

  const exportCalls = []
  const exportResult = await callPlanningExport(async (name, args) => {
    exportCalls.push({ name, args })
    return wrap({ ok: true, errors: [], taskIds: ['t-1', 't-2'], rowIds: ['s-1', 's-2'], existed: false })
  }, 'demo')
  assert.equal(exportResult.ok, true)
  assert.deepEqual(exportCalls[0], { name: 'planning_export', args: { project: 'demo' } })
  assert.match(planningExportText(exportResult), /方寸已导出施工任务卡：t-1, t-2/)
  const exportDeniedText = planningExportText({ ok: false, errors: ['还没确认'] })
  assert.equal(exportDeniedText, '方寸导出失败：还没确认')
  const actionExportText = planningUserActionText({
    ok: true, errors: [], nextAction: 'export', session: { brief: { revision: 2, rows: [] } },
  }, 'confirm')
  assert.match(actionExportText, /方寸规划控制台/)
  assert.match(actionExportText, /导出施工卡/)
})
