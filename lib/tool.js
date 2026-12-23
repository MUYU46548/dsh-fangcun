/**
 * 给模型调的方寸工具（REV-014 ②）。
 *
 * 为什么要有它：0.3.0 及之前这个插件只有 4 条 HTTP 路由（给浏览器/挂件看）。
 * 那是**挂件**，不是智能层 —— 模型没有任何一个工具能"调方寸做事"，
 * 全靠提示词里那段写死的 RULES_TEXT 求模型自觉。这一段补的就是那个缺口。
 *
 * 四条纪律（与 usage / proof / cards 同源，越界即错）：
 *  ① **零依赖**：不 import `@deepseek-ai/dsh-tools`，也不 import 方寸代码。
 *     `defineTool` 只是给对象做类型标注 + 校验，返回的就是原对象；
 *     所以我们直接交裸对象给 `ctx.tools.register`，形状按 contracts.ts 对齐。
 *  ② **不碰网络、不起进程**：所有方寸操作只走既有的命名管道 MCP（lib/mcp-pipe.js）。
 *  ③ **不内置模型、不存密钥**：工具只转发，判断留给模型自己。
 *  ④ **写操作不自动吞**：`update_task` / `move_status` 只按模型给的参数调用，
 *     不在插件里"顺手补一步"。插件不是决策者。
 *
 * ⚠ 命名：宿主里方寸 MCP 工具叫 `mcp__fangcun__<tool>`；我们注册的这两个叫
 *   `fangcun_*`。不重名是刻意的 —— 方寸 MCP 客户端断开时（卡
 *   `dsh-里的-fangcun-mcp-客-140864fa`），这两个仍然可用，因为插件自己走管道。
 */

import { McpPipeClient, toolResultToJson, toolResultText, isTimeoutError } from './mcp-pipe.js'
import { DOWNLOAD_URL } from './detect.js'
import {
  PLANNING_MCP,
  PLANNING_TOOLS,
  fetchPlanningState,
  parsePlanningResult,
  planningStateText,
  planningSubmissionOf,
  planningSubmitText,
  sessionIdOfAgent,
  submitPlanningRound,
} from './planningRounds.js'
import {
  INTERROGATION_MCP,
  INTERROGATION_TOOLS,
  interrogationStateText,
  interrogationSubmitText,
} from './interrogationRounds.js'

/** 工具名 → 它转发的方寸 MCP 工具。**只白名单**：不做任意工具转发（那是提权）。 */
export const TOOL_ROUTES = {
  fangcun_tasks: 'list_tasks',
  fangcun_card: 'get_task',
  fangcun_search: 'search_tasks',
  fangcun_logs: 'list_logs',
  fangcun_log: 'get_log',
  fangcun_context: null, // 特殊：组合 charter + decisions + tasks 三处，见下
  fangcun_write: null, // 特殊：按 action 分发到 update_task / move_status / create_task
  // ── 记忆层 5 个出口（2026-11-25 · P16.1）─────────────────────────
  // 病根：`lib/prompt.js` 从 0.7.1 起就教模型「先 memory_search」，而插件**一个记忆工具都没有**
  // （0.7.8 实测：工具面 7 个，memory_* 0 个）。教了没给 = 模型只能空转。
  // 方寸 MCP 侧 2026-11-17 就有这 5 个口，这里只做白名单转发，不重写逻辑。
  // ⚠ `memory_write` 也是转发：它永远落「待审批」，审批在用户手里，插件不替谁批。
  fangcun_memory_search: 'memory_search',
  fangcun_memory_read: 'memory_read',
  fangcun_memory_core: 'memory_core',
  fangcun_memory_briefing: 'memory_briefing',
  fangcun_memory_organize: 'memory_organize',
  fangcun_memory_write: 'memory_write',
  // 每项目一页项目记忆（2026-12-11）：不是 claim 检索，是“这个项目整体到哪了”。
  // 只读；草稿/有效/过期三态由方寸返回，插件不替用户批准。
  fangcun_project_memory: 'project_memory',
  // ── 问口一等（2026-12-06 · P24）────────────────────────────────────
  // 病根同记忆口：技能卡早写着「≥2 件要拍板先 qn_propose」，工具表里却只有
  // `fangcun_write` 的 action 枚举 —— 模型看不见“问”这个动作是一等能力。
  // 四口与方寸 MCP 的 qn_list / qn_get / qn_propose / qn_bank_import 一一对应，
  // 只做白名单转发；`fangcun_write` 的旧 action 保留（老会话/老技能照旧能用）。
  fangcun_qn_list: 'qn_list',
  fangcun_qn_get: 'qn_get',
  fangcun_qn_propose: 'qn_propose',
  fangcun_qn_bank_import: 'qn_bank_import',
  // 2026-12-23（硬骨头 1 · 输入层）：用前检索 —— 旧答命中拦重问、相似题列出、冲突亮红。
  fangcun_input_gate: 'input_gate',
  // 观察事实（P24）：插件/hook 真的看见工具调用发生时写这条；不是自报。
  fangcun_audit_observe: 'audit_observe',
  // 拷问系统第一刀（2026-12-21）：看回合状态（只读）+ 交回答与证据（写）。
  fangcun_interrogation_state: INTERROGATION_MCP.state,
  fangcun_interrogation_answer: INTERROGATION_MCP.submit,
}

/**
 * **永不做**：这些方寸工具**永远不进白名单**（用户 2026-11-17 原话：「delete_task 永不做」）。
 *
 * 为什么把它写成一张显式名单而不是"没写就是不做"：
 * 白名单的默认行为是"不在里面就转发不了"，但**没人会去数"漏了哪些"**。
 * 写成显式名单，测试就能钉住它 —— 将来谁想加，`tool ②b` 会红，他就必须回来读这段。
 *
 * `delete_task` 不做的理由（三条，2026-11-17 逐条查过）：
 *  ① **补了模型也会被拒**：方寸 `writeGate.ts` 的 `DESTRUCTIVE_TOOLS` 含 `delete_task`，
 *    而本机档位是「读写」（不含破坏性）→ 真机原话："已被拒绝"。
 *     发一把永远打不开的钥匙，模型只会把失败当成"方寸坏了"，白花一次调用。
 *  ② **删卡不是 agent 该做的决定**：卡的去留是人的签字（与 `SIGNOFF_STATUSES` 同一条治理口径）。
 *  ③ **真实需求为零**：P0 里唯一那次 `delete_task` 是模型想删自己造的探针卡，
 *    最后改用「驳回」收的 —— 那是习惯问题，不是能力缺口。
 */
export const NEVER_ROUTED = new Set(['delete_task'])

/**
 * `fangcun_context` 拉哪几处方寸数据 —— 一屏说完"这个项目是什么 + 现在该干什么"。
 *
 * 为什么要有这个工具（暮雨 2026-11-17：「方寸要不要直接把记忆层一步到位」+
 * 「好让 DSH 和方寸的组合更顺一点」）：
 *
 *   原来模型开工前只知道"有方寸这个看板"，不知道**这个项目的使命/目标/边界是什么**。
 *   于是它照着通用常识干活 —— 那正是"AI 写代码没全局意识、天天乱改、忘记东西"。
 *
 *   `contextPack`（方寸侧）早就把这六处拼好了，**但它只生成文件，界面上没有"派给 agent"的口子**。
 *   这个工具就是那个口子：模型自己调一次，拿到可用的项目背景。
 *
 * 八处：章程 / 决策 / 卡 / 日志 / 记忆核心 / 项目简报 / 项目记忆页 / 代码事实（2026-12-14）。
 * 契约（在各仓 repo 里，要额外读盘）仍不拉 —— **宁可少给也不塞爆上下文**
 * （暮雨：「上下文空间占满就死了」）。
 */
export const CONTEXT_SOURCES = ['project_charter', 'decision_list', 'list_tasks', 'list_logs', 'memory_core', 'memory_briefing', 'project_memory', 'git_facts', 'input_gate']

/** `fangcun_context` 默认最多带几条决策 / 几张卡 / 几条最近日志 / 几条记忆 */
const MAX_DECISIONS = 8
const MAX_CARDS = 12
const MAX_LOGS = 3

/** 「上次做到哪」里的一段文字上限：日志正文可能几万字，只要下一步 + 结尾结论 */
const MAX_LOG_BLURB = 600

/**
 * 续接注入的原文上限（2026-12-05 · 卡 `日志下一步…9d9d959a`）。
 * 暮雨：「新会话读到『继续』只能重建上下文」。现在有日志时**只注入最新一篇原文**
 * （≤6000 字符，超了截断并标「已截断」），不再拽卡墙与决策清单——
 * 那些是"这个项目是什么"，不是"上一轮干到哪"。
 */
const MAX_LOG_RAW = 6000

/** `fangcun_write` 允许的 action → 方寸工具名 */
export const WRITE_ACTIONS = {
  create: 'create_task',
  update: 'update_task',
  move: 'move_status',
  // ── 2026-11-24（K3 拍板：A. 现在就做，四个口一起补）──────────────────
  // 原话见问卷《方寸-决策机制三岔路》K3。背景是 2026-11-23 查实的**机器真因**：
  // 插件只注册了 7 个工具、`fangcun_write` 只有 create/update/move，
  // 而技能卡 fangcun-bridge ①.9 早写着「有 ≥2 件要拍板 → 用 qn_propose 出卷」——
  // **技能教了，工具没有**。实测 500 条插件日志 / 14 个会话，问卷类调用 0 次。
  //
  // 四个口一起补的理由（而不是"先开一个试试"）：它们四个共用一个通道、
  // 一样的三道闸（写入闸档位 / 落盘前校验 / 用户签字不由 agent 代劳），
  // 分四次做等于把同一套闸写四遍、也要让你重装四次插件。
  //
  // ⚠ 这四个口**都是"出卷/提议"，不是"拍板"**：
  //   · questionnaire → 落一份待答的卷（用户答完才生效）；
  //   · decision      → 只能落「待审批」（用户点头才转正，REV-005 边界②）；
  //   · stage_plan    → 落一张「待裁决」的阶段卡（用户冻结才生效）；
  //   · smap          → 落一张「待审批」卡，**不碰 policies/**。
  //   任何一个能自己把自己批了，这套闸就白立了。
  qn_propose: 'qn_propose',
  decision_propose: 'decision_propose',
  stage_plan_propose: 'stage_plan_propose',
  smap_propose: 'smap_propose',
  // ── 2026-12-06（卡 阻塞大改--阶段12…4998a755 · 用户当面答「加工具」）──────
  // 项目级「在等谁」：AI 要能把「本项目在等 X」写进 flags.yaml。
  // 只写关系（subject / kind / target / note）；不碰卡状态、不自动解旗。
  flag_add: 'flag_add',
}

/**
 * **闸外状态黑名单**：这些状态是用户的验收签字，agent 永远不许设。
 *
 * 两道锁，这是第一道（第二道在方寸本体 `desktop/src/main/mcp/tools.ts` 的 `move_status`，
 * 那里会直接 `isError` 拒绝）。为什么这道也要有：
 *
 *   · **不该先撞墙才知道**。方寸拒绝时会回一条错误，模型那一轮就白花了一次调用；
 *     在这里先挡掉，模型看到的是"这个词不许用"，一次就明白。
 *   · **不许赌锁的位置**。哪天方寸的重构把硬拒挪走了，插件这道还在，
 *     不会一夜之间变成"agent 能自己签收自己"。
 *   · 用户 2026-11-17 的硬规则："DSH 也得过闸……智能层不豁免治理层。"
 *
 * ⚠ 这条名单**只增不减**。要放开某个状态，先去方寸那边确认它不再是签字语义。
 */
export const SIGNOFF_STATUSES = new Set(['完成', '驳回'])

const MAX_ITEMS = 30
const MAX_BODY = 4000

/**
 * 把 `list_tasks` 的结果压成**有界**输出（tool-design.md：bounded outputs）。
 * 只给模型做决定需要的东西：id / 标题 / 状态 / 项目。正文一律不塞。
 *
 * ⚠ `connected` 是 2026-11-17 补的（暮雨："缺什么提示什么"）：
 *   0.4.1 最初在管道失败时返回 `total: 0`，模型会读成「方寸里没有卡」——**那是撒谎**。
 *   「连不上」与「连上了但没卡」对模型的下一步完全不同：
 *   前者要提示用户开方寸，后者才该去建卡。所以两者必须分开。
 *
 * @param {any} raw - 方寸 `list_tasks` 的返回
 * @param {{status?: string, project?: string}} scope - 本次查询的范围
 * @param {boolean} [connected] - 管道通没通（false = 没连上方寸，不是"没有卡"）
 */
export function shapeTasks(raw, scope = {}, connected = true) {
  const tasks = Array.isArray(raw) ? raw : []
  const items = tasks.slice(0, MAX_ITEMS).map((t) => {
    const item = {
      id: String((t && t.id) || ''),
      title: String((t && t.title) || ''),
      status: String((t && t.status) || ''),
      project: Array.isArray(t && t.project) ? t.project.join(' / ') : String((t && t.project) || ''),
    }
    // 2026-12-02：返工卡在列表里就要能看出"它被打回过、因为什么"。
    // 此前 fangcun_tasks 只回 id/title/status/project，而"退回返工"后状态是「待办」——
    // 一张被驳回的卡与普通待办在列表里**完全一样**，agent 不看理由就可能重做错方向。
    // 方寸 MCP 的 list_tasks 本来就带 rework/reject_reason，这里只是没丢。
    const reason = String((t && t.reject_reason) || '').trim()
    if ((t && t.rework === true) || reason) {
      item.rework = true
      item.rejectReason = reason
    }
    return item
  })
  return {
    connected: Boolean(connected),
    // 没连上时这句必须给可执行的下一步，而不是让模型自己猜
    hint: connected ? '' : OFFLINE_HINT,
    total: tasks.length,
    returned: items.length,
    // 截断必须说出来，别让模型以为看全了
    truncated: tasks.length > items.length,
    scope: scope.project || '全部项目',
    items,
  }
}

/**
 * 方寸没在跑时的提示。**给下一步，不给道歉。**
 *
 * 三件套里哪一环断了，提示必须指向**那一个**（用户 2026-11-17：
 * "缺插件提示下插件，缺DSH提示下DSH"）—— 所以这句话只覆盖"方寸本体"这一环，
 * 插件/DSH 的缺口由 `lib/compat.js` 与 `detect.js` 各自报，不在这里混说。
 */
export const OFFLINE_HINT =
  '连不上方寸的命名管道：可能方寸桌面版没打开，也可能方寸开着、接线服务正在重新绑定（最多 15 秒会自己接上）。'
  + '先看方寸窗口在不在：不在就打开它（不用重启 DSH）；在就等十几秒再试，不要反复重启。'
  + '如果本机还没装方寸，下载页：' + DOWNLOAD_URL

/**
 * 响应超时（2026-12-17）：**方寸在跑，只是主进程在同步算别的工具**（如 memory_organize 实测 ~2.9s），
 * 后面的请求要排队。它和“没连上”是两种病，提示不能混。
 */
export const TIMEOUT_HINT =
  '方寸在跑，只是这一单等超时了（方寸主进程一次只算一件，比如记忆整理 / 批量读取会让后面的请求排队）。'
  + '稍等几秒重试即可；不用重启方寸，也不用重开 DSH。'

/**
 * 把「章程 + 有效决策 + 未结卡」压成一屏项目背景。
 *
 * 这是**记忆层的可用面**：模型不再只知道"有方寸这个看板"，
 * 而是知道"这个项目要变成什么、最近定过什么、手上还有什么"。
 *
 * ⚠ 三条边界：
 *   ① **有界**：决策 8 条、卡 12 张，超了明说 —— 不放全文，正文让模型按 id 自己取；
 *   ② **不编**：章程哪节空着就写"（未填写）"，不许拿项目名脑补；
 *   ③ **缺什么说什么**：哪一处没拉到就单独标出来，不让整包变成"看起来齐全"。
 *
 * @param {{charter?: any, decisions?: any, tasks?: any, logs?: any, memories?: any}} raw - 五处方寸返回
 * @param {string} project - 项目 id
 * @param {boolean} [connected]
 * @param {boolean} [memoryConnected] - 记忆那一处拉没拉到（false = 别把"没拉到"说成"没有记忆"）
 */
