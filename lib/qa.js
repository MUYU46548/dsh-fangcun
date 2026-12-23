/**
 * 方寸“项目问答”的 DSH 侧数据层（2026-12-23）。
 *
 * 与方寸主进程共用同一份 JSON：`<数据根>/qa/<记录 id>.json`。
 * 这个模块只做四件事：
 *   · 读写问答记录（不碰任务卡 / 问卷 / 决定）；
 *   · 把 DSH 会话 id 与问答记录绑在一起（`.dsh-chat/qa-sessions.json`）；
 *   · 校验并写回答案 + 证据（证据里的文件路径必须真在项目仓库里，保证能点开原文）；
 *   · 给问答会话的工具前闸（只读、不能改文件 / 建卡 / 写决定）。
 *
 * ⚠ 这里不调模型、不调宿主 agents；开会话在 index.js。
 * ⚠ 与方寸主进程各写各的字段：插件写 answer/evidence/status/isNew/answeredAt/sessionId，
 *   主进程写 seen/closed/updatedAt 等；读取一律 normalize。
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { projectRepoOf } from './dispatch.js'

export const QA_VERSION = 1
export const QA_DIR_NAME = 'qa'
export const QA_BINDINGS_FILE = path.join('.dsh-chat', 'qa-sessions.json')
export const QA_STATUSES = ['在查', '有答案', '查不了', '没查完']
const MAX_BINDINGS = 200

function str(v) {
  return typeof v === 'string' ? v : (v === undefined || v === null ? '' : String(v))
}

function now() {
  return new Date().toISOString()
}

export function qaRecordPath(dir, id) {
  const d = str(dir).trim()
  const rid = str(id).trim()
  if (!d || !rid || !/^[A-Za-z0-9._-]+$/.test(rid)) return ''
  return path.join(d, QA_DIR_NAME, rid + '.json')
}

export function qaBindingsPath(dir) {
  const d = str(dir).trim()
  return d ? path.join(d, QA_BINDINGS_FILE) : ''
}

function readJsonFile(file, fallback) {
  try {
    if (!file || !fs.existsSync(file)) return fallback
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonFile(file, value) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, file)
}

function normalizeEvidence(raw) {
  if (!raw) return null
  if (typeof raw === 'string') {
    const quote = raw.trim()
    return quote ? { kind: 'quote', quote } : null
  }
  if (typeof raw !== 'object') return null
  let p = str(raw.path).trim()
  let lines = str(raw.lines).trim()
  if (p) {
    const m = /^(.*?):(\d+(?:\s*[-–]\s*\d+)?)$/.exec(p)
    if (m && !lines) {
      p = m[1]
      lines = m[2].replace(/\s+/g, '')
    }
  }
  const quote = str(raw.quote).trim()
  const commit = str(raw.commit).trim()
  const cmd = str(raw.cmd).trim()
  const label = str(raw.label).trim()
  const kind = str(raw.kind).trim()
  const note = str(raw.note).trim()
  if (!p && !quote && !commit && !cmd && !note) return null
  return {
    ...(kind ? { kind } : {}),
    ...(label ? { label } : {}),
    ...(p ? { path: p.replace(/\\/g, '/') } : {}),
    ...(lines ? { lines } : {}),
    ...(quote ? { quote } : {}),
    ...(commit ? { commit } : {}),
    ...(cmd ? { cmd } : {}),
    ...(note ? { note } : {}),
  }
}

export function normalizeQaRecord(raw, fallbackId = '') {
  const r = raw && typeof raw === 'object' ? raw : {}
  const status = QA_STATUSES.includes(str(r.status)) ? str(r.status) : '在查'
  const created = str(r.createdAt) || now()
  const evidence = (Array.isArray(r.evidence) ? r.evidence : []).map(normalizeEvidence).filter(Boolean)
  return {
    version: Number(r.version) || QA_VERSION,
    id: str(r.id).trim() || fallbackId,
    project: str(r.project).trim(),
    question: str(r.question).trim(),
    status,
    answer: str(r.answer),
    evidence,
    error: str(r.error),
    isNew: r.isNew === true,
    closed: r.closed === true,
    createdAt: created,
    updatedAt: str(r.updatedAt) || created,
    dispatchedAt: str(r.dispatchedAt),
    answeredAt: str(r.answeredAt),
    seenAt: str(r.seenAt),
    sessionId: str(r.sessionId),
  }
}

export function readQaRecord(dir, id) {
  const file = qaRecordPath(dir, id)
  if (!file) return { ok: false, error: '问答记录 id 不合法' }
  try {
    if (!fs.existsSync(file)) return { ok: true, exists: false, path: file }
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object') return { ok: false, error: '问答记录不是对象' }
    return { ok: true, exists: true, record: normalizeQaRecord(raw, str(id)), path: file }
  } catch (e) {
    return { ok: false, error: '读问答记录失败：' + str(e && e.message) }
  }
}

export function writeQaRecord(dir, rec) {
  const file = qaRecordPath(dir, rec && rec.id)
  if (!file) return { ok: false, error: '问答记录 id 不合法' }
  try {
    writeJsonFile(file, rec)
    return { ok: true, path: file }
  } catch (e) {
    return { ok: false, error: '写问答记录失败：' + str(e && e.message) }
  }
}

export function readQaBindings(dir) {
  const file = qaBindingsPath(dir)
  const raw = readJsonFile(file, [])
  if (!Array.isArray(raw)) return []
  return raw.filter((x) => x && typeof x === 'object' && x.sessionId && x.recordId).map((x) => ({
    sessionId: str(x.sessionId).trim(),
    recordId: str(x.recordId).trim(),
    title: str(x.title),
    cwd: str(x.cwd),
    at: str(x.at),
  }))
}

export function writeQaBindings(dir, rows) {
  const file = qaBindingsPath(dir)
  if (!file) return { ok: false, error: '没有数据根' }
  try {
    const list = Array.isArray(rows) ? rows.slice(-MAX_BINDINGS) : []
    writeJsonFile(file, list)
    return { ok: true }
  } catch (e) {
    return { ok: false, error: '写问答会话绑定失败：' + str(e && e.message) }
  }
}

export function qaBindingOfSession(dir, sessionId) {
  const sid = str(sessionId).trim()
  if (!sid) return null
  const rows = readQaBindings(dir)
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i].sessionId === sid) return rows[i]
  }
  return null
}

export function qaBindingOfRecord(dir, recordId) {
  const rid = str(recordId).trim()
  if (!rid) return null
  const rows = readQaBindings(dir)
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i].recordId === rid) return rows[i]
  }
  return null
}

/**
 * 把 DSH 会话挂到一条问答上：写绑定 + 回填 sessionId。
 * 不覆盖已经写回的答案（重查是主进程先清空 status/answer 再派单）。
 */
