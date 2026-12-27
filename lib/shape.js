/**
 * 方寸「筹划」会话的数据层（2026-12-22 · DSH 侧）。
 *
 * 与方寸主进程共用一个 JSON：`<数据根>/task-data/筹划/<记录 id>.json`。
 * 这个文件只做四件事：
 *   · 读写筹划记录（不碰任务卡 / 问卷 / 决定）；
 *   · 把 DSH 会话 id 与筹划记录绑在一起（`.dsh-chat/shape-sessions.json`）；
 *   · 让模型摆题（一问 + 2–4 个具体样子），把用户点的选 / 否 / 跳过 / 行了记回记录；
 *   · 用户点了之后拼一条给模型的跟进消息，由 index.js 投回同一个 DSH 会话。
 *
 * ⚠ 这里不调模型、不调宿主 agents；投递在 index.js。
 * ⚠ DSH 插件与方寸主进程都可能写这份 JSON：双方都只读-改-写（后写覆盖同字段），
 *   字段各管各的：插件写 rounds/rejected/doc/sheet/sessionId，方寸写 status/project。
 */
import * as fs from 'node:fs'
import * as path from 'node:path'

export const SHAPE_VERSION = 1
export const SHAPE_DIR_NAME = '筹划'
export const SHAPE_BINDINGS_FILE = path.join('.dsh-chat', 'shape-sessions.json')
export const SHAPE_STATUSES = ['draft', 'talking', 'ready', 'signed', 'project', 'dispatched', 'accepted', 'rejected']
export const SHAPE_DOC_KEYS = ['what', 'problem', 'usage', 'principles', 'tech', 'rules', 'acceptance']
export const SHAPE_BRIEF_MAX_CHARS = 800
const MAX_OPTIONS = 4
const MAX_ROUNDS = 40
const MAX_REJECTED = 80
const MAX_BINDINGS = 200

function str(v) {
  return typeof v === 'string' ? v : (v === undefined || v === null ? '' : String(v))
}

function now() {
  return new Date().toISOString()
}

function clone(v) {
  return JSON.parse(JSON.stringify(v))
}

export function shapeRecordPath(dir, id) {
  const d = str(dir).trim()
  const rid = str(id).trim()
  if (!d || !rid || !/^[A-Za-z0-9._-]+$/.test(rid)) return ''
  return path.join(d, 'task-data', SHAPE_DIR_NAME, rid + '.json')
}