export function shapeContext(raw, project, connected = true, memoryConnected = true) {
  const r = raw || {}
  const charter = r.charter && typeof r.charter === 'object' ? r.charter : {}
  const decisions = Array.isArray(r.decisions) ? r.decisions : []
  const tasks = Array.isArray(r.tasks) ? r.tasks : []
  const logs = Array.isArray(r.logs) ? r.logs : []

  // 2026-12-05（卡 `日志下一步…9d9d959a`）：有日志时走「续接注入」——
  // 只带最新一篇**原文**（≤6000 字，超了标「已截断」），不再拽卡墙与决策清单。
  // 判据：cards 条数 == 0；handoff.text 是原文，不是摘要。
  const rawHandoff = r.handoff && typeof r.handoff === 'object' ? r.handoff : null
  const handoffAll = String((rawHandoff && rawHandoff.text) || '').trim()
  const handoffTruncated = handoffAll.length > MAX_LOG_RAW
  const handoffText = handoffTruncated
    ? handoffAll.slice(0, MAX_LOG_RAW).trimEnd()
      + `\n\n（已截断：原文共 ${handoffAll.length} 字，这里只带前 ${MAX_LOG_RAW} 字；要全文用 fangcun_log 读 ${String((rawHandoff && rawHandoff.id) || '')}。）`
    : handoffAll
  const continuation = handoffText.length > 0

  // 章程四节：空就是空，标注出来（`project_charter` 自己的提示也说"缺的是真没写"）
  const section = (v) => {
    const s = String(v || '').trim()
    return s && s !== '（未填写）' ? s : ''
  }
  const missingSections = []
  const mission = section(charter.mission)
  const goal = section(charter.goal)
  const scenario = section(charter.scenario)
  const boundary = section(charter.boundary)
  if (!mission) missingSections.push('使命')
  if (!goal) missingSections.push('目标')
  if (!scenario) missingSections.push('场景')
  if (!boundary) missingSections.push('边界')

  const decItems = continuation ? [] : decisions.slice(0, MAX_DECISIONS).map((d) => ({
    id: String((d && d.id) || ''),
    // 决策内容是长句，砍到 120 字；要全文让模型自己去查
    text: String((d && (d['内容'] || d.text || d.content)) || '').slice(0, 120),
    date: String((d && d['日期']) || ''),
    status: String((d && d['状态']) || ''),
  }))
  const cardItems = continuation ? [] : tasks
    .filter((t) => !CLOSED_FOR_CONTEXT.has(String((t && t.status) || '')))
    .slice(0, MAX_CARDS)
    .map((t) => ({
      id: String((t && t.id) || ''),
      title: String((t && t.title) || ''),
      status: String((t && t.status) || ''),
    }))

  // 「上次做到哪」—— 这一格才是 MCP 那条路真正缺的东西：
  // `project_charter` / `decision_list` / `list_tasks` 三处拼起来只回答"这个项目是什么"，
  // **不回答"上一轮干到哪、下一步是什么"**。而后者恰恰是模型开工时最需要、
  // 又最容易凭记忆瞎猜的东西（"AI 忘记东西"的病根）。
  // 只取最新一条日志的**标题 + 下一步 + 状态**，正文一律不塞（日志可以几万字）。
  const logRows = Array.isArray(logs) ? logs : []
  const latest = logRows[0] || null
  const lastLog = latest
    ? {
      id: String(latest.id || ''),
      title: String(latest.title || ''),
      status: String(latest.status || ''),
      created: String(latest.created || ''),
      nextSteps: latest.nextSteps
        ? String(latest.nextSteps).trim().slice(0, MAX_LOG_BLURB)
        : '',
    }
    : { id: '', title: '', status: '', created: '', nextSteps: '' }

  // 记忆层（2026-11-19 重构）：**只注入固定核心块，不注入归档**。
  // 抄 Letta 的 core memory（小、常驻、字符上限）+ Claude memory tool 的 just-in-time。
  // 归档有几条、标题是什么，都不自动塞；模型要细节自己 fangcun_memory_search / fangcun_memory_read。
  const memoryCore = String(r.memoryCore || '')
  const memoryChars = Number.isFinite(Number(r.memoryChars)) ? Number(r.memoryChars) : memoryCore.length
  const memoryBudget = Number.isFinite(Number(r.memoryBudget)) ? Number(r.memoryBudget) : 3000
  const memoryArchived = Number.isFinite(Number(r.memoryArchived)) ? Number(r.memoryArchived) : 0
  const memoryTruncated = r.memoryTruncated === true
  // 2026-11-20：方寸记忆开关（缺省开）——关掉时说"已关闭"，不说"core.md 没写"
  const memoryEnabled = r.memoryEnabled !== false
  // 2026-12-05（卡 `项目记忆缺的是产物事实…8b256e2d`）：项目自己的记忆（briefing）必须进开工上下文。
  // 以前只注全局 core，项目事实（Word 成品跑过 / 最好的一版图 / 别再测什么）永远靠"想起来搜"。
  const briefRows = Array.isArray(r.briefing) ? r.briefing : []
  const briefing = briefRows.slice(0, 12).map((x) => ({
    id: String((x && x.id) || ''),
    claim: String((x && (x.claim || x['记忆'])) || '').slice(0, 160),
    type: String((x && (x.type || x['类型'])) || ''),
    confidence: Number.isFinite(Number(x && (x.confidence ?? x['可信度']))) ? Number(x.confidence ?? x['可信度']) : 0,
  })).filter((x) => x.claim)

  // 2026-12-11：每项目一页项目记忆。与 briefing（碎片 claim）分开：
  // 这一页回答“这个项目整体到哪、什么不能碰、下一步”，是项目级，不是单条事实。
  const pmRaw = r.projectMemory && typeof r.projectMemory === 'object' ? r.projectMemory : null
  const projectMemory = {
    missing: pmRaw ? pmRaw.missing === true : false,
    unavailable: r.projectMemoryUnavailable === true,
    status: String((pmRaw && pmRaw.status) || ''),
    updated: String((pmRaw && pmRaw.updated) || ''),
    review: String((pmRaw && pmRaw.review) || ''),
    // 统一给整数：宿主对 output.schema 做校验，`integer` 字段给 null 会拒掉整次调用。
    // 0 = 还没核实过（`stale` 为 false 时这格不参与渲染）。
    staleDays: (pmRaw && Number.isFinite(Number(pmRaw.reviewAgeDays))) ? Number(pmRaw.reviewAgeDays) : 0,
    stale: !!(pmRaw && pmRaw.stale === true),
    chars: (pmRaw && Number.isFinite(Number(pmRaw.chars))) ? Number(pmRaw.chars) : 0,
    truncated: !!(pmRaw && pmRaw.truncated === true),
    text: String((pmRaw && pmRaw.text) || ''),
    hint: String((pmRaw && pmRaw.hint) || ''),
  }

  // 代码事实（2026-12-14 · 卡 `1213-方寸还在丢东西--记不住项目司-e2df34de`）：
  // 司天两小时 62M token 的事故 —— 卡上写「已修」，磁盘上却是**未提交重写**。
  // 这一格回答「HEAD 是哪版、工作区脏不脏」。
  // ⚠ 读不到就 `available:false` + reason，**绝不回 dirtyCount 0**：
  //   0 是「工作区干净」的断言，把「读不到」说成「干净」正是这张卡要修的谎。
  // 2026-12-23（硬骨头 1）：旧答摘要 —— 模型拿到旧答才不会再问一遍并再答一遍。
  // 读不到单独标 unavailable，绝不把“没拉到”说成“没有旧答”。
  const oldRaw = Array.isArray(r.oldAnswers) ? r.oldAnswers : []
  const oldAnswers = oldRaw.slice(0, 8).map((x) => ({
    id: String((x && x.id) || ''),
    ask: String((x && x.ask) || '').slice(0, 160),
    answer: String((x && x.answer) || '').slice(0, 240),
    status: String((x && x.status) || ''),
    source: String((x && x.source) || ''),
  })).filter((x) => x.ask)
  const oldAnswersTotal = Number.isFinite(Number(r.oldAnswersTotal)) ? Number(r.oldAnswersTotal) : oldAnswers.length
  const oldAnswersUnavailable = r.oldAnswersUnavailable === true

  const grRaw = r.gitFacts
  const gr = grRaw && typeof grRaw === 'object' && !Array.isArray(grRaw) ? grRaw : null
  const grReason = gr
    // 旧版方寸会回 `{ok:false, error:'Unknown tool: git_facts'}` —— reason/error 都要带出来，
    // 否则渲染成“没写原因”，读者不知道该升级方寸还是该查仓库。
    ? String(gr.reason || gr.error || (gr.ok === true ? '' : 'git_facts 返回 ok:false（没写原因）'))
    : (r.gitFactsUnavailable ? '方寸版本可能还没有 git_facts，或读口失败' : '方寸返回里没有代码事实')
  const gitFacts = {
    available: !!(gr && gr.ok === true),
    repo: String((gr && gr.repo) || ''),
    branch: String((gr && gr.branch) || ''),
    head: String((gr && (gr.headShort || gr.head)) || ''),
    subject: String((gr && gr.subject) || '').slice(0, 120),
    committedAt: String((gr && gr.committedAt) || ''),
    dirtyCount: (gr && Number.isFinite(Number(gr.dirtyCount)) && Number(gr.dirtyCount) >= 0)
      ? Number(gr.dirtyCount)
      : -1,
    // 分开报：司天实测 553 条脏全是未跟踪构建产物，只报总数会让接手者以为「整仓都没提交」。
    dirtyModified: (gr && Number.isFinite(Number(gr.dirtyModified)) && Number(gr.dirtyModified) >= 0)
      ? Number(gr.dirtyModified)
      : -1,
    dirtyUntracked: (gr && Number.isFinite(Number(gr.dirtyUntracked)) && Number(gr.dirtyUntracked) >= 0)
      ? Number(gr.dirtyUntracked)
      : -1,
    reason: grReason,
  }

  return {
    connected: Boolean(connected),
    hint: connected ? '' : OFFLINE_HINT,
    project: String(project || ''),
    // full = 没有日志（项目页/首次接入）；continuation = 有日志（只带原文）
    mode: continuation ? 'continuation' : 'full',
    handoff: {
      id: String((rawHandoff && rawHandoff.id) || ''),
      title: String((rawHandoff && rawHandoff.title) || ''),
      status: String((rawHandoff && rawHandoff.status) || ''),
      created: String((rawHandoff && rawHandoff.created) || ''),
      chars: handoffAll.length,
      truncated: handoffTruncated,
      text: handoffText,
    },
    mission,
    goal,
    scenario,
    boundary,
    // 哪几节没人写过 —— 这是"价值观锚缺了哪块"，比"齐全"重要
    missingSections,
    structureMapAgeDays: Number(charter.structureMapAgeDays) || 0,
    decisions: decItems,
    decisionsTotal: decisions.length,
    decisionsTruncated: decisions.length > decItems.length,
    cards: cardItems,
    // 截断口径按**未结卡**算：拿 `tasks.length` 去比会把"关掉的卡"也算成"还有更多"，
    // 真机上就出现过"只列前 6 张"其实一张没少（2026-11-17 真机读出来的）。
    cardsTruncated: tasks.filter((t) => !CLOSED_FOR_CONTEXT.has(String((t && t.status) || ''))).length > cardItems.length,
    lastLog,
    logsTotal: logRows.length,
    memoryCore,
    memoryChars,
    memoryBudget,
    memoryArchived,
    memoryTruncated,
    memoryEnabled,
    // 拉失败 ≠ 没有记忆
    memoryUnavailable: !memoryConnected,
    briefing,
    briefingUnavailable: r.briefingUnavailable === true,
    briefingDisabled: r.briefingDisabled === true,
    projectMemory,
    gitFacts,
    oldAnswers,
    oldAnswersTotal,
    oldAnswersUnavailable,
  }
}

/** `fangcun_context` 里不算"手上还有的活"的状态（已关掉的卡不该出现在背景里） */
const CLOSED_FOR_CONTEXT = new Set(['完成', '驳回'])

/**
 * 把 `get_task` 的结果裁到有界长度。
 * 卡正文可能上万字；全塞回去等于把上下文烧光（用户 2026-11-17 的原话：
 * "每次一共就那么多上下文空间，占满对话就死了"）。
 * @param {any} raw - 方寸 `get_task` 的返回
 */
export function shapeCard(raw) {
  // ⚠ 每个分支都必须填满 output.schema 声明的 required 字段：
  //   少一个字段，宿主在 output 校验那步就会拒掉整次调用 —— 那样"连不上方寸"
  //   会以"工具坏了"的样子出现，比直接说没读到更糟。
  if (!raw || typeof raw !== 'object') {
    return {
      id: '', title: '', status: '', project: '', priority: '',
      body: '方寸没有返回这张卡（可能没连上，或卡号不存在）',
      bodyTruncated: false, bodyLength: 0,
      rejectReason: '', rejectedAt: '', rework: false, resultLog: '',
    }
  }
  const body = String(raw.body || raw.content || raw.error || '')
  return {
    id: String(raw.id || ''),
    title: String(raw.title || ''),
    status: String(raw.status || ''),
    project: Array.isArray(raw.project) ? raw.project.join(' / ') : String(raw.project || ''),
    priority: String(raw.priority || ''),
    body: body.length > MAX_BODY ? body.slice(0, MAX_BODY) : body,
    bodyTruncated: body.length > MAX_BODY,
    bodyLength: body.length,
    // 2026-11-26：方寸 `get_task` 早就回了驳回理由/结果记录，是这里把字段丢了 ——
    // 于是 agent 读到的"驳回卡"和普通卡一样，返工台就成了只有人看得见的东西。
    // 用户原话："人不用看返工台，永远不用。" 这三个字段是 AI 判断重做/作废的唯一依据。
    rejectReason: String(raw.reject_reason || ''),
    rejectedAt: String(raw.reject_at || ''),
    rework: Boolean(raw.rework),
    resultLog: String(raw.result_log || '').slice(0, 1200),
  }
}

/**
 * 日志三件套的形状。**为什么日志和卡分开成两个工具**（2026-11-17 真机数据定的）：
 *
 * P0 调查（`tools.jsonl` 500 行 + 会话原文）算出一件事：插件工具真通之后，
 * 新会话里模型 **63 次走插件、只有 6 次走 MCP**，而那 6 次里 **5 次是插件根本没有的能力**
 * （`search_tasks` ×2、`delete_task` ×1，以及 3 次 `list_tasks` 中 2 次是重复调用/掉线报错）。
 *
 * 也就是说：**"模型不选插件"这个前提是错的** —— 有能力时它就走插件。
 * 剩下的 MCP 流量几乎全是缺口，而缺口里最要命的是日志：
 * `list_logs` / `get_log` / `create_log` / `update_log` / `set_log_status` 插件一个都没有。
 *
 * 为什么这不是"顺手补个读口"：暮雨 2026-11-17 明确说
 * 「**真正派活最常用的是从日志走**，之前因为不透明等原因砍掉了。既然直连 DSH 有希望做好」。
 * 所以日志是**派活的正路**，不是附属品 —— 缺了它，`fangcun_context` 那个
 * 「上次做到哪」就是插件唯一能看到日志的地方，而且只能看最新一条。
 *
 * 有界口径与卡一致：列表 20 条、正文 4000 字，超了必须说出来。
 */
const MAX_LOGS_LIST = 20

/** 把 `list_logs` 压成有界输出。没连上时同样**不许**回 0 条冒充"没有日志"。 */
export function shapeLogs(raw, scope = {}, connected = true) {
  const rows = Array.isArray(raw) ? raw : []
  const items = rows.slice(0, MAX_LOGS_LIST).map((l) => ({
    id: String((l && l.id) || ''),
    title: String((l && l.title) || ''),
    status: String((l && l.status) || ''),
    project: String((l && l.project) || ''),
    created: String((l && l.created) || ''),
    running: Boolean(l && l.running),
    continuesFrom: String((l && l.continuesFrom) || ''),
  }))
  return {
    connected: Boolean(connected),
    hint: connected ? '' : OFFLINE_HINT,
    total: rows.length,
    returned: items.length,
    truncated: rows.length > items.length,
    scope: scope.project || '全部项目',
    filter: scope.status || '',
    items,
  }
}

/**
 * 把 `get_log` 裁成有界。日志正文可能几万字 —— 全塞回去等于把上下文烧光。
 *
 * 为什么保留 `chain`：方寸的日志是**接力链**（上游/下游）。派活时"上一棒是怎么交给我的"
 * 比正文更值钱，而它很小。
 *
 * 2026-12-05（暮雨：「日志附件有截图等重要内容」）：attachments **必须带绝对路径**。
 * 以前只给数量 + hint，hint 还写着"打开上面的 abs 路径"——可上面根本没有路径，等于废物。
 * 现在逐条给 `{rel, abs, kind, missing}`（最多 12 条；kind=image/file，missing=盘上没了）。
 */
export function shapeLog(raw) {
  // ⚠ 每个分支都要填满 output.schema 的 required：少一个字段宿主会拒掉整次调用
  //
  // ⚠ 2026-11-17 探针抓到的真 bug：方寸对不存在的日志号回的是
  //   `{ok:false,error:'Log not found: …'}`（`isError:true`），而第一版这里只判"不是对象"，
  //   于是 `{ok:false,...}` 被当成正常日志 → 模型看到 `ok:true` + 一片空白正文。
  //   那是最坏的一种错：**读失败伪装成"这条日志是空的"**。现在如实标 ok:false 并把原因写进 body。
  if (raw && typeof raw === 'object' && raw.ok === false) {
    return {
      ok: false, id: '', title: '', status: '', project: '', created: '', completed: '',
      running: false, agentName: '',
      body: '方寸拒绝了这次读：' + String(raw.error || '未知原因'),
      nextSteps: '', continuesFrom: '', attachmentCount: 0, attachmentsHint: '', attachments: [],
      upstream: [], downstream: [], bodyTruncated: false, bodyLength: 0,
    }
  }
  if (!raw || typeof raw !== 'object') {
    return {
      ok: false, id: '', title: '', status: '', project: '', created: '', completed: '',
      running: false, agentName: '', body: '方寸没有返回这条日志（可能没连上，或日志号不存在）',
      nextSteps: '', continuesFrom: '', attachmentCount: 0, attachmentsHint: '', attachments: [],
      upstream: [], downstream: [], bodyTruncated: false, bodyLength: 0,
    }
  }
  const body = String(raw.content || raw.body || '')
  const chain = raw.chain && typeof raw.chain === 'object' ? raw.chain : {}
  const slim = (arr) => (Array.isArray(arr) ? arr : []).slice(0, 8).map((x) => ({
    id: String((x && x.id) || ''),
    title: String((x && x.title) || ''),
    status: String((x && x.status) || ''),
  }))
  const rawAtts = Array.isArray(raw.attachments) ? raw.attachments : []
  // 2026-12-05：逐条带绝对路径（方寸 get_log 已解析好）；老方寸只给 rel 时 abs 为空，标 missing 都不算——
  // 由 render 明说"对方没给路径"。
  const attachments = rawAtts.slice(0, 12).map((a) => {
    const rel = String((a && a.rel) || a || '')
    const abs = String((a && a.abs) || '')
    const ext = rel.slice(rel.lastIndexOf('.') + 1).toLowerCase()
    const kind = String((a && a.kind) || (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].includes(ext) ? 'image' : 'file'))
    return { rel, abs, kind, missing: (a && a.missing === true) || !abs }
  })
  return {
    ok: true,
    id: String(raw.id || ''),
    title: String(raw.title || ''),
    status: String(raw.status || ''),
    project: String(raw.project || ''),
    created: String(raw.created || ''),
    completed: String(raw.completed || ''),
    running: Boolean(raw.running),
    agentName: String(raw.agentName || ''),
    body: body.length > MAX_BODY ? body.slice(0, MAX_BODY) : body,
    nextSteps: String(raw.nextSteps || ''),
    continuesFrom: String(raw.continuesFrom || ''),
    attachmentCount: Number.isFinite(Number(raw.attachmentCount)) && raw.attachmentCount !== undefined
      ? Number(raw.attachmentCount)
      : rawAtts.length,
    attachmentsHint: String(raw.attachmentsHint || ''),
    attachments,
    upstream: slim(chain.upstream),
    downstream: slim(chain.downstream),
    bodyTruncated: body.length > MAX_BODY,
    bodyLength: body.length,
  }
}

/**
 * 日志写口：**已对 agent 关闭**（2026-11-19 暮雨拍板）。
 *
 * 原话：「AI 自动写日志我记得已经禁了（因为很乱，日志本来就是用户自己存上下文的地方，
 *        AI 自己写让人搞不懂哪些没做）」。
 *
 * 历史：这里曾有 `LOG_WRITE_ACTIONS` / `logWriteCallOf` / `fangcun_log_write` 三件。
 * 但 `userAsked` 是模型自己填的（闸只证明"模型说用户同意"）；`update_log` 在方寸侧
 * 当时**没有任何闸**；CLI 还有一条完全绕开审计的旁路。
 * 所以现在插件**不再提供任何日志写工具** —— 日志只读（`fangcun_logs` / `fangcun_log`），
 * 写入只允许在方寸界面里做。收工回写走 `fangcun_write` 改卡 + 移「待验收」。
 * 别把 `fangcun_log_write` 加回来：工具在，模型就会用。
 */

