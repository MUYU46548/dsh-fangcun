/**
 * DSH 内聊项目（2026-12-16 · D-549）：纯文本层。
 *
 * 用户拍板（问卷 L1）：“在A的基础上改DSH，直接在DSH内聊项目，后续甚至直接在DSH内开始项目规划。”
 * 这里只做两件不碰宿主的事：解析 `/fangcun-chat <项目 id> [第一句]`，把第一句话写成
 * 给模型的启动消息。真正开会话/投消息由适配层 `index.js` 做；本文件不认 DSH。
 *
 * 边界：聊天就是聊天 —— 只有用户明确要求时才回写方寸，不许聊着聊着自己建卡、改文件。
 */

/**
 * 解析 `/fangcun-chat [--new|--resume] <项目 id> [第一句]`。
 * 默认在当前会话聊（第一刀）；`--new` 新开一个绑定项目的会话（第二刀）；
 * `--resume` 从 `.dsh-chat/sessions.jsonl` 续开这个项目已有的会话（2026-12-16 续开刀）。
 * @param {string} rawInput 命令名后的原始输入
 */
export function parseProjectChatInput(rawInput) {
  let raw = String(rawInput || '').trim()
  let newSession = false
  let resume = false
  for (;;) {
    const flag = /^--new(?:\s+|$)/.exec(raw)
    if (flag) {
      newSession = true
      raw = raw.slice(flag[0].length).trimStart()
      continue
    }
    const resumeFlag = /^--resume(?:\s+|$)/.exec(raw)
    if (!resumeFlag) break
    resume = true
    raw = raw.slice(resumeFlag[0].length).trimStart()
  }
  const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(raw)
  if (!m) return { project: '', firstLine: '', newSession, resume }
  return { project: m[1], firstLine: String(m[2] || '').trim(), newSession, resume }
}

/**
 * 会话里第一条用户消息。项目上下文不在这里抓：模型自己有 fangcun_context 工具，
 * 让它带着项目 id 去读，消息里就不再背一份会过期的快照。
 */
export function buildProjectChatPrompt(project, firstLine, opts = {}) {
  const pid = String(project || '').trim()
  const label = String((opts && opts.projectName) || pid).trim() || pid
  const first = String(firstLine || '').trim()
  const lines = [
    `你正在和用户聊方寸项目「${label}」。`,
    '',
    '先做两件事，再回答：',
    `1. 调 fangcun_context（project="${pid}"），读这个项目的章程、最近决定、旧答、在办卡和上次做到哪。`,
    `2. 调 fangcun_memory_briefing（project="${pid}"），看看这个项目相关的记忆。`,
    `3. 要问用户任何问题之前先调 fangcun_input_gate（project="${pid}", ask=你要问的题）：blocked=true 就照旧答办，不要重问。`,
    '',
    '这是“聊项目”，不是施工：先讨论、解释、给判断；不要自动建卡、改卡、改文件或派单。',
    '只有用户明确说“记下来 / 建卡 / 写回 / 改状态”时，才用 fangcun_write 等工具落回方寸。',
    '缺证据就直说缺什么，不要替项目编目标或结论。',
  ]
  if (first) lines.push('', '用户的第一句：' + first)
  else lines.push('', '用户还没说具体聊什么：先用两三句说清你读到的项目关键事实，再问用户想聊哪一块；不要动任何东西。')
  return lines.join('\n')
}

/** 解析 `/fangcun-plan [--new] <项目 id> [关注点]`（与聊天命令同一个输入形状）。 */
export function parseProjectPlanInput(rawInput) {
  const parsed = parseProjectChatInput(rawInput)
  return { project: parsed.project, focus: parsed.firstLine, newSession: parsed.newSession, resume: parsed.resume }
}

/**
 * 「让 DSH 做规划」会话的第一条消息（2026-12-19，方寸规划重做）。
 *
 * 规划 = 一次对话：DSH 读项目、用大白话问用户、用户只回答它；聊成的结论才落回方寸。
 * 不出现模式选择 / 规划范围 / 回合 / 门禁 / 确认 / 导出，也不写旧规划文档。
 * 只有用户明确同意后才用 `fangcun_write` 写：施工项 → 待办任务卡（正文带依据与验收判据）；
 * 取舍 → 待审批决定。不替用户批准，不改代码，不编证据。
 */
