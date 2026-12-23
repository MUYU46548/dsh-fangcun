/**
 * 派单消费：「方寸点一下 → DSH 里冒出一个新会话」（2026-11-17·那根管子）。
 *
 * 暮雨原话：「管子现在就做，它是其他一切的前提。」
 *
 * ## 两端各做什么
 *
 * | 端 | 做什么 | 为什么 |
 * |---|---|---|
 * | 方寸 | 写一份派单文件到 `<数据根>/.dispatch-dsh/` | 方寸不 import DSH，也不 spawn 它 |
 * | 插件（本文件） | 看见派单 → 在 DSH 里开新会话 → 带上上下文包 → **删掉派单** | 插件就在 DSH 里跑，天然知道 profile 与怎么收结果 |
 *
 * ## 为什么经文件，而不是两边直连
 *
 * 三方各有硬边界，只有文件能同时满足：
 *   ① 方寸**不 import DSH 的任何东西**；
 *   ② 插件**不 import 方寸代码**（`test/plugin.test.mjs ③` 钉着，`layering` 也钉着）；
 *   ③ 上下文包上万字，塞不进命令行参数。
 *
 * ## 两个必须守住的纪律
 *
 * ① **绝不双开**：同一个派单只消费一次（消费后立即删）。
 *    重复建会话会让用户看到"我明明只点了一次，冒出三个窗口"。
 * ② **绝不假装**：DSH 没有 `agents` 服务（老宿主/形状变了）时，
 *    **明说派不出去**并留下派单文件（下次还能试），不许默默吞掉。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

/** 派单目录（与方寸 `contextPack.dispatchDir()` 同一口径：数据根下的 `.dispatch-dsh/`） */
export function dispatchDirOf(dataDir) {
  const dir = String(dataDir || '').trim()
  if (!dir) return ''
  return path.join(dir, '.dispatch-dsh')
}

/**
 * registry.yaml 里 `repo:` 值的归一（2026-12-06 · P26 现场闸共用）。
 * YAML 双引号串里的 `\\` 是一个反斜杠；不做 YAML 解析，但这一处必须还原。
 */