/**
 * `fangcun_search` 的形状。与 `shapeTasks` 分开，因为**口径不同**：
 *
 * `list_tasks` 看的是"这个项目手上还有哪些活"（未结卡 + 范围）；
 * 搜索看的是"我说的那个东西在哪"（**跨全部项目、含已完成/驳回**）。
 * 后者要是也按未结卡过滤，模型就永远搜不到"上次是怎么解决这个问题的"。
 *
 * 2026-11-17 真管道实测：`query='派单'` → 9–10 条跨三个项目，其中多数在
 * `list_tasks(project=dsh-fangcun, active)` 里根本看不见。
 */
export function shapeSearch(raw, query, connected = true) {
  const rows = Array.isArray(raw) ? raw : []
  const items = rows.slice(0, MAX_ITEMS).map((t) => ({
    id: String((t && t.id) || ''),
    title: String((t && t.title) || ''),
    status: String((t && t.status) || ''),
    project: Array.isArray(t && t.project) ? t.project.join(' / ') : String((t && t.project) || ''),
  }))
  return {
    connected: Boolean(connected),
    hint: connected ? '' : OFFLINE_HINT,
    query: String(query || ''),
    total: rows.length,
    returned: items.length,
    truncated: rows.length > items.length,
    items,
  }
}

/**
 * `qn_propose`：出一份问卷卷（2026-11-24 · K3 A）。
 *
 * 方寸那边的硬校验（`tools.ts` case 'qn_propose' 与 `data/questionnaires.ts`）：
 *   · 每题要有 id（如 S1）、**至少 2 个选项**、每个选项要有**代价说明 `d`**、每题要有**验收线 `line`**；
 *   · 已有同名卷**绝不覆盖**（修订要换卷名）—— 覆盖掉一份用户正在答的卷是数据事故。
 *
 * 为什么这里也要判一遍：让模型**一次就写对**，而不是撞墙后拿报错返工。
 * 判据只有一份真源（方寸侧），这里只是提前拦明显缺项 —— 方寸仍然会再判一次。
 */
function qnProposeCallOf(args) {
  const title = String(args.title || '').trim()
  if (!title) throw new Error('qn_propose 需要 title（卷标题）')
  const questions = Array.isArray(args.questions) ? args.questions : []
  if (!questions.length) throw new Error('qn_propose 需要 questions（至少一题）')
  const out = questions.map((q, i) => {
    const id = String((q && q.id) || '').trim()
    if (!id) throw new Error(`第 ${i + 1} 题缺 id（形如 S1）—— 用户要靠它选答案`)
    const opts = Array.isArray(q && q.options) ? q.options : []
    if (opts.length < 2) throw new Error(`第 ${i + 1} 题（${id}）只有 ${opts.length} 个选项 —— 至少要 2 个才叫选择题`)
    const line = String((q && q.line) || '').trim()
    if (!line) throw new Error(`第 ${i + 1} 题（${id}）缺验收线（line）—— 没有它，选完了也判不了`)
    const builtOpts = opts.map((o, j) => {
        const k = String((o && o.k) || '').trim()
        if (!k) throw new Error(`第 ${i + 1} 题（${id}）的第 ${j + 1} 个选项缺 k（A/B/C）`)
        const d = String((o && o.d) || '').trim()
        if (!d) throw new Error(`第 ${i + 1} 题（${id}）的选项 ${k} 缺代价说明（d）—— 没有代价的选项等于没给选择`)
        // 六样之二 / 之四在意见之后统一查（见下）：顺序错了，“没写意见”会被“缺日常后果”抢报。
        return { k, t: String((o && o.t) || ''), d, daily: String((o && o.daily) || '').trim(), rollback: String((o && o.rollback) || '').trim() }
      })
    // 2026-12-14（卡 67bcf48c）：出卷方必须给推荐 —— 只丢两个选项让人自己选，就是用户说的病。
    // 方寸侧是唯一真源（validateDeckSpec）；这里提前拦，让模型一次写对，别撞墙返工。
    const opinion = String((q && q.opinion) || '').trim()
    if (!opinion) {
      throw new Error(`第 ${i + 1} 题（${id}）缺【意见】opinion —— 必须写“推荐哪个 + 为什么 + 至少一个数字或路径”`)
    }
    const hit = (/^([A-Za-z])[\s.、:：—-]/.exec(opinion) || /(?:选|推荐|建议|倾向)\s*([A-Za-z])(?![A-Za-z])/.exec(opinion) || [])[1]
    const keys = builtOpts.map((o) => String(o.k).toUpperCase())
    if (!hit || keys.indexOf(String(hit).toUpperCase()) < 0) {
      throw new Error(`第 ${i + 1} 题（${id}）的意见没点名推荐哪个选项（写成 “${keys[0] || 'A'}：…”）`)
    }
    if (!/\d|[A-Za-z]:[\\/]|\//.test(opinion)) {
      throw new Error(`第 ${i + 1} 题（${id}）的意见里没有一个可核对的事实（数字或文件路径）—— 用户没法据此决定`)
    }
    // 2026-12-15 · 六样（卡 67bcf48c）：只写代价不够，还要写“选了它明天会看到什么”与“怎么改回来”。
    for (const o of builtOpts) {
      if (!o.daily) throw new Error(`第 ${i + 1} 题（${id}）的选项 ${o.k} 缺【日常后果】daily —— 选它之后明天打开方寸会看到什么（用用户语言）`)
      if (!o.rollback) throw new Error(`第 ${i + 1} 题（${id}）的选项 ${o.k} 缺【可回滚】rollback —— 选错了怎么改回来、会丢什么`)
    }
    // 2026-12-15 · 六样：现状 + 不答的代价（放在意见之后：先让"没写意见"的报错先命中，
    // 否则老用例与模型都会先撞到"现状"，真正要修的那条被盖住）。
    const now = String((q && q.now) || '').trim()
    if (!now) throw new Error(`第 ${i + 1} 题（${id}）缺【现状】now —— 现在默认会发生什么（最好一条真实样例）`)
    const notAnswer = String((q && q.notAnswer) || '').trim()
    if (!notAnswer) throw new Error(`第 ${i + 1} 题（${id}）缺【不答的代价】notAnswer —— 不答默认走哪条、会失去什么`)
    return {
      id,
      nav: q.nav ? String(q.nav) : '',
      ask: q.ask ? String(q.ask) : '',
      options: builtOpts,
      opinion,
      now,
      notAnswer,
      look: q.look ? String(q.look) : '',
      src: q.src ? String(q.src) : '',
      line,
    }
  })
  // 2026-12-15 · 六样之六：全卷术语白话（至少一条）。
  const glossary = Array.isArray(args.glossary)
    ? args.glossary
      .filter((g) => g && String(g.term || '').trim() && String(g.plain || '').trim())
      .map((g) => ({ term: String(g.term).trim(), plain: String(g.plain).trim() }))
    : []
  if (!glossary.length) {
    throw new Error('缺【术语】glossary —— 全卷至少一条“内部词=白话”（如 {term:"队列", plain:"还没开工的卡排在哪"}）')
  }
  const call = { title, questions: out, glossary }
  if (args.deck) call.deck = String(args.deck)
  if (args.project) call.project = String(args.project)
  if (args.boundary) call.boundary = String(args.boundary)
  return { tool: WRITE_ACTIONS.qn_propose, args: call }
}

/**
 * `decision_propose`：把一件定下来的事记成**决策卡**（2026-11-24 · K3 A）。
 *
 * ⚠ 这道闸是 K1 拍板那句话的落点：「审批就不该走任务卡，不要什么都混进任务卡里面。
 *   决策应该有自己的审批入口。」
 *
 * 所以它落的是**决策卡**（`task-data/decisions.md` 的条目），不是任务卡；
 * 而且**只能落「待审批」** —— 用户点头才转正（REV-005 边界②「AI 不能背着你往方寸里塞东西」）。
 * agent 没有"把决策设成有效"的工具，这里是唯一入口，且它说了不算。
 */
function decisionProposeCallOf(args) {
  const content = String(args.content || args.内容 || '').trim()
  if (!content) throw new Error('decision_propose 需要 content（这条决策的内容，一句话说清定了什么）')
  const source = String(args.source || args.出处 || '').trim()
  if (!source) {
    throw new Error('decision_propose 需要 source（出处：哪次对话 / 哪份问卷 / 哪条证据）'
      + ' —— 没有出处的决策是谣言，用户没法核')
  }
  const call = { content, source }
  // 范围与落地：有就给，没有就不传（方寸侧老卡没有这两字段，空值不该落盘）
  if (args.scope) call.scope = String(args.scope)
  if (args.landing) call.landing = String(args.landing)
  if (args.project) call.project = String(args.project)
  if (args.agent) call.agent = String(args.agent)
  // ⚠ 故意**不接受** status / 状态：能不能转正是用户的事，模型传了也不认
  if (args.status || args.状态) {
    throw new Error('decision_propose 不接受 status —— 决策只能落「待审批」，转正由用户点')
  }
  return { tool: WRITE_ACTIONS.decision_propose, args: call }
}

/**
 * `stage_plan_propose`：提议一张**阶段卡**（2026-11-24 · K3 A）。
 *
 * 方寸侧的硬校验：三块（技术方案 / 照抄点 / 判据）**缺一不可**，
 * 判据每行必须以 `cmd:` / `str:` / `num:` / `file:` 开头 —— 否则闸永远判它"判不了"。
 * 落的是「待裁决」：用户冻结才生效。
 */
function stagePlanProposeCallOf(args) {
  const file = String(args.file || (args.project ? `${args.project}.md` : '')).trim()
  if (!file) throw new Error('stage_plan_propose 需要 file（如 fangcun-base.md）或 project')
  const title = String(args.title || '').trim()
  if (!title) throw new Error('stage_plan_propose 需要 title（这一阶段交付什么，一句话）')
  const approach = Array.isArray(args.approach) ? args.approach.map(String) : []
  const criteria = Array.isArray(args.criteria) ? args.criteria.map(String) : []
  const copyRows = Array.isArray(args.copyRows) ? args.copyRows : []
  if (!approach.length) throw new Error('stage_plan_propose 缺「技术方案」（approach）—— 三块缺一不可')
  if (!criteria.length) throw new Error('stage_plan_propose 缺「判据」（criteria）—— 三块缺一不可')
  if (!copyRows.length) throw new Error('stage_plan_propose 缺「照抄点」（copyRows）—— 三块缺一不可；'
    + '没有可照抄的就写一行说明抄自哪里，别留空')
  // 判据前缀：让模型当场知道格式，而不是等方寸拒了再返工
  const bad = criteria.find((c) => !/^(cmd|str|num|file):/.test(String(c).trim()))
  if (bad) {
    throw new Error(`判据必须以 cmd: / str: / num: / file: 开头 —— 这条不合规：${String(bad).slice(0, 60)}`)
  }
  const call = { file, title, approach, criteria, copyRows }
  if (args.what) call.what = String(args.what)
  if (args.stageId) call.stageId = String(args.stageId)
  if (args.deck) call.deck = String(args.deck)
  return { tool: WRITE_ACTIONS.stage_plan_propose, args: call }
}

/**
 * `smap_propose`：提议新版**结构地图**（2026-11-24 · K3 A）。
 *
 * 两条硬边界（方寸侧钉着）：
 *   ① 它**不碰** `policies/<project>.md`，只落一张「待审批」卡；
 *   ② `mapText` 必须带 `最后核实：YYYY-MM-DD` —— 否则是"谁都不敢信的地图"。
 * `reason` 要写清你**扫了什么**（目击证据），空着用户只能猜。
 */
function smapProposeCallOf(args) {
  const project = String(args.project || '').trim()
  if (!project) throw new Error('smap_propose 需要 project（项目 id，如 fangcun-base）')
  const mapText = String(args.mapText || '').trim()
  if (!mapText) throw new Error('smap_propose 需要 mapText（新版结构地图正文）')
  if (!/最后核实[:：]\s*\d{4}-\d{2}-\d{2}/.test(mapText)) {
    throw new Error('mapText 必须含一行 `最后核实：YYYY-MM-DD` —— 没有核实日期的结构地图没人敢信')
  }
  const call = { project, mapText }
  if (args.reason) call.reason = String(args.reason)
  if (args.agent) call.agent = String(args.agent)
  return { tool: WRITE_ACTIONS.smap_propose, args: call }
}

/**
 * `flag_add`：项目级「在等谁」（2026-12-06 · 卡 阻塞大改--阶段12…4998a755）。
 *
 * 用户当日当面拍板「加工具」：AI 要能把「本项目在等 X」写进 flags.yaml，
 * 否则项目级等待永远只有人手动点。三条边界（插件侧先拦一遍，方寸侧还会再判）：
 *   · 只写关系（subject / kind / target / note），**不碰卡状态**；
 *   · **不提供解旗** —— 「不自动关」是明令，旗由用户解；
 *   · waiting 必须给 target（不然"在等谁"是空的）；target 三类写法：
 *     `项目:X` / `外部:X` / `人:X`（不写前缀时方寸只按项目名认，认不出算外部）。
 */
function flagAddCallOf(args) {
  const subject = String(args.subject || '').trim()
  if (!subject) throw new Error('flag_add 需要 subject（项目 id 或卡 id）')
  const kind = String(args.kind || 'waiting').trim()
  if (kind !== 'waiting' && kind !== 'parked') {
    throw new Error('flag_add 的 kind 只能是 waiting / parked')
  }
  const target = String(args.target || '').trim()
  if (kind === 'waiting' && !target) {
    throw new Error('waiting 必须给 target（在等谁：项目:X / 外部:X / 人:X）')
  }
  const call = { subject, kind }
  if (target) call.target = target
  if (args.note) call.note = String(args.note)
  return { tool: WRITE_ACTIONS.flag_add, args: call }
}

/** 组装 `fangcun_write` 要转发的方寸调用。参数不全就抛 —— 绝不猜。 */
export function writeCallOf(args) {
  const action = String((args && args.action) || '').trim()
  const tool = WRITE_ACTIONS[action]
  if (!tool) {
    throw new Error('action 必须是 create / update / move / qn_propose / decision_propose / '
      + 'stage_plan_propose / smap_propose / flag_add 之一')
  }
  // ── 挂旗（2026-12-06）：只写「在等谁」的关系行，不碰卡状态、不自动解旗 ──
  if (action === 'flag_add') {
    return flagAddCallOf(args)
  }
  // ── 四个"出卷 / 提议"口（2026-11-24 · K3 A）──────────────────────────
  // 共同纪律：**只落草稿态，不许自批**；参数不齐一律抛（绝不猜一个默认值填进去）。
  if (action === 'qn_propose') return qnProposeCallOf(args)
  if (action === 'decision_propose') return decisionProposeCallOf(args)
  if (action === 'stage_plan_propose') return stagePlanProposeCallOf(args)
  if (action === 'smap_propose') return smapProposeCallOf(args)
  if (action === 'create') {
    const title = String(args.title || '').trim()
    if (!title) throw new Error('create 需要 title')
    const call = { title }
    if (args.project) call.project = String(args.project)
    if (args.body) call.body = String(args.body)
    if (args.priority) call.priority = String(args.priority)
    if (Array.isArray(args.tags)) call.tags = args.tags.map(String)
    // 2026-12-06（卡 51fab4c5）：规划附件只传**相对数据根的路径**；文件复制由方寸主进程做。
    if (Array.isArray(args.attachments)) call.attachments = args.attachments.map(String)
    // 2026-11-26：定向规划的产物是 plan-memo（不是任务）；方寸按 type 认它。
    if (args.type) call.type = String(args.type)
    // ⚠ 2026-11-17 真机抓到的 bug：这里原本**根本没映射 status**。
    //   模型传 status:'草稿'，插件直接忽略 → 方寸用默认值「待办」。
    //   症状是"我建了草稿，它却进了待办队列"——而「待办」在方寸里是**要过进队列闸**的
    //   正式状态（可能需要已批准的澄清问卷），「草稿」不是。静默改状态比报错更糟：
    //   模型以为按计划落了卡，人以为那张卡已经排进队。
    //   同理，「完成」/「驳回」是用户的签字，**创建时也不许直接落成终态**（与 move 同一道锁）。
    const status = String(args.status || '').trim()
    if (status) {
      if (SIGNOFF_STATUSES.has(status)) {
        throw new Error(
          `不能直接创建成「${status}」—— 那是用户的验收签字，新建的卡只能是草稿/待办/进行中这类。`,
        )
      }
      call.status = status
    }
    return { tool, args: call }
  }
  const id = String(args.id || '').trim()
  if (!id) throw new Error(action + ' 需要 id')
  if (action === 'move') {
    const status = String(args.status || '').trim()
    if (!status) throw new Error('move 需要 status')
    // 第一道锁：完成/驳回是用户的签字，agent 不许设（第二道在方寸本体）
    if (SIGNOFF_STATUSES.has(status)) {
      throw new Error(
        `「${status}」是用户的验收签字，agent 不能设。`
        + '最多移到「待验收」，然后由用户自己裁决 —— 这是治理层的锁，不要绕。',
      )
    }
    return { tool, args: { id, status } }
  }
  // update：只放模型真给了的字段
  const fields = {}
  for (const key of ['title', 'body', 'status', 'priority', 'type']) {    if (args[key] !== undefined && args[key] !== null && String(args[key]) !== '') {
      fields[key] = String(args[key])
    }
  }
  // update 也能带 status，同样要过闸
  if (fields.status && SIGNOFF_STATUSES.has(fields.status)) {
    throw new Error(
      `「${fields.status}」是用户的验收签字，agent 不能设。`
      + '要改状态请用 action=move 且只移到「待验收」。',
    )
  }
  if (Array.isArray(args.tags)) fields.tags = args.tags.map(String)
  // 2026-12-06（卡 51fab4c5）：附件路径随卡更新；不在插件里复制文件。
  if (Array.isArray(args.attachments)) fields.attachments = args.attachments.map(String)
  if (Object.keys(fields).length === 0) throw new Error('update 至少要给一个字段')
  return { tool, args: { id, fields } }
}

/**
 * 模型工具的 `parameters` 必须是**完整 JSON Schema**。
 *
 * 宿主（DSH）的 `tools.register` 只校验 `output.schema`，**不编译** parameters：
 * 我们交什么，它就原样发给 provider。若写成「字段名→子 schema」的扁平映射，
 * 等于把属性名摊到 schema 根部 —— 参数里只要有个叫 `title` 的，根上的 `title`
 * 就成了对象，而 JSON Schema 规定 `title` 必须是字符串，prefill 端直接 400，
 * 整轮对话连不上（2026-11-17 真机：Tool 9 的 title 撞保留字）。
 */
function objectParams(properties) {
  return { type: 'object', properties }
}

