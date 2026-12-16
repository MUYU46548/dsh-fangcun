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
 * 解析 `/fangcun-chat [--new] <项目 id> [第一句]`。
 * 默认在当前会话聊（第一刀）；`--new` 新开一个绑定项目的会话（2026-12-16 第二刀）。
 * @param {string} rawInput 命令名后的原始输入
 */
export function parseProjectChatInput(rawInput) {
  let raw = String(rawInput || '').trim()
  let newSession = false
  for (;;) {
    const flag = /^--new(?:\s+|$)/.exec(raw)
    if (!flag) break
    newSession = true
    raw = raw.slice(flag[0].length).trimStart()
  }
  const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(raw)
  if (!m) return { project: '', firstLine: '', newSession }
  return { project: m[1], firstLine: String(m[2] || '').trim(), newSession }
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
    '缺证据就直说缺什么，不要替项目编目标或结论。',
  ]
  if (first) lines.push('', '用户的第一句：' + first)
  else lines.push('', '用户还没说具体聊什么：先用两三句说清你读到的项目关键事实，再问用户想聊哪一块；不要动任何东西。')
  return lines.join('\n')
}