export function shapeBindingsPath(dir) {
  const d = str(dir).trim()
  return d ? path.join(d, SHAPE_BINDINGS_FILE) : ''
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

export function normalizeShapeRecord(raw, fallbackId = '') {
  const r = raw && typeof raw === 'object' ? raw : {}
  const id = str(r.id).trim() || fallbackId
  const status = SHAPE_STATUSES.includes(str(r.status)) ? str(r.status) : 'draft'
  const rounds = (Array.isArray(r.rounds) ? r.rounds : []).map((rd, i) => {
    if (!rd || typeof rd !== 'object') return null
    const q = str(rd.question).trim()
    if (!q) return null
    const options = (Array.isArray(rd.options) ? rd.options : []).map((op) => {
      if (!op || typeof op !== 'object') return null
      const key = str(op.key).trim()
      const title = str(op.title).trim()
      if (!key || !title) return null
      return {
        key, title,
        summary: str(op.summary), includes: str(op.includes), excludes: str(op.excludes),
        cost: str(op.cost), risk: str(op.risk), sketchText: str(op.sketchText),
        recommended: op.recommended === true, confidence: str(op.confidence),
      }
    }).filter(Boolean)
    const a = rd.answer && typeof rd.answer === 'object' ? rd.answer : null
    let answer = null
    if (a) {
      const kind = str(a.kind).trim()
      if (kind) {
        answer = {
          kind,
          keys: Array.isArray(a.keys) ? a.keys.map((x) => str(x)) : [],
          text: str(a.text), reason: str(a.reason), at: str(a.at),
        }
        if (a.reasons && typeof a.reasons === 'object' && !Array.isArray(a.reasons)) {
          const reasons = {}
          for (const [k, v] of Object.entries(a.reasons)) {
            const s = str(v).trim()
            if (s) reasons[str(k)] = s
          }
          if (Object.keys(reasons).length) answer.reasons = reasons
        }
      }
    }
    return {
      id: str(rd.id).trim() || `q${i + 1}`,
      stage: str(rd.stage), question: q, options,
      recommendation: str(rd.recommendation),
      allowMore: rd.allowMore !== false, allowSkip: rd.allowSkip !== false,
      createdAt: str(rd.createdAt), answer,
    }
  }).filter(Boolean)
  const rejected = (Array.isArray(r.rejected) ? r.rejected : []).map((x) => {
    if (!x || typeof x !== 'object') return null
    const key = str(x.key).trim()
    if (!key) return null
    return {
      key, title: str(x.title), reason: str(x.reason),
      roundId: str(x.roundId), at: str(x.at),
    }
  }).filter(Boolean)
  const docRaw = r.doc && typeof r.doc === 'object' ? r.doc : null
  let doc = null
  if (docRaw) {
    const d = {}
    for (const k of SHAPE_DOC_KEYS) d[k] = str(docRaw[k])
    if (Object.values(d).some((s) => s.trim())) doc = d
  }
  const sheetRaw = r.sheet && typeof r.sheet === 'object' ? r.sheet : null
  let sheet = null
  if (sheetRaw) {
    const scope = (Array.isArray(sheetRaw.scope) ? sheetRaw.scope : []).map((x) => {
      if (!x || typeof x !== 'object') return null
      const item = str(x.item).trim()
      if (!item) return null
      return { item, do: str(x.do), dont: str(x.dont), later: str(x.later), why: str(x.why) }
    }).filter(Boolean)
    const decisions = (Array.isArray(sheetRaw.decisions) ? sheetRaw.decisions : []).map((x) => {
      if (!x || typeof x !== 'object') return null
      const question = str(x.question).trim()
      if (!question) return null
      return { question, chosen: str(x.chosen), rejected: str(x.rejected), why: str(x.why) }
    }).filter(Boolean)
    const flow = str(sheetRaw.flow)
    if (flow.trim() || scope.length || decisions.length) sheet = { flow, scope, decisions }
  }
  const sources = (Array.isArray(r.sources) ? r.sources : []).map((x) => {
    if (!x || typeof x !== 'object') return null
    const text = str(x.text).trim()
    return text ? { text, kind: str(x.kind) } : null
  }).filter(Boolean)
  const created = str(r.createdAt) || now()
  return {
    version: Number(r.version) || SHAPE_VERSION,
    id,
    title: str(r.title).trim() || '未命名筹划',
    idea: str(r.idea).trim(),
    status,
    createdAt: created,
    updatedAt: str(r.updatedAt) || created,
    project: str(r.project).trim(),
    sessionId: str(r.sessionId).trim(),
    ...(str(r.acceptedAt).trim() ? { acceptedAt: str(r.acceptedAt).trim() } : {}),
    ...(str(r.rejectedAt).trim() ? { rejectedAt: str(r.rejectedAt).trim() } : {}),
    ...(str(r.brief).trim() ? { brief: str(r.brief).trim() } : {}),
    rounds, rejected,
    open: (Array.isArray(r.open) ? r.open : []).map((x) => str(x).trim()).filter(Boolean),
    doc, sheet,
    ...(sources.length ? { sources } : {}),
  }
}

export function readShapeRecord(dir, id) {
  const file = shapeRecordPath(dir, id)
  if (!file) return { ok: false, error: '筹划记录 id 不合法' }
  try {
    if (!fs.existsSync(file)) return { ok: true, exists: false, path: file }
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object') return { ok: false, error: '筹划记录不是对象' }
    return { ok: true, exists: true, record: normalizeShapeRecord(raw, str(id)), path: file }
  } catch (e) {
    return { ok: false, error: '读筹划记录失败：' + str(e && e.message) }
  }
}

export function writeShapeRecord(dir, rec) {
  const file = shapeRecordPath(dir, rec && rec.id)
  if (!file) return { ok: false, error: '筹划记录 id 不合法' }
  try {
    writeJsonFile(file, rec)
    return { ok: true, path: file }
  } catch (e) {
    return { ok: false, error: '写筹划记录失败：' + str(e && e.message) }
  }
}

export function readShapeBindings(dir) {
  const file = shapeBindingsPath(dir)
  const raw = readJsonFile(file, [])
  if (!Array.isArray(raw)) return []
  return raw.filter((x) => x && typeof x === 'object' && x.sessionId && x.recordId).map((x) => ({
    sessionId: str(x.sessionId).trim(),
    recordId: str(x.recordId || x.project).trim(),
    title: str(x.title),
    cwd: str(x.cwd),
    at: str(x.at),
  }))
}

export function writeShapeBindings(dir, rows) {
  const file = shapeBindingsPath(dir)
  if (!file) return { ok: false, error: '没有数据根' }
  try {
    const list = Array.isArray(rows) ? rows.slice(-MAX_BINDINGS) : []
    writeJsonFile(file, list)
    return { ok: true }
  } catch (e) {
    return { ok: false, error: '写筹划会话绑定失败：' + str(e && e.message) }
  }
}

export function shapeBindingOfSession(dir, sessionId) {
  const sid = str(sessionId).trim()
  if (!sid) return null
  const rows = readShapeBindings(dir)
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i].sessionId === sid) return rows[i]
  }
  return null
}