/**
 * 造两个工具定义。`deps.callTool` 注入是为了单测能替身（不起真管道）。
 * @param {{callTool: (name: string, args?: object) => Promise<any>}} deps
 */
export function buildTools(deps) {
  const callTool = deps.callTool
  const planningProjectOf = typeof deps.planningProjectOf === 'function' ? deps.planningProjectOf : null

  const tasksTool = {
    name: 'fangcun_tasks',
    description:
      'List 方寸 (tegula) task cards on this machine. Read-only. Use at the start of work that '
      + 'changes something, so decisions follow what is already recorded instead of memory. '
      + 'Returns id, title, status and project; cards that were rejected back to 待办 also carry '
      + '`rework: true` + `rejectReason` — read the reason (fangcun_card for the full card) before '
      + 'moving it back to 进行中. Capped; bodies stay on the board. Do not call it for chat or pure questions.',
    parameters: objectParams({
      status: {
        type: 'string',
        description: 'Only cards in this 方寸 status, e.g. 待办 / 进行中 / 待验收. Omit for all open cards.',
      },
      project: {
        type: 'string',
        description: 'Only cards of this project id, e.g. dsh-fangcun. Omit for every project.',
      },
      view: {
        type: 'string',
        enum: ['active', 'archive', 'all'],
        description: 'Which view to read. Defaults to active (unfinished cards).',
      },
    }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          connected: { type: 'boolean' },
          hint: { type: 'string' },
          total: { type: 'integer' },
          returned: { type: 'integer' },
          truncated: { type: 'boolean' },
          scope: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                status: { type: 'string' },
                project: { type: 'string' },
                // 2026-12-02：返工卡才带这两个（普通卡不带，省上下文）
                rework: { type: 'boolean' },
                rejectReason: { type: 'string' },
              },
              required: ["id","title","status","project"],
            },
          },
        },
        required: ["connected","hint","total","returned","truncated","scope","items"],
      },
      render: (_args, value) => {
        // 没连上时**不许报"0 张未结"** —— 那是撒谎，模型会去建重复的卡
        if (!value.connected) {
          return [{ type: 'text', text: '方寸未连接 —— 查不到待办（不是"没有卡"）。\n' + value.hint }]
        }
        const head = `方寸 · ${value.scope}：${value.total} 张未结`
          + (value.truncated ? `（只列出前 ${value.returned} 张，还有 ${value.total - value.returned} 张未显示）` : '')
        const lines = value.items.map((t) => `- ${t.id} [${t.status}] ${t.title}`
          + (t.rework ? ` · 返工（驳回理由：${t.rejectReason || '未写理由'}）` : ''))
        return [{ type: 'text', text: [head, ...lines].join('\n') }]
      },
    },
    async execute(args) {
      const view = String((args && args.view) || 'active')
      const project = String((args && args.project) || '').trim()
      const status = String((args && args.status) || '').trim()
      const call = { view }
      if (project) call.project = project
      if (status) call.status = status
      let raw
      try {
        raw = toolResultToJson(await callTool('list_tasks', call))
      } catch {
        // 方寸没开是常态（用户关掉它是正常动作），所以不抛；但**必须说清是"没连上"**，
        // 不能回一个空的 0 —— 那会让模型以为方寸里没有卡（0.4.1 的设计失误，11-17 修）。
        return shapeTasks([], { project }, false)
      }
      if (!Array.isArray(raw)) {
        // 方寸回了但形状不对（工具名改了 / 契约变了）：同样是"没拿到"，不是"没有卡"
        return shapeTasks([], { project }, false)
      }
      return shapeTasks(raw, { project }, true)
    },
    presentCall: (args) => ({ card: 'generic', title: '查方寸待办', kind: 'other', rawInput: args }),
  }

  const cardTool = {
    name: 'fangcun_card',
    description:
      'Read one 方寸 (tegula) task card by id, including its body. Read-only. '
      + 'The body is capped; when `bodyTruncated` is true, read the file on the board for the rest. '
      + 'Call it before changing or reporting on a specific card.',
    parameters: objectParams({
      id: {
        type: 'string',
        description: 'Exact 方寸 card id, e.g. task-20261107-004.',
      },
    }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          status: { type: 'string' },
          project: { type: 'string' },
          priority: { type: 'string' },
          body: { type: 'string' },
          bodyTruncated: { type: 'boolean' },
          bodyLength: { type: 'integer' },
          rejectReason: { type: 'string' },
          rejectedAt: { type: 'string' },
          rework: { type: 'boolean' },
          resultLog: { type: 'string' },
        },
        required: ["id","title","status","project","priority","body","bodyTruncated","bodyLength"],
      },
      render: (_args, value) => [{
        type: 'text',
        text: [
          `# ${value.title}`,
          `id=${value.id} status=${value.status} project=${value.project} priority=${value.priority}`,
          value.rework
            ? `⚠ 这张卡被驳回（${String(value.rejectedAt || '').slice(0, 10) || '时间不详'}）：${value.rejectReason || '未写理由'}`
            + ' —— 由 AI 处置：能重做就移回「进行中」并开工；方向已错就移「已取消」并写理由，别等用户。'
            : '',
          value.bodyTruncated ? `（正文 ${value.bodyLength} 字，此处只给前 ${value.body.length} 字）` : '',
          '',
          value.body,
        ].filter(Boolean).join('\n'),
      }],
    },
    async execute(args) {
      const id = String((args && args.id) || '').trim()
      if (!id) throw new Error('需要 id')
      let raw
      try {
        raw = toolResultToJson(await callTool('get_task', { id }))
      } catch (e) {
        // 读不到就说读不到（带 id），不抛堆栈
        return shapeCard({ ok: false, id, error: String((e && e.message) || e) })
      }
      return shapeCard(raw)
    },
    presentCall: (args) => ({ card: 'generic', title: '读方寸卡', kind: 'other', rawInput: args }),
  }

  const contextTool = {
    name: 'fangcun_context',
    description:
      'Load one 方寸 (tegula) project\'s background in a single call: charter (mission, goal, scenario, '
      + 'boundary), recent valid decisions, open cards, the FIXED memory core (a small curated block, hard-capped; '
      + 'full archival memories are NOT injected — use fangcun_memory_search / fangcun_memory_read on demand), AND where the last '
      + 'working round left off (latest execution log title + its next steps). Read-only. '
      + 'It also includes the per-project memory page (memory/projects/<id>.md): a draft / missing / stale page is '
      + 'labeled as such, never passed off as user-approved. '
      + 'AND code facts from git (HEAD sha + last commit subject + dirty working-tree count) so a card that says '
      + '"fixed" is not mistaken for what is actually committed — it says "not available" instead of "clean" when '
      + 'the project has no repo or git fails. '
      + 'AND settled old answers from the question bank (已答 / 否决 / 你自判 的旧题) so you do not re-ask them — '
      + 'call fangcun_input_gate before asking a new question. '
      + 'Call it BEFORE working on a project you have not seen in this conversation — it is how this '
      + 'project intends to become, what has already been decided, and what the previous round handed over. '
      + 'This is the 方寸 equivalent of calling project_charter + decision_list + list_tasks + list_logs + get_log '
      + 'separately: one call instead of many. '
      + 'Sections nobody has written come back empty and are listed in `missingSections`; do not invent them.',
    parameters: objectParams({
      project: {
        type: 'string',
        description: 'Exact 方寸 project id, e.g. fangcun-base / sitian / dsh-fangcun.',
      },
    }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          connected: { type: 'boolean' },
          hint: { type: 'string' },
          project: { type: 'string' },
          // 2026-12-05（卡 `日志下一步…9d9d959a`）：有日志 = continuation（只带原文）；
          // 没有日志 = full（项目是什么 + 手上有什么）。
          mode: { type: 'string', enum: ['full', 'continuation'] },
          handoff: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              status: { type: 'string' },
              created: { type: 'string' },
              chars: { type: 'integer' },
              truncated: { type: 'boolean' },
              text: { type: 'string' },
            },
            required: ["id","title","status","created","chars","truncated","text"],
          },
          mission: { type: 'string' },
          goal: { type: 'string' },
          scenario: { type: 'string' },
          boundary: { type: 'string' },
          missingSections: { type: 'array', items: { type: 'string' } },
          structureMapAgeDays: { type: 'integer' },
          decisions: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                text: { type: 'string' },
                date: { type: 'string' },
                status: { type: 'string' },
              },
              required: ["id","text","date","status"],
            },
          },
          decisionsTotal: { type: 'integer' },
          decisionsTruncated: { type: 'boolean' },
          cards: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                status: { type: 'string' },
              },
              required: ["id","title","status"],
            },
          },
          cardsTruncated: { type: 'boolean' },
          lastLog: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              status: { type: 'string' },
              created: { type: 'string' },
              nextSteps: { type: 'string' },
            },
            required: ["id","title","status","created","nextSteps"],
          },
          logsTotal: { type: 'integer' },
          memoryCore: { type: 'string' },
          memoryChars: { type: 'integer' },
          memoryBudget: { type: 'integer' },
          memoryArchived: { type: 'integer' },
          memoryTruncated: { type: 'boolean' },
          memoryEnabled: { type: 'boolean' },
          memoryUnavailable: { type: 'boolean' },
          // 2026-12-05（卡 项目记忆…8b256e2d）：这个项目自己的记忆（按项目 briefing），不只全局 core
          briefing: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                claim: { type: 'string' },
                type: { type: 'string' },
                confidence: { type: 'number' },
              },
              required: ["id","claim","type","confidence"],
            },
          },
          briefingUnavailable: { type: 'boolean' },
          briefingDisabled: { type: 'boolean' },
          // 2026-12-12：漏声明这一格 → 宿主按 `additionalProperties:false` 拒掉整次
          // `fangcun_context`（真机报错：value.projectMemory is not a declared property）。
          // 开工注入是记忆的**唯一消费点**，它一坏就等于整个记忆层没接上。
          projectMemory: {
            type: 'object',
            additionalProperties: false,
            properties: {
              missing: { type: 'boolean' },
              unavailable: { type: 'boolean' },
              status: { type: 'string' },
              updated: { type: 'string' },
              review: { type: 'string' },
              staleDays: { type: 'integer' },
              stale: { type: 'boolean' },
              chars: { type: 'integer' },
              truncated: { type: 'boolean' },
              text: { type: 'string' },
              hint: { type: 'string' },
            },
            required: ["missing","unavailable","status","updated","review","staleDays","stale","chars","truncated","text","hint"],
          },
          // 2026-12-14：代码事实（HEAD / 工作区脏文件数）。
          // 漏声明这一格同样会让宿主按 `additionalProperties:false` 拒掉整次调用 ——
          // 测试 ⑦d 会把返回体逐棵对 schema（曾经栽过 projectMemory 一次）。
          gitFacts: {
            type: 'object',
            additionalProperties: false,
            properties: {
              available: { type: 'boolean' },
              repo: { type: 'string' },
              branch: { type: 'string' },
              head: { type: 'string' },
              subject: { type: 'string' },
              committedAt: { type: 'string' },
              dirtyCount: { type: 'integer' },
              dirtyModified: { type: 'integer' },
              dirtyUntracked: { type: 'integer' },
              reason: { type: 'string' },
            },
            required: ["available","repo","branch","head","subject","committedAt","dirtyCount","dirtyModified","dirtyUntracked","reason"],
          },
          oldAnswers: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                ask: { type: 'string' },
                answer: { type: 'string' },
                status: { type: 'string' },
                source: { type: 'string' },
              },
              required: ["id","ask","answer","status","source"],
            },
          },
          oldAnswersTotal: { type: 'integer' },
          oldAnswersUnavailable: { type: 'boolean' },
        },
        required: ["connected","hint","project","mode","handoff","mission","goal","scenario","boundary","missingSections","structureMapAgeDays","decisions","decisionsTotal","decisionsTruncated","cards","cardsTruncated","lastLog","logsTotal","memoryCore","memoryChars","memoryBudget","memoryArchived","memoryTruncated","memoryEnabled","memoryUnavailable","briefing","briefingUnavailable","briefingDisabled","projectMemory","gitFacts","oldAnswers","oldAnswersTotal","oldAnswersUnavailable"],
      },
      render: (_args, value) => {
        if (!value.connected) {
          return [{ type: 'text', text: '方寸未连接 —— 拿不到项目背景。\n' + value.hint }]
        }
        const miss = value.missingSections.length
          ? `\n⚠ 章程缺这几节（**真没写，不许替它填**）：${value.missingSections.join(' / ')}`
          : ''
        const head = [
          `# 项目背景：${value.project}`,
          value.mission ? `使命：${value.mission}` : '',
          value.goal ? `目前目标：${value.goal}` : '',
          value.scenario ? `应用场景：${value.scenario}` : '',
          value.boundary ? `方针边界：${value.boundary}` : '',
          value.structureMapAgeDays > 0 ? `（结构地图最后核实：${value.structureMapAgeDays} 天前）` : '',
        ].filter(Boolean).join('\n') + miss
        // 代码事实（2026-12-14 · 卡 `1213-方寸还在丢东西--记不住项目司-e2df34de`）：
        // 上一棒顺着「未提交重写」做错了两小时。这一行给的是**磁盘上**的事实，
        // 不是卡里写的结论 —— 卡说「已修」不等于 HEAD 里有这套实现。
        // 读不到时明说「没拉到」，绝不写成「工作区脏 0 文件」。
        const facts = value.gitFacts && value.gitFacts.available
          ? '\n\n代码事实：HEAD=' + value.gitFacts.head
            + '（' + (value.gitFacts.subject || '无提交标题') + '）· 工作区脏 ' + value.gitFacts.dirtyCount + ' 文件'
            + (value.gitFacts.dirtyCount > 0
              ? '\n（其中已跟踪改动 ' + (value.gitFacts.dirtyModified >= 0 ? value.gitFacts.dirtyModified : '?')
                + ' · 未跟踪 ' + (value.gitFacts.dirtyUntracked >= 0 ? value.gitFacts.dirtyUntracked : '?')
                + '。卡里写的「已修」可能只在这堆改动里，也可能反过来盖掉了已提交的好版本；开工前先看 git status。）'
              : '')
          : '\n\n代码事实：（没拉到 —— ' + ((value.gitFacts && value.gitFacts.reason) || '未知原因')
            + '；别据此说「工作区干净」。）'
        const dec = value.decisions.length
          ? '\n\n## 最近有效决策\n' + value.decisions
            .map((d) => `- ${d.id}${d.date ? ' ' + d.date : ''} ${d.text}`).join('\n')
            + (value.decisionsTruncated ? `\n（共 ${value.decisionsTotal} 条，只列前 ${value.decisions.length} 条）` : '')
          : ''
        const cards = value.cards.length
          ? '\n\n## 手上还有的活\n' + value.cards
            .map((c) => `- ${c.id} [${c.status}] ${c.title}`).join('\n')
            + (value.cardsTruncated ? `\n（卡还有更多，只列前 ${value.cards.length} 张）` : '')
          : ''
        // 2026-12-05：有日志时走「续接注入」——只放原文 + 拆四样，不再重复 lastLog 摘要。
        const log = value.mode === 'continuation'
          ? ''
          : (value.lastLog && value.lastLog.title
            ? [
              '',
              '',
              '## 上次做到哪（最近一条执行日志，**不是任务卡**）',
              `- ${value.lastLog.id} [${value.lastLog.status}] ${value.lastLog.title}`
                + (value.lastLog.created ? ` · ${value.lastLog.created}` : ''),
              value.lastLog.nextSteps ? `- 它留下的 bug / 反馈 / 指示（用户逐条记的，**按它做**）：${value.lastLog.nextSteps}` : '- （那条日志没写 bug / 反馈 / 指示）',
              value.logsTotal > 1 ? `（这个项目共 ${value.logsTotal} 条相关日志，只取最新一条）` : '',
            ].filter((x, i) => i < 2 || x).join('\n')
            : '')
        // 续接注入：原文 + 四样。没有卡墙、没有决策清单 —— 那些是"项目是什么"，
        // 不是"上一轮干到哪"；要它们时 agent 自己调 project_charter / decision_list。
        const handoff = value.mode === 'continuation' && value.handoff && value.handoff.text
          ? [
            '',
            '',
            '## 上次做到哪（最近一条执行日志**原文**，不是任务卡）',
            value.handoff.title
              ? `- ${value.handoff.id} [${value.handoff.status}] ${value.handoff.title}`
                + (value.handoff.created ? ` · ${value.handoff.created}` : '')
              : '',
            '',
            value.handoff.text,
            '',
            value.handoff.truncated
              ? `（这条日志原文共 ${value.handoff.chars} 字，上面只带前 6000 字；要全文用 fangcun_log 读。）`
              : '',
            '',
            '## 开工第一句先拆四样（缺一件算没做完）',
            '1. 上次做到哪（一句话）',
            '2. 下一步动作：**先逐条对照上面的 bug / 反馈 / 指示，该修的直接修**（它们是用户写的要求，不是背景笔记）；',
            '   再补一条最小可执行的动作。只有与正文/上轮总结**冲突**的旧计划才作废，别把整节都当"过时"跳过。',
            '3. 证据在哪（文件路径 / 卡 id / 日志 id）',
            '4. 怎么算做完（`cmd:` / `str:` / `num:` 之一）',
            '',
            '「bug / 反馈 / 指示」是用户逐条写的**要求**：能修的先修，别跳过；只有明确过时的旧计划（与正文/上轮总结冲突）才不作数。**不确定就停下问**。',
          ].join('\n')
          : ''
        const mem = value.memoryEnabled === false
          ? '\n\n## 记忆核心（已关闭）\n'
            + '- 在方寸 → 设置 → 通用 → 记忆 里开启；数据还在，记忆页照常可看可管。'
          : value.memoryUnavailable
            ? '\n\n## 记忆核心（固定注入）\n'
              + '- （**没拉到记忆核心**：方寸版本可能还没有 `memory_core`，或记忆读口失败。'
              + '这不等于没有记忆 —— 别据此说"这个项目没踩过坑"。）'
            : value.memoryCore
              ? '\n\n## 记忆核心（固定注入，上限 ' + value.memoryBudget + ' 字 · 当前 ' + value.memoryChars + ' 字）\n'
                + value.memoryCore
                + (value.memoryTruncated ? `\n（核心超过 ${value.memoryBudget} 字，已截断；请减少钉住条目或精简 core.manual.md）` : '')
                + `\n\n（另有 ${value.memoryArchived} 条归档记忆，**不自动注入**；要细节用 fangcun_memory_search / fangcun_memory_read。）`
              : '\n\n## 记忆核心（固定注入）\n- （memory/core.md 还没写；归档有 '
                + value.memoryArchived + ' 条，按需 fangcun_memory_search —— 不是没有记忆。）'
        // 项目自己的记忆：排在全局核心前面（"这个项目的规矩"优先于"通用坑"）
        const brief = value.briefingDisabled
          ? '\n\n## 这个项目的记忆（**已关闭**）\n'
            + '- 在方寸 → 设置 → 通用 → 记忆 里开启「按项目开工简报」；数据还在，记忆页照常可看。'
          : value.briefingUnavailable
            ? '\n\n## 这个项目的记忆（**没拉到**）\n'
              + '- briefing 读口失败：这不等于没有记忆，别据此说"这个项目没规矩"。'
            : (Array.isArray(value.briefing) && value.briefing.length)
              ? '\n\n## 这个项目的记忆（按项目，不只全局核心）\n'
                + value.briefing.map((x) => `- ${x.type ? '[' + x.type + '] ' : ''}${x.claim}`).join('\n')
                + '\n（只给 claim；要原文/证据用 fangcun_memory_read。）'
              : ''
        // 每项目一页项目记忆（2026-12-11）：放在简报与全局核心之前。
        // 缺页 / 草稿 / 过期分开说；草稿不冒充用户拍板。
        const pm = value.projectMemory || {}
        const pmStatus = String(pm.status || '')
        // 页面自带 `# 方寸 · 项目记忆`；注入时去掉它并把 `##` 降成 `###`，
        // 否则会在 `## 项目记忆（每个项目一页）` 下面再冒出一个 H1，层级乱掉。
        const pmBody = String(pm.text || '')
          .replace(/^#\s+[^\n]*\r?\n+/, '')
          .replace(/^## /gm, '### ')
        const pmBlock = pm.unavailable
          ? '\n\n## 项目记忆（每个项目一页）\n'
            + '- （**没拉到**：方寸版本可能还没有 `project_memory`，或读口失败。'
            + '这不等于没有项目记忆 —— 别据此说“这个项目没有历史”。）'
          : pm.missing
            ? '\n\n## 项目记忆（每个项目一页）\n'
              + '- （**这个项目还没有项目记忆页**：这是缺，不是“没有历史”。'
              + '先运行 `python scripts/gen-project-memory.py --project ' + value.project + '` 生成草稿，或让用户补；'
              + '不要拿项目名替它编。）'
            : pm.text
              ? '\n\n## 项目记忆（每个项目一页' + (pmStatus ? ' · 状态：' + pmStatus : '') + '）\n'
                + (pm.stale ? `⚠ 最后核实 ${pm.staleDays} 天前，可能过期；先核实现状。\n` : '')
                + pmBody
                + (pm.truncated ? '\n（项目记忆超长已截断；要全文读 `memory/projects/` 下对应的页。）' : '')
                + (pm.hint ? '\n（' + pm.hint + '）' : '')
              : ''
        const old = value.oldAnswersUnavailable
          ? '\n\n## 旧答（已答过的问卷题 · 不要再问）\n'
            + '- （**没拉到旧答**：方寸版本可能还不支持 input_gate 列表，或读口失败。'
            + '这不等于没有旧答 —— 要问新问题前先 fangcun_input_gate 查一下。）'
          : value.oldAnswers.length
            ? '\n\n## 旧答（已答过的问卷题 · 不要再问）\n'
              + value.oldAnswers
                .map((x) => `- ${x.id} · ${x.ask} → ${x.answer}（${x.status}${x.source ? ' · ' + x.source : ''}）`)
                .join('\n')
              + (value.oldAnswersTotal > value.oldAnswers.length
                ? `\n（共 ${value.oldAnswersTotal} 条已定案旧题，只列最近 ${value.oldAnswers.length} 条；要全量用 fangcun_qn_list / fangcun_qn_get。）`
                : '')
              + '\n- 问新问题之前先调 fangcun_input_gate（project + ask）：blocked=true 就照旧答办、不重问；conflict=true 就亮红两侧来源让用户拍板。'
            : '\n\n## 旧答（已答过的问卷题 · 不要再问）\n'
              + '- （题库里还没有已答 / 否决 / 你自判的旧题 —— 不是“没有历史”，是题库里没有已定案条目）'
        return [{ type: 'text', text: head + facts + pmBlock + old + handoff + dec + cards + log + brief + mem }]
      },
    },
    async execute(args) {
      const project = String((args && args.project) || '').trim()
      if (!project) throw new Error('需要 project')
      // 九处**并行**拉：串行会慢九倍，而且九处互不依赖
      const [charterRaw, decisionsRaw, tasksRaw, logsRaw, memoriesRaw, briefingRaw, projectMemoryRaw, gitFactsRaw, oldAnswersRaw] = await Promise.all([
        callTool('project_charter', { project }).then((x) => ({ ok: true, v: toolResultToJson(x) })).catch((e) => ({ ok: false, e })),
        callTool('decision_list', { project, limit: MAX_DECISIONS }).then((x) => ({ ok: true, v: toolResultToJson(x) })).catch((e) => ({ ok: false, e })),
        callTool('list_tasks', { view: 'active', project }).then((x) => ({ ok: true, v: toolResultToJson(x) })).catch((e) => ({ ok: false, e })),
        callTool('list_logs', { project, limit: MAX_LOGS }).then((x) => ({ ok: true, v: toolResultToJson(x) })).catch((e) => ({ ok: false, e })),
        // 记忆那一处是 2026-11-19 加的；老版方寸没有这个工具时它会失败，
        // 但**不能因此把整个 context 判成没连上** —— 记忆读不到要单独说。
        // 只拉**固定核心**，不拉归档（抄 Letta core + Claude just-in-time）。
        callTool('memory_core', {}).then((x) => ({ ok: true, v: toolResultToJson(x) })).catch((e) => ({ ok: false, e })),
        // 2026-12-05：项目自己的记忆（不是全局 core）—— 每个项目一段 briefing，按项目注入。
        callTool('memory_briefing', { project }).then((x) => ({ ok: true, v: toolResultToJson(x) })).catch((e) => ({ ok: false, e })),
        // 2026-12-11：每项目一页项目记忆（一页 = 是什么/到哪/产物/边界/下一步）。
        // 老版方寸没有这个工具时会失败；单独标 unavailable，不冒充“没有项目记忆”。
        callTool('project_memory', { project }).then((x) => ({ ok: true, v: toolResultToJson(x) })).catch((e) => ({ ok: false, e })),
        // 2026-12-14（卡 `1213-方寸还在丢东西--记不住项目司-e2df34de`）：代码事实。
        // 老版方寸没有这个工具 → 单独标 unavailable，不冒充“工作区干净”。
        callTool('git_facts', { project }).then((x) => ({ ok: true, v: toolResultToJson(x) })).catch((e) => ({ ok: false, e })),
        // 2026-12-23（硬骨头 1）：已定案旧答摘要（只读；老版方寸没有 input_gate 列表口 → unavailable）
        callTool('input_gate', { project, list: true }).then((x) => ({ ok: true, v: toolResultToJson(x) })).catch((e) => ({ ok: false, e })),
      ])
      // 全部**九处**都失败才算"没连上"
      const allFailed = !charterRaw.ok && !decisionsRaw.ok && !tasksRaw.ok && !logsRaw.ok
        && !memoriesRaw.ok && !briefingRaw.ok && !projectMemoryRaw.ok && !gitFactsRaw.ok && !oldAnswersRaw.ok
      if (allFailed) return shapeContext({}, project, false)
      const decisions = decisionsRaw.ok && decisionsRaw.v && Array.isArray(decisionsRaw.v.decisions)
        ? decisionsRaw.v.decisions
        : (decisionsRaw.ok && Array.isArray(decisionsRaw.v) ? decisionsRaw.v : [])
      const logs = logsRaw.ok && Array.isArray(logsRaw.v) ? logsRaw.v.slice(0, MAX_LOGS) : []
      // `list_logs` 不返回下一步 —— 那要 `get_log`。只为**最新一条**补这一跳：
      // 多一跳换"上次做到哪 / 下一步是什么"，这是整个工具最值钱的一格。
      let handoff = null
      if (logs.length && logs[0] && logs[0].id) {
        try {
          const full = toolResultToJson(await callTool('get_log', { id: String(logs[0].id) }))
          if (full && typeof full === 'object') {
            logs[0] = { ...logs[0], nextSteps: full.nextSteps || '' }
            // 2026-12-05（卡 `日志下一步…9d9d959a`）：续接注入要的是**原文**（正文 + 下一步），
            // 不是标题摘要 —— 只给标题，新会话还是得重建上下文。
            const content = String(full.content || '').trim()
            const next = String(full.nextSteps || '').trim()
            const text = [content, next ? `\n\n## 上轮留下的 bug / 反馈 / 指示（用户逐条记的；**按它做**）\n${next}` : ''].join('').trim()
            handoff = {
              id: String(full.id || logs[0].id),
              title: String(full.title || logs[0].title || ''),
              status: String(full.status || logs[0].status || ''),
              created: String(full.created || logs[0].created || ''),
              text,
            }
          }
        } catch { /* 拿不到下一步不算失败：标题与状态已经够指路了 */ }
      }
      // 只有**真拿到 text 字符串**才算核心读到了；老版方寸没有这个工具、
      // 或工具回 `{ok:false}` 时，都不能被渲染成"这个项目没有记忆"。
      const memoryOk = !!(memoriesRaw.ok && memoriesRaw.v && typeof memoriesRaw.v.text === 'string')
      const mv = memoryOk ? memoriesRaw.v : {}
      // briefing 与 core 是两条独立读口：一条失败不冒充另一条"没有"。
      const briefV = briefingRaw.ok ? briefingRaw.v : null
      const briefItems = Array.isArray(briefV) ? briefV : (briefV && Array.isArray(briefV.items) ? briefV.items : [])
      return shapeContext({
        charter: charterRaw.ok ? charterRaw.v : {},
        decisions,
        tasks: tasksRaw.ok ? tasksRaw.v : [],
        logs,
        // 2026-12-05：有原文时走续接注入（见 shapeContext 头注）
        handoff,
        briefing: briefItems,
        briefingUnavailable: !briefingRaw.ok,
        briefingDisabled: !!(briefV && briefV.subEnabled === false),
        // 2026-12-11：项目记忆页；缺页/草稿/过期由 shapeContext 分三态渲染
        projectMemory: projectMemoryRaw.ok ? projectMemoryRaw.v : null,
        projectMemoryUnavailable: !projectMemoryRaw.ok,
        // 2026-12-14：代码事实（HEAD / 工作区脏文件数）；读不到时 shapeContext 渲染「没拉到」
        gitFacts: gitFactsRaw.ok ? gitFactsRaw.v : null,
        gitFactsUnavailable: !gitFactsRaw.ok,
        // 2026-12-23：旧答摘要；失败时 unavailable，不冒充“没有旧答”
        oldAnswers: oldAnswersRaw.ok && oldAnswersRaw.v && Array.isArray(oldAnswersRaw.v.answers)
          ? oldAnswersRaw.v.answers
          : [],
        oldAnswersTotal: oldAnswersRaw.ok && oldAnswersRaw.v ? Number(oldAnswersRaw.v.total) || 0 : 0,
        oldAnswersUnavailable: !oldAnswersRaw.ok,
        memoryCore: memoryOk ? String(mv.text || '') : '',
        memoryChars: memoryOk ? Number(mv.chars) || 0 : 0,
        memoryBudget: memoryOk ? Number(mv.budget) || 3000 : 3000,
        memoryArchived: memoryOk ? Number(mv.archived) || 0 : 0,
        memoryTruncated: memoryOk ? mv.truncated === true : false,
        // 老版方寸没有 enabled 字段 → 缺省按开；只有显式 false 才是用户关了
        memoryEnabled: memoryOk ? mv.enabled !== false : true,
      }, project, true, memoryOk)
    },
    presentCall: (args) => ({ card: 'generic', title: '读项目背景', kind: 'other', rawInput: args }),
  }

  const writeTool = {
    name: 'fangcun_write',
    description:
      'Write to 方寸 (tegula). Three families:\n'
      + '· CARD: create / update / move a task card — the ONLY way this plugin writes cards, and it writes only what '
      + 'you pass. Move a finished card to 待验收 and let the human sign it off; never set 完成 or 驳回.\n'
      + '· PROPOSE: qn_propose (questionnaire) / decision_propose / stage_plan_propose / smap_propose. All four land as '
      + 'drafts the user must approve; none can approve itself. Use them instead of asking in chat and losing the answer.\n'
      + '· FLAG: flag_add records "waiting on whom" in task-data/flags.yaml — the relation only, never a card status; '
      + 'closing a flag is the user\'s click. target: 项目:<id> / 外部:<name> / 人:<name>.',
    parameters: objectParams({
      action: {
        type: 'string',
        enum: ['create', 'update', 'move', 'qn_propose', 'decision_propose', 'stage_plan_propose', 'smap_propose', 'flag_add'],
        description: 'create/update/move card | qn_propose | decision_propose | stage_plan_propose | smap_propose | flag_add.',
      },
      id: {
        type: 'string',
        description: 'Card id. Required for update and move.',
      },
      title: { type: 'string', description: 'Card title (create) / deck title (qn_propose) / stage title (stage_plan_propose).' },
      body: { type: 'string', description: 'Card body in Markdown.' },
      status: {
        type: 'string',
        description:
          'Target status for move, e.g. 待验收. 完成 and 驳回 are the user\'s sign-off and are rejected.',
      },
      priority: { type: 'string', description: '高 / 中 / 低.' },
      project: { type: 'string', description: 'Project id (create / qn_propose / decision_propose / smap_propose).' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Tags.' },
      type: {
        type: 'string',
        description: 'create/update: card type. 定向规划的备忘用 `plan-memo`（不进任务列表，进作战计划的「规划备忘」）。',
      },
      attachments: {
        type: 'array',
        items: { type: 'string' },
        description: 'create/update: 规划附件路径（相对数据根，如 task-data/plans/_attachments/<planId>/x.png）。文件复制由方寸主进程做，插件只传路径。',
      },
      // ── qn_propose ──────────────────────────────────────────────────
      deck: { type: 'string', description: 'qn_propose: file stem (omit to derive from title). Never overwrites.' },
      boundary: { type: 'string', description: 'qn_propose: 使用边界 sentence for the deck.' },
      glossary: {
        type: 'array',
        description: 'qn_propose: 【术语】term → plain translation (at least one). 六样之六.',
        items: {
          type: 'object',
          properties: { term: { type: 'string' }, plain: { type: 'string' } },
          required: ['term', 'plain'],
        },
      },
      questions: {
        type: 'array',
        description: 'qn_propose: questions in order. Every one needs id, ≥2 options (each with a cost `d`), a `line`, '
          + 'an `opinion` (name one recommended option + why + a number/path), a `now` (现状) and a `notAnswer` (不答的代价); '
          + 'every option also needs `daily` (日常后果) and `rollback` (可回滚).',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'S1 / M2 — letters + digits, unique.' },
            nav: { type: 'string', description: 'Short nav name.' },
            ask: { type: 'string', description: 'The question itself.' },
            options: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  k: { type: 'string', description: 'A / B / C' },
                  t: { type: 'string', description: 'Option title' },
                  d: { type: 'string', description: 'What it is + what it costs (required).' },
                  daily: { type: 'string', description: '【日常后果】what the user sees tomorrow after picking it (required).' },
                  rollback: { type: 'string', description: '【可回滚】how to switch back + what is lost (required).' },
                },
                required: ['k', 't', 'd', 'daily', 'rollback'],
              },
            },
            now: { type: 'string', description: '【现状】what happens now by default, with a real example (required).' },
            notAnswer: { type: 'string', description: '【不答的代价】what happens if left unanswered (required).' },
            look: { type: 'string', description: '【看一眼】reference / entry point.' },
            src: { type: 'string', description: '【出处】where the evidence comes from.' },
            line: { type: 'string', description: '【验收线】what counts as a violation after choosing (required).' },
            opinion: {
              type: 'string',
              description: '【意见】name ONE option key (B：… / 选 B) + why + at least one number or path (required). '
                + '“都行/看你” is rejected.',
            },
          },
          required: ['id', 'options', 'line', 'opinion', 'now', 'notAnswer'],
        },
      },
      // ── decision_propose ────────────────────────────────────────────
      content: { type: 'string', description: 'decision_propose: what was decided (one sentence).' },
      source: { type: 'string', description: 'decision_propose: where it came from (quote / deck / evidence) — required.' },
      scope: { type: 'string', description: 'decision_propose: 生效范围 (本卷 / 全局 / a project id).' },
      landing: { type: 'string', description: 'decision_propose: 落地 (task id / commit / 不做(理由)).' },
      agent: { type: 'string', description: 'Who proposes (smap_propose / decision_propose).' },
      // ── stage_plan_propose ──────────────────────────────────────────
      file: { type: 'string', description: 'stage_plan_propose: plan file name, e.g. fangcun-base.md.' },
      stageId: { type: 'string', description: 'stage_plan_propose: e.g. P8 (omit for the next free number).' },
      what: { type: 'string', description: 'stage_plan_propose: one-sentence scope.' },
      approach: { type: 'array', items: { type: 'string' }, description: 'stage_plan_propose: 技术方案 bullets (required).' },
      copyRows: {
        type: 'array',
        description: 'stage_plan_propose: 照抄点 rows [["项","来源","原文"], …] (required; header row optional).',
        items: { type: 'array', items: { type: 'string' } },
      },
      criteria: {
        type: 'array',
        items: { type: 'string' },
        description: 'stage_plan_propose: 判据 lines (required). Each MUST start with cmd: / str: / num: / file:.',
      },
      // ── smap_propose ────────────────────────────────────────────────
      mapText: { type: 'string', description: 'smap_propose: new 结构地图 body; must contain 最后核实：YYYY-MM-DD.' },
      reason: { type: 'string', description: 'smap_propose: what you actually scanned (files/dirs).' },
      // ── flag_add（2026-12-06 · 项目级「在等谁」）────────────────────
      subject: { type: 'string', description: 'flag_add: 谁在等（项目 id 或卡 id，必须存在）.' },
      kind: { type: 'string', description: 'flag_add: waiting（默认，在等谁）或 parked（搁置）.' },
      target: { type: 'string', description: 'flag_add: 等谁 —— 项目:<id或名> / 外部:<名> / 人:<名>（waiting 必填）.' },
      note: { type: 'string', description: 'flag_add: 为什么等 / 一句补充.' },
    }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          tool: { type: 'string' },
          result: { type: 'string' },
        },
        required: ["ok","action","tool","result"],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `方寸 · ${value.action} 成功（${value.tool}）`
          : `方寸 · ${value.action} 失败：${value.result}`,
      }],
    },
    async execute(args) {
      const action = String((args && args.action) || '').trim()
      const call = writeCallOf(args)   // 参数不全会在这里抛，模型能看到原因
      let raw
      try {
        raw = toolResultToJson(await callTool(call.tool, call.args))
      } catch (e) {
        // 连不上/超时也如实回，不假装写进去了；**并且给下一步**
        // （与读工具的 `hint` 同一口径：缺什么说什么，别让模型自己猜）
        return {
          ok: false,
          action,
          tool: call.tool,
          result: String((e && e.message) || e) + '\n' + OFFLINE_HINT,
        }
      }
      const ok = !(raw && raw.ok === false)
      return {
        ok,
        action,
        tool: call.tool,
        result: ok ? JSON.stringify(raw).slice(0, MAX_BODY) : String((raw && raw.error) || JSON.stringify(raw)),
      }
    },
    presentCall: (args) => ({ card: 'generic', title: '写方寸', kind: 'other', rawInput: args }),
  }

  // ── 问口一等（2026-12-06 · P24）────────────────────────────────────
  // 为什么单独给四个工具，而不是只留 `fangcun_write.action=qn_propose`：
  // 工具表是模型看得见的"能力面"。问卷只藏在 action 枚举里 = 模型不知道"问"是一等动作。
  // 实测依据：卡 91f13342（500 条插件日志 / 14 个会话，问卷类调用 0 次）。
  // 四个口与方寸 MCP 的 qn_* 一一对应，只转发，不重写校验；方寸那边仍会再判一次。
  const qnOutput = {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean' },
        connected: { type: 'boolean' },
        text: { type: 'string' },
      },
      required: ['ok', 'connected', 'text'],
    },
    render: (_args, value) => [{ type: 'text', text: value.text }],
  }

  /** 问卷四口共用的转发：连不上要说“没连上”，不许回一个空的“没有问卷”。 */
  async function runQnTool(toolName, args, offlineText) {
    try {
      const raw = toolResultToJson(await callTool(toolName, args))
      const text = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2)
      // 2026-12-22（卡 44e98f19）：30 题卷此前在这里被 MAX_BODY=4000 静默切成半份 JSON，
      // AI 只拿到 Q1–Q14 还以为读全了。问卷读口不再直接切片；超过上限必须明确说
      // “没读完”，并让调用方用 view=answers 或 offset/limit 分页。
      const QN_BODY_MAX = 200000
      if (text.length > QN_BODY_MAX) {
        const truncatedNote = {
          ok: true,
          connected: true,
          truncated: true,
          hint: `问卷返回太长（${text.length} 字），已拒绝静默截断；请用 view=answers 或 offset/limit 分页再读。`,
        }
        return { ok: true, connected: true, text: JSON.stringify(truncatedNote, null, 2) }
      }
      return {
        ok: !(raw && raw.ok === false),
        connected: true,
        text,
      }
    } catch {
      return { ok: false, connected: false, text: offlineText + '\n' + OFFLINE_HINT }
    }
  }

  const qnListTool = {
    name: 'fangcun_qn_list',
    description:
      'List 方寸 (tegula) questionnaires on this machine, and the next ≤6 questions from the question bank. '
      + 'Call it BEFORE asking the user a multi-option question in chat: if a deck is already waiting, '
      + 'let them answer it instead of re-asking the same tradeoff in prose. Approved decks must be read in full with '
      + 'fangcun_qn_get (view="answers" reads a 30-question answer list at once; truncated=true means use nextCursor/offset). Read-only.',
    parameters: objectParams({
      project: { type: 'string', description: 'Project id, e.g. fangcun-base. Omit for every project.' },
      batch: { type: 'integer', description: 'How many bank questions to preview (default 6).' },
    }),
    output: qnOutput,
    async execute(args) {
      const a = {}
      if (args && args.project) a.project = String(args.project)
      if (args && args.batch !== undefined) a.batch = Number(args.batch)
      return runQnTool('qn_list', a, '方寸未连接 —— 查不到问卷（不是“没有问卷”）。')
    },
    presentCall: (args) => ({ card: 'generic', title: '查方寸问卷', kind: 'other', rawInput: args }),
  }

  const qnGetTool = {
    name: 'fangcun_qn_get',
    description:
      'Read one 方寸 (tegula) questionnaire by deck name: questions, the user\'s picks / amendments / ask-backs, '
      + 'and whether the deck is approved. Use after fangcun_qn_list. Do NOT re-ask questions that are already answered; '
      + 'the user\'s words are the source of truth. For long decks use view="answers" for the short answer list '
      + '(id / kind / k / text / option / amended) or page either view with offset / limit '
      + '(default limit 50, max 200). The result reports total / returned / truncated / nextCursor — truncated=true means more '
      + 'remain; never treat one page as the whole deck.',
    parameters: objectParams({
      deck: { type: 'string', description: 'Deck name from fangcun_qn_list.' },
      view: { type: 'string', enum: ['full', 'answers'], description: 'answers = short answer-only rows; full = questions with ask/options. Default full.' },
      offset: { type: 'integer', minimum: 0, description: 'Zero-based row offset for paging (default 0).' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Rows per page (default 50; max 200).' },
    }),
    output: qnOutput,
    async execute(args) {
      const deck = String((args && args.deck) || '').trim()
      if (!deck) throw new Error('fangcun_qn_get 需要 deck（先用 fangcun_qn_list 查卷名）')
      const a = { deck }
      if (args && args.view) a.view = String(args.view)
      if (args && Number.isFinite(Number(args.offset))) a.offset = Math.max(0, Math.floor(Number(args.offset)))
      if (args && Number.isFinite(Number(args.limit))) a.limit = Math.min(200, Math.max(1, Math.floor(Number(args.limit))))
      return runQnTool('qn_get', a, '方寸未连接 —— 读不到这一卷（不是“卷不存在”）。')
    },
    presentCall: (args) => ({ card: 'generic', title: '读方寸问卷', kind: 'other', rawInput: args }),
  }

  const inputGateTool = {
    name: 'fangcun_input_gate',
    description:
      'Before asking the user a question / turning a topic into a card or plan: check whether this project ALREADY settled it. '
      + 'Searches 方寸 题库 (已答 / 否决 / 你自判 的旧题) and effective decisions. '
      + 'Returns blocked=true + the old answer + source (bank:Q-… / decision:D-…) when the same question was answered before — '
      + 'do NOT re-ask it. Similar hits are listed. Pass proposed (your intended answer) to check for a conflict: '
      + 'conflict=true means your answer disagrees with the old one — show both sides and ask the user for a ruling; '
      + 'never overwrite the old answer. Read-only. Before 出卷 also use fangcun_qn_list; exact duplicates are refused.',
    parameters: objectParams({
      project: { type: 'string', description: 'Project id, e.g. fangcun-base.' },
      ask: { type: 'string', description: 'The question you are about to ask / the topic to check.' },
      proposed: { type: 'string', description: 'Optional: the answer/choice you intend to give (conflict check).' },
    }),
    output: qnOutput,
    async execute(args) {
      const project = String((args && args.project) || '').trim()
      const ask = String((args && args.ask) || '').trim()
      if (!project || !ask) throw new Error('fangcun_input_gate 需要 project 与 ask（查哪道题在哪个项目里已答过）')
      const a = { project, ask }
      if (args && args.proposed !== undefined && args.proposed !== null && String(args.proposed).trim()) {
        a.proposed = String(args.proposed)
      }
      return runQnTool('input_gate', a, '方寸未连接 —— 旧答查不到（不是“没有旧答”）。')
    },
    presentCall: (args) => ({ card: 'generic', title: '查旧答 / 用前检索', kind: 'other', rawInput: args }),
  }

  const qnProposeTool = {
    name: 'fangcun_qn_propose',
    description:
      'Ask the user a 方寸 (tegula) questionnaire. Use it when ≥2 things need their ruling, a decision is '
      + 'irreversible, or it depends on external conditions — then STOP and wait for answers. '
      + 'Every question needs an id, ≥2 options (each with a cost `d`), and a `line` (what counts as a violation '
      + 'after choosing). The deck lands as a draft the user must answer and approve; this tool cannot approve itself.',
    parameters: objectParams({
      title: { type: 'string', description: 'Deck title (one sentence: what tradeoff is being decided).' },
      deck: { type: 'string', description: 'File stem (omit to derive from title). Never overwrites.' },
      project: { type: 'string', description: 'Project id, e.g. fangcun-base.' },
      boundary: { type: 'string', description: '使用边界 sentence for the deck.' },
      glossary: {
        type: 'array',
        description: '【术语】term → plain translation (at least one). 六样之六.',
        items: {
          type: 'object',
          properties: { term: { type: 'string' }, plain: { type: 'string' } },
          required: ['term', 'plain'],
        },
      },
      questions: {
        type: 'array',
        description: 'Questions in order. Each: {id, nav?, ask, options:[{k,t,d,daily,rollback}], line, opinion, now, notAnswer}.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            nav: { type: 'string' },
            ask: { type: 'string' },
            options: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  k: { type: 'string' },
                  t: { type: 'string' },
                  d: { type: 'string', description: 'What it is + what it costs (required).' },
                  daily: { type: 'string', description: '【日常后果】what the user sees tomorrow after picking it (required).' },
                  rollback: { type: 'string', description: '【可回滚】how to switch back + what is lost (required).' },
                },
                required: ['k', 't', 'd', 'daily', 'rollback'],
              },
            },
            now: { type: 'string', description: '【现状】what happens now by default, with a real example (required).' },
            notAnswer: { type: 'string', description: '【不答的代价】what happens if left unanswered (required).' },
            opinion: {
              type: 'string',
              description: '【意见】name ONE option key (B：… / 选 B) + why + at least one number or path. '
                + 'Required when ≥2 options; “都行/看你” is rejected.',
            },
            look: { type: 'string' },
            src: { type: 'string' },
            line: { type: 'string' },
          },
          required: ['id', 'options', 'line', 'opinion', 'now', 'notAnswer'],
        },
      },
    }),
    output: qnOutput,
    async execute(args) {
      // 复用 writeCallOf 的同一套硬校验（缺 id / 选项 <2 / 缺代价 / 缺验收线 → 当场抛）
      const call = writeCallOf({ ...(args || {}), action: 'qn_propose' })
      return runQnTool(call.tool, call.args, '方寸未连接 —— 试卷没有落盘（不是“已经出好了”）。')
    },
    presentCall: (args) => ({ card: 'generic', title: '出方寸问卷', kind: 'other', rawInput: args }),
  }

  const qnBankImportTool = {
    name: 'fangcun_qn_bank_import',
    description:
      'Import candidate questions into the 方寸 (tegula) question bank before turning them into a deck. '
      + 'Questions already decided are NOT overwritten (they come back as conflicts). '
      + 'Use fangcun_qn_list afterwards to pick the next ≤6 questions.',
    parameters: objectParams({
      project: { type: 'string', description: 'Project id.' },
      source: { type: 'string', description: 'Where these questions came from (file / card / conversation).' },
      questions: {
        type: 'array',
        description: 'Each item: {ask, line?}. Empty is rejected.',
        items: {
          type: 'object',
          properties: {
            ask: { type: 'string' },
            line: { type: 'string' },
          },
          required: ['ask'],
        },
      },
    }),
    output: qnOutput,
    async execute(args) {
      const questions = Array.isArray(args && args.questions) ? args.questions : []
      if (!questions.length) throw new Error('fangcun_qn_bank_import 需要 questions（至少一条）')
      const a = { questions }
      if (args.project) a.project = String(args.project)
      if (args.source) a.source = String(args.source)
      return runQnTool('qn_bank_import', a, '方寸未连接 —— 题库没有写入（不是“已经入队”）。')
    },
    presentCall: (args) => ({ card: 'generic', title: '导入方寸题库', kind: 'other', rawInput: args }),
  }

  /**
   * 日志列表。**为什么先于卡写口补齐**：暮雨 2026-11-17
   * 「真正派活最常用的是从日志走，之前因为不透明等原因砍掉了」——
   * 也就是说日志是派活的正路。插件此前对它完全失明。
   */
  /**
   * 关键词搜索。**为什么不复用 `fangcun_tasks`**：两者口径根本不同 ——
   * `fangcun_tasks` 回答"这个项目手上还有哪些活"（某项目 + 未结卡）；
   * 本工具回答"我说的那个东西在哪"（**跨全部项目 + 含已完成/驳回**）。
   * 后者要是也按未结卡过滤，模型就永远搜不到"上次是怎么解决这个问题的"。
   *
   * ⚠ **空查询必须拒**（2026-11-17 真管道实测）：`search_tasks('')` 回 **396 条**。
   *   放了它等于让模型用一个空字符串把整张看板拉进上下文 —— 正是用户说的
   *   "每次一共就那么多上下文空间，占满对话就死了"。所以空 query 直接抛，不算搜索。
   */
  const auditObserveTool = {
    name: 'fangcun_audit_observe',
    description:
      'Record **observed** tool-call facts for a 方寸 (tegula) session (2026-12-06 · P24). '
      + 'Use it only for what a hook/plugin actually saw happen — NOT for what the agent claims it did '
      + '(that is audit_check\'s `did`). audit_check matches the opening declaration against this stream; '
      + 'without it the result is `unknown`, never green. Self-reports are rejected by the server.',
    parameters: objectParams({
      session_id: { type: 'string', description: 'Same session id used by audit_declare / audit_check.' },
      project: { type: 'string', description: 'Project id (optional; lets the interrogation gate reconcile claims per project).' },
      refs: {
        type: 'array',
        description: 'Observed facts. Each {kind,id} or a bare id (kind defaults to task).',
        items: {
          type: 'object',
          properties: {
            kind: { type: 'string', description: 'task / file / cmd … (open set)' },
            id: { type: 'string' },
          },
          required: ['id'],
        },
      },
    }),
    output: qnOutput,
    async execute(args) {
      const refs = Array.isArray(args && args.refs) ? args.refs : []
      if (!refs.length) throw new Error('fangcun_audit_observe 需要 refs（至少一条观察事实）')
      const a = { refs }
      if (args.session_id) a.session_id = String(args.session_id)
      if (args.project) a.project = String(args.project)
      return runQnTool('audit_observe', a, '方寸未连接 —— 观察事实没有写入（不是“已经记上”）。')
    },
    presentCall: (args) => ({ card: 'generic', title: '记方寸观察事实', kind: 'other', rawInput: args }),
  }

  const searchTool = {
    name: 'fangcun_search',
    description:
      'Full-text search across 方寸 (tegula) card titles, bodies and tags — EVERY project and EVERY status, '
      + 'including 完成/驳回. Read-only. Use it when you remember a card about something but do not know its '
      + 'id or which project it is in; fangcun_tasks cannot do this (it lists one project\'s open cards, with no '
      + 'keyword filter). Returns id/title/status/project only, capped — read one with fangcun_card. '
      + 'The query must be non-empty.',
    parameters: objectParams({
      query: {
        type: 'string',
        description: 'Search words. Required and non-empty — an empty query would return the whole board.',
      },
    }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          connected: { type: 'boolean' },
          hint: { type: 'string' },
          query: { type: 'string' },
          total: { type: 'integer' },
          returned: { type: 'integer' },
          truncated: { type: 'boolean' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                status: { type: 'string' },
                project: { type: 'string' },
              },
              required: ["id","title","status","project"],
            },
          },
        },
        required: ["connected","hint","query","total","returned","truncated","items"],
      },
      render: (_args, value) => {
        if (!value.connected) {
          return [{ type: 'text', text: '方寸未连接 —— 搜不到卡（不是"没有匹配"）。\n' + value.hint }]
        }
        if (value.total === 0) {
          // 「搜了但没中」与「没连上」必须能区分，措辞也不许含糊
          return [{ type: 'text', text: `方寸 · 搜「${value.query}」：没有匹配的卡。` }]
        }
        const head = `方寸 · 搜「${value.query}」：${value.total} 条（跨全部项目与状态）`
          + (value.truncated ? `（只列出前 ${value.returned} 条）` : '')
        const lines = value.items.map((t) => `- ${t.id} [${t.status}] ${t.project} · ${t.title}`)
        return [{ type: 'text', text: [head, ...lines].join('\n') }]
      },
    },
    async execute(args) {
      // 空查询 = 拉整张看板（实测 396 条），必须拒
      const query = String((args && args.query) || '').trim()
      if (!query) throw new Error('query 不能为空 —— 空查询会把整张看板拉进上下文，那不是搜索')
      let raw
      try {
        raw = toolResultToJson(await callTool('search_tasks', { query }))
      } catch {
        return shapeSearch([], query, false)
      }
      if (!Array.isArray(raw)) return shapeSearch([], query, false)
      return shapeSearch(raw, query, true)
    },
    presentCall: (args) => ({ card: 'generic', title: '搜方寸卡', kind: 'other', rawInput: args }),
  }

  const logsTool = {
    name: 'fangcun_logs',
    description:
      'List 方寸 (tegula) execution logs (执行日志) — where work actually gets handed over between rounds. '
      + 'Read-only. This is the main dispatch path: read the latest log before starting, because it says what '
      + 'the previous round did and what it left for you. Returns id/title/status/project/created only; '
      + 'use fangcun_log for the body. Do not call it for chat or pure questions.',
    parameters: objectParams({
      project: { type: 'string', description: 'Only logs of this project id, e.g. dsh-fangcun.' },
      status: { type: 'string', description: 'Only logs in this status, e.g. 进行中 / 已完成 / 已归档.' },
      limit: { type: 'integer', description: 'Max rows (default 20).' },
    }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          connected: { type: 'boolean' },
          hint: { type: 'string' },
          total: { type: 'integer' },
          returned: { type: 'integer' },
          truncated: { type: 'boolean' },
          scope: { type: 'string' },
          filter: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                status: { type: 'string' },
                project: { type: 'string' },
                created: { type: 'string' },
                running: { type: 'boolean' },
                continuesFrom: { type: 'string' },
              },
              required: ["id","title","status","project","created","running","continuesFrom"],
            },
          },
        },
        required: ["connected","hint","total","returned","truncated","scope","filter","items"],
      },
      render: (_args, value) => {
        if (!value.connected) {
          return [{ type: 'text', text: '方寸未连接 —— 读不到执行日志（不是"没有日志"）。\n' + value.hint }]
        }
        const head = `方寸 · ${value.scope} 执行日志：${value.total} 条（${value.filter || '全部状态'}）`
          + (value.truncated ? `（只列出前 ${value.returned} 条）` : '')
        const lines = value.items.map((l) => `- ${l.id} [${l.status}] ${l.title}`
          + (l.running ? ' ·进行中' : '') + (l.continuesFrom ? ` ← ${l.continuesFrom}` : ''))
        return [{ type: 'text', text: [head, ...lines].join('\n') }]
      },
    },
    async execute(args) {
      const project = String((args && args.project) || '').trim()
      const status = String((args && args.status) || '').trim()
      const limit = Number((args && args.limit)) > 0 ? Number(args.limit) : MAX_LOGS_LIST
      const call = { limit: Math.min(limit, MAX_LOGS_LIST) }
      if (project) call.project = project
      if (status) call.status = status
      let raw
      try {
        raw = toolResultToJson(await callTool('list_logs', call))
      } catch {
        return shapeLogs([], { project, status }, false)
      }
      if (!Array.isArray(raw)) return shapeLogs([], { project, status }, false)
      return shapeLogs(raw, { project, status }, true)
    },
    presentCall: (args) => ({ card: 'generic', title: '查方寸日志', kind: 'other', rawInput: args }),
  }

  const logTool = {
    name: 'fangcun_log',
    description:
      'Read ONE 方寸 (tegula) execution log by id: body, next steps, status, and its relay chain (接力链 '
      + 'upstream/downstream) so you can walk the chain yourself. Read-only. This is the hand-over record — '
      + 'read it before resuming work someone else left unfinished. The body is capped; when `bodyTruncated` '
      + 'is true, read the file on the board for the rest. '
      + 'Log writing is USER-ONLY (2026-11-19): there is no agent tool for it — write the result into a card instead.',
    parameters: objectParams({
      id: { type: 'string', description: 'Exact 方寸 log id, e.g. log_20261117132156_aqar1n.' },
    }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          title: { type: 'string' },
          status: { type: 'string' },
          project: { type: 'string' },
          created: { type: 'string' },
          completed: { type: 'string' },
          running: { type: 'boolean' },
          agentName: { type: 'string' },
          body: { type: 'string' },
          nextSteps: { type: 'string' },
          continuesFrom: { type: 'string' },
          attachmentCount: { type: 'integer' },
          attachmentsHint: { type: 'string' },
          // 2026-12-05：附件逐条带绝对路径（截图等不能只给数量）
          attachments: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                rel: { type: 'string' },
                abs: { type: 'string' },
                kind: { type: 'string' },
                missing: { type: 'boolean' },
              },
              required: ["rel","abs","kind","missing"],
            },
          },
          upstream: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                status: { type: 'string' },
              },
              required: ["id","title","status"],
            },
          },
          downstream: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                status: { type: 'string' },
              },
              required: ["id","title","status"],
            },
          },
          bodyTruncated: { type: 'boolean' },
          bodyLength: { type: 'integer' },
        },
        required: ["ok","id","title","status","project","created","completed","running","agentName","body","nextSteps","continuesFrom","attachmentCount","attachmentsHint","attachments","upstream","downstream","bodyTruncated","bodyLength"],
      },
      render: (_args, value) => {
        if (!value.ok) return [{ type: 'text', text: value.body }]
        const up = value.upstream.length ? value.upstream.map((x) => `- ${x.id} [${x.status}] ${x.title}`) : []
        const down = value.downstream.length ? value.downstream.map((x) => `- ${x.id} [${x.status}] ${x.title}`) : []
        return [{
          type: 'text',
          text: [
            `# ${value.title}`,
            `id=${value.id} status=${value.status} project=${value.project}`
              + (value.running ? ' ·进行中' : '') + (value.agentName ? ` by=${value.agentName}` : ''),
            value.created ? `创建 ${value.created}` + (value.completed ? ` · 结束 ${value.completed}` : '') : '',
            value.bodyTruncated ? `（正文 ${value.bodyLength} 字，此处只给前 ${value.body.length} 字）` : '',
            '',
            value.body,
            value.nextSteps ? `\n## 下一步\n${value.nextSteps}` : '\n（这条日志没写下一步）',
            up.length ? '\n## 接力链上游\n' + up.join('\n') : '',
            down.length ? '\n## 接力链下游\n' + down.join('\n') : '',
            // 2026-12-05（暮雨：「日志附件有截图等重要内容」）：逐条给绝对路径，能直接拿去看
            ...(value.attachments && value.attachments.length
              ? [
                `\n## 附件（${value.attachmentCount} 个）`,
                ...value.attachments.map((a) => `- ${a.kind === 'image' ? '🖼 图片' : '📎 文件'}：${a.abs || '（对方没给绝对路径）'}`
                  + (a.missing && a.abs ? '（**不在盘上**）' : '') + (a.rel && a.rel !== a.abs ? `\n  相对路径：${a.rel}` : '')),
                '（用文件读取工具按上面的**绝对路径**打开；截图不要 base64 内联。'
                  + (value.attachmentCount > value.attachments.length
                    ? `只列了前 ${value.attachments.length} 个，其余在方寸界面看。`
                    : '') + '）',
              ]
              : value.attachmentCount > 0
                ? [`\n（这条日志有 ${value.attachmentCount} 个附件，但对方没返回路径——方寸/插件版本过旧，升级后才能读）`]
                : []),
          ].filter(Boolean).join('\n'),
        }]
      },
    },
    async execute(args) {
      const id = String((args && args.id) || '').trim()
      if (!id) throw new Error('需要 id')
      let raw
      try {
        raw = toolResultToJson(await callTool('get_log', { id }))
      } catch (e) {
        return shapeLog({ ok: false, id, content: String((e && e.message) || e) })
      }
      return shapeLog(raw)
    },
    presentCall: (args) => ({ card: 'generic', title: '读方寸日志', kind: 'other', rawInput: args }),
  }

  // 2026-11-19：`fangcun_log_write` 已整体移除（日志写口对 agent 关闭，见文件上方注释）。
  // 保留读口 `fangcun_logs` / `fangcun_log`；写入只允许在方寸界面做。

  // ── 记忆层 5 个出口（2026-11-25 · P16.1）──────────────────────────────
  // 与上方四条纪律同源：
  //  ① 只白名单转发（不造第二条读写路径）；
  //  ② 输出有界：search / briefing 只给 claim 行，证据要显式 read；
  //  ③ 没连上就如实说"读不到"，不许说成"没有记忆"（本仓四态混淆栽过四次）；
  //  ④ 写口只说「已落待审批」，不假装已经生效（自批在方寸侧也是拒的）。
  const MEMORY_LIMIT = 8000
  const MEMORY_READ_LIMIT = 8000
  const clipText = (s, n) => {
    const t = String(s == null ? '' : s)
    return t.length > n ? t.slice(0, n) + `\n（已截断：原文 ${t.length} 字，只给前 ${n} 字）` : t
  }
  const parseMaybeJson = (text) => { try { return JSON.parse(text) } catch { return null } }
  /**
   * 方寸 MCP 的提示语里写的是 `memory_read` 这类**MCP 工具名**；插件里模型拿到的是
   * `fangcun_memory_read`。不换名就是"提示让用、工具面里没有"的老病（P16.1 的病根）。
   * 只换裸名字，不碰已经带 fangcun_ 前缀的。
   */
  const pluginMemoryHint = (s) => String(s == null ? '' : s)
    .replace(/(?<!fangcun_)memory_(search|read|write|core|briefing)/g, 'fangcun_memory_$1')

  function memoryToolOf(opts) {
    const limit = opts.limit || MEMORY_LIMIT
    return {
      name: opts.name,
      description: opts.description,
      parameters: opts.parameters,
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean' },
            connected: { type: 'boolean' },
            enabled: { type: 'boolean' },
            text: { type: 'string' },
          },
          required: ['ok', 'connected', 'enabled', 'text'],
        },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      async execute(args, exec) {
        let result
        const call = typeof opts.prepare === 'function' ? opts.prepare(args || {}, exec) : (args || {})
        try {
          result = await callTool(opts.route, call)
        } catch (e) {
          if (isTimeoutError(e)) {
            return {
              ok: false, connected: true, enabled: true,
              text: '方寸响应超时 —— 记忆读不到（不是“没有记忆”，也不是没连上）。\n' + TIMEOUT_HINT,
            }
          }
          return {
            ok: false, connected: false, enabled: true,
            text: '方寸未连接 —— 记忆读不到（不是"没有记忆"）。\n' + OFFLINE_HINT,
          }
        }
        const text = toolResultText(result)
        const raw = parseMaybeJson(text)
        if (raw && raw.ok === false) {
          return {
            ok: false, connected: true, enabled: raw.enabled !== false,
            text: `方寸 · 记忆操作失败：${raw.error || '未知错误'}`
              + (raw.hint ? '\n' + raw.hint : ''),
          }
        }
        // 纯文本回包：memory_read 是正文；其它工具收到纯文本 = 方寸报错/老版本没这个工具。
        // 如实转给模型，不装作成功（也不许说成"没有记忆"）。
        if (!raw && opts.rawText !== true) {
          return {
            ok: false, connected: true, enabled: true,
            text: clipText(text || '方寸记忆返回了看不懂的内容', limit),
          }
        }
        const enabled = !(raw && raw.enabled === false)
        let out
        try {
          out = opts.format(raw, text, args || {})
        } catch (e) {
          out = '方寸 · 记忆返回的形状不认识：' + String((e && e.message) || e)
        }
        return { ok: true, connected: true, enabled, text: clipText(out, limit) }
      },
      presentCall: (args) => ({ card: 'generic', title: '方寸记忆', kind: 'other', rawInput: args }),
    }
  }

  const memorySearchTool = memoryToolOf({
    name: 'fangcun_memory_search',
    route: 'memory_search',
    description:
      'Search 方寸记忆 (memory/): past incidents, lessons and cross-project 纪律. Read-only. '
      + 'Answers "what happened / which rule was bought with a real loss", NOT "what to do next" (that is a card). '
      + 'Returns one-line claims + metadata; use fangcun_memory_read for the verbatim evidence. '
      + 'Revoked entries are excluded unless includeRevoked; pending proposals are excluded unless includePending. '
      + 'An empty q returns the whole store — only for an explicit "show me everything".',
    parameters: objectParams({
      q: { type: 'string', description: 'Full-text keyword, searched over claim / tags / evidence / id' },
      type: { type: 'string', description: 'One of: 事故 / 教训 / 纪律 / 决定 / 偏好 / 事实' },
      scope: { type: 'string', description: '适用范围, e.g. 跨项目' },
      scopes: {
        type: 'array',
        items: { type: 'string' },
        description: 'v3 active scopes: world / topic:x / file:y / session:z. world always matches; '
          + 'the rest must match exactly. Omit = no scope filtering.',
      },
      project: { type: 'string', description: 'Project id, e.g. fangcun-base' },
      includeRevoked: { type: 'boolean', description: 'Include 已撤销 entries (default false)' },
      includeExpired: { type: 'boolean', description: 'Include 过期 entries (old-version conclusions; default false)' },
      includePending: { type: 'boolean', description: 'Include 待审批 proposals (default false)' },
      includeLedgers: { type: 'boolean', description: 'Also search the four ledgers (pointers only)' },
      ledgerKind: { type: 'string', description: 'With includeLedgers: decision / log / card / charter' },
      limit: { type: 'integer', description: 'Max rows (default 10, max 50)' },
    }),
    // v3 自动绑定（2026-11-25）：模型刚读/写/改过哪些文件，就自动把 `file:` 作用域带上，
    // 不让它自己记得传。显式给了 scopes = 它知道自己在筛什么，不覆盖。
    prepare(args, exec) {
      if (Array.isArray(args.scopes) && args.scopes.length) return args
      const auto = typeof deps.activeScopes === 'function'
        ? deps.activeScopes(exec && exec.agent && exec.agent.id)
        : []
      if (!auto.length) return args
      return { ...args, scopes: auto }
    },
    format(raw) {
      if (!raw) return '方寸 · 记忆返回了看不懂的内容'
      const items = Array.isArray(raw.items) ? raw.items : []
      const head = `方寸记忆 · ${raw.total || 0} 条命中（返回 ${raw.returned == null ? items.length : raw.returned}）`
        + (raw.truncated ? ' · 已截断' : '')
      const lines = items.map((x) => `- [${x.type || '?'}] ${x.id} · ${x.project || '跨项目'}`
        + ` · ${x.scopeV3 || 'world'} · ${x.claim || ''}`
        + (x.score != null ? `（${Number(x.score).toFixed(2)}）` : ''))
      return [head, ...lines, pluginMemoryHint(raw.hint), pluginMemoryHint(raw.next)].filter(Boolean).join('\n')
    },
  })

  const memoryReadTool = memoryToolOf({
    name: 'fangcun_memory_read',
    route: 'memory_read',
    limit: MEMORY_READ_LIMIT,
    rawText: true,
    description:
      'Read one memory entry by its `file` path returned by fangcun_memory_search (e.g. memory/claims/x.md). '
      + 'Read-only. Returns the verbatim evidence; pass `anchor` (e.g. D5) to return only that section — '
      + 'a missing anchor is an error, never a silent full-file dump. Truncation is reported, never silent.',
    parameters: objectParams({
      file: { type: 'string', description: 'Relative path from fangcun_memory_search, e.g. memory/claims/x.md' },
      maxChars: { type: 'integer', description: 'Max characters (default 8000, max 200000)' },
      anchor: { type: 'string', description: 'Section heading inside the evidence file, e.g. D5' },
    }),
    format(_raw, text) { return text || '（空）' },
  })

  const memoryCoreTool = memoryToolOf({
    name: 'fangcun_memory_core',
    route: 'memory_core',
    description:
      'Fixed core memory (memory/core.md): the small generated block of pinned claims that is safe to inject '
      + 'into every session. Read-only. Full evidence is NEVER injected — use fangcun_memory_search / '
      + 'fangcun_memory_read on demand. If the memory switch (or the 「开工自动注入核心」 sub-switch) is off, '
      + 'it says so and still reports how many entries exist instead of pretending the core is missing.',
    parameters: objectParams({
      force: {
        type: 'boolean',
        description: 'Return the core even if the 「开工自动注入核心」 sub-switch is off (one-off read).',
      },
    }),
    format(raw) {
      if (!raw) return '（空）'
      if (raw.enabled === false) return raw.hint || '记忆已关闭；数据还在。'
      if (raw.subEnabled === false) return raw.hint || '「开工自动注入核心」关着；库里的记忆还在。'
      const head = `方寸记忆核心（${raw.chars || 0}/${raw.budget || 0} 字 · 钉住 ${raw.pinnedCount || 0} 条）`
      return [head, raw.text || '', pluginMemoryHint(raw.hint)].filter(Boolean).join('\n')
    },
  })

  const memoryBriefingTool = memoryToolOf({
    name: 'fangcun_memory_briefing',
    route: 'memory_briefing',
    description:
      'Bounded briefing of EFFECTIVE memories relevant to one project (that project + 跨项目), ranked by '
      + 'importance / freshness / usage. Read-only. Pending and revoked entries are excluded; each row is a '
      + 'one-line claim only — use fangcun_memory_read for the verbatim evidence. Call it before starting work '
      + 'on a project.',
    parameters: objectParams({
      project: { type: 'string', description: 'Project id, e.g. fangcun-base' },
      limit: { type: 'integer', description: 'Max rows (default 5, max 20)' },
      force: {
        type: 'boolean',
        description: 'Return it even if the 「按项目开工简报」 sub-switch is off (one-off read).',
      },
    }),
    format(raw) {
      if (!raw) return '（空）'
      const items = Array.isArray(raw.items) ? raw.items : []
      const head = `方寸记忆简报 · ${raw.project || ''}：${raw.total || 0} 条（返回 ${raw.returned == null ? items.length : raw.returned}）`
        + (raw.reviewOverdue ? ` · ${raw.reviewOverdue} 条待复核` : '')
      const lines = items.map((x) => `- [${x.type || '?'}] ${x.id} · ${x.claim || ''}`
        + (x.reviewOverdue ? '（已过复核周期）' : ''))
      return [head, ...lines, pluginMemoryHint(raw.hint)].filter(Boolean).join('\n')
    },
  })

  const projectMemoryTool = memoryToolOf({
    name: 'fangcun_project_memory',
    route: 'project_memory',
    description:
      'READ-ONLY. One-page per-project memory (memory/projects/<id>.md): what the project is, where it is now, '
      + 'verified artifacts + baselines, hard boundaries, key decisions, failed attempts, next step and open risks. '
      + 'Draft / effective / stale states are reported separately; a missing page is explicit (not “no history”). '
      + 'This is project-level memory, not the atomic claim store. Call it at the start of work on a project; '
      + 'fangcun_context already includes it.',
    parameters: objectParams({
      project: { type: 'string', description: 'Project id, e.g. fangcun-base' },
      maxChars: { type: 'integer', description: 'Max characters (default 6000, max 20000); truncation is reported' },
    }),
    format(raw) {
      if (!raw) return '方寸 · 项目记忆返回了看不懂的内容'
      if (raw.missing) {
        return `项目记忆 · ${raw.project || ''}：还没有这一页。这是缺，不是“没有历史”；不要替项目编。`
          + (raw.hint ? '\n' + raw.hint : '')
      }
      const head = `项目记忆 · ${raw.project || ''}` + (raw.name ? `（${raw.name}）` : '')
        + ` · ${raw.status || '未标注'}`
        + (raw.stale ? ` · 最后核实 ${raw.reviewAgeDays} 天前，可能过期` : '')
      return [head, raw.text || '', raw.hint ? '（' + raw.hint + '）' : ''].filter(Boolean).join('\n')
    },
  })

  const memoryOrganizeTool = memoryToolOf({
    name: 'fangcun_memory_organize',
    route: 'memory_organize',
    limit: 16000,
    description:
      'Build the 方寸 「整理包」 (READ-ONLY): recent execution logs + finished/rejected cards as candidate sources, '
      + 'plus the hard rules for turning them into memories. It does NOT call a model and writes NOTHING. Use it at '
      + 'the end of a piece of work or when the user asks to 整理记忆: read the package, then call '
      + 'fangcun_memory_write per candidate (≤8, always 待审批); skip anything without a [source] id, and search '
      + 'first (fangcun_memory_search) so the same lesson is not recorded twice.',
    parameters: objectParams({
      project: { type: 'string', description: 'Project id, e.g. fangcun-base (omit for all projects)' },
      limit: { type: 'integer', description: 'Max candidate sources (default 24, max 24)' },
    }),
    format(raw) {
      if (!raw) return '（空）'
      const head = `方寸记忆整理包 · ${raw.count == null ? 0 : raw.count} 条候选来源（只读，未写任何东西）`
      return [head, raw.prompt || ''].filter(Boolean).join('\n\n')
    },
  })

  const memoryWriteTool = memoryToolOf({
    name: 'fangcun_memory_write',
    route: 'memory_write',
    description:
      'PROPOSE one 方寸 memory entry for user approval. It ALWAYS lands as 状态: 待审批 — the user approves it '
      + 'in the 记忆 page; you cannot make it effective, and default search will not return it until then. '
      + 'One memory = one claim (1–2 sentences) + verbatim evidence + a traceable source. Use when the user '
      + 'says "记住", or when a lesson was bought with a real loss. Task-card content does NOT belong here.',
    parameters: objectParams({
      type: { type: 'string', description: '事故 / 教训 / 纪律 / 决定 / 偏好 / 事实' },
      claim: { type: 'string', description: 'One-sentence claim (≤200 chars, ideally ≤120) — the only text that gets recalled' },
      evidence: { type: 'string', description: 'Verbatim original text / verified facts; do not summarize' },
      source: { type: 'string', description: 'Where it came from: user quote / incident / file path (required)' },
      confidence: { type: 'number', description: '0–1; agent proposals are capped at 0.8' },
      importance: { type: 'integer', description: '1–5; 5 = irreversible loss / safety' },
      project: { type: 'string', description: 'Project id, or 跨项目' },
      scope: { type: 'string', description: '适用范围, e.g. 跨项目' },
      tags: { type: 'array', items: { type: 'string' } },
      pinned: { type: 'boolean', description: 'Pin into the generated core (only a few)' },
      supersedes: { type: 'string', description: 'Id of the memory this one replaces; old one becomes 已撤销 on approval' },
      evidencePath: { type: 'string', description: 'Pointer to a long evidence file under memory/' },
      evidenceAnchor: { type: 'string', description: 'Section heading in that evidence file' },
    }),
    format(raw) {
      if (!raw) return '方寸 · 记忆返回了看不懂的内容'
      return `方寸记忆 · 已提交（${raw.status || '待审批'}）：${raw.id || ''}`
        + (raw.file ? ` · ${raw.file}` : '')
        + '\n' + pluginMemoryHint(raw.hint || '用户在记忆页点通过后才生效；你现在还不能当作现行规矩用。')
    },
  })

  // ── 规划控制面 v0.2 的模型工具（2026-12-18 · 第二刀 A-2）───────────────
  // 不是第二套规划逻辑：只读方寸控制面 / 把当前回合提交回方寸。开不开回合、
  // 接不接受、下一步是什么都由方寸算；插件只负责把工具面接到 DSH 会话绑定的项目。
  const planStateTool = {
    name: PLANNING_TOOLS.state,
    description:
      'READ-ONLY. Read the current 方寸 planning round for this DSH session: the open round id/baseRevision, '
      + 'the current brief rows, the pack digest, nextAction, and the selected user question. Use it before '
      + 'submitting, or when you come back to a planning session. This tool only works in a session bound to a '
      + '方寸 project with /fangcun-plan; it does not call a model and never advances the session.',
    parameters: objectParams({}),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          connected: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'connected', 'text'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value.text || '') }],
    },
    async execute(_args, exec) {
      if (!planningProjectOf) {
        return {
          ok: false, connected: true,
          text: '插件没有接上规划会话绑定读取器：现在读不到这个会话绑定的方寸项目。',
        }
      }
      const sid = sessionIdOfAgent(exec && exec.agent)
      const project = String(planningProjectOf(sid) || '').trim()
      if (!project) {
        return {
          ok: false, connected: true,
          text: '当前会话没有绑定规划项目：先用 `/fangcun-plan <项目 id>` 绑定，再用规划回合工具。',
        }
      }
      let raw
      try {
        raw = await callTool(PLANNING_MCP.state, { project })
      } catch (e) {
        if (isTimeoutError(e)) {
          return { ok: false, connected: true, text: '方寸响应超时，规划状态这次没读到。\n' + TIMEOUT_HINT }
        }
        return { ok: false, connected: false, text: '方寸未连接，规划状态读不到（不是没有规划会话）。\n' + OFFLINE_HINT }
      }
      const state = parsePlanningResult(raw)
      return {
        ok: state.ok === true,
        connected: true,
        text: planningStateText(state),
      }
    },
    presentCall: (_args) => ({ card: 'generic', title: '方寸规划状态', kind: 'other', rawInput: {} }),
  }

  const planSubmitTool = {
    name: PLANNING_TOOLS.submit,
    description:
      'Submit the CURRENT open 方寸 planning round. First call fangcun_plan_state to see the round id/baseRevision '
      + 'and the current brief. Only the round that the control plane opened can be submitted; this tool fills round '
      + 'id/kind/baseRevision from 方寸 state, so do not invent them. ops is an array of brief operations '
      + '(id/kind/text/question/answer/evidence/dependsOn/reason). Changing an interpretation requires at least one '
      + 'new evidence key; empty evidence on a new fact makes the round lose progress and be rejected. At most one '
      + 'userQuestionCandidates item is allowed. Gate rounds answer open gate demands with gateAnswers (demandId/'
      + 'answer/evidence) and must not send ops. Delivery rounds only send learnedCandidates (text/evidence) and '
      + 'reviewGaps (strings). Pack rounds refresh the state pack first (see the session prompt) and submit status=ok '
      + 'with summary only; 方寸 reads the pack digest from disk. Do not use the planning_round_submit MCP tool directly.',
    parameters: objectParams({
      status: {
        type: 'string',
        enum: ['ok', 'needs_user', 'blocked', 'failed'],
        description: 'Worker-reported status for this round; defaults to ok.',
      },
      ops: {
        type: 'array',
        description:
          'Brief operations. Each op has a stable row id, a kind (goal/scope/fact/want/...), text, and may carry '
          + 'question, answer, evidence keys, dependsOn and reason. Do not rewrite an interpretation without new evidence.',
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            id: { type: 'string' },
            kind: { type: 'string' },
            text: { type: 'string' },
            question: { type: 'string' },
            answer: { type: 'string' },
            evidence: { type: 'array', items: { type: 'string' } },
            dependsOn: { type: 'array', items: { type: 'string' } },
            reason: { type: 'string' },
          },
        },
      },
      userQuestionCandidates: {
        type: 'array',
        description:
          'Optional user-question candidate (rowId and question). At most one; 方寸 picks the question that is '
          + 'actually open from the ledger, so most rounds should not need this.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            rowId: { type: 'string' },
            question: { type: 'string' },
          },
        },
      },
      summary: { type: 'string', description: 'Optional short summary of this round.' },
      gateAnswers: {
        type: 'array',
        description:
          'Gate rounds only: one item per open gate demand shown by fangcun_plan_state; each item has demandId, '
          + 'answer and evidence keys that 方寸 can verify. Gate rounds must not send ops.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            demandId: { type: 'string' },
            answer: { type: 'string' },
            evidence: { type: 'array', items: { type: 'string' } },
          },
          required: ['demandId', 'answer', 'evidence'],
        },
      },
      learnedCandidates: {
        type: 'array',
        description:
          'Delivery rounds only: learned rows derived from the pending execution receipt; each item has text and '
          + 'optional evidence keys that 方寸 can verify.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string' },
            evidence: { type: 'array', items: { type: 'string' } },
          },
          required: ['text'],
        },
      },
      reviewGaps: {
        type: 'array',
        description: 'Delivery rounds only: review omissions recorded with the delivery (array of strings).',
        items: { type: 'string' },
      },
    }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          connected: { type: 'boolean' },
          accepted: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'connected', 'accepted', 'text'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value.text || '') }],
    },
    async execute(args, exec) {
      if (!planningProjectOf) {
        return {
          ok: false, connected: true, accepted: false,
          text: '插件没有接上规划会话绑定读取器：现在不知道这个会话绑定到哪个方寸项目。',
        }
      }
      const sid = sessionIdOfAgent(exec && exec.agent)
      const project = String(planningProjectOf(sid) || '').trim()
      if (!project) {
        return {
          ok: false, connected: true, accepted: false,
          text: '当前会话没有绑定规划项目：先把规划会话绑到方寸项目，再提交回合。',
        }
      }
      let state
      try {
        state = await fetchPlanningState(callTool, project)
      } catch (e) {
        if (isTimeoutError(e)) {
          return {
            ok: false, connected: true, accepted: false,
            text: '方寸响应超时，这一回合没提交成功。\n' + TIMEOUT_HINT,
          }
        }
        return {
          ok: false, connected: false, accepted: false,
          text: '方寸未连接，这一回合没提交成功。\n' + OFFLINE_HINT,
        }
      }
      const prepared = planningSubmissionOf(state, args || {})
      if (!prepared.ok) {
        return {
          ok: false, connected: true, accepted: false,
          text: '方寸规划现场闸：' + String(prepared.error || '当前没有可提交的回合'),
        }
      }
      let result
      try {
        result = await submitPlanningRound(callTool, project, prepared.submission)
      } catch (e) {
        if (isTimeoutError(e)) {
          return {
            ok: false, connected: true, accepted: false,
            text: '方寸响应超时，这一回合没有确认收到。\n' + TIMEOUT_HINT,
          }
        }
        return {
          ok: false, connected: false, accepted: false,
          text: '方寸未连接，这一回合没提交成功。\n' + OFFLINE_HINT,
        }
      }
      const accepted = result && result.accepted === true
      return {
        ok: accepted === true,
        connected: true,
        accepted: accepted === true,
        text: planningSubmitText(result),
      }
    },
    presentCall: (args) => ({ card: 'generic', title: '提交方寸规划回合', kind: 'other', rawInput: args }),
  }

  // ── 拷问系统第一刀（2026-12-21）────────────────────────────────────
  // 只白名单转发方寸的 interrogation_round_state / interrogation_answer_submit；
  // 判定在方寸控制面，插件不自己判 accepted。
  const interrogationStateTool = {
    name: INTERROGATION_TOOLS.state,
    description:
      'Read the current 方寸 interrogation round for one card (the 待验收 gate). '
      + 'Returns accepted / stale / status / blocking questions (id + text + expected evidence). '
      + 'Use after a fangcun_write move → 待验收 is denied, to see which questions/evidence 方寸 needs. '
      + 'Read-only; questions are generated by 方寸, not self-filled by the worker.',
    parameters: objectParams({
      id: { type: 'string', description: 'Task card id.' },
    }),
    output: qnOutput,
    async execute(args) {
      const id = String((args && args.id) || '').trim()
      if (!id) throw new Error('fangcun_interrogation_state 需要 id（卡 id）')
      const r = await runQnTool(INTERROGATION_MCP.state, { id }, '方寸未连接 —— 拷问状态读不到（不是“没有拷问”）。')
      if (r && r.connected) r.text = interrogationStateText(parseMaybeJson(r.text)) || r.text
      return r
    },
    presentCall: (args) => ({ card: 'generic', title: '看方寸拷问回合', kind: 'other', rawInput: args }),
  }

  const interrogationAnswerTool = {
    name: INTERROGATION_TOOLS.answer,
    description:
      'Submit answers + verifiable evidence for the open 方寸 interrogation round of one card. '
      + 'Each answer needs question_id, answer, and evidence[] with keys 方寸 can verify '
      + '(file:<rel>#Lx, cmd:<...>, commit:<sha>, card:<id>, decision:<id>, quote:<...>, run:<id>). '
      + '方寸 verifies files/commands/evidence; unknown/fail never passes. Updating the card body opens a new base/round. '
      + 'This tool cannot accept/force the round or change card status.',
    parameters: objectParams({
      id: { type: 'string', description: 'Task card id.' },
      answers: {
        type: 'array',
        description: 'One item per blocking question: {question_id, answer, evidence:[evidence keys]}.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            question_id: { type: 'string' },
            answer: { type: 'string' },
            evidence: { type: 'array', items: { type: 'string' } },
          },
          required: ['question_id', 'answer', 'evidence'],
        },
      },
    }),
    output: qnOutput,
    async execute(args) {
      const id = String((args && args.id) || '').trim()
      if (!id) throw new Error('fangcun_interrogation_answer 需要 id（卡 id）')
      const answers = Array.isArray(args && args.answers) ? args.answers : []
      if (!answers.length) throw new Error('fangcun_interrogation_answer 需要 answers（至少一条回答+证据）')
      const r = await runQnTool(INTERROGATION_MCP.submit, { id, answers }, '方寸未连接 —— 拷问回答没有提交（不是“已通过”）。')
      if (r && r.connected) r.text = interrogationSubmitText(parseMaybeJson(r.text)) || r.text
      return r
    },
    presentCall: (args) => ({ card: 'generic', title: '提交方寸拷问回答', kind: 'other', rawInput: args }),
  }

  // ── 筹划（2026-12-22）：只在筹划会话里有绑定；不碰卡 / 问卷 / 决定 ─────────
  const shapeOutput = {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean' },
        connected: { type: 'boolean' },
        text: { type: 'string' },
      },
      required: ['ok', 'connected', 'text'],
    },
    render: (_args, value) => [{ type: 'text', text: String(value.text || '') }],
  }

  const shapeAskTool = {
    name: 'fangcun_shape_ask',
    description:
      'ONLY in a 方寸筹划 session. Put ONE question with 2–4 concrete options (样子) on the DSH 筹划 panel. '
      + 'After calling this, end your turn with one short line and wait for the user to click; do not repeat the '
      + 'options in chat and do not ask the next question yourself. Never re-offer options the user rejected.',
    parameters: objectParams({
      question: { type: 'string', description: 'The one decision you are asking about.' },
      stage: { type: 'string', description: 'shape / ui / tech / acceptance / other' },
      options: {
        type: 'array',
        description: '2–4 concrete options. Each needs key and title; add summary / includes / excludes / cost / risk / sketchText as useful.',
        items: {
          type: 'object',
          properties: {
            key: { type: 'string' },
            title: { type: 'string' },
            summary: { type: 'string' },
            includes: { type: 'string' },
            excludes: { type: 'string' },
            cost: { type: 'string' },
            risk: { type: 'string' },
            sketchText: { type: 'string', description: 'Text wireframe for UI/layout questions only.' },
            recommended: { type: 'boolean' },
            confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
          },
          required: ['title'],
        },
      },
      recommendation: { type: 'string', description: 'Your recommendation + why; mark guesses.' },
      allowMore: { type: 'boolean', description: 'Allow “再摆几个” (default true).' },
      allowSkip: { type: 'boolean', description: 'Allow “跳过” (default true).' },
    }),
    output: shapeOutput,
    async execute(args, exec) {
      const sid = sessionIdOfAgent(exec && exec.agent)
      if (!sid) return { ok: false, connected: true, text: '拿不到当前 DSH 会话 id，这问题没摆出去。' }
      if (typeof deps.shapeAsk !== 'function') {
        return { ok: false, connected: true, text: '插件没有接上筹划记录读写 —— 现在不能摆题。' }
      }
      let r
      try {
        r = await deps.shapeAsk(sid, args && typeof args === 'object' ? args : {})
      } catch (e) {
        return { ok: false, connected: true, text: '摆题失败：' + String((e && e.message) || e) }
      }
      if (!r || !r.ok) {
        return { ok: false, connected: true, text: '不能摆这一问：' + String((r && r.error) || '未知原因') }
      }
      const q = String((r.round && r.round.question) || (args && args.question) || '').trim()
      return {
        ok: true,
        connected: true,
        text: `已把 ${String(r.roundId || '')} 摆到 DSH 筹划面板：${q}\n现在请结束这一轮，只回一句“选项在上面，点一下就行”；等用户点选 / 否定，不要重复选项，不要替用户答。`,
      }
    },
    presentCall: (args) => ({ card: 'generic', title: '摆筹划选项', kind: 'other', rawInput: args }),
  }

  const shapeFinalizeTool = {
    name: 'fangcun_shape_finalize',
    description:
      'ONLY in a 方寸筹划 session, ONLY after the user says 行了 / clicks 行了. Write the draft spec (doc 7 sections), '
      + 'the one-page sheet (flow + scope + decisions), and the open items into the 筹划 record. This marks the record '
      + '待用户签收, NOT signed. Do not create task cards or decisions.',
    parameters: objectParams({
      title: { type: 'string' },
      doc: {
        type: 'object',
        description: 'All seven keys must be filled: what / problem / usage / principles / tech / rules / acceptance.',
        properties: {
          what: { type: 'string' },
          problem: { type: 'string' },
          usage: { type: 'string' },
          principles: { type: 'string' },
          tech: { type: 'string' },
          rules: { type: 'string' },
          acceptance: { type: 'string' },
        },
        required: ['what', 'problem', 'usage', 'principles', 'tech', 'rules', 'acceptance'],
      },
      sheet: {
        type: 'object',
        description: 'One-page overview: flow string, scope rows, decisions rows.',
        properties: {
          flow: { type: 'string' },
          scope: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                item: { type: 'string' }, do: { type: 'string' }, dont: { type: 'string' },
                later: { type: 'string' }, why: { type: 'string' },
              },
              required: ['item'],
            },
          },
          decisions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                question: { type: 'string' }, chosen: { type: 'string' },
                rejected: { type: 'string' }, why: { type: 'string' },
              },
              required: ['question'],
            },
          },
        },
        required: ['flow', 'scope', 'decisions'],
      },
      open: { type: 'array', items: { type: 'string' }, description: 'Still undecided; do not silently decide.' },
      sources: {
        type: 'array',
        items: { type: 'object', properties: { text: { type: 'string' }, kind: { type: 'string' } }, required: ['text'] },
      },
    }),
    output: shapeOutput,
    async execute(args, exec) {
      const sid = sessionIdOfAgent(exec && exec.agent)
      if (!sid) return { ok: false, connected: true, text: '拿不到当前 DSH 会话 id，说明没有出稿。' }
      if (typeof deps.shapeFinalize !== 'function') {
        return { ok: false, connected: true, text: '插件没有接上筹划记录读写 —— 说明没有写出去。' }
      }
      let r
      try {
        r = await deps.shapeFinalize(sid, args && typeof args === 'object' ? args : {})
      } catch (e) {
        return { ok: false, connected: true, text: '出稿失败：' + String((e && e.message) || e) }
      }
      if (!r || !r.ok) {
        return { ok: false, connected: true, text: '说明还没写成：' + String((r && r.error) || '未知原因') }
      }
      return {
        ok: true,
        connected: true,
        text: '说明和一眼全的表已经写进筹划记录，现在是“待用户签收”。请只回一句：说明和表已经放到方寸 → 项目 → 筹划，请用户去那边看并签收。不要自己标已签收，不要新建项目或派单。',
      }
    },
    presentCall: (args) => ({ card: 'generic', title: '筹划出稿', kind: 'other', rawInput: args }),
  }

  return [
    tasksTool, cardTool, contextTool, writeTool, searchTool, logsTool, logTool,
    qnListTool, qnGetTool, inputGateTool, qnProposeTool, qnBankImportTool, auditObserveTool,
    memorySearchTool, memoryReadTool, memoryCoreTool, memoryBriefingTool, memoryOrganizeTool, memoryWriteTool,
    projectMemoryTool, planStateTool, planSubmitTool,
    interrogationStateTool, interrogationAnswerTool,
    shapeAskTool, shapeFinalizeTool,
  ]
}

/** 真跑时用的 callTool：每次调用开一条管道连接，用完即关（方寸没开就抛，由 execute 兜） */
export function makePipeCallTool(opts) {
  return async (name, args) => {
    const client = new McpPipeClient({ pipePath: opts.pipePath, version: opts.version })
    try {
      return await client.callTool(name, args)
    } finally {
      try { client.close() } catch { /* ignore */ }
    }
  }
}
