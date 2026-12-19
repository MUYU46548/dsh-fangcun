/**
 * 方寸规划回合控制器 · DSH 侧（2026-12-18 · 第二刀 A-2）
 *
 * 这一层只有四件事：
 *   ① 规划会话绑定：DSH 会话 id ↔ 方寸项目 id。新开的规划会话、续开的规划会话、
 *      以及用 `/fangcun-plan` 绑到当前会话的规划会话，都写在 `.dsh-chat/planning-sessions.json`。
 *      旧记录还从 `.dsh-chat/sessions.jsonl` 里 kind=plan 的行兜底读，老规划会话不会因为升级丢绑定。
 *   ② 回合控制器：开回合、读状态、收回合，全部调方寸的 MCP 口；插件不自己算下一步。
 *   ③ 工具前闸的纯判定：模型只能经 `fangcun_plan_submit` 提交打开中的回合；
 *      直接调 planning_round_* 内部控制口一律拒绝。
 *   ④ 给模型看的状态/回执文本。
 *
 * 不在这里做：
 *   · 不调模型、不写方寸 task-data、不自己批准/推进规划会话。
 *   · 不重载/重启 DSH，不改 DSH 安装目录。
 *   · 不在回合外开新回合：open 一律由方寸的 planning_round_open 决定。
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { sessionIdOf } from './scopes.js'
import { shortToolName } from './gate.js'
import { toolResultToJson } from './mcp-pipe.js'

export const PLANNING_BINDINGS_FILE = path.join('.dsh-chat', 'planning-sessions.json')
export const PLANNING_MCP = Object.freeze({
  state: 'planning_session_get',
  open: 'planning_round_open',
  submit: 'planning_round_submit',
  export: 'planning_export',
})
/** 用户动作口：只在用户明确动作时由方寸 UI / 插件调用；模型不能直接调。 */
export const PLANNING_USER_MCP = Object.freeze({
  answer: 'planning_user_answer',
  edit: 'planning_user_edit',
  confirm: 'planning_user_confirm',
  resume: 'planning_user_resume',
})
export const PLANNING_TOOLS = Object.freeze({
  state: 'fangcun_plan_state',
  submit: 'fangcun_plan_submit',
})
/** 模型能调、会改变规划会话的工具（只有这个口）。 */
export const PLANNING_WRITE_TOOLS = new Set([PLANNING_TOOLS.submit])
/** 方寸内部控制口：模型必须走插件包装口，不能直接开/收/读 MCP 口。 */
export const PLANNING_INTERNAL_TOOLS = new Set([
  PLANNING_MCP.state, PLANNING_MCP.open, PLANNING_MCP.submit, PLANNING_MCP.export,
  ...Object.values(PLANNING_USER_MCP),
])

const MAX_BINDINGS = 240

export function planningBindingsPath(dataDir) {
  const dir = String(dataDir || '').trim()
  return dir ? path.join(dir, PLANNING_BINDINGS_FILE) : ''
}

function parseJsonFile(file, fallback) {
  try {
    if (!file || !fs.existsSync(file)) return fallback
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function readFileRows(dataDir) {
  const file = planningBindingsPath(dataDir)
  const rows = parseJsonFile(file, [])
  if (!Array.isArray(rows)) return []
  return rows.filter((r) => r && typeof r === 'object' && r.sessionId && r.project)
}

function readSessionMapRows(dataDir) {
  const dir = String(dataDir || '').trim()
  if (!dir) return []
  const file = path.join(dir, '.dsh-chat', 'sessions.jsonl')
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return [] }
  const rows = []
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    try {
      const row = JSON.parse(t)
      if (row && row.sessionId && row.project && String(row.kind || '') === 'plan') {
        rows.push(row)
      }
    } catch { /* 坏行跳过，不拖死绑定 */ }
  }
  return rows
}

