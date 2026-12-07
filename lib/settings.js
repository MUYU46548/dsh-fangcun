/**
 * 插件设置（数据根 / 管道 / 项目范围）的**纯校验与归一**。
 *
 * 为什么不是 `Config`（schemastery）：本仓硬边界是**零依赖**（`layering ⑤` 连
 * `peerDependencies` 都禁止）。DSH 的内置 Settings 只会自动渲染 volatile 的 `Config`
 * 字段，而第三方插件（如 `dsh-keep-awake`）实际都是自带 client 半 + 设置页；
 * 配置本身走 Loader 行的原始 config（`configEditor.edit`），不需要 schemastery。
 *
 * 三条原则：
 *  ① **空字符串 = 清掉覆盖**（回到环境变量 / 自动探测），不是"设成空路径"；
 *  ② **脏值不写**：相对路径、换行、Windows 上不是 `\\.\pipe\` 的管道，一律拒绝并说人话；
 *  ③ 这个文件不认识 DSH、不认识方寸，只认"三个字符串字段"——可搬走。
 *
 * ⚠ 2026-11-21：派单四项（启用 / 冷却 / 日上限 / 在途）**不在这个文件里**。
 *   它们是方寸与插件共用的真源（`<数据根>/.dispatch-dsh/dispatch-settings.json`），
 *   读写都在 `lib/dispatch.js`，这里只保留三个宿主设置。
 */
import path from 'node:path'

/** 设置的字段与长度上限（超长直接拒，不截断 —— 截断会把路径悄悄改错） */
export const SETTINGS_FIELDS = {
  dataDir: 2048,
  pipePath: 512,
  project: 200,
  // 派单会话用哪个 Agent 预设档（2026-11-24 暮雨第 3 条）
  dispatchPreset: 64,
  // 派单会话用哪个**权限档**（sandbox + 审批；2026-11-25）
  // ⚠ 它与 `dispatchPreset` 是两件事：agentPreset 决定挂哪些工具，权限档决定
  //   sandbox 模式与审批策略（DSH `permissionPresets`：workspace-write / danger-full-access …）。
  dispatchPermission: 64,
  // 总开关（2026-12-07）。
  //
  // 由来：暮雨「插件设置里居然连开关都没有」—— 他要禁用方寸去查 400，发现在设置页
  // 里关不掉，只能去改 profile 的 cordis.patch.yml。**想关的时候关不掉，这比任何
  // 功能缺失都严重**：用户对插件的最后一道控制权不能只存在于一个 yaml 文件里。
  //
  // 取值：'on'（默认）/ 'off'。写成字符串是为了与其它字段同一套校验（asString + 长度上限），
  // 布尔会让 `asString` 返回 null 被当成脏值拒掉。
  enabled: 8,
}

export const SETTINGS_KEYS = Object.keys(SETTINGS_FIELDS)

/** 总开关的两种取值（不写 = on，与老配置兼容） */
export const ENABLED_ON = 'on'
export const ENABLED_OFF = 'off'

/**
 * 总开关读一处口径：只有明确写 'off' 才算关。
 * 空 / 未知值一律当 on —— 与老配置（没有这个键）行为完全一致，不给升级挖坑。
 */
export function isEnabled(settings) {
  const v = String((settings && settings.enabled) || '').trim().toLowerCase()
  return v !== ENABLED_OFF
}


/** Windows 命名管道前缀（与 `lib/index.js` 的 `mcpPipePath()` 同一口径） */
const WIN_PIPE_PREFIX = '\\\\.\\pipe\\'

function asString(value) {
  if (value === null || value === undefined) return ''
  if (typeof value !== 'string') return null
  return value.trim()
}

/**
 * 把 Loader 行里的原始 config 归一成三个字符串。
 * 认不出的键直接忽略 —— 这里只负责"读的时候别炸"，严格校验在 `validateSettingsPatch`。
 */
export function normalizeSettings(raw) {
  const out = { dataDir: '', pipePath: '', project: '', dispatchPreset: '', dispatchPermission: '', enabled: '' }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const key of SETTINGS_KEYS) {
    const v = asString(raw[key])
    if (v !== null) out[key] = v.slice(0, SETTINGS_FIELDS[key])
  }
  return out
}

/**
 * 校验一份**局部**设置（只含用户这次要改的键）。
 *
 * @param {unknown} input
 * @param {{platform?: string}} [options] 平台可注入，测试用
 * @returns {{ok: true, patch: Record<string, string>} | {ok: false, error: string}}
 */
export function validateSettingsPatch(input, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: '设置必须是一个 JSON 对象' }
  }
  const keys = Object.keys(input)
  if (keys.length === 0) return { ok: false, error: '没有要保存的设置' }

  const platform = String(options.platform || process.platform)
  const patch = {}
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(SETTINGS_FIELDS, key)) {
      return { ok: false, error: '不认识的设置项：' + key }
    }
    const value = asString(input[key])
    if (value === null) {
      return { ok: false, error: '设置项 ' + key + ' 必须是字符串（留空表示清除）' }
    }
    if (value.length > SETTINGS_FIELDS[key]) {
      return { ok: false, error: '设置项 ' + key + ' 太长（上限 ' + SETTINGS_FIELDS[key] + ' 字符）' }
    }
    if (/[\u0000\r\n]/.test(value)) {
      return { ok: false, error: '设置项 ' + key + ' 不能包含换行或空字符' }
    }
    if (key === 'dataDir' && value !== '' && !path.isAbsolute(value)) {
      return { ok: false, error: '方寸数据根必须是绝对路径（本地磁盘上的目录），留空表示自动探测' }
    }
    if (key === 'pipePath' && value !== '' && platform === 'win32'
      && !value.toLowerCase().startsWith(WIN_PIPE_PREFIX.toLowerCase())) {
      return { ok: false, error: 'Windows 上的管道必须写成 \\\\.\\pipe\\<名字>，留空表示默认 tegula-mcp' }
    }
    if (key === 'enabled' && value !== '' && value !== ENABLED_ON && value !== ENABLED_OFF) {
      return { ok: false, error: "总开关只能是 'on' 或 'off'（留空表示恢复默认 on）" }
    }
    patch[key] = value
  }
  return { ok: true, patch }
}

/**
 * 把一份局部 patch 合进现有 config：空值 = **删掉这个键**，让下层（环境变量 / 默认）
 * 重新生效；不能写成 `dataDir: ""` —— 那会把"没设置"变成一个显式的空覆盖。
 */
export function mergeSettings(current, patch) {
  const next = { ...(current && typeof current === 'object' ? current : {}) }
  for (const [key, value] of Object.entries(patch || {})) {
    if (value === '') delete next[key]
    else next[key] = value
  }
  return next
}

/** 设置页展示用：哪些字段有覆盖、来源是 config 还是默认 */
export function describeSettings(settings) {
  const s = normalizeSettings(settings)
  const overridden = {}
  for (const key of SETTINGS_KEYS) overridden[key] = Boolean(s[key])
  return { values: s, overridden }
}