function repoValueOf(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  const quoted = /^(['"]).*\1$/.test(s)
  const v = quoted
    ? s.slice(1, -1).replace(/\\\\/g, '\\').replace(/\\(["'])/g, '$1')
    : s
  return v && path.isAbsolute(v) ? v : ''
}

/**
 * 读出登记表里**所有**项目的仓库路径（P26 现场闸要按 cwd 绑定任意登记项目）。
 * 只认 `- id:` 块里的 `repo:`；读不到 / 不是绝对路径 → 跳过那一项，不猜。
 * @returns {Array<{id: string, repo: string}>}
 */
export function projectReposOf(dataDir) {
  const dir = String(dataDir || '').trim()
  if (!dir) return []
  let text = ''
  try {
    text = fs.readFileSync(path.join(dir, 'registry.yaml'), 'utf-8')
  } catch {
    return []
  }
  const out = []
  let current = ''
  let name = ''
  for (const line of text.split(/\r?\n/)) {
    const idm = /^\s*-\s*id:\s*['"]?([^'"\s#]+)['"]?/.exec(line)
    if (idm) {
      current = idm[1]
      name = ''
      continue
    }
    if (!current) continue
    // 2026-12-23（用户：DSH 界面别显示项目 id，要显示中文项目名）：
    // registry.yaml 的 name 是展示名（通常是中文）；没有 name 才回退 id。
    const nm = /^\s+name:\s*(.+?)\s*$/.exec(line)
    if (nm) {
      const raw = nm[1].trim()
      const quoted = /^(['"]).*\1$/.test(raw)
      const v = quoted
        ? raw.slice(1, -1).replace(/\\\\/g, '\\').replace(/\\(["'])/g, '$1')
        : raw
      if (v) name = v
      continue
    }
    const repo = /^\s+repo:\s*(.+?)\s*$/.exec(line)
    if (!repo) continue
    const v = repoValueOf(repo[1])
    if (v) out.push({ id: current, name: name || current, repo: v })
    current = ''
    name = ''
  }
  return out
}

/**
 * 从 `registry.yaml` 里取某个项目的仓库路径（`repo:` 那一行）。
 *
 * 为什么要它：派出去的新会话**落在哪个目录**决定它读得到什么。
 * 不传 cwd 时宿主把它落在 `_no-cwd`（2026-11-17 真机：`sessions/_no-cwd/fangcun-dispatch-…`），
 * 那个会话里 agent 打开文件、跑 git、改代码全是空的 —— "派出去"等于派进真空。
 *
 * 为什么不用 YAML 解析器：硬边界是**零依赖**。这里只需要一行 `repo:`，
 * 用"块内查找"就够，且解析失败一律返回空串（宁可少给 cwd，也不许猜）。
 *
 * @param {string} dataDir 方寸数据根
 * @param {string} projectId 项目 id
 * @returns {string} 仓库绝对路径；找不到/不是绝对路径就返回空串
 */
export function projectRepoOf(dataDir, projectId) {
  const pid = String(projectId || '').trim()
  const dir = String(dataDir || '').trim()
  if (!pid || !dir) return ''
  let text = ''
  try {
    text = fs.readFileSync(path.join(dir, 'registry.yaml'), 'utf-8')
  } catch {
    return ''
  }
  const lines = text.split(/\r?\n/)
  let inBlock = false
  for (const line of lines) {
    // 新项目的开头：`- id: xxx`（允许缩进与引号）
    const idm = /^\s*-\s*id:\s*['"]?([^'"\s#]+)['"]?/.exec(line)
    if (idm) {
      inBlock = idm[1] === pid
      continue
    }
    if (!inBlock) continue
    const repo = /^\s+repo:\s*(.+?)\s*$/.exec(line)
    if (repo) {
      const raw = repo[1].trim()
      const quoted = /^(['"]).*\1$/.test(raw)
      // YAML 双引号串里的 `\\` 是**一个**反斜杠（registry.yaml 里写的就是 `"E:\\CODE\\…"`）。
      // 不做 YAML 解析，但这一处必须还原 —— 否则 cwd 里带着成对的分隔符，
      // 有些宿主代码路径比较（`header.cwd !== request.cwd`）会对不上。
      const v = quoted
        ? raw.slice(1, -1).replace(/\\\\/g, '\\').replace(/\\(["'])/g, '$1')
        : raw
      // 只认绝对路径：相对路径在不同进程的 cwd 下含义不同，落错地方比不落更糟
      if (!v || !path.isAbsolute(v)) return ''
      return v
    }
  }
  return ''
}

/**
 * 派单**用途**（2026-11-17 暮雨定案：「以后可以直接在 DSH 里派活做规划」）。
 *
 * 为什么要有这个字段：同一根管子上现在跑两种完全不同的活 ——
 *   · `work`  开工：**改代码/改卡**，模型该动手；
 *   · `plan`  规划：**产出计划**，模型该先想清楚再动手，且产物是「可机检的判据」而非散文。
 * 两者对模型的指令不同（见 `dispatchPrompt`），不能共用一段话术。
 *
 * ⚠ 缺省是 `work`：老派单文件没有这个字段，行为必须与 0.6.0 完全相同（零破坏）。
 */
export const DISPATCH_KINDS = ['work', 'plan']

export function normalizeDispatchKind(raw) {
  const k = String(raw || '').trim().toLowerCase()
  return DISPATCH_KINDS.includes(k) ? k : 'work'
}

/**
 * 解析方寸写在正文开头的规划模式标记（2026-11-26）：
 *
 * ```
 * <!-- fc-plan v1
 * mode: targeted
 * focus: 只规划记忆系统
 * -->
 * ```
 *
 * 为什么要它：方寸派单正文是**签名覆盖**的，新增字段会改签名头；
 * 把模式放进正文注释里，旧插件最多把它当一行正文显示，不会拒收。
 * 新插件在这里读出来、剥掉标记，再按模式收窄话术。
 *
 * 三条安全判据（坏输入一律回退全项目，不拿它当范围）：
 *   · focus 里出现 `-->` / 长度 > 500 → 丢弃 focus；
 *   · 标记只认第一段（后面的同形注释不覆盖它）；
 *   · 剥完标记不能把正文吞空 —— 空正文仍按原样返回，由调用方报"缺上下文"。
 */
export function parsePlanMarker(body) {
  const text = String(body || '')
  // 闭合符必须在**独立一行**（`\n-->`）。这样 focus 里写 `-->` 不会把注释提前闭合，
  // 而是整段不匹配 → 回落全项目（坏输入不拿它当范围）。
  const m = /<!--\s*fc-plan\s+v1([\s\S]*?)\r?\n[ \t]*-->/.exec(text)
  if (!m) return { present: false, mode: 'full', focus: '', body: text }
  const meta = {}
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i <= 0) continue
    meta[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }
  const rawMode = String(meta.mode || '').trim().toLowerCase()
  let focus = String(meta.focus || '').trim()
  const badFocus = !focus || focus.includes('-->') || focus.includes('<!--') || focus.length > 500
  let mode = 'full'
  if (rawMode === 'targeted' && !badFocus) mode = 'targeted'
  // 2026-12-19：方寸控制台按钮 = 用户手势；mode: control 不跑旧规划任务书，
  // 由插件按方寸当前 PlanningSession 开/续回合（用户不敲命令）。
  else if (rawMode === 'control') mode = 'control'
  // 2026-12-19（规划重做）：mode: chat = 方寸「让 DSH 做规划」按钮 —— 开/续一个规划对话会话：
  // 对话在 DSH 里，DSH 读项目、问用户、聊成的结论用 fangcun_write 落回任务卡 / 待审批决定。
  // 不是回合，不吃方寸 PlanningSession，不走旧规划任务书。
  else if (rawMode === 'chat') mode = 'chat'
  // 2026-12-22：方寸「筹划」按钮 —— 不读项目上下文 / 卡，按 task-data/筹划/<id>.json 开筹划会话；
  // 选项与否定由插件的筹划面板承载。记录 id 由派单头里的 project 字段带过来。
  else if (rawMode === 'shape') mode = 'shape'
  if (mode !== 'targeted' && mode !== 'control' && mode !== 'chat') focus = ''
  if ((mode === 'control' || mode === 'chat') && badFocus) focus = ''
  const resume = mode === 'control' && String(meta.resume || '').trim() === '1'
  let planMode
  if (mode === 'control') {
    const pm = String(meta.planMode || '').trim()
    if (pm === 'targeted' || pm === 'full') planMode = pm
  }
  const before = text.slice(0, m.index)
  const after = text.slice(m.index + m[0].length)
  const stripped = (before + after).replace(/^(?:[ \t]*\r?\n)+/, '').replace(/[ \t]+$/, '')
  return { present: true, mode, focus, resume, ...(planMode ? { planMode } : {}), body: stripped }
}

/**
 * 拆一份派单文件：头部是 `<!-- fangcun-dispatch v1 ... -->` 的 key: value 行，
 * 下面正文直接当上下文包用。
 *
 * 解析失败**返回 null 而不是抛**：坏文件不该卡住整个消费循环（`usage ④` 同一条纪律）。
 */
export function parseDispatch(raw) {
  const text = String(raw || '')
  const head = /<!--\s*fangcun-dispatch v1([\s\S]*?)-->/.exec(text)
  if (!head) return null
  const meta = {}
  for (const line of head[1].split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i <= 0) continue
    meta[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }
  if (!meta.project) return null
  // 正文 = 头部之后的部分。两个空行都可能出现（方寸写的时候加了一个，
  // 文件里也可能本来就有），这里**统一剥掉开头所有空行** —— 否则投给会话的第一条消息
  // 会在标题前空两行，看着像"内容没进去"。
  const body = text.slice(head.index + head[0].length).replace(/^(?:[ \t]*\r?\n)+/, '')
  return {
    project: meta.project,
    projectName: meta.projectName || '',
    at: meta.at || '',
    kind: normalizeDispatchKind(meta.kind),
    // 2026-11-20（父卡「派单防滥用」）：用户手势凭证
    // source=gui 由方寸主进程写；nonce/sig 用 userData 里的密钥签。
    // agent 直接往数据根写文件时没有这三样 → 插件拒收。
    source: meta.source || '',
    nonce: meta.nonce || '',
    sig: meta.sig || '',
    // 项目仓库（可选）。派出去的新会话**落在哪个目录**决定它读得到什么：
    // 落错地方 = 它在一个空目录里"开工"，什么也找不到。缺省不是错 —— 老派单没有这一行。
    cwd: meta.cwd || '',
    chars: Number(meta.chars) || body.length,
    missing: meta.missing ? meta.missing.split('|').filter(Boolean) : [],
    // 2026-12-03：这份派单是从哪条执行日志发出来的（空 = 项目页派的）。
    // 只用来选尾句：续作单不能再给"判断下一步该做什么"的规划话术（见 workTail）。
    // ⚠ 不进签名口径（canonicalDispatch 不含它）—— 它不改变"谁发的、发什么"，只改变插件补的那句。
    logId: meta.logId || '',
    body,
  }
}

/**
 * 签名覆盖的规范串 —— 与方寸 `services/dispatchSign.ts#canonicalDispatch` **逐字一致**。
 * 改这里就是改跨仓契约：两边必须一起改，`test/dispatch.test.mjs` 有固定向量。
 */
export function canonicalDispatch(p) {
  return [
    String((p && p.source) || ''),
    String((p && p.project) || ''),
    String((p && p.at) || ''),
    String((p && p.kind) || ''),
    String((p && p.nonce) || ''),
    String(Number(p && p.chars) || 0),
    (Array.isArray(p && p.missing) ? p.missing : []).join('|'),
    String((p && p.body) || ''),
  ].join('\n')
}

/** HMAC-SHA256 hex；密钥由方寸 userData 里的 `dispatch-secret` 提供。 */
export function signDispatch(secret, payload) {
  return crypto.createHmac('sha256', String(secret || '')).update(canonicalDispatch(payload), 'utf-8').digest('hex')
}

/** 常数时间比较；格式不对一律 false（不抛）。 */
export function verifyDispatchSignature(secret, payload, sig) {
  const want = signDispatch(secret, payload)
  const got = String(sig || '').trim().toLowerCase()
  if (!secret || !/^[0-9a-f]{64}$/.test(got) || want.length !== got.length) return false
  try {
    return crypto.timingSafeEqual(Buffer.from(want, 'hex'), Buffer.from(got, 'hex'))
  } catch {
    return false
  }
}

/**
 * 找签名密钥。生产安装版 = `%APPDATA%/方寸/dispatch-secret`；
 * 也认 `Fangcun` / `fangcun-desktop` 与 `FC_DISPATCH_SECRET_PATH`（测试/便携部署）。
 * 找不到返回空串 —— 调用方必须**拒绝**，不许退回无签名直开。
 */
export function resolveDispatchSecret(env = process.env) {
  const explicit = String(env.FC_DISPATCH_SECRET_PATH || '').trim()
  if (explicit) return explicit
  const appData = String(env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')).trim()
  for (const name of ['方寸', 'Fangcun', 'fangcun-desktop']) {
    const p = path.join(appData, name, 'dispatch-secret')
    try { if (fs.existsSync(p)) return p } catch { /* ignore */ }
  }
  return ''
}

export function readDispatchSecret(secretPath) {
  const p = String(secretPath || '').trim()
  if (!p) return ''
  try {
    const raw = fs.readFileSync(p, 'utf-8').trim()
    return /^[0-9a-f]{64}$/i.test(raw) ? raw : ''
  } catch {
    return ''
  }
}

// ── 派单审计 / 限流（2026-11-20）────────────────────────────────────────
// 审计只追加不改：每次确认/拒绝都留一行，用户事后能查"是谁、什么时候、开了哪个会话"。
export const DISPATCH_AUDIT_FILE = 'audit.jsonl'

/**
 * 派单总闸的共享设置（2026-11-21 · 方寸卡 `…闸要下在-e4264e6c`）。
 *
 * 真源是**方寸数据根下的一个 JSON 文件**，方寸设置页写它、本插件读它：
 *
 *     <数据根>/.dispatch-dsh/dispatch-settings.json
 *
 * ⚠ 与方寸 `desktop/src/shared/dispatchGate.ts` 的 `DISPATCH_SETTINGS_DEFAULTS`
 *   **必须逐项一致**（跨语言契约测试钉着）。出厂默认是**关**：
 *   没被用户显式打开之前，本插件对 `.dispatch-dsh/` **整目录拒收** ——
 *   手写文件、别的 agent 写、旧残留被重建，一样开不出会话。
 */
export const DISPATCH_SETTINGS_FILENAME = 'dispatch-settings.json'
export const DISPATCH_DEFAULTS = Object.freeze({
  enabled: false,
  cooldownSec: 30,
  dailyCap: 3,
  concurrency: 1,
})
export const DISPATCH_SETTINGS_LIMITS = Object.freeze({
  cooldownSec: { min: 0, max: 86400 },
  dailyCap: { min: 0, max: 1000 },
  concurrency: { min: 1, max: 100 },
})

/**
 * 默认限流（保留这些常量给旧调用方 / 插件设置页展示用）。
 * 2026-11-21 起：默认**关**、冷却 30 秒、日上限 3、在途 1。
 */
export const DISPATCH_COOLDOWN_MS = DISPATCH_DEFAULTS.cooldownSec * 1000
export const DISPATCH_DAILY_CAP = DISPATCH_DEFAULTS.dailyCap
export const DISPATCH_COOLDOWN_SEC_DEFAULT = DISPATCH_DEFAULTS.cooldownSec
export const DISPATCH_DAILY_CAP_DEFAULT = DISPATCH_DEFAULTS.dailyCap
export const DISPATCH_CONCURRENCY_DEFAULT = DISPATCH_DEFAULTS.concurrency

export function dispatchSettingsPathOf(dataDir) {
  const dir = dispatchDirOf(dataDir)
  return dir ? path.join(dir, DISPATCH_SETTINGS_FILENAME) : ''
}

function intInRange(raw, min, max, fallback) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}

/**
 * 任意来源 → 合法设置。**失败即关**：`enabled` 只认严格 `true`
 * （`"true"` / `1` 不算 —— 读不懂时放行等于把闸拆了）。
 */
export function normalizeDispatchSettings(raw) {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    enabled: o.enabled === true,
    cooldownSec: intInRange(o.cooldownSec, 0, 86400, DISPATCH_DEFAULTS.cooldownSec),
    dailyCap: intInRange(o.dailyCap, 0, 1000, DISPATCH_DEFAULTS.dailyCap),
    concurrency: intInRange(o.concurrency, 1, 100, DISPATCH_DEFAULTS.concurrency),
  }
}

/** 校验一份局部 patch（插件设置页 PUT 用）；与方寸 TS 版同一口径。 */
export function validateDispatchSettingsPatch(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: '设置必须是一个 JSON 对象' }
  }
  const keys = Object.keys(input)
  if (!keys.length) return { ok: false, error: '没有要保存的设置' }
  const patch = {}
  for (const key of keys) {
    const raw = input[key]
    if (key === 'enabled') {
      if (typeof raw !== 'boolean') return { ok: false, error: '启用派单必须是 true / false' }
      patch.enabled = raw
      continue
    }
    if (key === 'cooldownSec' || key === 'dailyCap' || key === 'concurrency') {
      const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim()) : NaN)
      if (!Number.isFinite(n) || !Number.isInteger(n)) return { ok: false, error: key + ' 必须是整数' }
      const lim = DISPATCH_SETTINGS_LIMITS[key]
      if (n < lim.min || n > lim.max) return { ok: false, error: `${key} 必须在 ${lim.min}–${lim.max} 之间` }
      patch[key] = n
      continue
    }
    return { ok: false, error: '不认识的设置项：' + key }
  }
  return { ok: true, patch }
}

/** 读共享设置。**任何异常都落到默认值（关）**，并返回原因。 */
export function readDispatchSettings(dataDir) {
  const p = dispatchSettingsPathOf(dataDir)
  if (!p) {
    return { settings: { ...DISPATCH_DEFAULTS }, exists: false, error: '', path: '' }
  }
  let exists = false
  try { exists = fs.existsSync(p) } catch { exists = false }
  if (!exists) return { settings: { ...DISPATCH_DEFAULTS }, exists: false, error: '', path: p }
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf-8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { settings: { ...DISPATCH_DEFAULTS }, exists: true, error: '设置文件不是 JSON 对象 —— 按默认值（未启用）处理', path: p }
    }
    return { settings: normalizeDispatchSettings(raw), exists: true, error: '', path: p }
  } catch (e) {
    return {
      settings: { ...DISPATCH_DEFAULTS }, exists: true, path: p,
      error: '设置文件读不出来（' + String((e && e.message) || e) + '）—— 按默认值（未启用）处理',
    }
  }
}

/** 写共享设置（插件设置页）；原子替换，写后回读核对。 */
export function writeDispatchSettings(dataDir, patch) {
  const checked = validateDispatchSettingsPatch(patch)
  if (!checked.ok) return { ok: false, error: checked.error }
  const p = dispatchSettingsPathOf(dataDir)
  if (!p) return { ok: false, error: '还没有方寸数据根 —— 设置不知道往哪写' }
  const cur = readDispatchSettings(dataDir)
  const next = normalizeDispatchSettings({ ...cur.settings, ...checked.patch })
  if (JSON.stringify(next) === JSON.stringify(cur.settings)) {
    return { ok: true, settings: next, changed: false, path: p }
  }
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true })
    const tmp = p + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf-8')
    fs.renameSync(tmp, p)
  } catch (e) {
    return { ok: false, error: '设置写不进去：' + String((e && e.message) || e) }
  }
  const back = readDispatchSettings(dataDir)
  if (JSON.stringify(back.settings) !== JSON.stringify(next)) {
    return { ok: false, error: '写入后回读不一致：' + (back.error || JSON.stringify(back.settings)), settings: back.settings }
  }
  return { ok: true, settings: back.settings, changed: true, path: p }
}

/** 本地日期键（YYYY-MM-DD）—— 用户眼里的"今天"是本地时间，不是伦敦时间 */
export function localDayKey(ms) {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function auditTime(row) {
  if (!row || !row.at) return NaN
  const t = Date.parse(String(row.at))
  return Number.isFinite(t) ? t : NaN
}

function okRows(rows) {
  return (Array.isArray(rows) ? rows : []).filter((r) => r && r.ok === true)
}

export function countToday(rows, now = Date.now()) {
  const day = localDayKey(now)
  return okRows(rows).filter((r) => {
    const t = auditTime(r)
    return Number.isFinite(t) && localDayKey(t) === day
  }).length
}

export function lastOkFor(rows, project) {
  const pid = String(project || '').trim()
  if (!pid) return NaN
  let last = NaN
  for (const r of okRows(rows)) {
    if (String(r.project || '') !== pid) continue
    const t = auditTime(r)
    if (!Number.isFinite(t)) continue
    if (!Number.isFinite(last) || t > last) last = t
  }
  return last
}

/**
 * **唯一判据**（与方寸 `shared/dispatchGate.ts#checkDispatch` 逐项对齐）：
 * 方寸写侧、插件消费端、health 都调它。
 *
 * 顺序：disabled → daily-cap → concurrency → cooldown。
 * 只数 `ok:true` 的审计行算日上限；被拒文件不占额度。
 */
export function checkDispatchGate(opts = {}) {
  const project = String(opts.project || '').trim()
  const s = normalizeDispatchSettings(opts.settings)
  const rows = opts.rows
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now()
  const inFlight = Math.max(0, Number(opts.inFlight) || 0)
  const attempt = Number(opts.lastAttemptMs)
  const today = countToday(rows, now)
  const lastOk = lastOkFor(rows, project)
  const lastAny = Number.isFinite(lastOk) && Number.isFinite(attempt)
    ? Math.max(lastOk, attempt)
    : (Number.isFinite(lastOk) ? lastOk : attempt)
  const cooldownMs = s.cooldownSec * 1000
  const base = {
    enabled: s.enabled,
    today,
    dailyCap: s.dailyCap,
    cooldownSec: s.cooldownSec,
    concurrency: s.concurrency,
    leftToday: s.dailyCap > 0 ? Math.max(0, s.dailyCap - today) : -1,
    lastAt: Number.isFinite(lastAny) ? new Date(lastAny).toISOString() : '',
  }
  if (!s.enabled) return { ok: false, reason: 'disabled', leftMs: 0, ...base }
  if (s.dailyCap > 0 && today >= s.dailyCap) return { ok: false, reason: 'daily-cap', leftMs: 0, ...base }
  if (inFlight >= s.concurrency) return { ok: false, reason: 'concurrency', leftMs: 0, ...base }
  if (cooldownMs > 0 && Number.isFinite(lastAny) && now - lastAny < cooldownMs) {
    return { ok: false, reason: 'cooldown', leftMs: cooldownMs - (now - lastAny), ...base }
  }
  return { ok: true, reason: 'ok', leftMs: 0, ...base }
}

export function auditPathOf(dataDir) {
  const dir = dispatchDirOf(dataDir)
  return dir ? path.join(dir, DISPATCH_AUDIT_FILE) : ''
}

export function readDispatchAudit(dataDir) {
  const p = auditPathOf(dataDir)
  if (!p) return []
  let text = ''
  try { text = fs.readFileSync(p, 'utf-8') } catch { return [] }
  const rows = []
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    try {
      const row = JSON.parse(s)
      if (row && typeof row === 'object') rows.push(row)
    } catch { /* 坏行跳过，审计不能卡住派单 */ }
  }
  return rows
}

export function appendDispatchAudit(dataDir, row) {
  const p = auditPathOf(dataDir)
  if (!p) return false
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.appendFileSync(p, JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n', 'utf-8')
    return true
  } catch {
    return false
  }
}

/**
 * 冷却 + 日上限（纯函数，测试直接喂 rows）。
 * 只数 `ok:true` 的会话；被拒的文件不占额度（否则 agent 乱写能把用户的额度耗光）。
 */
export function checkDispatchLimits(rows, now = Date.now(), opts = {}) {
  const cooldownMs = Number.isFinite(Number(opts.cooldownMs)) ? Number(opts.cooldownMs) : DISPATCH_COOLDOWN_MS
  const dailyCap = Number.isFinite(Number(opts.dailyCap)) ? Number(opts.dailyCap) : DISPATCH_DAILY_CAP
  const ok = (Array.isArray(rows) ? rows : []).filter((r) => r && r.ok === true)
  const times = ok.map((r) => Date.parse(String(r.at || ''))).filter((n) => Number.isFinite(n))
  const last = times.length ? Math.max(...times) : 0
  if (cooldownMs > 0 && last && now - last < cooldownMs) {
    return { ok: false, reason: 'cooldown', leftMs: cooldownMs - (now - last) }
  }
  const day = localDayKey(now)
  const today = ok.filter((r) => {
    const t = Date.parse(String(r.at || ''))
    return Number.isFinite(t) && localDayKey(t) === day
  }).length
  if (dailyCap > 0 && today >= dailyCap) return { ok: false, reason: 'daily-cap', today, dailyCap }
  return { ok: true, today, dailyCap }
}

/**
 * 列出派单文件，**最新的在前**。
 *
 * 为什么按 mtime 而不是文件名里的时间戳：文件名是人可读的，mtime 才是文件系统的事实。
 * 两者不一致时（例如从别处拷进来的）以 mtime 为准 —— 那是它真正"什么时候到这里"。
 */
export function listDispatches(dataDir) {
  const dir = dispatchDirOf(dataDir)
  if (!dir) return []
  let names = []
  try {
    names = fs.readdirSync(dir).filter((n) => /^dispatch-.*\.md$/.test(n))
  } catch {
    return []   // 目录不存在 = 没人派过单，这是常态不是错误
  }
  const rows = []
  for (const name of names) {
    const full = path.join(dir, name)
    try {
      const st = fs.statSync(full)
      rows.push({ name, path: full, mtime: st.mtimeMs })
    } catch { /* 半路被删的忽略 */ }
  }
  return rows.sort((a, b) => b.mtime - a.mtime)
}

/**
 * 列出规划控制面的“继续规划”控制信号（2026-12-19 · 卡 40e612b6）。
 * 与派单文件分开放（`control-*.md`）：继续已有规划会话/回答后的下一回合不吃派单冷却与日上限。
 */
export function listControlDispatches(dataDir) {
  const dir = dispatchDirOf(dataDir)
  if (!dir) return []
  let names = []
  try {
    names = fs.readdirSync(dir).filter((n) => /^control-.*\.md$/.test(n))
  } catch {
    return []
  }
  const rows = []
  for (const name of names) {
    const full = path.join(dir, name)
    try {
      const st = fs.statSync(full)
      rows.push({ name, path: full, mtime: st.mtimeMs })
    } catch { /* ignore */ }
  }
  return rows.sort((a, b) => b.mtime - a.mtime)
}

/**
 * 消费一份派单：读 → 解析 → 交给 `open` → **成功后删掉**。
 *
 * 删除时机很关键：**会话真的建起来了才删**。
 * 建失败就留着（下次启动还能重试），否则用户点了一次、什么也没发生、派单也没了 ——
 * 那是最坏的一种"静默失败"。
 *
 * @param {{path: string}} row - `listDispatches` 的一行
 * @param {(payload: object) => Promise<{ok: boolean, sessionId?: string, error?: string}>} open
 * @returns {Promise<{ok: boolean, project?: string, sessionId?: string, error?: string}>}
 */
export async function consumeDispatch(row, open) {
  if (!row || !row.path) return { ok: false, error: '没有派单文件' }
  let raw = ''
  try {
    raw = fs.readFileSync(row.path, 'utf-8')
  } catch (e) {
    return { ok: false, error: '读不到派单：' + String((e && e.message) || e) }
  }
  const payload = parseDispatch(raw)
  if (!payload) {
    // 坏派单：删掉它，别让每轮都去读一个永远解不开的文件
    try { fs.unlinkSync(row.path) } catch { /* ignore */ }
    return { ok: false, error: '派单文件格式不对（已丢弃）' }
  }
  let res
  try {
    res = await open(payload)
  } catch (e) {
    res = { ok: false, error: String((e && e.message) || e) }
  }
  if (res && res.ok) {
    try { fs.unlinkSync(row.path) } catch { /* 删不掉也别让会话白建 */ }
    return { ok: true, project: payload.project, sessionId: res.sessionId || '' }
  }
  // `fatal` = **重试也不会好**（会话已经建出来了，只是投递前被权限档拦下）。
  // 留着文件会在下一个 tick 再建一个空会话 → 一单变多单；这里连同失败一起丢掉文件。
  if (res && res.fatal) {
    try { fs.unlinkSync(row.path) } catch { /* 删不掉也别重复开 */ }
  }
  return { ok: false, project: payload.project, error: (res && res.error) || '会话没建起来' }
}

/**
 * 把上下文包塞进新会话的**第一条用户消息**。
 *
 * 为什么不是塞 systemPrompt：systemPrompt 是每次装配都重算的，
 * 而这个包是"这一次派单的快照"——它属于**这一轮的历史**，不该跟着每一轮变。
 * 塞成 user/message，模型看得到，也能在后面的轮次里被引用。
 *
 * ⚠ 两种用途的话术**必须不同**（2026-11-17 暮雨：「以后直接在 DSH 里派活做规划」）：
 *   · plan：产物是**可机检的判据**，不许写成散文。这是方寸唯一能自动验的东西 ——
 *     规划若落不成判据，它就退化成"感觉变好了"，那条路已经走过一遍且失败过。
 *   · work：产物是**改动的卡/代码**，强调先查后改、回写、别签字。
 */
function workTail(p) {
  // 2026-12-03（暮雨：「派出去本身就是上下文污染」）：
  // 从执行日志派出的**续作单**，任务书里已经写死了"这次做什么"。
  // 这时再补一句"请判断下一步该做什么"，等于让模型把执行题答成规划题 ——
  // 实测那一首屏同时有「下一步：字号 24 档位」和「请给出顺序」，模型会去重排计划。
  const logId = String((p && p.logId) || '').trim()
  if (logId) {
    return [
      '',
      '---',
      '这是方寸从**执行日志**派出的续作单：**照上面任务书里的「下一步」直接做**，',
      '不要再写一份"下一步该做什么"的计划，也不要重排项目顺序。',
      '任务书里若还留着旧「下一轮」记录，它是上一棒自己的计划 —— 已被这次的「下一步」取代，冲突时以任务书为准。',
      '做完把结果写回那张卡（`fangcun_write`）；`完成` / `驳回` 是用户的签字，不要设。',
    ]
  }
  return [
    '',
    '---',
    '上面是方寸里这个项目的现状（契约/方针/决策/未完成卡/最近日志）。',
    '请据此判断**下一步该做什么**，给出顺序并说清排除了什么。',
    '动手改卡请用 fangcun_write；`完成` / `驳回` 是用户的签字，不要设。',
  ]
}

/**
 * 旧方寸（没有任务书 / 没有 fc-plan 标记）的默认规划话术。
 *
 * 2026-11-26 用户拍板后改的三处，顺序就是硬约束：
 *   ① 没已批准澄清卷 → **先出卷**，出完停手（不再落任务卡替代）；
 *   ② 有卷 → **逐格** stage_plan_propose（不再先攒整份草案 plan_submit）；
 *   ③ 排除项与待拍板问题最后落一张规划备忘（不然会随聊天丢掉）。
 */
function defaultFullPlanTail() {
  return [
    '',
    '---',
    '上面是方寸里这个项目的现状（契约/方针/决策/未完成卡/最近日志）。',
    '',
    '**这次是「全项目规划」，不是让你马上改代码。**',
    '',
    '方寸自己不再产计划了（它那套「宪法页 + 七道闸」已定案重做）——',
    '规划**在你这里做**，方寸只负责：把项目现实交给你（就是上面这段）、事后按判据机检、记账。',
    '',
    '## 落地顺序（不许跳步）',
    '',
    '1. **先查澄清卷**：`qn_list(project="<这个项目>")`。',
    '   - 没有已批准的卷（decks 里没有 approved=true 且未作废/未被取代的）→ **先出卷**：',
    '     用 `qn_propose` 出 1 份最多 6 题的选择题，只问真正影响规划方向的取舍；',
    '     每题至少 2 个选项、每个选项写清代价 `d`、每题写验收线 `line`。',
    '     出完**立刻停手**，告诉用户「问卷已放到问卷页，答完并批准后回复我继续」。',
    '     这一轮**不要**提阶段卡、不要写规划备忘、不要用任务卡替代、不要伪造阶段。',
    '   - 有已批准的卷 → 下一步。',
    '2. **逐格提成**：每想清一个阶段，就**立刻** `fangcun_write action=stage_plan_propose`（带 deck）。',
    '   **不要先把 2–5 个阶段攒成一份草案再 `plan_submit`** —— 一次只想清一格就落一格；',
    '   等全部想清再写，中间发现的东西会整块丢掉。',
    '3. 每格三块齐全：技术方案 `approach` / 照抄点 `copyRows`（`| 项 | 来源 | 原文 |`）/ 判据 `criteria`。',
    '   判据每条前面必须打四类前缀之一 ——',
    '   `cmd:`（跑命令看退出码/输出）、`str:`（某原文必须出现）、`num:`（某个数 == N）、`file:`（某路径存在）。',
    '   ⚠ **写不出判据的条目不要写** —— 方寸验不了它，它就会变成一张永远验收不了的卡。',
    '   依据指回上面材料里的具体一处（哪张卡 / 哪条决策 / 哪个文件）。引不出依据的条目**不许编**。',
    '4. 每提一格就告诉用户「P? 已落成待裁决，等你点通过（冻结）」；**不要自称已通过**。',
    '5. 全部阶段提完后，再落一张「规划备忘」卡（`fangcun_write create`，`type: plan-memo`、',
    '   `tags: ["规划","全项目","规划备忘"]`、status 待审批），正文写排除项与需要用户拍板的问题（≤3）——',
    '   这两样不落盘就会随聊天丢掉。',
    '',
    '## 三条硬约束',
    '',
    '① 方寸**不砍功能**（用户 11-08 已定：每个功能都有用，没有多余功能）——不许把"砍掉 X"当规划；',
    '② 有的事**只有用户能拍板**（方向/取舍/验收线），把它写进「需要问用户的问题」，别自己替他定；',
    '③ 做完把结果写回方寸：卡用 `fangcun_write`，`完成`/`驳回` 是用户的签字，不要设。',
  ]
}

/**
 * 方寸带了任务书（fc-plan 标记）时的规划话术。
 *
 * 这时**规则的真源在正文开头的任务书里**（方寸侧 `shared/planDispatch.ts`），
 * 插件只负责：剥掉标记、按模式补一句收窄范围、明确"任务书优先"。
 * 这样两处不会各写一套互相打架的落地顺序。
 */
function planTail(plan) {
  if (!plan.present) return defaultFullPlanTail()
  const modeLine = plan.mode === 'targeted'
    ? '这次是「定向规划」：只规划任务书写的范围；产物是「规划备忘」卡（`type: plan-memo` / 标签含「规划备忘」），**不要建阶段卡**。'
    : '这次是「全项目规划」：产物是逐格阶段卡；最后把排除项与待拍板问题写进一张规划备忘卡。'
  return [
    '',
    '---',
    '上面是方寸对这个项目的现状包，正文开头是**这次的任务书**。',
    '',
    `**${modeLine}**`,
    '',
    '按任务书执行；任务书里的落地顺序优先于任何旧的规划话术（旧话术里的「一次出 2–5 格再 plan_submit」已作废）。',
    '任务书没写到的默认：先 `qn_list` 查卷；没有已批准的卷 → `qn_propose` 先出卷并停手；有卷 → 逐格 `stage_plan_propose`。',
    '`完成` / `驳回` 是用户的签字，不要设。',
  ]
}

export function dispatchPrompt(payload) {
  const p = payload || {}
  const kind = normalizeDispatchKind(p.kind)
  const plan = parsePlanMarker(p.body)
  // 规划派单带任务书时，剥掉 marker 再投给会话（旧派单没有 marker，行为不变）
  const bodyText = kind === 'plan' && plan.present ? plan.body : String(p.body || '')
  const miss = (p.missing && p.missing.length)
    ? `\n\n⚠ 这个包缺：${p.missing.join('、')} —— 那几处**真没写**，不要替项目编。`
    : ''
  const head = `【方寸派单 · ${kind === 'plan' ? '规划' : '开工'}】项目 ${p.project}${p.projectName ? '（' + p.projectName + '）' : ''}`
  const tail = kind === 'plan' ? planTail(plan) : workTail(p)
  return [head, '', bodyText, miss, ...tail].join('\n')
}
