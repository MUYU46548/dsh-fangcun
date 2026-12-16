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
export function buildProjectChatPrompt(project, firstLine) {
  const pid = String(project || '').trim()
  const first = String(firstLine || '').trim()
  const lines = [
    `你正在和用户聊方寸项目「${pid}」。`,
    '',
    '先做两件事，再回答：',
    `1. 调 fangcun_context（project="${pid}"），读这个项目的章程、最近决定、在办卡和上次做到哪。`,
    `2. 调 fangcun_memory_briefing（project="${pid}"），看看这个项目相关的记忆。`,
    '',
    '这是“聊项目”，不是施工：先讨论、解释、给判断；不要自动建卡、改卡、改文件或派单。',
    '只有用户明确说“记下来 / 建卡 / 写回 / 改状态”时，才用 fangcun_write 等工具落回方寸。',
    '用户也可以发 `/fangcun-save <项目 id> <结论>` 明确要求把这条结论经 fangcun_write 写回卡或待审批决定。',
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
export function buildProjectSavePrompt(project, conclusion) {
  const pid = String(project || '').trim()
  const text = String(conclusion || '').trim()
  return [
    `用户要把方寸项目「${pid}」这次聊项目的结论写回方寸。`,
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
 * 规划启动消息（2026-12-16 · D-549 第三刀）：
 * 先读项目材料 → **先问用户** → 用户回答后才写交付物切片规划 → 停手交方寸批准。
 *
 * 为什么在 DSH 里：方寸不自带模型；用户拍板在 DSH 内聊项目、开始项目规划。
 * 为什么把数据根写死进消息：规划会要写 `task-data/规划/<项目>.md`，而 DSH 会话
 * 的 cwd 可能是项目仓库（不是数据根）；不写清绝对路径，模型会写到自己仓库里。
 */
export function buildProjectPlanPrompt(project, focus, opts = {}) {
  const pid = String(project || '').trim()
  const what = String(focus || '').trim()
  const dataDir = String((opts && opts.dataDir) || '').trim()
  const repo = String((opts && opts.repo) || '').trim()
  const base = dataDir.replace(/[\\/]+$/, '')
  const rel = (p) => (base ? base + '/' + p : p)
  const planPath = rel(`task-data/规划/${pid}.md`)
  const lines = [
    `你正在为方寸项目「${pid}」做规划（交付物切片），不是施工。`,
    '',
    '第一步：读真实材料（这些文件都在方寸数据根，不在你自己仓库里）：',
    `1. 调 fangcun_context（project="${pid}"）与 fangcun_memory_briefing（project="${pid}"）。`,
    `2. 读 ${rel(`task-data/需求/${pid}.md`)}：成功标准 / 最小成品 / 机检 / 人检 / 不做 / 未决问题 / 来源。`,
    `3. 读 ${rel(`task-data/现状包/${pid}.md`)}、${rel('task-data/决定.md')}、${rel('task-data/已排除.md')}、${rel('task-data/questionnaires/')} 里本项目已批准的卷。`,
    `4. 读 ${rel(`task-data/资源日历/${pid}.md`)}；没有这份文件就写“资源日历未建”，不许编成员和排期。`,
  ]
  if (dataDir) lines.push(`数据根的绝对路径：${dataDir}（上面是同一批文件）`)
  if (repo) lines.push(`项目仓库：${repo}（只用于核对；不要动它）`)
  lines.push(
    '',
    '第二步：**先问清楚（硬闸，不是礼貌）**：',
    '读完材料后先向用户提问，不要写规划文件。用 DSH 的提问工具（ask_user_question；拿不到就直接在回复里问），问 2–5 个真正影响产品的问题，至少覆盖：',
    '  - 这次先交付的最小成品是什么，用户具体能做什么 / 看到什么；',
    '  - 哪些明确不做；',
    '  - 还有哪些必须由用户拍板的取舍 / 约束。',
    '材料里已经写清的不要重复问；先压缩已知事实，再问真正缺的。',
    '等用户回答（可以分多轮）后再往下；用户也可以反问你，直接回答。**没问清之前不要写 `task-data/规划/`。**',
    '',
    '第三步：用户回答后再写规划产物：',
    `只写 \`${planPath}\`（只写这一份文件）。固定结构（方寸的批准闸会逐项校验）：`,
    '',
    '## 目标',
    '一句话：这个项目要交付什么用户能拿到的东西。',
    '',
    '## 交付物切片',
    '每片用 `### S-01 · 标题` 开头，固定字段：',
    '- 用户能做什么 / 看到什么：打开什么 / 能做什么 / 看到什么（可截图、可观察）',
    `- 需求：Q-xxx（必须是 task-data/需求/${pid}.md 里存在的编号）`,
    '- 状态：未做 / 可验 / 被验（三选一）',
    '- 机检：至少 1 条，写用户可观察的结果（不是“测试全绿”）',
    '- 人检：至少 1 条（截图 / 录屏 / 人工看到什么）',
    '- 活动：（可选）只能挂在这片下，写成缩进的 `- ...`',
    '',
    '## 风险与依赖',
    '每条风险 `### R-01 · 标题` 或依赖 `### D-01 · 标题`，每条必须有：',
    '- 依据：事实 / 证据 / 出处',
    '- 传导路径：X → Y → 挡住 S-01（写不出路径的只能算备注，不进这一节）',
    '- 先处理：是 / 否 / 哪条先做',
    '',
    '## 资源与排期',
    '## 不做',
    '## 下一步',
    '',
    '硬规则：交付物切片 ≥1，每片有“用户能做什么 / 看到什么”、需求编号、至少 1 条机检和 1 条人检；风险与依赖 ≥1 条且每条带依据 / 传导路径 / 先处理；没有证据的写“待确认”，不许编。',
    '不要拿仓库回归测试数（e2e-xxx N/0）当切片的主验收线；那种数最多算支撑证据。',
    '只读边界：只读上面点名的材料 + 用户回答；不要跑仓库测试、不要全仓扫源码 / 提交 / 卡片；材料不够就继续问用户，或在规划里写“待确认”并停手回报缺哪份。',
    '不要替用户批准规划、不要自动建施工卡、不要改其他文件。写完停手，告诉用户去方寸顶部“规划”页阅读、修改、否决或批准。',
  )
  if (what) lines.push('', '用户这次先给的关注点：' + what)
  else lines.push('', '用户还没有给具体关注点：读完材料后先说明两三条关键事实，再开始提问。')
  return lines.join('\n')
}