export function shapeBindingOfRecord(dir, recordId) {
  const rid = str(recordId).trim()
  if (!rid) return null
  const rows = readShapeBindings(dir)
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i].recordId === rid) return rows[i]
  }
  return null
}

export function attachShapeSession(dir, { sessionId, recordId, title, cwd }) {
  const sid = str(sessionId).trim()
  const rid = str(recordId).trim()
  if (!sid || !rid) return { ok: false, error: '缺会话或筹划记录 id' }
  const rows = readShapeBindings(dir).filter((x) => x.sessionId !== sid && x.recordId !== rid)
  rows.push({ sessionId: sid, recordId: rid, title: str(title), cwd: str(cwd), at: now() })
  const wb = writeShapeBindings(dir, rows)
  const rr = readShapeRecord(dir, rid)
  if (rr.ok && rr.exists && rr.record) {
    const rec = rr.record
    rec.sessionId = sid
    if (rec.status === 'draft') rec.status = 'talking'
    rec.updatedAt = now()
    writeShapeRecord(dir, rec)
  }
  return wb
}

function currentRound(rec) {
  if (!rec || !Array.isArray(rec.rounds)) return null
  for (let i = rec.rounds.length - 1; i >= 0; i -= 1) {
    const rd = rec.rounds[i]
    if (rd && !(rd.answer && rd.answer.kind)) return rd
  }
  return null
}

function rejectedOfRound(rec, roundId) {
  return (rec.rejected || []).filter((x) => String(x.roundId || '') === String(roundId || ''))
}

function shortRejects(rec) {
  const list = rec.rejected || []
  if (!list.length) return '（还没有被否的选项）'
  return list.slice(-12).map((x) => {
    const why = x.reason ? `——${x.reason}` : '——（没写理由）'
    return `- ${x.roundId || '?'} · ${x.key}「${x.title || x.key}」${why}`
  }).join('\n')
}

function recordBrief(rec) {
  const answered = (rec.rounds || []).filter((r) => r.answer && r.answer.kind)
  const lines = []
  if (answered.length) {
    lines.push('已问过的：')
    for (const r of answered.slice(-8)) {
      const a = r.answer || {}
      let what = a.kind
      if (a.kind === 'pick') what = '就这个 ' + (a.keys || []).join(' / ') + '「' + pickTitle(r, a.keys) + '」'
      else if (a.kind === 'free') what = '用户说：' + (a.text || '')
      else if (a.kind === 'skip') what = '跳过'
      else if (a.kind === 'more') what = '再摆几个'
      else if (a.kind === 'done') what = '行了，出稿'
      lines.push(`- ${r.id}「${r.question}」→ ${what}`)
    }
  }
  lines.push('已经被否掉的（不要重复摆）：')
  lines.push(shortRejects(rec))
  return lines.join('\n')
}

function pickTitle(round, keys) {
  const k = (keys || [])[0]
  const o = ((round && round.options) || []).find((x) => x.key === k)
  return o ? o.title : ''
}