export function buildProjectPlanChatPrompt(project, firstLine, opts = {}) {
  const pid = String(project || '').trim()
  const label = String((opts && opts.projectName) || pid).trim() || pid
  const first = String(firstLine || '').trim()
  const dir = String((opts && opts.dataDir) || '').trim().replace(/\\/g, '/')
  const team = !!(opts && opts.expertTeam)
  const preface = String((opts && opts.preface) || '').trim()
  const rulesDoc = dir ? `${dir}/docs/agent-notes/规划对话-输出标准与规则.md` : ''
  const lines = [
    `你正在和用户一起做方寸项目「${label}」的规划。对话就在这里，不要转到别的会话。`,
    '',
    team
      ? '开了专家团（Agent Teams）：只用 4 路不同视角并行查——①产品/用户信号 ②代码与数据真相 ③历史否决与红线 ④对最终稿的红队挑错。每一路必须说出它抓到的具体错（哪条约束被违反、哪个假设被推翻）；说不出来就砍掉那一路，不加人、不加轮。最后只交一份收敛结果。'
      : '先自己做完整：把下面几份材料都读一遍再开口。',
    '',
    '材料（按需读，不要只念卡表）：',
    `- 调 fangcun_context（project="${pid}"）、fangcun_memory_briefing（project="${pid}"）、fangcun_tasks、fangcun_logs、fangcun_qn_list（同 project；已批准问卷的结论别漏）。`,
  ]
  if (dir) {
    lines.push(
      `- 读数据根 ${dir} 下的 task-data/需求/${pid}.md、task-data/现状包/${pid}.md、`
        + `task-data/决定.md、task-data/已排除.md、task-data/项目配置/${pid}.md、`
        + `task-data/规划/${pid}.md（旧规划已标砖，只读，不再作为权威或产物）。需求/现状包没有就说没有，不要编。`,
      `- 更全的检查清单与示例（按需读）：${rulesDoc}。`,
    )
  } else {
    lines.push('- 读这个项目的需求、现状包、决定、已排除、项目配置与旧规划归档（都在方寸数据根 task-data/ 下）。')
  }
  lines.push(
    '',
    '顺序：需求的约束 -> 现状包的事实 -> 卡/日志/决定/问卷/已排除的证据 -> 你的判断。',
    '',
    '出方向前先问清（用户已说就用）：替哪个决定服务？什么算更好（基线/指标/判据）？',
    '',
    '回答只有两种合法形状：',
    '- A. 1–3 条可执行方向：每条写清“要做什么 / 依据（哪张卡、哪个文件、哪条决定或用户原话）/ 代价或风险 / 怎么算做完”，并给推荐和理由；',
    '- B. 明确说“现在不值得规划”：两三句说清为什么，以及非要做只有哪一件能立刻做。',
    '禁止：复述未结卡清单、项目状态、提交记录、日志流水；把工程内部的事（重启 DSH、提交/未提交、改哪个文件、代码怎么写、内部编号/变量名/卡片 id）丢给用户；只问“要不要 X”却不给选项、代价、推荐；把没有证据的猜测编成事实。',
    '',
    '要问就一次只问一个真正需要用户决定的产品取舍：给 2–3 个选项（做什么、代价、怎么验）和你的建议；不要问“全项目还是定向”，不要让用户填规划范围，不要问内部字段名或卡片编号。没说完先问清，回一小句也接着聊；不要抢着建卡。',
    '',
    '用户明确同意后，把结论落回方寸：施工项 → `fangcun_write` action=create 建待办任务卡（标题写清交付物、正文带依据、判据用 cmd: / str: / num: / file: 之一，必答 waiting_on（可写“无”））；取舍 → `fangcun_write` action=decision_propose（写清 content 与 source，只能落“待审批”）。不写 task-data/规划/ 文档、规划备忘、阶段卡；不改代码；不替用户确认、完成或驳回；落卡后报卡号。',
  )
  if (first) lines.push('', '用户想先说的：' + first)
  else lines.push('', '用户还没说具体想做什么：先用两三句说清你读到的项目现状，再问用户这次最想解决什么；不要动任何东西。')
  if (preface) lines.push('', '## 方寸派单时已经带上的上下文（原样，含项目模板配置 / 硬证据包 / 现状包，别丢掉）', '', preface)
  return lines.join('\n')
}