/**
 * 当前所有规划绑定。文件里的新绑定优先，旧 sessions.jsonl 里的 kind=plan 兜底。
 * 同一 sessionId 只保留一条。
 */
export function readPlanningBindings(dataDir) {
  const merged = new Map()
  for (const row of readSessionMapRows(dataDir)) {
    const sid = String(row.sessionId || '').trim()
    if (sid) merged.set(sid, {
      sessionId: sid,
      project: String(row.project || '').trim(),
      title: String(row.title || ''),
      cwd: String(row.cwd || ''),
      kind: 'plan',
      at: String(row.at || ''),
      source: 'session-map',
    })
  }
  for (const row of readFileRows(dataDir)) {
    const sid = String(row.sessionId || '').trim()
    if (sid && row.project) merged.set(sid, { ...row, sessionId: sid, project: String(row.project).trim() })
  }
  return [...merged.values()].sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
}

export function planningBindingOf(dataDir, sessionId) {
  const sid = String(sessionId || '').trim()
  if (!sid) return null
  return readPlanningBindings(dataDir).find((row) => row.sessionId === sid) || null
}

/** 新开/续开/当前会话开始规划时写一行绑定；同一会话重绑会覆盖为新项目和最新时间。 */
export function bindPlanningSession(dataDir, binding = {}) {
  const sid = String(binding.sessionId || '').trim()
  const project = String(binding.project || '').trim()
  if (!sid || !project) return false
  const file = planningBindingsPath(dataDir)
  if (!file) return false
  const rows = readFileRows(dataDir).filter((row) => String(row.sessionId || '').trim() !== sid)
  rows.push({
    sessionId: sid,
    project,
    title: String(binding.title || ''),
    cwd: String(binding.cwd || ''),
    kind: 'plan',
    at: String(binding.at || new Date().toISOString()),
    source: 'planning-control',
  })
  rows.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
  const kept = rows.slice(Math.max(0, rows.length - MAX_BINDINGS))
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(kept, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

export function sessionIdOfAgent(agent) {
  if (!agent) return ''
  return sessionIdOf(agent.session) || sessionIdOf(agent)
    || String(agent.sessionId || agent.session_id || '').trim()
}

export function parsePlanningResult(result) {
  const data = toolResultToJson(result)
  return data && typeof data === 'object' ? data : { ok: false, error: '方寸返回了读不懂的规划回执' }
}

/** 只读某一项目的规划控制面状态。调用方负责处理网络异常。 */
export async function fetchPlanningState(callTool, project) {
  const pid = String(project || '').trim()
  if (!pid) return { ok: false, error: 'project 必填' }
  const raw = await callTool(PLANNING_MCP.state, { project: pid })
  return parsePlanningResult(raw)
}

export async function openPlanningRound(callTool, project, opts = {}) {
  const pid = String(project || '').trim()
  if (!pid) return { ok: false, opened: false, error: 'project 必填' }
  const args = { project: pid }
  if (opts && opts.focus) args.focus = String(opts.focus)
  if (opts && (opts.mode === 'targeted' || opts.mode === 'full')) args.mode = opts.mode
  if (opts && opts.roundId) args.round_id = String(opts.roundId)
  const raw = await callTool(PLANNING_MCP.open, args)
  return parsePlanningResult(raw)
}

export async function submitPlanningRound(callTool, project, submission) {
  const pid = String(project || '').trim()
  if (!pid) return { ok: false, accepted: false, errors: ['project 必填'] }
  // JavaScript 层用 camelCase，MCP 口收 snake_case（方寸 tools.ts 的 inputSchema）—— 在边上换一次，别两套混着传。
  const args = {
    project: pid,
    round_id: submission.roundId ?? submission.round_id,
    kind: submission.kind,
    base_revision: submission.baseRevision ?? submission.base_revision,
    status: submission.status,
    ops: Array.isArray(submission.ops) ? submission.ops : [],
  }
  const candidates = submission.userQuestionCandidates ?? submission.user_question_candidates
  if (Array.isArray(candidates) && candidates.length) args.user_question_candidates = candidates
  const gateAnswers = submission.gateAnswers ?? submission.gate_answers
  if (Array.isArray(gateAnswers) && gateAnswers.length) {
    args.gate_answers = gateAnswers.map((item) => ({
      demandId: String(item && (item.demandId ?? item.demand_id ?? item.id) || ''),
      answer: String(item && item.answer || ''),
      evidence: Array.isArray(item && item.evidence) ? item.evidence.map(String) : [],
    }))
  }
  const learnedCandidates = submission.learnedCandidates ?? submission.learned_candidates
  if (Array.isArray(learnedCandidates) && learnedCandidates.length) {
    args.learned_candidates = learnedCandidates.map((item) => ({
      text: String(item && item.text || ''),
      ...(item && Array.isArray(item.evidence) ? { evidence: item.evidence.map(String) } : {}),
    }))
  }
  const reviewGaps = submission.reviewGaps ?? submission.review_gaps
  if (Array.isArray(reviewGaps) && reviewGaps.length) {
    args.review_gaps = reviewGaps.map(String)
  }
  if (submission.summary) args.summary = String(submission.summary)
  if (submission.at) args.at = String(submission.at)
  const raw = await callTool(PLANNING_MCP.submit, args)
  return parsePlanningResult(raw)
}

/** 调方寸导出器：把已确认会话的 slice 行转成施工任务卡（幂等）。 */
export async function callPlanningExport(callTool, project) {
  const pid = String(project || '').trim()
  if (!pid) return { ok: false, error: 'project 必填（方寸项目 id）' }
  const raw = await callTool(PLANNING_MCP.export, { project: pid })
  return parsePlanningResult(raw)
}

export function planningExportText(result) {
  if (!result || result.ok !== true) {
    const errors = Array.isArray(result && result.errors) ? result.errors : []
    return '方寸导出失败：' + (errors.join('；') || (result && result.error) || '未知错误')
  }
  const ids = Array.isArray(result.taskIds) ? result.taskIds.map(String) : []
  const lines = ['方寸已导出施工任务卡：' + (ids.length ? ids.join(', ') : '（没有返回卡号）')]
  if (result.existed === true) lines.push('这次是幂等返回：沿用上次导出的卡，没有重复建卡。')
  if (Array.isArray(result.rowIds) && result.rowIds.length) lines.push('对应规划行：' + result.rowIds.join(', '))
  return lines.join('\n')
}

export function planningRoundOf(state) {
  return (state && (state.session?.round || state.round)) || null
}

/** planning_round_open 的回执补成 planning_session_get 同形状，builder/文本可以共用。 */
export function planningStateOfOpenResult(result) {
  if (!result || !result.session) return result
  return {
    ...result,
    ok: result.ok !== false,
    exists: true,
    project: result.project || result.session.project || '',
    nextAction: result.nextAction || '',
    round: result.round || result.session.round || null,
    briefRevision: result.session.brief?.revision,
    selectedQuestion: result.selectedQuestion || null,
    session: result.session,
  }
}

export function planningNextActionLabel(action) {
  const map = {
    refresh_pack: '先刷新现状包',
    plan_round: '可以开下一轮规划',
    await_round: '回合已打开，等模型提交',
    ask_user: '等用户回答一个阻塞问题',
    await_confirm: '等用户确认',
    export: '导出已确认的内容',
    delivery: '交付任务卡',
    blocked: '被阻断',
  }
  return map[String(action || '')] || String(action || '（空）')
}

/** 模型看的状态文本：有当前回合、账本行、现状包摘要和下一动作。 */
export function planningStateText(state) {
  if (!state || state.ok !== true) {
    return '方寸规划控制面读不到：' + String((state && state.error) || '未知错误')
  }
  if (!state.exists) {
    return `方寸项目 ${state.project || ''} 还没有规划会话。`
  }
  const session = state.session || {}
  const round = planningRoundOf(state)
  const lines = [
    `方寸规划 · ${state.project || session.project || ''}`,
    `会话状态：${session.state || '?'} · brief 修订 ${state.briefRevision ?? session.brief?.revision ?? '?'}`
      + ` · nextAction：${state.nextAction || '?'}（${planningNextActionLabel(state.nextAction)}）`,
    `规划模式：${session.planningMode === 'targeted'
      ? '定向规划' + (session.planningFocus ? '（' + session.planningFocus + '）' : '')
      : '全项目规划'}`,
  ]
  if (state.selectedQuestion) {
    const q = state.selectedQuestion
    lines.push(`待用户问题：${q.rowId || '?'} · ${q.question || ''}`)
  }
  if (round) {
    lines.push(`当前回合：${round.id} · kind=${round.kind} · baseRevision=${round.baseRevision}`)
    if (round.focus) lines.push(`本回合关注：${round.focus}`)
  } else {
    lines.push('当前没有打开的回合。')
  }
  const pack = session.pack
  if (pack) lines.push(`现状包：${pack.path || ''} · ${pack.digest || ''}`)
  if (session.blockedReason) lines.push(`阻断原因：${session.blockedReason}`)
  const openGates = Array.isArray(session.gates)
    ? session.gates.filter((gate) => gate && gate.status === 'open')
    : []
  if (openGates.length) {
    lines.push('', `开放门禁题（${openGates.length}）：`)
    for (const gate of openGates.slice(0, 40)) {
      lines.push(`- [${gate.id || '?'}] ${gate.node || '?'}${gate.rowId ? ' · 行 ' + gate.rowId : ''} · ${gate.question || ''}`)
      if (gate.expected) lines.push(`    expected：${gate.expected}`)
    }
    if (openGates.length > 40) lines.push(`（还有 ${openGates.length - 40} 道门禁题未列出）`)
  }
  const receipt = session.lastReceipt
  if (receipt && !String(receipt.processedAt || '').trim()) {
    lines.push('', `待处理回执：${receipt.id || '?'} · ${receipt.summary || ''}`)
    if (Array.isArray(receipt.evidence) && receipt.evidence.length) {
      lines.push(`  evidence：${receipt.evidence.join(' ; ')}`)
    }
  }

  const rows = session.brief?.rows || []
  lines.push('', `账本行（${rows.length}）：`)
  if (!rows.length) lines.push('- （空）')
  const show = rows.slice(0, 80)
  for (const row of show) {
    lines.push(`- [${row.id || '?'}] ${row.kind || '?'} · ${row.text || ''}`)
    if (row.question) lines.push(`    question：${row.question}`)
    if (row.answer) lines.push(`    answer：${row.answer}`)
    if (Array.isArray(row.evidence) && row.evidence.length) lines.push(`    evidence：${row.evidence.join(' ; ')}`)
    if (Array.isArray(row.dependsOn) && row.dependsOn.length) lines.push(`    dependsOn：${row.dependsOn.join(' , ')}`)
  }
  if (rows.length > show.length) lines.push(`（还有 ${rows.length - show.length} 行未列出）`)
  lines.push('', '提交本回合只能用 `fangcun_plan_submit`；没提交的回合不算数，方寸不会推进。')
  return lines.join('\n')
}

/**
 * 给 `/fangcun-plan` 会话的启动消息。控制面状态由方寸回执原样带出，插件只写
 * “工人怎么用工具”的协议，不替方寸算下一步、不另造控制规则。
 */
export function statePackRefreshCommand(project, dataDir = '') {
  const pid = String(project || '').trim()
  const dir = String(dataDir || '').trim().replace(/\\/g, '/').replace(/"/g, '')
  return dir
    ? `python "${dir}/scripts/state-pack.py" --project ${pid} --data "${dir}"`
    : `python scripts/state-pack.py --project ${pid}`
}

export function buildPlanningRoundPrompt(state, opts = {}) {
  const focus = String(opts.focus || '').trim()
  const continued = opts.continued === true
  const pid = String((state && state.project) || '').trim()
  const round = planningRoundOf(state)
  const kind = String(round && round.kind || 'plan')
  const dataDir = String(opts.dataDir || '').trim()
  const lines = [
    '【方寸规划回合 · DSH 是认知工人】',
    '',
    continued
      ? '这一棒回到一个已经打开的回合：继续它，不要另起回合。'
      : '方寸已经为你开了这一回合；按下面的回合包工作。',
    '',
    planningStateText(state),
    'DSH 内置边界：方寸控制面已经给了一回合的目标、门禁和提交口，不要为本回合自动创建 DSH 长期 goal（create_goal），也不要自动进入 /plan 计划模式（exit_plan_mode）；只有用户明确要求时才用它们，本回合的完成以方寸 fangcun_plan_submit 的回执为准。',
    '',
    focus ? '用户这轮关注：' + focus : '用户这轮没有额外关注点。',
    '',
  ]
  const planMode = String((state && state.session && state.session.planningMode) || 'full')
  const planScopeFocus = String((state && state.session && state.session.planningFocus) || focus || '').trim()
  if (planMode === 'targeted') {
    lines.push(
      '## 规划范围（双模式 · 定向规划）',
      '本次是定向规划：只规划用户指定的范围「' + (planScopeFocus || '（范围待补）') + '」；范围外的问题不要铺开，遇到必须先定的范围外事项，只作为依赖/风险记录。',
      '两种模式的最终产物都是方寸控制面通过导出器生成的施工任务卡；不要写旧的规划备忘 / 阶段卡 / task-data/规划 文档。',
      '',
    )
  } else {
    lines.push(
      '## 规划范围（双模式 · 全项目规划）',
      '本次是全项目规划：覆盖项目的全部未结范围，按收敛/切片给出可确认的结果。',
      '两种模式的最终产物都是方寸控制面通过导出器生成的施工任务卡；不要写旧的规划备忘 / 阶段卡 / task-data/规划 文档。',
      '',
    )
  }
  if (kind === 'pack') {
    lines.push(
      '## 本回合：刷新现状包（pack）',
      '这一回合只刷新现状包，不改账本：不要传 ops / gateAnswers / learnedCandidates。',
      `请在方寸数据根运行：\`${statePackRefreshCommand(pid, dataDir)}\`，刷新 task-data/现状包/${pid}.md。`,
      '确认文件已更新后调用 `fangcun_plan_submit`（status=ok，summary 写清刷新了什么）；方寸会读盘校验新 digest，包没变不算进展。',
      '',
      '现在开始：先 `fangcun_plan_state` 确认当前回合，再刷新现状包并提交本回合。',
    )
  } else if (kind === 'gate') {
    lines.push(
      '## 本回合：门禁题（gate）',
      '只回答 `fangcun_plan_state` 列出的开放门禁题：用 `fangcun_plan_submit` 传 `gateAnswers`（每项 demandId / answer / evidence），不能改 ops。',
      'evidence 必须是方寸能核到的证据口（如 file:…、card:…、decision:…、user:…）；核不到整回合拒收。',
      '提交后看方寸回执；被拒就看错误修正，不要绕过。',
      '',
      '现在开始：先 `fangcun_plan_state` 看清开放门禁题，再提交 `fangcun_plan_submit`。',
    )
  } else if (kind === 'delivery') {
    lines.push(
      '## 本回合：执行回执（delivery）',
      '只提交 `learnedCandidates`（text + evidence）和 `reviewGaps`（字符串数组）；不能改 ops / gateAnswers。',
      'learned 的证据要能核到；根据待处理回执与判据整理，提交后看方寸回执。',
      '',
      '现在开始：先 `fangcun_plan_state` 看回执摘要，再提交 `fangcun_plan_submit`。',
    )
  } else {
    lines.push(
      '## 你的活',
      '1. 先读项目实际情况：用 `fangcun_context` 看章程、决策、在办卡；读现状包、需求和相关文件。没有证据的事实、没有用户原话的意图，不要写成已定。',
      '2. 只通过 `fangcun_plan_submit` 改正式账本；不能直接改方寸数据，也不能自己开/收/确认回合。',
      '3. ops 每行至少给 id；新增行要给 kind 和 text，只回答一个 want 时给 id、answer 和 evidence。kind 用 goal/scope/slice/risk/dependency/decision/open/fact/want。可带 question、answer、evidence、dependsOn。',
      '4. evidence 只填方寸能核到的键：file:<相对路径>#L<行>（可加 #sha256=<hex>）、card:<卡id>、decision:<决策id>（必须状态有效）、quote:<用户原话片段>、commit:<sha>、run:<回执id>、criteria:<file/str/num 判据>。方寸逐条核，核不到的 key 会让行标红并阻断确认；改旧行解读必须带上一版没有的新证据。拿不出新证据时不要改口。',
      '5. 需要用户回答“想要什么”时，新增或更新一条 want 行，并把问题放进 userQuestionCandidates；一回合最多一个。用户问题由方寸从账本里选，别在聊天里直接当作已经问过。用户已经在对话里回答时，把原话写进 answer，evidence 用用户消息或轮次，别替用户编。',
      '6. 提交时带 status=ok 和 summary。提交被方寸拒收时，看返回的错误和下一动作，不要绕过。没有 `fangcun_plan_submit` 的提交，方寸不认这一回合。',
      '7. 收尾：提交后若方寸的下一动作不是等待这个回合（比如 plan_round、等用户回答、等用户确认、需刷新现状包或已阻塞），就把方寸给的状态如实告诉用户并停下；不要自己开下一轮，也不要自己改道。',
      '',
      '现在开始：先复读当前回合（`fangcun_plan_state`），然后把本轮账本事务交给方寸。',
    )
  }
  return lines.join('\n')
}

function submissionFromArgs(state, args = {}) {
  const round = planningRoundOf(state)
  if (!round) return { ok: false, error: '当前没有打开的规划回合' }
  const status = String(args.status || 'ok')
  if (!['ok', 'needs_user', 'blocked', 'failed'].includes(status)) {
    return { ok: false, error: 'status 只能是 ok / needs_user / blocked / failed' }
  }
  const ops = Array.isArray(args.ops) ? args.ops : []
  const candidates = Array.isArray(args.userQuestionCandidates)
    ? args.userQuestionCandidates
    : (Array.isArray(args.user_question_candidates) ? args.user_question_candidates : [])
  const gateAnswers = Array.isArray(args.gateAnswers)
    ? args.gateAnswers
    : (Array.isArray(args.gate_answers) ? args.gate_answers : [])
  const learnedCandidates = Array.isArray(args.learnedCandidates)
    ? args.learnedCandidates
    : (Array.isArray(args.learned_candidates) ? args.learned_candidates : [])
  const reviewGaps = Array.isArray(args.reviewGaps)
    ? args.reviewGaps
    : (Array.isArray(args.review_gaps) ? args.review_gaps : [])
  const submission = {
    roundId: String(round.id || ''),
    kind: String(round.kind || 'plan'),
    baseRevision: Number(round.baseRevision),
    status,
    ops,
    ...(candidates.length ? { userQuestionCandidates: candidates } : {}),
    ...(gateAnswers.length ? { gateAnswers } : {}),
    ...(learnedCandidates.length ? { learnedCandidates } : {}),
    ...(reviewGaps.length ? { reviewGaps: reviewGaps.map(String) } : {}),
    ...(args.summary ? { summary: String(args.summary) } : {}),
  }
  if (!submission.roundId || !Number.isFinite(submission.baseRevision)) {
    return { ok: false, error: '状态里没有可提交的回合（缺 roundId/baseRevision）' }
  }
  return { ok: true, submission }
}

/** 用当前状态和工具参数拼出 MCP 提交包；测试与插件包装口共用。 */
export function planningSubmissionOf(state, args = {}) {
  return submissionFromArgs(state, args)
}

export function planningSubmitText(result) {
  if (!result || result.ok === false && result.accepted !== true) {
    const errors = Array.isArray(result?.errors) ? result.errors : []
    return '方寸规划控制面拒绝或不可用：' + (errors.join('；') || result?.error || '未知错误')
  }
  if (result.accepted !== true) {
    const errors = Array.isArray(result?.errors) ? result.errors : []
    return '方寸规划控制面没有接收本回合：' + (errors.join('；') || '未知原因')
  }
  const session = result.session || {}
  const lines = ['方寸已接收本回合。']
  if (result.nextAction) {
    lines.push(`下一动作：${result.nextAction}（${planningNextActionLabel(result.nextAction)}）`)
  }
  if (session.brief && session.brief.revision != null) {
    lines.push(`brief 修订：${session.brief.revision}`)
  }
  if (result.selectedQuestion) {
    lines.push(`用户问题：${result.selectedQuestion.rowId || '?'} · ${result.selectedQuestion.question || ''}`)
  }
  if (result.nextAction === 'ask_user') {
    lines.push('下一步等用户回答：把上面的用户问题原样转给用户；请用户在方寸规划控制台点“提交回答”回答（不要让用户敲命令）。不要替用户回答。')
  }
  if (result.nextAction === 'await_confirm') {
    lines.push('下一步等用户确认：请用户在方寸规划控制台点“确认”；不要替用户确认，也不要让用户敲命令。')
  }
  if (Array.isArray(result.errors) && result.errors.length) {
    lines.push('拒绝原因：' + result.errors.join('；'))
  }
  return lines.join('\n')
}

/** 调方寸用户动作口（answer / edit / confirm / resume）；插件/命令只在用户明确动作时用。 */
export async function callPlanningUserAction(callTool, action, project, extra = {}) {
  const pid = String(project || '').trim()
  if (!pid) return { ok: false, error: 'project 必填（方寸项目 id）' }
  const name = PLANNING_USER_MCP[action]
  if (!name) return { ok: false, error: '未知的用户动作：' + String(action) }
  const raw = await callTool(name, { project: pid, ...(extra && typeof extra === 'object' ? extra : {}) })
  return parsePlanningResult(raw)
}

export function planningUserActionText(result, action) {
  if (!result || result.ok !== true) {
    const errors = Array.isArray(result && result.errors) ? result.errors : []
    return '方寸用户动作被拒或不可用：'
      + (errors.join('；') || (result && result.error) || '未知错误')
  }
  const labels = { answer: '回答待答想要', edit: '改账本行', confirm: '确认规划', resume: '恢复规划会话' }
  const lines = ['方寸已接受用户动作：' + (labels[action] || String(action || '')).toString() + '。']
  // 去掉上面拼接可能带来的多余分隔；保持文本简短。
  lines[0] = '方寸已接受用户动作：' + (labels[action] || String(action || '')) + '。'
  if (result.nextAction) lines.push(`下一动作：${result.nextAction}（${planningNextActionLabel(result.nextAction)}）`)
  if (result.session && result.session.brief && result.session.brief.revision != null) {
    lines.push(`brief 修订：${result.session.brief.revision}`)
  }
  if (result.nextAction === 'await_confirm') {
    lines.push('下一步等用户确认：请用户在方寸规划控制台点“确认”（不要让用户敲命令）。')
  } else if (result.nextAction === 'ask_user' && result.selectedQuestion) {
    lines.push(`下一个用户问题：${result.selectedQuestion.rowId || '?'} · ${result.selectedQuestion.question || ''}`)
    lines.push('用户回答：请用户在方寸规划控制台点“提交回答”（不要让用户敲命令）。')
  } else if (result.nextAction === 'blocked') {
    lines.push('会话被阻断：请用户在方寸规划控制台点“恢复会话”。')
  } else if (result.nextAction === 'export') {
    lines.push('已确认：下一步请在方寸规划控制台点“导出施工卡”（不要让用户敲命令）。')
  }
  return lines.join('\n')
}

/**
 * 工具前闸的纯判定。`state` 是异步取回来的当前项目状态；这里只看形状。
 * 不负责取状态，也不负责放行工具调用（sessionGate 接）。
 */
export function planningGateDecision({ tool, binding, state } = {}) {
  const short = shortToolName(tool)
  if (PLANNING_INTERNAL_TOOLS.has(short)) {
    return {
      kind: 'deny',
      info: { code: 'planning-control-internal', tool: short },
      reason: '方寸规划现场闸：`' + short + '` 是方寸内部控制口，模型不能直接调用。'
        + '只能在规划会话里用 `fangcun_plan_state` 读状态、用 `fangcun_plan_submit` 提交当前回合。',
    }
  }
  if (!PLANNING_WRITE_TOOLS.has(short)) return { kind: 'allow' }
  if (!binding || !binding.project) {
    return {
      kind: 'deny',
      info: { code: 'planning-session-required', tool: short },
      reason: '方寸规划现场闸：当前会话没有绑定规划项目，不能调用 `' + short + '`。'
        + '用 `/fangcun-plan <项目 id>` 把一个规划会话绑到方寸项目后再做规划。',
    }
  }
  if (!state || state.ok !== true) {
    return {
      kind: 'deny',
      info: { code: 'planning-state-unavailable', tool: short, project: binding.project },
      reason: '方寸规划现场闸：读不到方寸的规划会话状态，无法确认有没有打开中的回合。'
        + '方寸没连上或状态文件读不出时不允许提交。',
    }
  }
  if (!planningRoundOf(state)) {
    const next = state.nextAction || '（未知）'
    const why = next === 'await_confirm'
      ? '已经到“确认”这一步，等用户确认，不再开模型回合。'
      : next === 'ask_user'
        ? '有用户问题要先回答。'
        : next === 'refresh_pack'
          ? '现状包需要刷新。'
          : next === 'blocked'
            ? '规划会话被阻断。'
            : '当前没有打开中的回合。'
    return {
      kind: 'deny',
      info: { code: 'planning-round-required', tool: short, project: binding.project, nextAction: next },
      reason: '方寸规划现场闸：现在没有打开中的规划回合（nextAction=' + String(next) + '，' + why + '）。'
        + '不能提交回合；先让方寸开下一轮。',
    }
  }
  return { kind: 'allow', info: { project: binding.project, roundId: planningRoundOf(state).id } }
}

export function planningTurnStopText(binding, state) {
  const round = planningRoundOf(state)
  const project = binding?.project || state?.project || ''
  const kind = String(round && round.kind || 'plan')
  const what = kind === 'pack' ? '刷新现状包并提交本回合'
    : kind === 'gate' ? '提交本回合的 gateAnswers'
      : kind === 'delivery' ? '提交本回合的 learnedCandidates / reviewGaps'
        : '提交本回合的 ops'
  return '方寸规划现场闸：本规划回合还没提交（项目“' + project + '”'
    + (round ? '，回合 ' + round.id : '') + '）。'
    + '收尾前用 `fangcun_plan_state` 看一下当前回合，再用 `fangcun_plan_submit` ' + what + '；'
    + '没提交的回合在方寸里不算数、不会推进。'
}