function shapeStateOf(rec, binding) {
  const rd = currentRound(rec)
  const answeredRounds = (rec.rounds || []).filter((r) => r.answer && r.answer.kind)
  const lastAnswerKind = answeredRounds.length
    ? String(answeredRounds[answeredRounds.length - 1].answer.kind || '')
    : ''
  return {
    ok: true,
    active: true,
    sessionId: binding.sessionId,
    recordId: rec.id,
    title: rec.title,
    idea: rec.idea,
    status: rec.status,
    project: rec.project || '',
    answered: answeredRounds.length,
    lastAnswerKind,
    rejected: clone(rec.rejected || []),
    open: clone(rec.open || []),
    hasArtifact: !!(rec.doc && rec.sheet),
    question: rd ? {
      id: rd.id,
      stage: rd.stage,
      question: rd.question,
      options: clone(rd.options || []),
      recommendation: rd.recommendation || '',
      allowMore: rd.allowMore !== false,
      allowSkip: rd.allowSkip !== false,
    } : null,
  }
}

function readForSession(dir, sessionId) {
  const binding = shapeBindingOfSession(dir, sessionId)
  if (!binding) return { ok: false, error: '这个会话不是筹划会话' }
  const rr = readShapeRecord(dir, binding.recordId)
  if (!rr.ok) return { ok: false, error: rr.error || '读不到筹划记录' }
  if (!rr.exists) return { ok: false, error: '筹划记录已经不见了' }
  return { ok: true, record: rr.record, binding }
}

/** 面板轮询用：按 DSH 会话找当前筹划状态。 */
export function shapeStateBySession(dir, sessionId) {
  const sid = str(sessionId).trim()
  if (!sid) return { ok: true, active: false }
  const binding = shapeBindingOfSession(dir, sid)
  if (!binding) return { ok: true, active: false }
  const rr = readShapeRecord(dir, binding.recordId)
  if (!rr.ok) return { ok: false, error: rr.error || '读不到筹划记录' }
  if (!rr.exists || !rr.record) return { ok: false, error: '筹划记录已经不见了' }
  return shapeStateOf(rr.record, binding)
}

function lockedStatus(rec) {
  return rec.status === 'signed' || rec.status === 'project' || rec.status === 'dispatched'
    || rec.status === 'accepted' || rec.status === 'rejected'
}

export function askShape(dir, sessionId, payload = {}) {
  const r = readForSession(dir, sessionId)
  if (!r.ok) return { ok: false, error: r.error }
  const rec = r.record
  if (lockedStatus(rec)) return { ok: false, error: '这间筹划已经签收 / 立项 / 派单 / 验收 / 判否了，不能再改；要改请新开一条筹划' }
  const q = str(payload.question).trim()
  if (!q) return { ok: false, error: '缺问题（question）' }
  if (q.length > 2000) return { ok: false, error: '问题太长了（上限 2000 字）' }
  if (currentRound(rec)) {
    return { ok: false, error: '上一问还没答 —— 一次只能摆一问；等用户点了再问下一件' }
  }
  if ((rec.rounds || []).length >= MAX_ROUNDS) return { ok: false, error: '问得太多了（上限 ' + MAX_ROUNDS + ' 问）；先把已经知道的收敛成说明' }
  const rawOptions = Array.isArray(payload.options) ? payload.options : []
  if (rawOptions.length < 2 || rawOptions.length > MAX_OPTIONS) {
    return { ok: false, error: '每题要有 2–4 个具体的样子（options）' }
  }
  const rejectedTitles = new Set((rec.rejected || []).map((x) => str(x.title).trim()))
  const options = []
  const seenKeys = new Set()
  for (let i = 0; i < rawOptions.length; i += 1) {
    const raw = rawOptions[i] && typeof rawOptions[i] === 'object' ? rawOptions[i] : {}
    let key = str(raw.key).trim().toUpperCase()
    if (!key) key = String.fromCharCode(65 + i)
    if (!/^[A-Z0-9]{1,3}$/.test(key)) return { ok: false, error: '选项 key 只能是字母 / 数字（A、B、C…）' }
    if (seenKeys.has(key)) return { ok: false, error: '选项 key 重复：' + key }
    seenKeys.add(key)
    const title = str(raw.title).trim()
    if (!title) return { ok: false, error: `选项 ${key} 缺 title` }
    if (rejectedTitles.has(title)) return { ok: false, error: `选项「${title}」已经被用户否过 —— 不要再摆它；换一个真的不同的样子` }
    if (title.length > 200) return { ok: false, error: `选项 ${key} 的 title 太长（上限 200 字）` }
    const confidenceRaw = str(raw.confidence).trim().toLowerCase()
    const confidence = ['high', 'medium', 'low'].includes(confidenceRaw) ? confidenceRaw : ''
    options.push({
      key, title,
      summary: str(raw.summary).slice(0, 800),
      includes: str(raw.includes).slice(0, 400),
      excludes: str(raw.excludes).slice(0, 400),
      cost: str(raw.cost).slice(0, 400),
      risk: str(raw.risk).slice(0, 400),
      sketchText: str(raw.sketchText).slice(0, 3000),
      recommended: raw.recommended === true,
      confidence,
    })
  }
  let n = (rec.rounds || []).length + 1
  while ((rec.rounds || []).some((x) => x.id === 'q' + n)) n += 1
  const at = now()
  const round = {
    id: 'q' + n,
    stage: str(payload.stage).slice(0, 40),
    question: q,
    options,
    recommendation: str(payload.recommendation).slice(0, 1200),
    allowMore: payload.allowMore !== false,
    allowSkip: payload.allowSkip !== false,
    createdAt: at,
    answer: null,
  }
  rec.rounds.push(round)
  if (rec.status === 'draft' || rec.status === 'ready') rec.status = 'talking'
  rec.sessionId = str(sessionId)
  rec.updatedAt = at
  const w = writeShapeRecord(dir, rec)
  if (!w.ok) return { ok: false, error: w.error }
  return { ok: true, roundId: round.id, round: clone(round), record: rec }
}