export function attachQaSession(dir, { sessionId, recordId, title, cwd }) {
  const sid = str(sessionId).trim()
  const rid = str(recordId).trim()
  if (!sid || !rid) return { ok: false, error: '缺会话或问答记录 id' }
  const rows = readQaBindings(dir).filter((x) => x.sessionId !== sid && x.recordId !== rid)
  rows.push({ sessionId: sid, recordId: rid, title: str(title), cwd: str(cwd), at: now() })
  const wb = writeQaBindings(dir, rows)
  const rr = readQaRecord(dir, rid)
  if (rr.ok && rr.exists && rr.record) {
    const rec = rr.record
    rec.sessionId = sid
    if (rec.status === '没查完') rec.status = '在查'
    rec.updatedAt = now()
    writeQaRecord(dir, rec)
  }
  return wb
}

/** 会话没建起来 / 开不了：落“没查完”（只在还没有答案时改，别把答案盖掉）。 */
export function markQaUnfinished(dir, recordId, error) {
  const rr = readQaRecord(dir, recordId)
  if (!rr.ok || !rr.exists || !rr.record) return { ok: false, error: rr.error || '问答记录不见了' }
  const rec = rr.record
  if (rec.status === '有答案' || rec.status === '查不了') return { ok: true, record: rec }
  rec.status = '没查完'
  rec.error = str(error || '没查完')
  rec.updatedAt = now()
  const w = writeQaRecord(dir, rec)
  if (!w.ok) return { ok: false, error: w.error }
  return { ok: true, record: rec }
}

function pathInsideRepo(repoDir, rel) {
  const root = path.resolve(repoDir)
  const abs = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(root, rel)
  const rootNorm = process.platform === 'win32' ? root.toLowerCase() : root
  const absNorm = process.platform === 'win32' ? abs.toLowerCase() : abs
  if (absNorm !== rootNorm && !absNorm.startsWith(rootNorm + path.sep)) return { ok: false }
  let st = null
  try { st = fs.statSync(abs) } catch { st = null }
  return { ok: !!st && st.isFile(), abs }
}