/**
 * 方寸「筹划」会话的首条消息（2026-12-22）。
 *
 * 和项目规划不是一回事：不读卡、不读问卷 / 旧答、不建卡；围绕用户的一句话，
 * 一次问一件事，2–4 个具体的样子让用户挑 / 否，直到用户说“行了”才出稿。
 * 选项和“不要”由 DSH 筹划面板（插件的 conversation.input.dock）承载，本 prompt 只交代规则。
 */
export function buildShapePrompt(record, opts = {}) {
  const rec = record && typeof record === 'object' ? record : {}
  const id = String(rec.id || '').trim()
  const idea = String(rec.idea || '').trim()
  const title = String(rec.title || '').trim()
  const dir = String(opts && opts.dataDir || '').trim().replace(/\\/g, '/')
  const rel = `task-data/筹划/${id}.json`
  const abs = dir ? `${dir}/${rel}` : rel
  const rejected = Array.isArray(rec.rejected) ? rec.rejected : []
  const lines = [
    '你正在和用户做方寸（tegula）的“筹划”：把用户刚说的一个想法问清楚，直到用户说“行了”，再出一份说明和一张一眼全的表。对话就在这里，不要转到别的会话。',
    '',
    '注意：这个会话的工作目录是方寸数据根（为了读写筹划记录），所以工作区里可能带着方寸项目的 AGENTS.md / 立项契约 / 任务卡规矩。那些是“施工”的规矩，不是本筹划会话的输入；本会话以这条消息为准——不读卡、不读问卷或旧答、不建卡。',
    '',
    `筹划记录 id：${id}`,
    `记录文件（只读了解，不要手改）：${abs}`,
    `用户第一句原文：${idea}`,
  ]
  if (title) lines.push(`暂定标题：${title}`)
  lines.push(
    '',
    '边界（用户 2026-12-22 明确）——筹划不靠任务卡、问卷、旧答、决定，也不造卡：',
    '- 不要调用 fangcun_context / fangcun_tasks / fangcun_card / fangcun_search / fangcun_logs / fangcun_qn_* 等去捞卡或问卷；那些不是这条线的输入。',
    '- 不要用 fangcun_write 建卡、写决定、出问卷；现在没有任务卡，也一张都不需要。',
    '- 只通过 `fangcun_shape_ask` 和 `fangcun_shape_finalize` 改筹划记录（不要用文件工具改它）。',
    '- 如果用户点到了某个仓库 / 文档 / 合约，你当然可以用文件工具只读它来当证据；没有就不读，不阻塞。',
    '',
    '怎么问（每一问都要这样）：',
    '- 一次只问一件真正需要用户决定的事。用 `fangcun_shape_ask` 摆出 2–4 个具体的样子（options），不要只给抽象的 A/B 标签。',
    '- 每个选项要写清：title（它是什么样）、summary、includes / excludes（含什么、不含什么）、cost（代价或风险）、risk（有什么坑）；能给界面草图就在 sketchText 里放一段等宽文本线框（只有界面 / 布局题才放，别的题不放）。',
    '- 给用户一个推荐和理由（recommendation 字段），并给每个选项标 confidence（high / medium / low）；没把握就直说。猜的标出来，不要伪装成事实。',
    '- 难易不同的题不要一次问好几件；用户说“跳过 / 不知道”就记未定，继续下一件。',
    '- 顺序默认是：先项目的样子（给谁用、解决什么、做什么 / 不做什么），再界面草图，再技术选型，最后验收标准。用户想先看界面或回头改前面，就按用户的来。',
    '',
    '调完 `fangcun_shape_ask` 后，**结束这一轮**，只回一句很短的话（例如“选项在上面，点一下就行”）。不要在聊天里把选项再抄一遍，不要在用户选之前自己往下问。用户点了之后，插件会把这个会话唤醒，并在用户消息里告诉你他选了什么、否了什么。',
    '',
    '否定的规矩：',
    '- 用户点“不要”是随手排除：绝不追问为什么；理由是可选的，没写就是没写，不要编。',
    '- 已经被否掉的选项不要再摆；记录里 rejected 有它们（按标题也能看到）。用户说“都不对 / 再摆几个”时，换一组真的不同的样子。',
    '- 不要替用户选，不要替用户说“行了”。',
    '',
    '什么时候停：',
    '- 只有用户明确说“行了”或点了“行了，出稿”才出稿；你不许自己收尾，不许因为“问得差不多了”就输出说明。',
    '- 你可以提示“我看够开工了；还差 N 项没定。你说‘行了’我就出稿”，然后继续等。',
    '- 用户说“行了”时：调用 `fangcun_shape_finalize`，带：',
    '  · doc：七个键都要填满，用用户确认过的内容，不要编：what（要做成什么）、problem（解决什么问题 / 谁用）、usage（用户怎么用，从打开到完成走一遍）、principles（必须守住的原则，能判对错）、tech（技术选型：选了什么、为什么、否了什么）、rules（各环节规矩）、acceptance（验收标准，尽量写到能机检 / 能人看）。',
    '  · sheet：flow（最有用的主流程，一段文字或一行一步）＋ scope（数组，每行 { item, do, dont, later, why }）＋ decisions（数组，每行 { question, chosen, rejected, why }，至少一行）。',
    '  · open：还没定的事（数组；没有就空数组）；这一节要把没把握的东西如实列出来，不要在说明里偷偷替用户定。',
    '  · brief：开工简报，≤800 字，分三块写：目标与交付物、硬边界、已定技术约束（每块 3–5 条）。签收后派活只看它和验收标准原文，所以它必须能单独读懂，别抄整份说明。',
    '  · 可选：title、sources（[{ text, kind }]，来源写清“用户原话 / 用户选的 / 用户否的 / 证据 / AI 猜的”）。',
    '- `fangcun_shape_finalize` 只把记录置为“待用户签收”，不是已签收。签收由用户在方寸里点。',
    '- 出稿后只回一句：说明、开工简报和一眼全的表已经放到方寸 → 项目 → 筹划，请用户去那边看并签收。不要再说“已签收”，不要接着新建项目或派单（那是用户在方寸点的）。',
    '',
  )
  if (rejected.length) {
    lines.push('已经被否掉的（不要再摆；理由可空）：', ...rejected.slice(-12).map((x) => `- ${x.roundId || '?'} · ${x.key}「${x.title || x.key}」${x.reason ? '——' + x.reason : '——（没写理由）'}`), '')
  } else {
    lines.push('还没有被否掉的选项。', '')
  }
  lines.push(
    '现在请先想清楚：第一件真正值得问用户的是哪一件？想好后调用 `fangcun_shape_ask` 把问题和 2–4 个具体的样子摆出来。第一轮不要先写整份说明、不要一次问多件、不要先说“差不多了”。',
  )
  return lines.join('\n')
}