function followupFor(rec, action, extra = {}) {
  const head = `（筹划面板 · 用户点击）\n操作：${action}`
  const lines = [head]
  if (extra.pick) lines.push(`用户选了：${extra.pick.key}「${extra.pick.title}」`)
  if (extra.text) lines.push(`用户说：${extra.text}`)
  if (extra.current) lines.push(`当前问题编号：${extra.current}`)
  lines.push(
    '', recordBrief(rec), '',
    '请接着：',
    '- 一次只问一件真正需要用户决定的事，用 fangcun_shape_ask 把选项摆到筹划面板；调用后本轮只回一句，结束本轮，等用户点。',
    '- 已经被否的选项不要再摆；实在需要，就换一组真的不同的样子。',
    '- 只有用户明确说“行了” / 点“行了”才出稿；不要替用户收尾，不要替用户答。',
    '- 出稿用 fangcun_shape_finalize（记得带 brief 开工简报，≤800 字）；不要把状态标成已签收（签收由用户在方寸点）。',
  )
  return lines.join('\n')
}

export function applyShapeAnswer(dir, sessionId, payload = {}) {
  const r = readForSession(dir, sessionId)
  if (!r.ok) return { ok: false, error: r.error }
  const rec = r.record
  if (lockedStatus(rec)) return { ok: false, error: '这间筹划已经签收 / 立项 / 派单 / 验收 / 判否了，不能再改' }
  const action = str(payload.action).trim()
  const rd = currentRound(rec)
  const at = now()
  if (action === 'reject') {
    if (!rd) return { ok: false, error: '现在没有待答的问题' }
    const key = str(payload.optionKey).trim().toUpperCase()
    const op = (rd.options || []).find((x) => x.key === key)
    if (!op) return { ok: false, error: '当前问题里没有选项 ' + key }
    const already = (rec.rejected || []).some((x) => x.roundId === rd.id && x.key === key)
    if (already) return { ok: true, record: rec, wake: false, state: shapeStateOf(rec, r.binding) }
    if ((rec.rejected || []).length >= MAX_REJECTED) return { ok: false, error: '否掉的选项太多了（上限 ' + MAX_REJECTED + ' 条）' }
    rec.rejected.push({ key, title: op.title, reason: str(payload.reason).trim(), roundId: rd.id, at })
    rec.updatedAt = at
    const w = writeShapeRecord(dir, rec)
    if (!w.ok) return { ok: false, error: w.error }
    return { ok: true, record: rec, wake: false, state: shapeStateOf(rec, r.binding) }
  }
  if (action === 'undoReject') {
    const key = str(payload.optionKey).trim().toUpperCase()
    const rid = str(payload.roundId).trim() || (rd ? rd.id : '')
    const before = rec.rejected.length
    rec.rejected = rec.rejected.filter((x) => !(x.key === key && (!rid || x.roundId === rid)))
    if (rec.rejected.length === before) return { ok: true, record: rec, wake: false, state: shapeStateOf(rec, r.binding) }
    rec.updatedAt = at
    const w = writeShapeRecord(dir, rec)
    if (!w.ok) return { ok: false, error: w.error }
    return { ok: true, record: rec, wake: false, state: shapeStateOf(rec, r.binding) }
  }
  if (action === 'rejectReason') {
    const key = str(payload.optionKey).trim().toUpperCase()
    const rid = str(payload.roundId).trim() || (rd ? rd.id : '')
    const entry = rec.rejected.find((x) => x.key === key && (!rid || x.roundId === rid))
    if (!entry) return { ok: false, error: '找不到刚否掉的选项' }
    entry.reason = str(payload.reason).trim()
    rec.updatedAt = at
    const w = writeShapeRecord(dir, rec)
    if (!w.ok) return { ok: false, error: w.error }
    return { ok: true, record: rec, wake: false, state: shapeStateOf(rec, r.binding) }
  }
  if (!['pick', 'more', 'skip', 'free', 'done'].includes(action)) return { ok: false, error: '不认得的动作：' + action }
  let extra = {}
  if (action === 'pick') {
    if (!rd) return { ok: false, error: '现在没有待答的问题' }
    const key = str(payload.optionKey).trim().toUpperCase()
    const op = (rd.options || []).find((x) => x.key === key)
    if (!op) return { ok: false, error: '当前问题里没有选项 ' + key }
    if ((rec.rejected || []).some((x) => x.roundId === rd.id && x.key === key)) {
      return { ok: false, error: '选项 ' + key + ' 已经被否掉了' }
    }
    rd.answer = { kind: 'pick', keys: [key], at }
    extra = { pick: op, current: rd.id }
  } else if (action === 'more') {
    if (!rd) return { ok: false, error: '现在没有待答的问题' }
    rd.answer = { kind: 'more', at }
    extra = { current: rd.id }
  } else if (action === 'skip') {
    if (!rd) return { ok: false, error: '现在没有待答的问题' }
    rd.answer = { kind: 'skip', at }
    extra = { current: rd.id }
  } else if (action === 'free') {
    if (!rd) return { ok: false, error: '现在没有待答的问题' }
    const text = str(payload.text).trim()
    if (!text) return { ok: false, error: '没写内容' }
    rd.answer = { kind: 'free', text: text.slice(0, 2000), at }
    extra = { text: text.slice(0, 2000), current: rd.id }
  } else if (action === 'done') {
    if (rd) rd.answer = { kind: 'done', at }
    extra = { current: rd ? rd.id : '' }
  }
  if (rec.status === 'draft' || rec.status === 'ready') rec.status = 'talking'
  rec.sessionId = str(sessionId)
  rec.updatedAt = at
  const w = writeShapeRecord(dir, rec)
  if (!w.ok) return { ok: false, error: w.error }
  let message = ''
  if (action === 'done') {
    message = [
      '（筹划面板 · 用户点击）操作：用户点了“行了，出稿”。',
      '',
      recordBrief(rec),
      '',
      '请马上调用 fangcun_shape_finalize 出稿：doc 七节（what/problem/usage/principles/tech/rules/acceptance，全部写满）+ sheet（flow/scope/decisions）+ open（未定项）+ brief（开工简报，≤800 字：目标与交付物 / 硬边界 / 已定技术约束各 3–5 条）。',
      '出稿后只回一句：说明、开工简报和一眼全的表已经放到方寸 → 项目 → 筹划，请你在那边看并签收。',
      '不要自己标已签收；不要再问新问题。',
    ].join('\n')
  } else if (action === 'more') {
    message = followupFor(rec, '再摆几个别的选项', { current: extra.current })
  } else if (action === 'skip') {
    message = followupFor(rec, '跳过这一问', { current: extra.current })
  } else if (action === 'free') {
    message = followupFor(rec, '用户说“都不对，我说个别的”', { text: extra.text, current: extra.current })
  } else {
    message = followupFor(rec, '选了一个选项', { pick: extra.pick, current: extra.current })
  }
  return { ok: true, record: rec, wake: true, message, state: shapeStateOf(rec, r.binding) }
}

