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
 * 规划启动消息（2026-12-16 晚统一后）：
 * 任务书由方寸 MCP `planning_taskbook` 返回（与方寸规划页同一份 `buildPlanTaskBook(artifact)`）。
 * 插件不再自己写“先问再写”的规则，避免与方寸内部调度各维护一套；这里只附上用户这次的关注点。
 */
export function buildProjectPlanPrompt(taskBook, focus) {
  const book = String(taskBook || '').trim()
  if (!book) throw new Error('缺方寸 planning_taskbook 返回的任务书')
  const what = String(focus || '').trim()
  if (!what) return book
  return book + '\n\n---\n\n用户这次先给的关注点：' + what
}

/** 续开规划会话时的短跟进：任务书已在原会话里，不重复灌一份；也不替用户批准。 */
export function buildProjectPlanResumePrompt(project, focus) {
  const pid = String(project || '').trim()
  const what = String(focus || '').trim()
  const lines = [
    `继续方寸项目「${pid}」上次的规划会话。`,
    '先读已有的对话与当前规划产物，按已经走通的方寸本轮问答推进；不要重问已回答的问题，不要替用户批准规划。',
  ]
  if (what) lines.push('', '这次关注点：' + what)
  else lines.push('', '接着上次停下的地方继续。')
  return lines.join('\n')
}