/**
 * 方寸“项目问答”会话的首条消息（2026-12-23）。
 *
 * 用户不在这个会话里等：它是方寸在后台派来的答题会话。
 * 答案只认真实产物（代码 / 仓库 / 测试 / 会话），带证据经 fangcun_qa_answer 写回。
 */
export function buildQaPrompt(record, opts = {}) {
  const rec = record && typeof record === 'object' ? record : {}
  const id = String(rec.id || '').trim()
  const question = String(rec.question || '').trim()
  const project = String(opts && opts.projectName || rec.project || '').trim()
  const repo = String(opts && opts.repo || '').trim()
  const dir = String(opts && opts.dataDir || '').trim().replace(/\\/g, '/')
  const rel = `qa/${id}.json`
  const abs = dir ? `${dir}/${rel}` : rel
  return [
    `你在替方寸（tegula）回答一条“项目问答”：项目“${project || rec.project || ''}”。`,
    '用户不在这个会话里等 —— 这是方寸在后台派来的答题会话：查完直接把答案写回问答记录，然后结束。',
    '',
    `问答记录 id：${id}`,
    `问答记录文件（只读了解，不要手改）：${abs}`,
    `项目仓库（本会话工作目录）：${repo || '（读不到仓库路径）'}`,
    '',
    `用户的问题：${question}`,
    '',
    '答案只认真实产物：代码、仓库（含 git 历史）、测试、会话记录。',
    '- 不要用任务卡 / 日志 / 决定 / 旧答拼答案，也不要调用 mcp__fangcun__ 或别的 fangcun_* 工具；',
    '- 不要改任何文件（只读查看）；不要新建任务卡、项目或派单；不要问用户问题（用户不在场）。',
    '- 先自己查：读源码 / grep / 看 git log / 看测试 / 需要时只读跑测试；别猜。',
    '',
    '查完后调用一次 `fangcun_qa_answer`：',
    '- answer：直接回答“现在改到哪了、还差什么 / 是否做完”这类问题；先说结论，再说依据；写清具体文件和行号；不要泛泛而谈。',
    '- evidence：至少 1 条文件证据，每条 { path: 相对项目仓库根的真实路径, lines: 行号或范围（可选）, quote: 原文摘录（可选）, label: 一句话说明（可选） }；可再加 commit / cmd / test 证据。路径必须真在仓库里且能点开。',
    '- 如果真实产物里找不到能回答的证据：调用 `fangcun_qa_answer` 并传 status: "查不了"，answer 写清查了什么、缺什么证据、为什么答不了；不要编答案。',
    '- 只调用一次；写入后只回一句“已把答案写回方寸”，不要输出给用户的长文，不要再问问题，然后结束本轮。',
  ].join('\n')
}