export function finalizeShape(dir, sessionId, payload = {}) {
  const r = readForSession(dir, sessionId)
  if (!r.ok) return { ok: false, error: r.error }
  const rec = r.record
  if (lockedStatus(rec)) return { ok: false, error: '这间筹划已经签收 / 立项 / 派单 / 验收 / 判否了，不能再改' }
  const rawDoc = payload.doc && typeof payload.doc === 'object' ? payload.doc : {}
  const doc = {}
  const missing = []
  for (const k of SHAPE_DOC_KEYS) {
    const v = str(rawDoc[k]).trim()
    doc[k] = v
    if (!v) missing.push(k)
  }
  if (missing.length) {
    return { ok: false, error: '说明七节还缺内容：' + missing.join(' / ') + '（what/problem/usage/principles/tech/rules/acceptance 都要写满）' }
  }
  const rawSheet = payload.sheet && typeof payload.sheet === 'object' ? payload.sheet : null
  if (!rawSheet) return { ok: false, error: '缺 sheet（一眼全的表）' }
  const norm = normalizeShapeRecord({ ...rec, doc, sheet: rawSheet, open: payload.open, title: payload.title || rec.title, sources: payload.sources || rec.sources }, rec.id)
  if (!norm.sheet || !str(norm.sheet.flow).trim()) {
    return { ok: false, error: 'sheet.flow 不能为空 —— 一眼全最上面要有主流程' }
  }
  if (!norm.sheet.scope.length) return { ok: false, error: 'sheet.scope 至少要有一行（做 / 不做 / 留后）' }
  if (!norm.sheet.decisions.length) return { ok: false, error: 'sheet.decisions 至少要有一行（关键决定与被否选项）' }
  const brief = str(payload.brief).replace(/\r\n?/g, '\n').trim()
  if (!brief) {
    return { ok: false, error: '缺开工简报 brief（≤800 字：目标与交付物 / 硬边界 / 已定技术约束各 3–5 条）—— 签收后派活只看它和验收标准原文' }
  }
  if (Array.from(brief).length > SHAPE_BRIEF_MAX_CHARS) {
    return { ok: false, error: `开工简报 brief 太长（${Array.from(brief).length} 字，上限 ${SHAPE_BRIEF_MAX_CHARS} 字）—— 压成目标与交付物 / 硬边界 / 已定技术约束各 3–5 条` }
  }
  const open = Array.isArray(payload.open) ? payload.open.map((x) => str(x).trim()).filter(Boolean) : []
  norm.doc = doc
  norm.sheet = norm.sheet
  norm.brief = brief
  norm.open = open
  norm.title = str(payload.title).trim() || norm.title
  norm.status = 'ready'
  norm.sessionId = str(sessionId)
  norm.updatedAt = now()
  const w = writeShapeRecord(dir, norm)
  if (!w.ok) return { ok: false, error: w.error }
  return { ok: true, record: norm, state: shapeStateOf(norm, r.binding) }
}