/**
 * 写回答案（由问答会话调 `fangcun_qa_answer`）。
 * 有答案：必须带至少一条能在项目仓库里找到的文件证据（否则证据点不开 = 没证据）。
 */
export function answerQa(dir, sessionId, payload = {}) {
  const binding = qaBindingOfSession(dir, sessionId)
  if (!binding) return { ok: false, error: '这个会话不是问答会话' }
  const rr = readQaRecord(dir, binding.recordId)
  if (!rr.ok) return { ok: false, error: rr.error || '读不到问答记录' }
  if (!rr.exists || !rr.record) return { ok: false, error: '问答记录已经不见了' }
  const rec = rr.record
  if (rec.closed) return { ok: false, error: '这条问答已经被用户关闭了' }

  const wantStatus = str(payload.status).trim()
  const reason = str(payload.reason).trim()
  const answer = str(payload.answer).replace(/\r\n?/g, '\n').trim()
  const rawEvidence = Array.isArray(payload.evidence) ? payload.evidence : []
  const evidence = rawEvidence.map(normalizeEvidence).filter(Boolean)

  if (wantStatus === '查不了') {
    if (!answer && !reason) return { ok: false, error: '查不了也要写清查了什么、为什么答不了（answer / reason）' }
    rec.status = '查不了'
    rec.answer = answer || reason
    rec.evidence = evidence
    rec.error = reason || answer
    rec.isNew = false
    rec.answeredAt = now()
    rec.updatedAt = rec.answeredAt
    rec.sessionId = str(sessionId)
    const w = writeQaRecord(dir, rec)
    if (!w.ok) return { ok: false, error: w.error }
    return { ok: true, record: rec }
  }

  if (wantStatus && wantStatus !== '有答案') {
    return { ok: false, error: 'status 只能是 有答案 或 查不了' }
  }
  if (!answer) return { ok: false, error: '缺 answer —— 答案正文不能为空' }
  if (!evidence.length) {
    return { ok: false, error: '缺 evidence —— 答案必须带至少一条证据（文件路径 / 提交 / 命令 / 原文）' }
  }

  const repoDir = str(projectRepoOf(dir, rec.project))
  let fileCount = 0
  const missing = []
  for (const ev of evidence) {
    if (!ev.path) continue
    if (!repoDir) { missing.push(ev.path + '（项目仓库读不到）'); continue }
    const chk = pathInsideRepo(repoDir, ev.path)
    if (!chk.ok) { missing.push(ev.path); continue }
    fileCount += 1
  }
  if (missing.length) {
    return {
      ok: false,
      error: '证据里的文件在项目仓库里不存在 / 不在仓库内：' + missing.join('、')
        + '。请改成相对仓库根的真实路径（并且别用绝对路径或跳出仓库）。',
    }
  }
  if (!fileCount) {
    return { ok: false, error: '至少要有 1 条带 path 的文件证据（证据要能点开原文）' }
  }

  rec.status = '有答案'
  rec.answer = answer
  rec.evidence = evidence
  rec.error = ''
  rec.isNew = true
  rec.answeredAt = now()
  rec.updatedAt = rec.answeredAt
  rec.sessionId = str(sessionId)
  const w = writeQaRecord(dir, rec)
  if (!w.ok) return { ok: false, error: w.error }
  return { ok: true, record: rec }
}

/**
 * 问答会话的工具前闸：只读代码 / 仓库 / 测试 / 会话，答案经 fangcun_qa_answer 写回。
 * 不能改文件、不能建卡、不能写决定/问卷、不能调别的方寸工具。
 * @returns {string} 空串 = 放行；非空 = 拒绝理由
 */
export function qaToolDenied(tool) {
  const t = str(tool).trim()
  if (!t) return ''
  if (t === 'fangcun_qa_answer') return ''
  if (t.startsWith('mcp__fangcun__')) {
    return '问答会话不靠任务卡 / 日志 / 决定拼答案：这次不用方寸 MCP 工具。答案只认真实代码、仓库、测试、会话。'
  }
  if (t.startsWith('fangcun_')) {
    return '问答会话只用 fangcun_qa_answer 写回答案；别的方寸工具不是这条线的输入。'
  }
  if (t === 'write' || t === 'edit' || t === 'multi_edit' || t === 'notebook_edit') {
    return '问答会话只读：不要改任何文件。答案带证据写回方寸即可。'
  }
  return ''
}