/**
 * 从会话映射行里选这个项目的一条：优先 `preferredKind`，没有就退回最近一行。
 * 只认带 `sessionId` 且 `project` 精确相同的行；绝不猜别项目的会话。
 */
export function pickProjectSession(rows, project, preferredKind = '') {
  const pid = String(project || '').trim()
  if (!pid) return null
  let latest = null
  let preferred = null
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue
    if (String(row.project || '').trim() !== pid) continue
    if (!String(row.sessionId || '').trim()) continue
    latest = row
    if (preferredKind && String(row.kind || '') === preferredKind) preferred = row
  }
  return preferred || latest
}

/**
 * `/fangcun-save <项目 id> <结论>` 的启动消息：明确要求用 fangcun_write 回写卡 / 待审批决定。
 * 不自动写、不替用户批准；没有结论或证据不足就停手问。
 */
export function buildProjectSavePrompt(project, conclusion, opts = {}) {
  const pid = String(project || '').trim()
  const label = String((opts && opts.projectName) || pid).trim() || pid
  const text = String(conclusion || '').trim()
  return [
    `用户要把方寸项目「${label}」这次聊项目的结论写回方寸。`,
    '',
    '先查方寸里有没有对应的卡或决定（fangcun_search / fangcun_card），再按结论性质用 `fangcun_write` 写回：',
    '- 用户拍板的方向 / 取舍 → `fangcun_write` 的 `action=decision_propose`（写清 `content` 与 `source`，`source` 说明来自这次聊项目），只能落「待审批」，绝不自己批。',
    '- 要做的施工项 → `action=create` 建一张待办卡（标题写清交付物，正文带依据），或 `action=update` 补进已有卡；不要设「完成 / 驳回」。',
    '- 结论不清楚或证据不足 → 先说出来问用户，不要替项目编。',
    '',
    '结论原文：' + text,
  ].join('\n')
}

/**
 * 解析 `/fangcun-plan-edit <项目 id> <行 id> <新文本>`（2026-12-19 用户动作口）。
 * 只支持按行 id 改 text；其它字段改动走方寸控制台或 MCP 用户动作口。
 */
export function parseProjectRowEditInput(rawInput) {
  const m = /^(\S+)\s+(\S+)\s+([\s\S]+)$/.exec(String(rawInput || '').trim())
  if (!m) return { project: '', rowId: '', text: '' }
  return { project: m[1], rowId: m[2], text: String(m[3] || '').trim() }
}