/** 测试 / 文案用：只导出一份给模型看的可读简报 */
export function shapeBriefOf(rec) {
  return recordBrief(rec)
}

/**
 * 筹划会话的工具前闸：不读卡 / 问卷 / 旧答，不建卡，不自己改文件。
 * 只放行两个筹划工具与只读 / 命令工具；文件写入留给用户在方寸签收后的开工单。
 * @returns {string} 空串 = 放行；非空 = 拒绝理由
 */
export function shapeToolDenied(tool) {
  const t = str(tool).trim()
  if (!t) return ''
  if (t === 'fangcun_shape_ask' || t === 'fangcun_shape_finalize') return ''
  if (t.startsWith('mcp__fangcun__')) {
    return '筹划会话不读卡 / 问卷 / 旧答，也不建卡：这次不用方寸 MCP 工具。上下文只来自用户这句话和这份筹划记录。'
  }
  if (t.startsWith('fangcun_')) {
    return '筹划会话只用 fangcun_shape_ask 和 fangcun_shape_finalize；别的方寸工具（卡 / 问卷 / 记忆 / 规划）不是这条线的输入。'
  }
  if (t === 'write' || t === 'edit' || t === 'multi_edit' || t === 'notebook_edit') {
    return '筹划会话不自己改文件：问清楚后由用户签收，再另开开工单去改代码。'
  }
  return ''
}
