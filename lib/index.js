/**
 * dsh-fangcun —— 方寸（tegula）× DSH 插件（宿主侧）
 *
 * ⚠ 现状（v0.1.0）：**只做了"能装、能自报状态"**。
 *   `/fangcun/health.json` 报的是**能自证的事实**（数据根从哪读到、三个目录在不在、
 *   方寸 MCP 管道路径、与方寸的契约版本），外加一栏 `todo` 明写还没做什么 ——
 *   不给用户"功能都齐了"的错觉。
 *
 * 三条边界（越界即错）：
 *  ① **不许 import 方寸的代码**，也不许 import electron。插件与方寸之间只走对外接口：
 *     命名管道 MCP（Windows `\\.\pipe\tegula-mcp`）、`tegula` CLI、数据目录里的文件。
 *     这条是"两个仓互不锁死"的前提，测试里钉着，加一行 import 就红。
 *  ② **只读方寸数据**。要写方寸必须走 MCP 工具（方寸侧会把关），不直接改 task-data。
 *  ③ **不改 DSH 自己的配置**。只声明自己的路由，不 patch 别人的 bundle。
 *
 * 已核实的宿主形态（2026-11-03 从真插件源码读出，别再猜）：
 *  · 导出 `export default { name, apply(root) }`；
 *  · `root.inject(['webServer'], (ctx) => …)` 局部等待某个服务；
 *  · 注册路由是 `ctx.webServer.register({ kind: 'exact', path, handler })`
 *    —— **没有 `method` 字段**，方法在 handler 里自己判；
 *  · `root.on('webserver/index-inject', (table) => …)` 往页面表里推行，
 *    但那张表是**宿主启动时收集一次**的，晚注册就永远进不去 ⇒ 将来做挂件时，
 *    推行必须放在 apply() 最前面，不能藏在 inject 回调里。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { UsageLedger, pendingCount } from './usage.js'
import { McpPipeClient, toolResultToJson } from './mcp-pipe.js'
import { BOOTSTRAP_JS, REPORT_ROUTE, WIDGET_JS, WIDGET_ROUTE } from './widget.js'
import { BoardStatus } from './status.js'
import { ToolProof } from './proof.js'
import { CardTracker } from './cards.js'
import { SessionScopes, sessionIdOf } from './scopes.js'
import { registerPrompt } from './prompt.js'
import { DOWNLOAD_URL, detectInstall } from './detect.js'
import { buildTools, makePipeCallTool } from './tool.js'
import { checkHost, LATE_CAPABILITIES } from './compat.js'
import { installSessionGate } from './sessionGate.js'
import {
  bindPlanningSession,
  buildPlanningRoundPrompt,
  callPlanningExport,
  callPlanningUserAction,
  fetchPlanningState,
  openPlanningRound,
  planningBindingOf,
  planningExportText,
  planningStateOfOpenResult,
  planningUserActionText,
  sessionIdOfAgent,
} from './planningRounds.js'
import {
  bindInterrogationSession,
  parseDeepInterrogationMarker,
} from './interrogationRounds.js'
import {
  appendDispatchAudit, checkDispatchGate, consumeDispatch, countToday, dispatchPrompt,
  listControlDispatches, listDispatches, parseDispatch, parsePlanMarker,
  projectRepoOf, projectReposOf, readDispatchAudit, readDispatchSecret, readDispatchSettings,
  resolveDispatchSecret, validateDispatchSettingsPatch, verifyDispatchSignature, writeDispatchSettings,
} from './dispatch.js'
import { describeSettings, mergeSettings, normalizeSettings, validateSettingsPatch, isEnabled, ENABLED_OFF } from './settings.js'
import {
  buildProjectChatPrompt, buildProjectPlanChatPrompt, buildShapePrompt, buildProjectSavePrompt,
  parseProjectChatInput, parseProjectPlanInput, parseProjectRowEditInput, pickProjectSession,
} from './chat.js'
import {
  applyShapeAnswer,
  askShape,
  attachShapeSession,
  finalizeShape,
  readShapeRecord,
  shapeStateBySession,
} from './shape.js'

/** 与 package.json 的 version 必须一致（测试会比，防两处漂移） */
export const PLUGIN_NAME = 'dsh-fangcun'
export const PLUGIN_VERSION = '0.7.34'

/**
 * 与方寸之间的契约版本。方寸侧改了 `usage_report` / `list_tasks` 的字段就 +1，
 * 插件按这个版本决定"能不能报"和"怎么报"——而不是靠猜。
 */
export const CONTRACT_VERSION = 1

/** 方寸 MCP 的命名管道名（与方寸 `main/mcp/pipe.ts` 同一口径） */
const MCP_PIPE_BASENAME = 'tegula-mcp'

/**
 * 找方寸数据根。三处来源，按可靠度排：
 *  ① 环境变量 `FANGCUN_DATA_DIR`（多机/便携部署时唯一可靠的方式）
 *  ② `%APPDATA%/方寸/data-dir.json`（方寸桌面版自己记的，产品名是中文）
 *  ③ `%APPDATA%/Fangcun/data-dir.json`（旧名字，留着兼容）
 * ⚠ 认不出来就返回 null —— **不猜一个路径**。猜错会让插件对着空目录报"一切正常"。
 */
export function resolveDataDir(env = process.env) {
  // 设置页写进 Loader 行的覆盖优先于环境变量：用户在 DSH 里显式设过，就不该被机器上
  // 一个残留的 FANGCUN_DATA_DIR 悄悄顶掉。留空 = 没覆盖，继续往下找。
  const fromConfig = String(liveSettings.dataDir || '').trim()
  if (fromConfig) return { dir: fromConfig, source: 'config' }

  const fromEnv = String(env.FANGCUN_DATA_DIR || '').trim()
  if (fromEnv) return { dir: fromEnv, source: 'env' }

  const appData = String(env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'))
  for (const appName of ['方寸', 'Fangcun', 'fangcun-desktop']) {
    const p = path.join(appData, appName, 'data-dir.json')
    try {
      if (!fs.existsSync(p)) continue
      const raw = JSON.parse(fs.readFileSync(p, 'utf-8'))
      const dir = String(raw?.dir || '').trim()
      if (dir) return { dir, source: 'appdata:' + appName }
    } catch { /* 坏文件当没有，继续找下一处 */ }
  }
  return { dir: null, source: 'none' }
}

/**
 * 方寸本体装没装 + 数据根在哪，合成一份判断。
 *
 * 有数据根就一定"装过"（哪怕是 `FANGCUN_DATA_DIR` 指到仓库根）；
 * 没数据根才去查装机痕迹（快捷方式 / userData / 更新器 / 常见安装目录）。
 * 这份判断**不碰管道、不碰网络**，每个请求都能现算（十几次 `existsSync`）。
 */
export function collectInstall(env = process.env) {
  const data = resolveDataDir(env)
  const info = detectInstall(env)
  if (data.dir && !info.installed) {
    return { ...info, installed: true, evidence: 'data-dir:' + data.source }
  }
  return info
}

/** MCP 管道路径：Windows 是命名管道，其它平台是临时目录下的 socket */
export function mcpPipePath(platform = process.platform, tmpdir = os.tmpdir()) {
  return platform === 'win32'
    ? `\\\\.\\pipe\\${MCP_PIPE_BASENAME}`
    : path.join(tmpdir, MCP_PIPE_BASENAME + '.sock')
}

/**
 * 活着的账本（health 读它）。为什么放模块级：账本活在 `root.effect` 的闭包里，
 * health handler 拿不到闭包变量 —— 而"最近一次失败是什么"恰恰只能从账本里读。
 * 只读引用，不跨进程共享；插件没 apply 时是 null（health 退回读 outbox 文件）。
 */
let liveLedger = null

/**
 * 挂件是否真的进了页面的**证据链**（不靠人眼）：
 *  · `injected` / `pushed`：宿主有没有来收集那张表、我们推的行有没有进表；
 *  · `servedByPage`：页面**真的来取脚本**的次数。主判据是我们自己加在 src 上的
 *    `?from=page`（只有注入行会带）；`sec-fetch-*` / `referer` 只当辅助 ——
 *    桌面端 Electron 实测两者都不带，光看头会把"页面在跑"读成"没人来取"。
 * 行进了表但页面没执行时，`pushed>0 && servedByPage==0`，一眼能分开
 * "没进表"和"进了表但没跑"这两种故障（分诊表里最难分的那一格）。
 */
const widgetProbe = { injected: 0, pushed: 0, servedByPage: 0, lastServedAt: '' }

/**
 * 页面侧自证（`REPORT_ROUTE`）。`servedByPage` 只能证明"脚本被取走了"，
 * 证明不了"它跑起来、挂上 DOM、没被谁摘掉"。桌面端页面是 `dsh-app://app/`，
 * 由页面侧解释执行注入行 —— 中间任何一环静默失败，用户只看得到"挂件不见了"。
 * 这里留**最近 12 条**（boot / mount / probe / removed / error…），够定位，不涨成日志。
 */
const widgetPage = { count: 0, lastAt: '', events: [] }
const WIDGET_PAGE_EVENTS = 12

/**
 * 提示词与自证的活引用（health 读）。
 * 这两块都属于"装上了但没生效完全看不出来"的那一类：规则段根本没注册、
 * 一行现状永远是"未连接"、自证日志一行都没长 —— 只有机器能说清，所以摊进 health.json。
 */
let liveBoard = null
let liveProof = null
let liveCards = null
/** P26 现场闸的 disposer（health/诊断用；null = 老宿主没装上） */
let liveSessionGate = null

/**
 * 设置页写进 Loader 行的三项覆盖（数据根 / 管道 / 项目范围）。
 * `apply(root, config)` 时从宿主给的 config 归一；留空 = 不覆盖，继续走环境变量与自动探测。
 * 为什么放模块级：`resolveDataDir` / `resolvePipePath` 是对外导出的纯函数（测试直接调），
 * 把它们改成必须传 config 会破坏调用方；这里让它们按"当前生效设置"读。
 */
let liveSettings = normalizeSettings(null)

/** 适配层根上下文：设置路由要用它现取 `configEditor` 与本插件那一行 */
let liveRoot = null
/** 项目会话按钮的后端入口（apply 装配后指向真实 open/resume；见 projectChatHandler） */
let projectChatImpl = null
/** 筹划面板的后端入口（apply 装配后指向真实 state / act；见 shapeHandler） */
let shapeImpl = null

/**
 * 「可关掉的那几层」的重放器（2026-12-07）。
 *
 * 由来：暮雨「插件设置里居然连开关都没有」—— 他要禁用方寸去查 400，发现设置页关不掉。
 *
 * 为什么不是"改了配置等重启"：用户按"关闭"想表达的是**现在立刻别参与**。
 * 提示词段、模型工具、现场闸三者都注册在 `root.effect(...)` 里，effect 的 disposer
 * 会把注册撤干净；所以只要把 effect 停掉再跑一次，就等于按新开关重新装配一遍。
 *
 * `apply()` 会把真正的重放函数塞进来；没塞（老宿主 / 单测）时这里是空操作，不抛。
 */
let replayInjectable = null
function replayInjectableEffects() {
  if (typeof replayInjectable === 'function') return replayInjectable()
  return false
}

/** 设置能否写（health 如实报；拿不到 configEditor 就是 false，不假装保存） */
const settingsState = { entryId: '', writable: false, error: '' }

/**
 * 客户端半是否已进 DSH 的模块表。
 *
 * `package.json` 的 `dsh.client` 只在 Loader 条目启动/重启时被重读（dsh-client-modules
 * README 的 "A manifest edit alone is not observed"）；这里直接问 clientModules 要路径，
 * 有路径 = 已登记；没有 = 还没重启条目 / 组合失败。
 */
function clientModuleState() {
  try {
    const root = liveRoot
    const cm = root && typeof root.get === 'function' ? root.get('clientModules') : undefined
    if (!cm || typeof cm.clientPath !== 'function') return { available: false, path: '' }
    const p = cm.clientPath(PLUGIN_NAME)
    return { available: Boolean(p), path: p ? String(p) : '' }
  } catch {
    return { available: false, path: '' }
  }
}

/** 规则段 / 一行现状到底注册上没。拿不到 `systemPrompt` 服务时是 false（老宿主），不假装成功 */
const promptState = { rules: false, status: false, error: '', disabled: false }

/**
 * 模型工具到底注册上没（REV-014 ②）。拿不到 `tools` 服务时是 false，
 * 与 promptState 同一个口径：**不假装成功**，如实进 health。
 */
const toolState = { registered: false, names: [], error: '', disabled: false }

/**
 * 宿主兼容性体检结果（见 `lib/compat.js`）。**只提醒、不退出**：
 * DSH 升级后如果某块 API 改了，插件继续干它能干的，同时把缺口写进 health。
 */
let hostCompat = null

/**
 * 派单消费的现状（那根管子）。进 `health.dispatch` —— 界面说"已派给 DSH"，
 * 但用户真正想知道的是"**DSH 那边到底开没开**"，所以这件事必须能自证。
 */
const dispatchState = {
  lastAt: '',
  lastProject: '',
  lastResult: null,
  lastError: '',
  // 2026-11-20（父卡「派单防滥用」）：最近一次拒绝 + 今日已开数
  lastReject: '',
  todayCount: 0,
  secretFound: false,
  // 2026-11-24：**这一单到底挂到了哪个预设档**。
  // 为什么必须留痕：工具面退化成空手时，界面上「派单成功」看着一模一样，
  // 只有把"解析到没有"记下来，事后才查得清（卡 `a87d57bf` 写着 3/3 通过、下一单照样空手，
  // 就是因为没有一个字段回答"这单实际是什么档"）。
  presetResolved: false,
  presetNote: '',
  // 2026-11-25：**这一单的权限档**（sandbox + 审批）与工具档是两回事。
  // 与 preset 一样必须留痕：设置页填了权限档却没应用成功时，不能让界面看起来"派单成功"。
  // ⚠ 三态：null = 还没派过单（**不许**当成失败/成功），true/false = 最近一单的结果。
  permissionResolved: null,
  permissionNote: '',
}

/**
 * 解析这一单该挂哪个 Agent 预设档（= 决定工具面的那个东西）。
 *
 * 暮雨 2026-11-24：「A 居然还没修好，我快吐了，还以为都修完了。」
 * 背景：`D-200` 定的是「派单默认授予全部工具，工具缺失是要修的故障」，
 * 而现场是同一个项目同一天：11-22 那单有 read/write/pwsh，11-24 09:38 那单**只有插件工具**。
 *
 * ## 真机取证（这一条是本题的现场证据，不是推测）
 *
 * 读 `session.v4.jsonl` 的第一行（会话头）：
 * ```
 * 11-24 09:38  {"type":"session",...}                                  ← 没有 agentPreset
 * 11-24 01:23  {"type":"session",...,"agentPreset":"standard"}
 * 11-23 08:44  {"type":"session",...,"agentPreset":"standard"}
 * ```
 * 头里没有 `agentPreset` = 这单**没进任何预设档** = 只剩宿主最小档（插件工具）。
 *
 * ## 两个真 bug（都在这里）
 *
 * 【bug 1】原来调 `presets.resolve(wanted)`，而 wanted 此时是**空字符串**。
 *   宿主实现是 `async resolve(id) { const wanted = id ?? this.defaultId; ... }` ——
 *   `'' ?? x` **等于 `''`**（`??` 只挡 null/undefined，**不挡空串**），
 *   于是它拿 `''` 去 `definitions` 里查 → throw `Unknown agent preset:` →
 *   落到外层 catch **被静默吞掉** → agentPreset 留空 → 不传 meta、不传 setup → 空手。
 *
 * 【bug 2】`list()` 的返回项是 `{ id, name, description, order, broken }` ——
 *   **根本没有 `isDefault` 字段**（读宿主 `dsh-agent-preset-registry` 的实现确认）。
 *   所以 `rows.find(x => x.isDefault) || rows[0]` 永远退化成 `rows[0]`，
 *   而 rows 按 `order` 排序，第一个**不是默认档**（很可能正是最小档）。
 *   即使 bug 1 修好了，这条也会把"查默认"变成"随便挑一个"。
 *
 * ## 修法（按权威程度排序，不是按代码顺序）
 *
 * ① `presets.defaultId`：宿主自己的 getter（`selectedDefault ?? config.default`），最权威；
 * ② `presets.resolve()` —— **不带参**，让宿主自己走 defaultId；
 * ③ `presets.list()` 里**只认 `isDefault === true`**，查不到就**不猜**（绝不退回 rows[0]）。
 *
 * 返回 `{ id, resolved, note }`：`resolved=false` 时**必须留痕** ——
 * "档案写着 standard、跑的是空壳"比不传更难查。
 *
 * @param {object|undefined} presets 宿主 `agentPresets` 服务
 * @returns {Promise<{id: string, resolved: boolean, note: string}>}
 */
export async function resolveDispatchPreset(presets) {
  if (!presets || typeof presets !== 'object') {
    return { id: '', resolved: false, note: '宿主没有 agentPresets 服务 —— 本单只有插件工具、没有文件/终端' }
  }
  // ① 宿主的 defaultId（权威）
  try {
    const d = presets.defaultId
    if (typeof d === 'string' && d) return { id: d, resolved: true, note: 'agentPreset=' + d + '（defaultId）' }
  } catch { /* getter 抛错就往下走 */ }
  // ② resolve() **不带参**
  if (typeof presets.resolve === 'function') {
    try {
      const got = await presets.resolve()
      if (got && got.id) return { id: String(got.id), resolved: true, note: 'agentPreset=' + got.id + '（resolve）' }
    } catch { /* 继续 */ }
  }
  // ③ list() 只认 isDefault === true（**不许**退回 rows[0]）
  if (typeof presets.list === 'function') {
    try {
      const rows = await presets.list()
      const def = Array.isArray(rows) ? rows.find((x) => x && x.isDefault === true) : null
      if (def && def.id) return { id: String(def.id), resolved: true, note: 'agentPreset=' + def.id + '（list.isDefault）' }
    } catch { /* 继续 */ }
  }
  return {
    id: '',
    resolved: false,
    note: '没解析出默认档（defaultId / resolve / list 都没给）—— 本单只有插件工具、没有文件/终端',
  }
}

/**
 * 派单会话的**权限档**（sandbox + 审批策略）—— 2026-11-25。
 *
 * 为什么单独一个：`dispatchPreset`（Agent 预设）只决定挂哪些工具，
 * **不改 sandbox / 审批**；DSH 的权限档由 `permissionPresets` 服务管
 * （`workspace-write` = 只许改工作区 + 审批 ask；`danger-full-access` = 满权 + never）。
 * 之前把前者当"权限"写进设置页，是**一句假话** —— 用户改了它，权限一点没变。
 *
 * 三条纪律：
 *  ① 留空 = 跟宿主默认，**不传**、不猜；
 *  ② 显式设了就必须**读回验证**（`current(session) === name`），只"调了 set"不算成功；
 *  ③ 验证不过 → 这单**不投递**（返回 fatal），绝不拿错的权限把 agent 叫起来。
 *
 * @param {object|undefined} permissionPresets 宿主 `permissionPresets` 服务
 * @param {object|undefined} session 刚建出来的会话
 * @param {string|undefined} wanted 设置页填的权限档名（空 = 跟宿主默认）
 * @returns {Promise<{applied: string, resolved: boolean, skipped: boolean, note: string}>}
 */
export async function applyDispatchPermission(permissionPresets, session, wanted) {
  const name = String(wanted == null ? '' : wanted).trim()
  if (!name) {
    return { applied: '', resolved: true, skipped: true, note: '跟宿主默认权限档（设置页留空）' }
  }
  if (!permissionPresets || typeof permissionPresets.set !== 'function') {
    return {
      applied: '', resolved: false, skipped: false,
      note: '设了权限档 ' + name + '，但宿主没有 permissionPresets.set —— 这一单不投递（不拿错的权限跑）',
    }
  }
  if (!session) {
    return {
      applied: '', resolved: false, skipped: false,
      note: '会话还没建出来，无法应用权限档 ' + name + ' —— 这一单不投递',
    }
  }
  try {
    await permissionPresets.set(session, name)
    // 只调 set 不算成功：宿主的 set 可能是"解析到就写"，但形状/会话不对时它也可能静默不落。
    // 读回当前档，必须真的等于用户要的那一档；连 current() 都没有 = 无法验证 = 不算成功。
    if (typeof permissionPresets.current !== 'function') {
      return {
        applied: '', resolved: false, skipped: false,
        note: '设了权限档 ' + name + '，但宿主没有 current() 无法读回验证 —— 这一单不投递（不冒充成功）',
      }
    }
    const got = String(permissionPresets.current(session) || '')
    if (got !== name) {
      return {
        applied: got, resolved: false, skipped: false,
        note: (got ? '设了权限档 ' + name + '，读回却是 ' + got : '设了权限档 ' + name + '，读回为空（无法确认）')
          + ' —— 这一单不投递（不冒充成功）',
      }
    }
    return { applied: name, resolved: true, skipped: false, note: 'permissionPreset=' + name }
  } catch (e) {
    return {
      applied: '', resolved: false, skipped: false,
      note: '设权限档 ' + name + ' 失败：' + String((e && e.message) || e) + ' —— 这一单不投递',
    }
  }
}

/**
 * 宿主当前可选的权限档（设置页展示用）。
 * 拿不到就如实说"不可见"，**不猜**一个名字填给用户。
 */
export function permissionCatalogOf(root) {
  const svc = root && typeof root.get === 'function' ? root.get('permissionPresets') : undefined
  if (!svc) return { available: false, names: [], defaultPreset: '' }
  const out = { available: true, names: [], defaultPreset: '' }
  try {
    const cat = typeof svc.catalog === 'function' ? svc.catalog() : null
    if (cat && Array.isArray(cat.options)) {
      out.names = cat.options.map((o) => String((o && o.value) || '')).filter(Boolean)
    }
    out.defaultPreset = String((cat && cat.defaultPreset) || '')
  } catch { /* catalog 形状变了：名字留空，但"服务在"这件事照实说 */ }
  return out
}

/** 会话 id：DSH 的 `SessionId` 是带 brand 的字符串，随便给一个唯一值即可 */
function randomSessionId(prefix = 'fangcun-dispatch') {
  const rnd = Math.random().toString(36).slice(2, 10)
  return String(prefix || 'fangcun-dispatch') + '-' + Date.now().toString(36) + '-' + rnd
}

/**
 * 只收**绝对路径**的目录。
 *
 * 宿主的会话头要求 `cwd` 是绝对路径（否则 prepare 直接 throw），
 * 而派单文件是方寸写的、registry 是人手改的 —— 两处都可能出现相对路径或脏值。
 * 宁可这条不传（宿主用默认目录），也不许把一个错路径塞进去。
 */
export function absoluteDirOf(value) {
  const v = String(value || '').trim()
  if (!v) return ''
  try {
    // 2026-11-26 事故：方寸派单把 `E:/CODE/...`（正斜杠）原样写进会话头，
    // 而宿主按字符串比较 `header.cwd === caller.header.cwd` 判定工作区；
    // 会话一旦从 live 变冷，就被判“outside the caller workspace”，列表里看不到。
    // 这里统一成平台规范形（Windows 下正斜杠 → 反斜杠），派单会话的头就与手开会话一致。
    return path.isAbsolute(v) ? path.resolve(v) : ''
  } catch {
    return ''
  }
}

/**
 * 会话可见性自愈（2026-12-17 · “会话瞬间消失、重启 DSH 才回来”第二次发作）。
 *
 * DSH 0.3.0 的 `workspace.sessionIds` 不是记录原样：
 *   get sessionIds() { return record.sessionIds.filter(id => host.candidateMatches(id, record.path)) }
 * 而 `candidateMatches` 读的是内存索引 `sessionPaths`（只有启动重建 / `attachSession` 里的
 * `rememberSessionPath` 才写入）。`attachSession(id)` 在 `record.sessionIds` 已经含 id 时会
 * 跳过 remember 与校验，直接 mutate；mutate 又按 `sessionPaths` 过滤一遍 —— 索引里没有的 id
 * 会被剔出记录。再 attach 一次（这时记录已不含 id）才会走完整的
 * readSessionHeader → rememberSessionPath → 加回。
 *
 * 所以：已可见 → 空操作；不可见 → 连 attach 最多 3 次并核对结果。
 * 不向调用方抛异常；返回是否可见、用了几次 attach。
 */
export async function ensureSessionVisible(root, sessionId, cwd) {
  const id = String(sessionId || '')
  const dir = absoluteDirOf(cwd)
  if (!id || !dir) return { ok: false, error: 'missing-id-or-cwd' }
  const registry = typeof root?.get === 'function' ? root.get('workspaceRegistry') : undefined
  if (!registry || typeof registry.resolveByPath !== 'function') return { ok: false, error: 'no-workspace-registry' }
  let ws
  try { ws = await registry.resolveByPath(dir) } catch (e) {
    return { ok: false, error: 'resolveByPath-failed: ' + String((e && e.message) || e) }
  }
  if (!ws || typeof ws.attachSession !== 'function') return { ok: false, error: 'no-workspace-for-cwd' }
  const visible = () => { try { return Array.isArray(ws.sessionIds) && ws.sessionIds.includes(id) } catch { return false } }
  const listReadable = () => { try { return Array.isArray(ws.sessionIds) } catch { return false } }
  if (visible()) return { ok: true, attachCalls: 0, already: true }
  let attachCalls = 0
  let lastError = ''
  for (let i = 0; i < 3; i++) {
    attachCalls++
    let threw = false
    try { await ws.attachSession(id) } catch (e) { threw = true; lastError = String((e && e.message) || e) }
    // 异形/老宿主没暴露 sessionIds：attach 没抛就算挂上，没法核对
    if (!listReadable()) {
      return threw ? { ok: false, attachCalls, error: lastError } : { ok: true, attachCalls, unverified: true }
    }
    if (visible()) return { ok: true, attachCalls, repaired: true }
  }
  return { ok: false, attachCalls, error: lastError || 'still-not-visible' }
}

/** 我们建过（应当出现在工作区列表里）的会话：sessionId → 规范化后的 cwd */
const visibilityWatch = new Map()
const VISIBILITY_WATCH_MAX = 200

/** 记住一个本插件建/续的会话，交给看门狗盯它别从工作区可见列表里掉出去 */
export function trackSessionVisibility(sessionId, cwd) {
  const id = String(sessionId || '')
  const dir = absoluteDirOf(cwd)
  if (!id || !dir) return
  if (!visibilityWatch.has(id) && visibilityWatch.size >= VISIBILITY_WATCH_MAX) {
    const oldest = visibilityWatch.keys().next().value
    if (oldest !== undefined) visibilityWatch.delete(oldest)
  }
  visibilityWatch.set(id, dir)
}

export function forgetSessionVisibility(sessionId) {
  visibilityWatch.delete(String(sessionId || ''))
}

export function watchedVisibilityCount() {
  return visibilityWatch.size
}

/**
 * 看门狗的一拍：核对本插件建过的会话还在不在工作区可见列表里；
 * 掉出去就用 ensureSessionVisible 拉回来（见上面的机制说明）。
 * 盯丢了（会话被删 / 找不到工作区）就停止盯它，避免空转刷日志。
 * 单独导出，测试直接调它，不必等 10 秒定时器。
 */
export async function visibilityWatchTick(root, logWarn) {
  for (const [id, cwd] of [...visibilityWatch.entries()]) {
    try {
      const r = await ensureSessionVisible(root, id, cwd)
      if (r.repaired) {
        try { logWarn?.('会话 ' + id + ' 从工作区可见列表里掉了，已自愈（attach ' + r.attachCalls + ' 次）') } catch { /* 日志失败不影响自愈 */ }
      } else if (!r.ok) {
        visibilityWatch.delete(id)
        try { logWarn?.('会话 ' + id + ' 自愈失败，停止盯守：' + String(r.error || '')) } catch { /* ignore */ }
      }
    } catch { /* 一条失败不拖累其它 */ }
  }
}

/**
 * 看门狗：每 10 秒调一次 visibilityWatchTick。
 */
export function installVisibilityWatchdog(root, logWarn) {
  if (typeof root?.effect !== 'function') return () => {}
  return root.effect(() => {
    let running = false
    const tick = async () => {
      if (running) return
      running = true
      try {
        await visibilityWatchTick(root, logWarn)
      } finally {
        running = false
      }
    }
    const timer = setInterval(() => { void tick() }, 10_000)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  })
}

/**
 * 逐轮判定的空汇总（插件没 apply 时 health 用它）。
 * 形状必须与 `lib/proof.js` 的 `summarize([])` 一致，否则"没数据"会被读成"全是 0 分"。
 */
const EMPTY_TURNS = { turns: 0, withEdit: 0, readBeforeEdit: 0, editFirst: 0, wroteBack: 0, readOnly: 0, withShell: 0 }

/**
 * DSH 的智能体团队协作（Agent Teams）是**可选**宿主能力（2026-12-19）。
 *
 * 老 DSH / 裁掉 agent-team 包的宿主没有这个 Service；拿不到就如实说不可用，
 * 不能在界面上假装能开。它只存在 host 侧，浏览器侧通过
 * `/fangcun/api/project-chat` 返回的 `agentTeams` 能力现状决定复选框是否可用。
 */
function agentTeamsServiceOf(root) {
  const target = root || liveRoot
  try {
    return target && typeof target.get === 'function' ? target.get('agentTeams') : undefined
  } catch { return undefined }
}

/** 能力现状（给界面禁用开关、给 health 自证用；不抛） */
export function projectTeamCapability(root) {
  const svc = agentTeamsServiceOf(root)
  const available = Boolean(svc && typeof svc.setEnabled === 'function')
  return {
    available,
    error: available ? '' : '宿主没有 agentTeams 服务（这版 DSH 没带智能体团队协作）',
  }
}

/**
 * 在对会话投第一条消息之前，把用户勾选的团队模式落好。
 *
 * · 没有 `agentTeams` 且用户要开 → 明说失败（不投递）；只要关 → 无事可做（默认就是关）。
 * · 有 `isEnabled` 就读一眼：与选择一致就不重复写 `team/mode`。
 * · 模式切换可能落盘失败；失败时返回 error，让上层别投递。
 */
async function applySessionAgentTeams(root, agent, want) {
  if (typeof want !== 'boolean') return { ok: true, skipped: true }
  const svc = agentTeamsServiceOf(root)
  if (!svc || typeof svc.setEnabled !== 'function') {
    if (want === true) {
      return { ok: false, error: '宿主没有 agentTeams 服务 —— 这一单没开智能体团队协作，未投递' }
    }
    return { ok: true, available: false, changed: false, enabled: false }
  }
  let current
  if (typeof svc.isEnabled === 'function') {
    try { current = svc.isEnabled(agent) } catch { current = undefined }
  }
  if (current === want) return { ok: true, available: true, changed: false, enabled: current }
  try {
    await svc.setEnabled(agent, want)
  } catch (e) {
    return { ok: false, error: '设置智能体团队协作失败：' + String((e && e.message) || e) }
  }
  return { ok: true, available: true, changed: true, enabled: want }
}

/** 只看"文件在不在"，不解析内容 —— 判数字要留给方寸自己（插件不重复实现解析） */
export function collectHealth(env = process.env) {
  const { dir, source } = resolveDataDir(env)
  const install = collectInstall(env)
  const has = (rel) => {
    if (!dir) return false
    try { return fs.existsSync(path.join(dir, rel)) } catch { return false }
  }

  return {
    ok: true,
    plugin: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
    // 契约版本单独摆出来：方寸升级后如果对不上，一眼能看见，而不是"静默少报"
    contract: { version: CONTRACT_VERSION, usageTool: 'usage_report', tasksTool: 'list_tasks' },
    fangcun: {
      dataDir: dir || '',
      // 这个来源字段很重要：远程/多机排查时，"从哪读到的"比"读到了什么"更关键
      source,
      // 装机判定：没装 / 装了没跑 / 装了没连，提示的话术完全不同（见 lib/detect.js）
      installed: install.installed,
      installedEvidence: install.evidence,
      downloadUrl: install.installed ? '' : DOWNLOAD_URL,
      found: {
        registry: has('registry.yaml'),
        taskData: has('task-data'),
        policies: has('policies'),
      },
      mcpPipe: resolvePipePath(env),
    },
    // 设置页的现状：三项覆盖、能不能写、拿不到哪一环（不假装保存成功）
    // ⚠ 必须**当场问**宿主，不能照抄 apply 时那一拍：`configEditor` 比本插件晚就绪，
    //   照抄的结果是页面明明能保存、health 却一直写 false（2026-11-19 真机踩到）。
    settings: {
      ...settingsStatus(),
      ...describeSettings(liveSettings),
    },
    // 客户端半（设置页）到底进没进 DSH 的模块表：manifest 改了但没重启条目时，
    // 这里是 false —— 比"设置里看不到方寸"更早一步给出原因。
    client: clientModuleState(),
    // 三件套的连通状态（只报插件看得见的那两环；DSH 那一环由方寸侧报）
    link: probeFangcunLink(env, install),
    // 用量上报的现状：发没发出去、上次失败是什么 —— 失败要看得见，不能只写日志
    usage: liveLedger
      ? liveLedger.state()
      : { outboxPending: pendingCount(env), lastSentAt: '', lastError: '' },
    // 挂件注入的证据链（真机验收 ② 全靠这三格，不靠眼睛）
    widget: {
      ...widgetProbe,
      // 页面自己报上来的：脚本跑没跑、挂没挂上、量出来的位置、有没有被摘掉
      page: { count: widgetPage.count, lastAt: widgetPage.lastAt, events: widgetPage.events.slice() },
    },
    // 提示词：规则段 / 一行现状有没有真注册上，以及那行现在长什么样
    prompt: {
      rules: promptState.rules,
      status: promptState.status,
      error: promptState.error,
      line: liveBoard ? liveBoard.line() : '',
    },
    // 自证 sidecar：方寸工具被调用过几次（契约 ②⑦–⑩ 的判据从这儿读）
    // `turns` 是按轮统计的**顺序证据**：②7「先查后改」、②8「收工回写」不靠人翻日志
    proof: liveProof ? liveProof.state() : { rows: 0, lastAt: '', open: 0, turns: { ...EMPTY_TURNS } },
    // 模型工具注册状态（REV-014 ②）：false = 模型调不到方寸做事，只有挂件能看
    tools: {
      registered: toolState.registered,
      names: toolState.names.slice(),
      error: toolState.error,
    },
    // DSH 智能体团队协作（Agent Teams）宿主能力：可选；缺失如实报 false
    agentTeams: projectTeamCapability(liveRoot),
    // 宿主兼容性体检（只提醒、不退出）：DSH 升级后哪块 API 改了，这里会说出来
    compat: hostCompat || { checkedAt: '', capabilities: {}, warnings: [], summary: '尚未体检' },
    // 派单消费现状（那根管子）：用户点了「派给 DSH」，这里能证明 DSH 那边开没开
    dispatch: (() => {
      const settingsInfo = readDispatchSettings(dir)
      const auditRows = readDispatchAudit(dir)
      const gate = checkDispatchGate({ project: '', settings: settingsInfo.settings, rows: auditRows })
      const lastRow = auditRows.length ? auditRows[auditRows.length - 1] : null
      return {
        lastAt: dispatchState.lastAt,
        lastProject: dispatchState.lastProject,
        // 只报"成没成 + 会话 id"，不把上下文正文写进 health（那可能是私事）
        lastOk: dispatchState.lastResult ? Boolean(dispatchState.lastResult.ok) : false,
        lastSessionId: (dispatchState.lastResult && dispatchState.lastResult.sessionId) || '',
        lastError: dispatchState.lastError
          || (dispatchState.lastResult && dispatchState.lastResult.error) || '',
        // 2026-11-20：签名与限流自证（用户能看出"为什么没开会话"）
        lastReject: dispatchState.lastReject,
        // 2026-11-24：**上一单实际挂到哪个预设档**。
        // 这是「派单出去却没有文件/终端」唯一能事后查到的字段 ——
        // 没有它，界面永远显示"派单成功"，而那张卡会谎报"工具档 3/3 生效"。
        presetResolved: dispatchState.presetResolved,
        presetNote: dispatchState.presetNote,
        // 2026-11-25：**权限档**（sandbox + 审批）单独一格 —— 与工具档不许混。
        // false = 设置页填了权限档但没应用成功（这一单不会投递），界面必须看得出来。
        permissionResolved: dispatchState.permissionResolved,
        permissionNote: dispatchState.permissionNote,
        permission: {
          configured: String((liveSettings && liveSettings.dispatchPermission) || ''),
          followsHostDefault: !String((liveSettings && liveSettings.dispatchPermission) || '').trim(),
        },
        // 2026-11-21：总闸四项的真源（与方寸设置页同一个文件）
        enabled: settingsInfo.settings.enabled,
        settings: settingsInfo.settings,
        settingsFile: settingsInfo.path,
        settingsExists: settingsInfo.exists,
        settingsError: settingsInfo.error,
        gate,
        lastAudit: lastRow,
        todayCount: gate.today,
        dailyCap: settingsInfo.settings.dailyCap,
        cooldownMs: settingsInfo.settings.cooldownSec * 1000,
        concurrency: settingsInfo.settings.concurrency,
        secretFound: dispatchState.secretFound,
      }
    })(),
    // 卡号追踪（只取 `arguments.id`）：最近在办哪张卡 / 多少轮带卡号
    cards: liveCards ? liveCards.state() : { turns: 0, lastCardId: '', lastAt: '' },
    // 诚实清单：还没在真机上验过的部分（不假装"全绿"）
    todo: [
      '规则段 / 一行现状 / 自证：已在单测与打包冒烟里验过，**真机待重启后复验**（看 health.prompt 与 tools.jsonl）',
      'compaction/summary.usage 是否与 assistant/message 重复（事实 10g）—— 等一次真实压缩再定',
      '② 第 5 环（不丢）真机补测：停方寸跑一轮，看 outbox 涨、恢复后归零',
      'health.proof.turns 来自 turns.jsonl（每轮一行、上限 500），跨重启累计；'
      + '但只有**装了这一版之后**的轮次才算，所以刚升级时数字是 0',
    ],
  }
}

function sendJson(res, statusCode, value) {
  const body = JSON.stringify(value, null, 2)
  res.statusCode = statusCode
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(body)
}

function healthHandler(req, res) {
  try {
    if (String(req?.method || 'GET').toUpperCase() !== 'GET') {
      res.setHeader?.('Allow', 'GET')
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    sendJson(res, 200, collectHealth())
  } catch (e) {
    sendJson(res, 500, { ok: false, error: String((e && e.message) || e) })
  }
}

/** 管道路径：允许设置页 / 环境变量覆盖（多实例 / 测试 / 非默认部署） */
export function resolvePipePath(env = process.env) {
  const fromConfig = String(liveSettings.pipePath || '').trim()
  if (fromConfig) return fromConfig
  const fromEnv = String(env.FANGCUN_MCP_PIPE || '').trim()
  return fromEnv || mcpPipePath()
}

/** 项目范围：设置页 > 环境变量；留空 = 全部项目（与挂件、一行现状同一口径） */
export function resolveProjectScope(env = process.env) {
  const fromConfig = String(liveSettings.project || '').trim()
  if (fromConfig) return fromConfig
  return String(env.FANGCUN_PROJECT || '').trim()
}

/**
 * 规划控制面 v0.2（2026-12-18 · 第二刀 A-2）：
 * 让方寸开/续当前回合。插件不自己判断该不该开，只把方寸的 planning_round_open
 * 结果原样带回来；需要刷新现状包时开 pack 回合，等用户回答、待确认、blocked 才失败关闭。
 */
async function ensurePlanningRoundForCommand(project, focus, mode) {
  const pid = String(project || '').trim()
  if (!pid) return { ok: false, error: '缺项目 id' }
  const call = makePipeCallTool({ pipePath: resolvePipePath(), version: PLUGIN_VERSION })
  let r
  try {
    r = await openPlanningRound(call, pid, {
      ...(focus ? { focus: String(focus) } : {}),
      ...(mode === 'targeted' || mode === 'full' ? { mode } : {}),
    })
  } catch (e) {
    return { ok: false, error: '读不到方寸规划控制面：' + String((e && e.message) || e) }
  }
  if (r && r.ok !== false && r.round) {
    return { ok: true, opened: r.opened === true, state: planningStateOfOpenResult(r) }
  }
  const err = String((r && r.error) || '方寸现在开不了规划回合')
  if (/unknown tool[^a-z]*planning_round_open/i.test(err)) {
    return {
      ok: false,
      error: '方寸安装版还没有 planning_round_open（规划控制面）工具；先更新方寸。插件不绕过方寸控制面：' + err,
    }
  }
  return { ok: false, error: err, nextAction: String((r && r.nextAction) || '') }
}

/**
 * 用户动作（answer / resume）成功后，若方寸下一动作是 plan_round / gate_round / delivery，
 * 立即开下一回合并把回合包投给当前会话。只在显式用户命令里调用，模型不能触发。
 */
async function openNextRoundIntoAgentAfterUserAction(project, agent, focus = '') {
  const pid = String(project || '').trim()
  const dir = resolveDataDir().dir
  const callTool = makePipeCallTool({ pipePath: resolvePipePath(), version: PLUGIN_VERSION })
  let r
  try {
    r = await openPlanningRound(callTool, pid, focus ? { focus: String(focus) } : {})
  } catch (e) {
    return { ok: false, opened: false, error: '开下一回合读不到方寸：' + String((e && e.message) || e) }
  }
  if (!r || r.ok === false || !r.round) {
    return {
      ok: false,
      opened: false,
      error: String((r && r.error) || '方寸现在开不了下一回合'),
      nextAction: String((r && r.nextAction) || ''),
    }
  }
  const state = planningStateOfOpenResult(r)
  const sid = sessionIdOfAgent(agent)
  if (sid && dir) {
    try {
      bindPlanningSession(dir, {
        sessionId: sid,
        project: pid,
        title: '规划 · ' + pid,
        cwd: String(agent?.session?.header?.cwd || agent?.session?.cwd || ''),
        kind: 'plan',
      })
    } catch { /* 绑定写不进时工具前闸仍会拒绝；不让命令失败 */ }
  }
  if (!agent || typeof agent.followup !== 'function') {
    return { ok: false, opened: true, error: '拿不到 agent.followup，开出的回合没投递' }
  }
  try {
    agent.followup({
      id: 'fangcun-plan-msg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
      role: 'user',
      content: [{ type: 'text', text: buildPlanningRoundPrompt(state, { focus: focus || '', continued: false, dataDir: dir || '' }) }],
      source: { kind: 'user' },
    })
  } catch (e) {
    return { ok: false, opened: true, error: '把下一回合投给当前会话失败：' + String((e && e.message) || e) }
  }
  return { ok: true, opened: true, state, nextAction: state.nextAction }
}

/**
 * 三件套连通状态（用户 2026-11-17：「缺插件提示下插件，缺DSH提示下DSH，
 * 插件本身也能提醒下方寸」）。
 *
 * 插件只能看见**自己能看见的两环**：
 *   ① 方寸本体装没装（`detect.js` 只读文件痕迹）
 *   ② 方寸在不在跑（命名管道在不在）
 *
 * 「DSH 装没装」在插件里没有意义 —— 插件就活在 DSH 进程里，它跑起来了就说明 DSH 在。
 * 所以那一环由**方寸侧**报（`services/dshPlugin.ts`），两边各报自己看得见的那半边，
 * 合起来才是完整的三件套。合成一句话时必须说清"这一环是谁报的"，不许混说。
 *
 * @param {object} [env]
 * @param {{installed?: boolean}} [install] 已算好的装机结论（避免重复读盘）
 */
export function probeFangcunLink(env = process.env, install) {
  const pipePath = resolvePipePath(env)
  const inst = install || collectInstall(env)
  let running = false
  try {
    // Windows 上 `\\.\pipe\xxx` 能直接 stat 到；非 Windows 是普通 socket 文件
    running = fs.existsSync(pipePath)
  } catch { running = false }

  let hint = ''
  if (!inst.installed) {
    hint = '本机没装方寸桌面版 —— 去下载：' + DOWNLOAD_URL
  } else if (!running) {
    hint = '方寸装了但没在运行 —— 打开方寸即可（打开后自动通，不用重启 DSH）'
  }
  return { installed: inst.installed, running, pipePath, hint, ready: inst.installed && running }
}

/** 方寸的终态：完成 / 驳回。空状态**算未完成**（没填 ≠ 做完） */
const CLOSED_STATUSES = new Set(['完成', '驳回'])
const TASK_CACHE_MS = 10_000
let taskCache = { at: 0, body: null }

/**
 * 按方寸**自己的** status 数一遍。
 *
 * 为什么这不是"另算口径"：status 是方寸写进卡里的标签，我们只是数标签，
 * 没有重新判断优先级、没有重新分组、没有做摘要（③#8 的底线）。
 * 只数两个对"现在要不要动手"有用的：在办（进行中）、等人拍板（待验收/待审批）。
 */
export function countStatuses(tasks) {
  const counts = { doing: 0, waiting: 0 }
  for (const t of Array.isArray(tasks) ? tasks : []) {
    const s = String((t && t.status) || '')
    if (s === '进行中') counts.doing += 1
    else if (s === '待验收' || s === '待审批') counts.waiting += 1
  }
  return counts
}

/**
 * 挂件的「本次在办」：最近一次从 `tool/call` 里取到的卡号（`lib/cards.js`），
 * 标题从这次 `list_tasks` 的结果里**顺手匹配**（不多打一次管道、不猜）。
 * 卡不在可见列表里（已关掉 / 被项目过滤掉）就只给卡号，不给假标题。
 */
export function focusOf(cards, tasks) {
  let f = null
  try { f = cards && typeof cards.focus === 'function' ? cards.focus() : null } catch { f = null }
  if (!f || !f.id) return null
  const hit = (Array.isArray(tasks) ? tasks : []).find((t) => String((t && t.id) || '') === f.id)
  return {
    id: f.id,
    at: new Date(f.at).toISOString(),
    title: hit ? String(hit.title || '') : '',
    status: hit ? String(hit.status || '') : '',
  }
}

function isLoopback(address) {
  const a = String(address || '')
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'
}

/**
 * 方寸看板的地址：读数据根下的 `.tegula-port`。
 * 为什么不写死 8753：那是文档里的旧值，真正在跑的是方寸自己记的端口。
 * 文件格式是方寸写的「端口 / PID / 时间戳」三行（`tegula/core.py` 的 `_write_port_file`）。
 *
 * **只给活着的端口**：2026-11-07 真机踩到过 —— 文件停在 10 月 22 日的 8791，
 * 写它的进程早没了，挂件却照样把「打开看板」指向一个打不开的地址。方寸自己读这个文件时
 * 会校验 PID + 探活；插件不能探活（不发网络请求的硬边界），但**能校验 PID**。
 * PID 不在就返回空串：挂件按"没有看板入口"处理，宁可不给链接，也不给假地址。
 *
 * 旧文件/别家实现可能只有端口一行：没有 PID 就没有判活证据，保留旧行为（给链接）。
 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    // EPERM = 进程还在，只是不允许我们发信号；ESRCH = 不在了
    return Boolean(e && e.code === 'EPERM')
  }
}

export function resolveBoardUrl(env = process.env) {
  const { dir } = resolveDataDir(env)
  if (!dir) return ''
  try {
    const raw = fs.readFileSync(path.join(dir, '.tegula-port'), 'utf-8')
    const lines = String(raw).split(/\r?\n/)
    const port = Number(lines[0].trim())
    if (!(Number.isFinite(port) && port > 0 && port < 65536)) return ''
    const pid = lines.length > 1 ? Number(String(lines[1]).trim()) : 0
    if (Number.isInteger(pid) && pid > 0 && !pidAlive(pid)) return ''
    return `http://127.0.0.1:${port}`
  } catch { /* 没这个文件 = 看板没起过，正常 */ }
  return ''
}

function widgetHandler(req, res) {
  try {
    if (String(req?.method || 'GET').toUpperCase() !== 'GET') {
      res.setHeader?.('Allow', 'GET')
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    // 页面来的请求才算"真在页面里跑过"。两条判据：
    //  ① 注入行自己加的 `?from=page`（**主判据**：只有我们推的那一行会带）；
    //  ② `sec-fetch-*` / `referer`（浏览器通常带，但**桌面端 Electron 实测都不带** ——
    //     2026-11-03 真机 servedByPage 恒为 0，而挂件其实一直在跑。别只靠它）。
    const headers = req?.headers || {}
    const url = String(req?.url || '')
    if (url.indexOf('from=page') >= 0 || headers['sec-fetch-dest'] || headers['sec-fetch-site'] || headers.referer) {
      widgetProbe.servedByPage += 1
      widgetProbe.lastServedAt = new Date().toISOString()
    }
    res.statusCode = 200
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.end(WIDGET_JS)
  } catch (e) {
    sendJson(res, 500, { ok: false, error: String((e && e.message) || e) })
  }
}

/**
 * 页面自证上报（GET + 1px Image 信标）。只收本机、只留最近 12 条，
 * 回 204 空体：它是**证据入口**，不是功能，别让页面等它。
 */
function widgetReportHandler(req, res) {
  try {
    if (String(req?.method || 'GET').toUpperCase() !== 'GET') {
      res.setHeader?.('Allow', 'GET')
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!isLoopback(req?.socket?.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: '只能从本机访问' })
      return
    }
    const raw = String(req?.url || '')
    const at = raw.indexOf('?')
    const qs = at >= 0 ? raw.slice(at + 1) : ''
    const params = new URLSearchParams(qs)
    const event = String(params.get('e') || '').slice(0, 40) || 'unknown'
    params.delete('t') // 时间戳有 at 字段，别把噪声塞进历史
    widgetPage.count += 1
    widgetPage.lastAt = new Date().toISOString()
    widgetPage.events.push({ at: widgetPage.lastAt, e: event, q: params.toString().slice(0, 220) })
    if (widgetPage.events.length > WIDGET_PAGE_EVENTS) {
      widgetPage.events.splice(0, widgetPage.events.length - WIDGET_PAGE_EVENTS)
    }
    res.statusCode = 204
    res.setHeader('Cache-Control', 'no-store')
    res.end()
  } catch (e) {
    try { sendJson(res, 500, { ok: false, error: String((e && e.message) || e) }) } catch { /* 已结束 */ }
  }
}

/**
 * 只读待办：经方寸 MCP `list_tasks` 拿数据 —— **不读 task-data 文件**。
 * 这样方寸改数据格式不会变成插件的发版理由。
 */
async function tasksHandler(req, res) {
  try {
    if (String(req?.method || 'GET').toUpperCase() !== 'GET') {
      res.setHeader?.('Allow', 'GET')
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    // 只给本机：看板是私人数据，别让局域网里任何页面都能读
    if (!isLoopback(req?.socket?.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: '只能从本机访问' })
      return
    }
    const now = Date.now()
    if (taskCache.body && now - taskCache.at < TASK_CACHE_MS) {
      sendJson(res, 200, taskCache.body)
      return
    }
    // 装机判定要带回去：挂件据此决定显示「去下载」还是「方寸未连接」
    const install = collectInstall()

    let client = null
    try {
      client = new McpPipeClient({ pipePath: resolvePipePath(), version: PLUGIN_VERSION })
      // 与"一行现状"用**同一个**项目范围：不然设了 FANGCUN_PROJECT 之后，
      // 角标还在报全部项目、上下文里那行却只报一个项目，两边各说各的。
      const project = resolveProjectScope()
      const args = { view: 'active' }
      if (project) args.project = project
      const result = await client.callTool('list_tasks', args)
      const tasks = toolResultToJson(result)
      if (!Array.isArray(tasks)) throw new Error('list_tasks 返回的不是数组')
      const open = tasks.filter((t) => !CLOSED_STATUSES.has(String((t && t.status) || '')))
      const body = {
        ok: true,
        total: open.length,
        // 数方寸自己的 status（不是我们自己的分组），见 countStatuses 注释
        counts: countStatuses(open),
        // 本次在办：最近一次工具调用动过的卡（只取过 id，不读参数正文）
        focus: focusOf(liveCards, open),
        // 角标/面板据此说明"这是哪个项目的数字"
        scope: project || '全部项目',
        items: open.slice(0, 20).map((t) => ({
          id: String((t && t.id) || ''),
          title: String((t && t.title) || ''),
          status: String((t && t.status) || ''),
          project: Array.isArray(t && t.project) ? t.project.join(' / ') : String((t && t.project) || ''),
        })),
        // 看板真实端口（读不到就是空串，挂件不会显示一个打不开的链接）
        boardUrl: resolveBoardUrl(),
        installed: install.installed,
        downloadUrl: install.installed ? '' : DOWNLOAD_URL,
        at: new Date().toISOString(),
      }
      taskCache = { at: now, body }
      sendJson(res, 200, body)
    } catch (e) {
      taskCache = { at: 0, body: null }
      sendJson(res, 503, {
        ok: false,
        error: '方寸未连接：' + String((e && e.message) || e),
        // 连不上也分两种：压根没装（给下载页）／装了没开（提示去启动）
        installed: install.installed,
        downloadUrl: install.installed ? '' : DOWNLOAD_URL,
      })
    } finally {
      try { if (client) client.close() } catch { /* ignore */ }
    }
  } catch (e) {
    try { sendJson(res, 500, { ok: false, error: String((e && e.message) || e) }) } catch { /* 已结束 */ }
  }
}

/**
 * 项目会话按钮的后端（GET 项目列表；POST 新开 / 续开项目会话）。
 *
 * 为什么走 HTTP 而不是让界面拼命令：用户不该被要求先学会 `/fangcun-chat` 才能聊项目。
 * 这个入口只从本机页面出发，只认登记过的项目，实际开会话仍调用同一套 open/resume 与
 * 宿主 `agents` 服务；不直接读 task-data，不替用户写卡或批准决定。
 */
async function projectChatHandler(req, res) {
  try {
    const method = String(req?.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'POST') {
      res.setHeader?.('Allow', 'GET, POST')
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!isLoopback(req?.socket?.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: '只能从本机访问' })
      return
    }
    if (!projectChatImpl) {
      sendJson(res, 503, { ok: false, error: '插件还没就绪（项目会话入口未装配）' })
      return
    }
    if (method === 'GET') {
      try {
        sendJson(res, 200, await projectChatImpl.list())
      } catch (e) {
        sendJson(res, 500, { ok: false, error: '读不到登记项目：' + String((e && e.message) || e) })
      }
      return
    }
    if (!isSameOriginMutation(req)) {
      sendJson(res, 403, { ok: false, error: '跨站写被拒绝（只接受本机页面）' })
      return
    }
    const type = String(req?.headers?.['content-type'] || '').toLowerCase()
    if (!type.startsWith('application/json')) {
      sendJson(res, 415, { ok: false, error: 'Content-Type 必须是 application/json' })
      return
    }
    let body
    try {
      body = await readJsonBody(req)
    } catch (e) {
      sendJson(res, 400, { ok: false, error: String((e && e.message) || e) })
      return
    }
    const project = String(body.project || '').trim()
    const rawMode = body.mode === undefined ? 'chat' : String(body.mode)
    if (!project) {
      sendJson(res, 400, { ok: false, error: '缺 project（方寸项目 id）' })
      return
    }
    if (rawMode !== 'chat' && rawMode !== 'plan') {
      sendJson(res, 400, { ok: false, error: 'mode 只能是 chat 或 plan' })
      return
    }
    if (body.agentTeams !== undefined && typeof body.agentTeams !== 'boolean') {
      sendJson(res, 400, { ok: false, error: 'agentTeams 只能是布尔值（true = 开启智能体团队协作，false = 关闭）' })
      return
    }
    const out = await projectChatImpl.open({
      project,
      mode: rawMode,
      resume: body.resume === true,
      ...(typeof body.agentTeams === 'boolean' ? { agentTeams: body.agentTeams } : {}),
    })
    if (!out || !out.ok) {
      sendJson(res, 400, { ok: false, error: String((out && out.error) || '打开项目会话失败') })
      return
    }
    sendJson(res, 200, out)
  } catch (e) {
    try { sendJson(res, 500, { ok: false, error: String((e && e.message) || e) }) } catch { /* 已结束 */ }
  }
}

/**
 * 筹划面板的后端（2026-12-22）。
 *
 * GET  /fangcun/api/shape?sessionId=<DSH 会话>  → 这间筹划现在的状态（问题 / 选项 / 被否）
 * POST /fangcun/api/shape { sessionId, action, ... } → 用户点了“就这个 / 不要 / 再摆几个 / 跳过 / 行了”
 *
 * 只从本机页面出发；只改 task-data/筹划/<id>.json 这一个记录（不碰卡 / 问卷 / 决定）。
 * 写了之后由 shapeImpl 通过宿主 agents 把一条用户消息投回同一个 DSH 会话。
 */
async function shapeHandler(req, res) {
  try {
    const method = String(req?.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'POST') {
      res.setHeader?.('Allow', 'GET, POST')
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!isLoopback(req?.socket?.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: '只能从本机访问' })
      return
    }
    if (!shapeImpl) {
      sendJson(res, 503, { ok: false, error: '插件还没就绪（筹划面板未装配）' })
      return
    }
    if (method === 'GET') {
      const raw = String(req?.url || '')
      const at = raw.indexOf('?')
      const params = new URLSearchParams(at >= 0 ? raw.slice(at + 1) : '')
      const sessionId = String(params.get('sessionId') || '').trim()
      if (!sessionId) {
        sendJson(res, 400, { ok: false, error: '缺 sessionId' })
        return
      }
      try {
        sendJson(res, 200, await shapeImpl.state(sessionId))
      } catch (e) {
        sendJson(res, 500, { ok: false, error: '读筹划面板状态失败：' + String((e && e.message) || e) })
      }
      return
    }
    if (!isSameOriginMutation(req)) {
      sendJson(res, 403, { ok: false, error: '跨站写被拒绝（只接受本机页面）' })
      return
    }
    const type = String(req?.headers?.['content-type'] || '').toLowerCase()
    if (!type.startsWith('application/json')) {
      sendJson(res, 415, { ok: false, error: 'Content-Type 必须是 application/json' })
      return
    }
    let body
    try {
      body = await readJsonBody(req)
    } catch (e) {
      sendJson(res, 400, { ok: false, error: String((e && e.message) || e) })
      return
    }
    const sessionId = String(body && body.sessionId || '').trim()
    if (!sessionId) {
      sendJson(res, 400, { ok: false, error: '缺 sessionId' })
      return
    }
    const out = await shapeImpl.act(sessionId, body || {})
    if (!out || out.ok !== true) {
      sendJson(res, 400, { ok: false, error: String((out && out.error) || '筹划面板操作失败'), state: out && out.state })
      return
    }
    sendJson(res, 200, out)
  } catch (e) {
    try { sendJson(res, 500, { ok: false, error: String((e && e.message) || e) }) } catch { /* 已结束 */ }
  }
}

/**
 * 本插件在 Loader 里的那一行 + configEditor。
 *
 * 为什么不用 `settings` 服务：0.2 线的 Settings 只对**导出了 `Config` 的 volatile 字段**
 * 生成表单，而 `Config` 需要 `@deepseek-ai/schemastery` —— 本仓零依赖，不能引。
 * 所以走官方 `references/configuration.md` 的另一条正路：`configEditor.edit(entry, …)`
 * 写 profile patch；保存后 Loader 会重启本插件，`apply(root, config)` 拿到新值。
 */
function configTarget() {
  const root = liveRoot
  if (!root) return { error: '插件上下文还没就绪' }
  let entry = null
  try {
    entry = root.fiber && root.fiber.entry ? root.fiber.entry : null
  } catch { entry = null }
  if (!entry) return { error: '拿不到本插件的 Loader 行（宿主形状变了）—— 设置只能读' }
  let editor
  try {
    editor = typeof root.get === 'function' ? root.get('configEditor') : undefined
  } catch { editor = undefined }
  if (!editor || typeof editor.edit !== 'function') {
    return { error: '宿主没有 configEditor 服务 —— 设置只能读，不能保存' }
  }
  return { entry, editor }
}

/** Loader 行的 id（宿主形状变了就回空串，不猜） */
function entryIdOf(entry) {
  try {
    const id = entry && entry.options ? entry.options.id : ''
    return id ? String(id) : ''
  } catch { return '' }
}

/**
 * health 用的设置状态：**当场**问一次宿主。
 *
 * 为什么不在 apply 时算一次就存着：`configEditor` 是后挂的服务，插件 apply 那一刻
 * 它常常还没进上下文 —— 存下来就会把"能写"永久记成 false，而 GET 路由当场问是对的。
 * 同一个 health 里两个答案，排查时只会把人带沟里。
 */
function settingsStatus() {
  if (!liveRoot) return { ...settingsState }
  const target = configTarget()
  return {
    entryId: entryIdOf(target.entry) || settingsState.entryId,
    writable: Boolean(target.entry && target.editor),
    error: target.error || '',
  }
}

/**
 * 写操作的来源校验：Host 必须是本机，跨站 Origin 一律拒。
 *
 * 桌面端页面是 `dsh-app://app/`，请求由主进程转发；它的 `Origin` 可能是 `dsh-app://app`，
 * 也可能没有（Electron 实测不带 sec-fetch-* / referer）。这两种都放行 ——
 * Host 已限定 loopback，而普通网页的跨站写必然带 `Origin`，会被下面那条挡住。
 */
function isSameOriginMutation(req) {
  const headers = req?.headers || {}
  const host = headers.host
  if (typeof host !== 'string' || !host) return false
  let hostname
  try { hostname = new URL('http://' + host).hostname } catch { return false }
  const loopbackHost = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]'
  if (!loopbackHost) return false
  const origin = headers.origin
  if (typeof origin === 'string' && origin) {
    if (origin.startsWith('dsh-app://')) return true
    try { return new URL(origin).host === host } catch { return false }
  }
  return true
}

/** 读 JSON 请求体（上限 64 KiB）。只接受对象，数组/标量一律拒 —— 设置是键值对。 */
async function readJsonBody(req, limit = 64 * 1024) {
  let text = ''
  if (typeof req?.setEncoding === 'function') req.setEncoding('utf8')
  if (req && typeof req[Symbol.asyncIterator] === 'function') {
    for await (const chunk of req) {
      text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      if (Buffer.byteLength(text) > limit) throw new Error('请求体太大（上限 64 KiB）')
    }
  } else {
    throw new Error('读不到请求体（宿主请求形状变了）')
  }
  if (!text.trim()) throw new Error('请求体不能为空')
  const value = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('请求体必须是 JSON 对象')
  }
  return value
}

/**
 * 派单四项的**当前真身**（与方寸设置页同一个 JSON 文件）。
 * GET / PUT / health 都用这一份，不许各算一个数。
 */
function dispatchSettingsBlock(permissionInfo) {
  const data = resolveDataDir()
  const st = readDispatchSettings(data.dir)
  const rows = readDispatchAudit(data.dir)
  const gate = checkDispatchGate({ project: '', settings: st.settings, rows })
  const preset = String((liveSettings && liveSettings.dispatchPreset) || '')
  const permission = String((liveSettings && liveSettings.dispatchPermission) || '')
  return {
    settings: st.settings,
    settingsFile: st.path,
    settingsExists: st.exists,
    settingsError: st.error,
    gate,
    // 2026-11-24（暮雨第 3 条）：「方寸插件能不能增加一个设置选项，
    // 可以让用户更改派单任务的默认权限（当前默认为工作区内修改）？」
    //
    // ⚠ 2026-11-25 订正：**Agent 预设档不是权限档**。`dispatchPreset` 只决定挂哪些工具
    // （含文件/终端），不改 sandbox 与审批；真正的权限档是下面的 `dispatchPermission`
    // （DSH `permissionPresets`：sandbox + approval）。别再把两者说成同一件事。
    dispatchPreset: {
      configured: preset,
      followsHostDefault: !preset.trim(),
      note: '派单会话用哪个 Agent 预设档 —— 它决定挂哪些工具（文件/终端），**不是**权限档。'
        + '留空 = 跟宿主当前默认档一致；填了就按那一档（DSH 的 Agent 预设本体不会被改动）。',
    },
    dispatchPermission: {
      configured: permission,
      followsHostDefault: !permission.trim(),
      available: permissionInfo && Array.isArray(permissionInfo.names) ? permissionInfo.names : [],
      availableKnown: Boolean(permissionInfo && permissionInfo.available),
      hostDefault: permissionInfo ? String(permissionInfo.defaultPreset || '') : '',
      note: '派单会话的权限档 = sandbox 模式 + 审批策略。出厂两档：'
        + 'workspace-write（只改工作区，审批 ask —— 没人点会停下）/ '
        + 'danger-full-access（满权，不弹审批）。留空 = 跟宿主默认（推荐）；'
        + '填了必须被宿主接受并读回一致，否则这一单不派。',
    },
  }
}

/**
 * 派单的两个「宿主设置」字段（工具档 + 权限档）。
 * GET / PUT 的响应都带同一份 —— 否则保存后界面会把刚填的值清空（旧毛病：PUT 不回这两项）。
 */
function hostDispatchPresetBlock(root) {
  const preset = String((liveSettings && liveSettings.dispatchPreset) || '')
  const permission = String((liveSettings && liveSettings.dispatchPermission) || '')
  const info = permissionCatalogOf(root)
  return {
    // 2026-11-24（暮雨第 3 条）：派单会话用哪个 Agent 预设档。
    // ⚠ 2026-11-25 订正：它只决定工具面，**不是权限档**（见 dispatchPermission）。
    dispatchPreset: {
      configured: preset,
      /** 这个值是不是"跟宿主默认走" */
      followsHostDefault: !preset.trim(),
    },
    // 2026-11-25：真正的权限档（sandbox + 审批）——与工具档分开两个字段，
    // 界面也必须分开显示（之前把 agentPreset 说成"权限"，用户改了权限一点没变）。
    dispatchPermission: {
      configured: permission,
      followsHostDefault: !permission.trim(),
      available: info.names,
      availableKnown: info.available,
      hostDefault: info.defaultPreset,
    },
  }
}

/**
 * 把 PUT 请求体拆成「派单四项（写共享文件）」与「宿主三项（写 Loader 行）」。
 * 兼容旧字段 `dispatchCooldownMin`（分钟）→ 新字段 `dispatchCooldownSec`（秒）。
 */
function splitDispatchPatch(body) {
  const rest = { ...(body && typeof body === 'object' ? body : {}) }
  const dispatchPatch = {}
  if (Object.prototype.hasOwnProperty.call(rest, 'dispatchEnabled')) {
    dispatchPatch.enabled = rest.dispatchEnabled
    delete rest.dispatchEnabled
  }
  if (Object.prototype.hasOwnProperty.call(rest, 'dispatchCooldownSec')) {
    dispatchPatch.cooldownSec = rest.dispatchCooldownSec
    delete rest.dispatchCooldownSec
  } else if (Object.prototype.hasOwnProperty.call(rest, 'dispatchCooldownMin')) {
    const n = Number(rest.dispatchCooldownMin)
    dispatchPatch.cooldownSec = Number.isFinite(n) ? n * 60 : rest.dispatchCooldownMin
    delete rest.dispatchCooldownMin
  }
  if (Object.prototype.hasOwnProperty.call(rest, 'dispatchDailyCap')) {
    dispatchPatch.dailyCap = rest.dispatchDailyCap
    delete rest.dispatchDailyCap
  }
  if (Object.prototype.hasOwnProperty.call(rest, 'dispatchConcurrency')) {
    dispatchPatch.concurrency = rest.dispatchConcurrency
    delete rest.dispatchConcurrency
  }
  return { dispatchPatch, rest }
}

/**
 * 设置页的后端：`GET` 读现状，`PUT` 写三项覆盖 + 派单四项。
 *
 * 写入分两处（各归各的真源）：
 *   · 数据根 / 管道 / 项目范围 → `configEditor`（profile patch）；
 *   · 启用派单 / 冷却 / 日上限 / 在途 → `<数据根>/.dispatch-dsh/dispatch-settings.json`
 *     （方寸与插件共用；立即生效，不需要重启插件）。
 */
async function settingsHandler(req, res) {
  try {
    const method = String(req?.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'PUT') {
      res.setHeader?.('Allow', 'GET, PUT')
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!isLoopback(req?.socket?.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: '只能从本机访问' })
      return
    }
    if (method === 'PUT' && !isSameOriginMutation(req)) {
      sendJson(res, 403, { ok: false, error: '跨站写被拒绝（只接受本机页面）' })
      return
    }
    if (method === 'PUT') {
      const type = String(req?.headers?.['content-type'] || '').toLowerCase()
      if (!type.startsWith('application/json')) {
        sendJson(res, 415, { ok: false, error: 'Content-Type 必须是 application/json' })
        return
      }
    }

    const target = configTarget()
    if (method === 'GET') {
      const data = resolveDataDir()
      sendJson(res, 200, {
        ok: true,
        writable: Boolean(target.entry && target.editor),
        entryId: entryIdOf(target.entry) || settingsState.entryId,
        error: target.error || '',
        ...describeSettings(liveSettings),
        // 派单四项的真身（与方寸设置页同一个文件；默认关）
        dispatch: dispatchSettingsBlock(permissionCatalogOf(liveRoot)),
        // 派单的两个宿主设置：Agent 预设档（工具面）+ 权限档（sandbox/审批）—— **两件事**
        ...hostDispatchPresetBlock(liveRoot),
        // 总开关（2026-12-07）：用户要能一眼看出"现在插件参不参与"，而不是去翻 yaml。
        enabled: isEnabled(liveSettings),
        enabledHint: isEnabled(liveSettings)
          ? '插件参与：规则段 + 模型工具 + 现场闸都在'
          : '插件已关闭：不注入提示词、不注册任何 fangcun_* 工具、不拦工具调用（截面数据仍在）',
        effective: {
          dataDir: data.dir || '',
          dataDirSource: data.source,
          pipePath: resolvePipePath(),
          project: resolveProjectScope(),
        },
        boardUrl: resolveBoardUrl(),
      })
      return
    }

    let body
    try {
      body = await readJsonBody(req)
    } catch (e) {
      sendJson(res, 400, { ok: false, error: String((e && e.message) || e) })
      return
    }
    const { dispatchPatch, rest } = splitDispatchPatch(body)
    const dispatchKeys = Object.keys(dispatchPatch)

    // ① 派单四项：写共享文件，**不需要 configEditor**（方寸设置页也写同一份）。
    let dispatchChanged = false
    if (dispatchKeys.length) {
      const checkedD = validateDispatchSettingsPatch(dispatchPatch)
      if (!checkedD.ok) {
        sendJson(res, 400, { ok: false, error: checkedD.error })
        return
      }
      // 如果同一请求里改了数据根，派单设置写到**新根**（否则用户以为设置跟着走了）
      const wantDir = typeof rest.dataDir === 'string' && rest.dataDir.trim()
        ? rest.dataDir.trim()
        : resolveDataDir().dir
      if (!wantDir) {
        sendJson(res, 400, { ok: false, error: '还没有方寸数据根 —— 派单设置不知道往哪写（先设数据根，或用方寸设置页）' })
        return
      }
      const wr = writeDispatchSettings(wantDir, checkedD.patch)
      if (!wr.ok) {
        sendJson(res, 409, { ok: false, error: wr.error || '派单设置写不进去' })
        return
      }
      dispatchChanged = wr.changed === true
    }

    const restKeys = Object.keys(rest)
    if (!restKeys.length) {
      // 只改派单四项：立即生效，不重启插件，也不碰 profile。
      const data = resolveDataDir()
      sendJson(res, 200, {
        ok: true,
        restarting: false,
        message: dispatchChanged
          ? '已保存（派单设置立即生效，不需要重启插件）'
          : '已保存：没有变化',
        ...describeSettings(liveSettings),
        dispatch: dispatchSettingsBlock(permissionCatalogOf(liveRoot)),
        ...hostDispatchPresetBlock(liveRoot),
        effective: {
          dataDir: data.dir || '',
          dataDirSource: data.source,
          pipePath: resolvePipePath(),
          project: resolveProjectScope(),
        },
      })
      return
    }

    // ② 宿主三项：走 configEditor，缺它就只能读不能写（如实 501）。
    if (!target.entry || !target.editor) {
      sendJson(res, 501, { ok: false, error: target.error || '设置不可写' })
      return
    }
    const checked = validateSettingsPatch(rest)
    if (!checked.ok) {
      sendJson(res, 400, { ok: false, error: checked.error })
      return
    }
    // 三项都没变就别演戏：不写 profile、不重启、也不谎报"会重启一次"。
    // 真机 2026-11-19：用户点保存时三项都空，editor 仍把 patch 重写了一遍（内容不变），
    // 而 UI 回的是"已保存；插件会重启一次" —— 用户的原话是"感觉没什么用"。
    const previousSettings = liveSettings
    const nextSettings = normalizeSettings(mergeSettings(liveSettings, checked.patch))
    const changed = JSON.stringify(nextSettings) !== JSON.stringify(liveSettings)
    if (!changed) {
      const data = resolveDataDir()
      sendJson(res, 200, {
        ok: true,
        restarting: false,
        message: '已保存：没有变化（三项都空 = 不覆盖，继续用环境变量 / 自动探测）',
        ...describeSettings(liveSettings),
        dispatch: dispatchSettingsBlock(permissionCatalogOf(liveRoot)),
        ...hostDispatchPresetBlock(liveRoot),
        effective: {
          dataDir: data.dir || '',
          dataDirSource: data.source,
          pipePath: resolvePipePath(),
          project: resolveProjectScope(),
        },
      })
      return
    }
    try {
      await target.editor.edit(target.entry, (current) => mergeSettings(current, checked.patch))
    } catch (e) {
      // 写入失败必须当场说：用户改的是真配置，不能"看着保存了其实没写"
      sendJson(res, 409, { ok: false, error: '保存失败：' + String((e && e.message) || e) })
      return
    }
    liveSettings = nextSettings
    // 2026-12-07：总开关**立即生效**，不跟着"重启插件"那条路走。
    // 理由：用户点"关闭"的意思是"现在就不要让它参与"，而不是"下次重启后不参与"。
    // 提示词段与模型工具都靠 effect 装配，重放一次即可（disposer 会撤干净再重装）。
    const enabledChanged = isEnabled(previousSettings) !== isEnabled(nextSettings)
    if (enabledChanged) {
      try { replayInjectableEffects() } catch (e) { logWarn('重放注入失败：' + String((e && e.message) || e)) }
    }
    const data = resolveDataDir()
    sendJson(res, 200, {
      ok: true,
      restarting: true,
      message: '已保存；宿主三项会在插件重启后生效（派单四项立即生效）',
      ...describeSettings(liveSettings),
      dispatch: dispatchSettingsBlock(permissionCatalogOf(liveRoot)),
      ...hostDispatchPresetBlock(liveRoot),
      effective: {
        dataDir: data.dir || '',
        dataDirSource: data.source,
        pipePath: resolvePipePath(),
        project: resolveProjectScope(),
      },
    })
  } catch (e) {
    sendJson(res, 500, { ok: false, error: String((e && e.message) || e) })
  }
}

/**
 * 路由清单单独提出来，既方便宿主注册，也方便测试直接调 handler 验返回。
 *
 * ⚠ 字段是 `{ kind: 'exact', path, handler }` —— 2026-11-03 从 dsh-keep-awake 与
 *   dsh-whale-widget 的实文件里核出来的形状。早先写的 `{ method, path, handler }`
 *   是错的：宿主认 `kind` + `path`，方法由 handler 自己判。
 */
export const ROUTES = [
  { kind: 'exact', path: '/fangcun/health.json', handler: healthHandler },
  { kind: 'exact', path: WIDGET_ROUTE, handler: widgetHandler },
  { kind: 'exact', path: REPORT_ROUTE, handler: widgetReportHandler },
  { kind: 'exact', path: '/fangcun/api/tasks', handler: tasksHandler },
  { kind: 'exact', path: '/fangcun/api/settings', handler: settingsHandler },
  { kind: 'exact', path: '/fangcun/api/project-chat', handler: projectChatHandler },
  { kind: 'exact', path: '/fangcun/api/shape', handler: shapeHandler },
]

export default {
  name: PLUGIN_NAME,
  apply(root, config) {
    // 设置页写在 Loader 行 config 里的三项覆盖。放最前面：后面的所有接线
    // （管道、数据根、项目范围）都要读它，晚一步就会先按环境变量连一次。
    liveRoot = root
    liveSettings = normalizeSettings(config)
    // 每个会话最近读/写/改过的文件（P16.3 自动绑定）：只存 `file:` 作用域，不落盘。
    const sessionScopes = new SessionScopes()
    {
      const target = configTarget()
      // 这一拍只作**兜底**：health / GET 每次都会当场再问一遍（settingsStatus），
      // 因为 configEditor 常常比本插件晚就绪。
      settingsState.entryId = entryIdOf(target.entry)
      settingsState.writable = Boolean(target.entry && target.editor)
      settingsState.error = target.error || ''
    }

    // ① 注入行必须**最先**注册：宿主在启动时把这张表收集一次（见 AGENTS.md 事实 7），
    //    晚一步就永远进不去，桌面端挂件会"装了但看不见"。
    const injectRow = (table) => {
      try {
        widgetProbe.injected += 1
        if (!Array.isArray(table)) return
        for (const row of table) {
          if (row && row.kind === 'script' && typeof row.text === 'string' && row.text.indexOf(WIDGET_ROUTE) >= 0) return
        }
        table.push({ kind: 'script', placement: 'body', text: BOOTSTRAP_JS })
        widgetProbe.pushed += 1
      } catch { /* 宿主表结构变了：静默，不影响插件其它部分 */ }
    }
    if (typeof root.on === 'function') {
      const subscribe = () => {
        let off = null
        try { off = root.on('webserver/index-inject', injectRow) } catch { /* 老宿主没有这个事件 */ }
        return () => { try { if (typeof off === 'function') off() } catch { /* ignore */ } }
      }
      if (typeof root.effect === 'function') {
        root.effect(subscribe, PLUGIN_NAME + ': index-inject')
      } else {
        subscribe()
      }
    }

    // ② 用量上报 + 自证：订阅会话事件。**不依赖任何服务**，所以放在 inject 之前。
    const logWarn = (msg) => {
      try { root.logger?.warn?.('[dsh-fangcun] ' + msg) } catch { /* logger 可选 */ }
    }
    // 自证 sidecar：方寸工具被调用就落一行（契约 ②⑦–⑩ 的判据从这里读）
    const proof = new ToolProof({ onError: logWarn })
    liveProof = proof
    // 会话可见性看门狗（2026-12-17）：盯住本插件建/续的会话别从工作区列表里掉出去
    try { installVisibilityWatchdog(root, logWarn) } catch { /* 装不上不影响其它功能 */ }

    if (typeof root.effect === 'function' && typeof root.on === 'function') {
      root.effect(() => {
        // 卡号追踪：只从 `tool/call` 的 `arguments.id` 里白名单取卡号（见 lib/cards.js）。
        // 两个用途：账本的 note 带上它（方寸可按卡归因 token）、挂件显示"本次在办"。
        const cards = new CardTracker({})
        liveCards = cards
        const ledger = new UsageLedger({
          pipePath: resolvePipePath(),
          clientVersion: PLUGIN_VERSION,
          onError: logWarn,
          // 一轮只带一张卡：note 上限 120 字，塞不下就不塞（见 lib/usage.js 的 noteFor）
          cardsFor: (id, turn) => {
            const ids = cards.idsFor(id, turn)
            return ids.length ? ids[0] : ''
          },
        })
        liveLedger = ledger
        const offs = []
        const subscribe = (name, fn) => {
          // `{ global: true }`：宿主 `EventOptions` 原文是 "Receive the event regardless of
          // context filter checks"。子代理会话的事件也要收 —— 那是真花出去的钱。
          // 只有**带参调用抛异常**（老宿主不认第三个参数）才退回两参形式，
          // 绝不两次都注册，否则每轮会被记两遍。
          let off
          let rejectedOptions = false
          try { off = root.on(name, fn, { global: true }) } catch { rejectedOptions = true }
          if (rejectedOptions) {
            try { off = root.on(name, fn) } catch { return }
          }
          if (typeof off === 'function') offs.push(off)
        }
        subscribe('session/event', (session, event) => {
          cards.observe(session, event) // 先记卡号：账本结算时要用（只取 id）
          ledger.onSessionEvent(session, event)
          proof.record(session, event) // 自证：只认方寸工具，参数不落盘
          sessionScopes.observe(session, event) // v3：读/写/改过的文件 → file: 作用域
          // P26：现场闸复用这一条 `session/event`（不另注册，避免测试桩只有一个槽位）
          try { liveSessionGate?.observe?.(session, event) } catch { /* 观察失败不影响记账 */ }
        })
        // 宿主传的是 Session 对象（id 在 session.id），归一化交给 UsageLedger.sessionIdOf
        subscribe('session/disposed', (session) => {
          ledger.onSessionDisposed(session) // 先结算半轮（这一步要用卡号）
          proof.finalizeSession(session) // 再收掉它有轮次没收尾的自证
          cards.forgetSession(session)
          sessionScopes.forget(sessionIdOf(session))
          try { liveSessionGate?.forget?.(session) } catch { /* ignore */ }
        })
        // 方寸没开时队列会攒着；定时重试，别等下一轮对话才想起
        const timer = setInterval(() => { void ledger.flush() }, 60_000)
        if (typeof timer.unref === 'function') timer.unref()
        void ledger.flush()
        return () => {
          clearInterval(timer)
          for (const off of offs) { try { off() } catch { /* ignore */ } }
          ledger.dispose()
          if (liveLedger === ledger) liveLedger = null
          if (liveCards === cards) liveCards = null
        }
      }, PLUGIN_NAME + ': usage')
    }

    // ②b 现场闸（2026-12-06 · P26）：只 deny、只拦绑定项目。
    // 为什么单独一个 effect：钩子注册失败不能把用量/记忆/挂件一起拖死；
    // 老宿主没有 tools/pre-execute 时 installSessionGate 自己跳过并返回 reasons。
    //
    // ⚠ 2026-12-07 加总开关：开关为 off 时**整段不装**（不读方寸、不拦工具）。
    //   这不只是"少一层功能"：用户要排查故障时，需要能让插件**彻底不参与**请求。
    if (typeof root.effect === 'function') {
      root.effect(() => {
        if (!isEnabled(liveSettings)) {
          logWarn('总开关是 off —— 现场闸未装')
          return () => {}
        }
        let gate = null
        try {
          gate = installSessionGate(root, {
            dataDir: resolveDataDir().dir,
            pipePath: resolvePipePath(),
            version: PLUGIN_VERSION,
            log: (m) => logWarn('[P26] ' + m),
          })
          liveSessionGate = gate
          if (gate && gate.reasons && gate.reasons.length) {
            logWarn('现场闸部分事件没挂上：' + gate.reasons.join('；'))
          } else if (gate && gate.installed) {
            logWarn(`现场闸已装：${gate.projects} 个登记项目参与 cwd 绑定`)
          }
        } catch (e) {
          logWarn('现场闸未装上：' + String((e && e.message) || e))
        }
        return () => {
          try { if (gate && typeof gate.dispose === 'function') gate.dispose() } catch { /* ignore */ }
          if (liveSessionGate === gate) liveSessionGate = null
        }
      }, PLUGIN_NAME + ': session-gate')
    }

    // ③ 提示词：规则段（静态）+ 一行现状（动态快照）。
    //
    // 为什么用 `root.get` 而不是 `root.inject`：`systemPrompt` 是宿主核心服务，
    // 但**老宿主可能没有**；写进 inject 会让整个插件一直等这个服务，连挂件和记账都不工作
    // （AGENTS.md 事实 11）。所以：现在有就注册，没有就 3 秒后再看一次，仍没有就如实写进 health。
    const setupPrompt = () => {
      let disposed = false
      // 每次注册都从"没注册上"开始算：别让上一轮的状态冒充这一轮
      promptState.rules = false
      // 2026-12-07 总开关：off 时不注册任何提示词段 —— 规则段是**每轮固定进请求**的文本，
      // 用户要"让插件不参与"时，第一个该消失的就是它。
      if (!isEnabled(liveSettings)) {
        promptState.disabled = true
        logWarn('总开关是 off —— 提示词段与记忆注入都没有注册')
        return () => { promptState.disabled = true }
      }
      promptState.disabled = false
      promptState.status = false
      promptState.error = ''
      const board = new BoardStatus({
        pipePath: resolvePipePath(),
        project: resolveProjectScope(),
        clientVersion: PLUGIN_VERSION,
        // 没装本体时那行写「未安装」，不写「未连接」—— 两种情况的下一步不一样
        installed: collectInstall().installed,
        onError: logWarn,
      })
      liveBoard = board
      void board.refresh()
      const refreshTimer = setInterval(() => { if (!disposed) void board.refresh() }, 60_000)
      if (typeof refreshTimer.unref === 'function') refreshTimer.unref()

      let disposePrompt = () => {}
      let retryTimer = null
      // ── memory-inject-off（2026-12-07）──────────────────────────────────
      // 暮雨：「我还是觉得方寸的注入机制很蠢，比如我隔壁在改小说，一直塞司天的记忆简直神经病」。
      //
      // 实测到的两个后果（2026-12-07，414 个会话存档里扫的）：
      //  ① core.md 正文挂在 systemPrompt.context 上，DSH 逐字比对 → 变了就 append 一条
      //     system-reminder，旧份**不消失**。一个司天会话里同一块被追加 27 份 / 112 KB，
      //     每轮都随上下文重新上传。变化源是尾巴那句「另有 N 条归档记忆」+ 钉住条目增删。
      //  ② core 是全局的（15 跨项目 + 3 sitian + 1 project-2），改小说的会话也要看司天纪律。
      //
      // 结论：**每轮固定注入这一块，收益不抵成本**。记忆本该按需读：
      //   `fangcun_memory_briefing(project)` 按项目、`fangcun_memory_core` 全局、`memory_search` 查坑。
      // 规则段里仍然教 agent 这四口怎么用（prompt.js 的「记忆」小节），所以能力没有丢。
      // 需要恢复的话：把 memoryLine 传回去即可（status.js 的 memoryLine 仍在，它现在是稳定的指针文本）。
      const attach = (sp) => {
        if (disposed || !sp || typeof sp.section !== 'function') return false
        disposePrompt = registerPrompt(sp, {
          line: () => board.contextLine(),
        })
        promptState.rules = true
        promptState.status = typeof sp.context === 'function'
        promptState.error = ''
        return true
      }
      const findService = () => (typeof root.get === 'function' ? root.get('systemPrompt') : undefined)

      // 服务可能还没装配好：最多追 10 次、每次 1 秒。为什么不 inject：
      // 老宿主根本没有这个服务，inject 会让插件一直等它（AGENTS 事实 11）。
      let attempts = 0
      const tryAttach = () => {
        if (disposed) return
        if (attach(findService())) { retryTimer = null; return }
        attempts += 1
        if (attempts >= 10) {
          retryTimer = null
          promptState.error = 'systemPrompt 服务不可用（老宿主？）—— 规则段没有注册'
          return
        }
        promptState.error = `systemPrompt 服务暂不可用，正在重试（${attempts}/10）`
        retryTimer = setTimeout(tryAttach, 1000)
        if (typeof retryTimer.unref === 'function') retryTimer.unref()
      }
      tryAttach()

      return () => {
        disposed = true
        if (retryTimer) clearTimeout(retryTimer)
        clearInterval(refreshTimer)
        try { disposePrompt() } catch { /* ignore */ }
        promptState.rules = false
        promptState.status = false
        if (liveBoard === board) liveBoard = null
      }
    }
    // 总开关要能"立刻生效"，所以这三层各自持一个可重放的装配器：
    // 关 → 调 disposer 全撤；开 → 重新装配。见 replayInjectable 的注释。
    const promptEffect = typeof root.effect === 'function'
      ? root.effect(setupPrompt, PLUGIN_NAME + ': prompt')
      : (setupPrompt(), () => {})

    // ④ 模型工具（REV-014 ②）：让 agent 能"调方寸做事"，而不是只看挂件。
    //
    // 为什么用 `root.get('tools')` 而不是 inject：与 systemPrompt 同一个理由 ——
    // 老宿主可能没有这个服务，inject 会让整个插件一直等它，连挂件和记账都不工作
    // （AGENTS.md 事实 11）。所以：有就注册，没有就如实写进 health。
    const setupTools = () => {
      let disposed = false
      toolState.registered = false
      toolState.names = []
      toolState.error = ''
      // 2026-12-07 总开关：off 时**一个模型工具都不注册**。
      // 这是用户"关掉插件"最直观的效果：agent 的工具表里不该再有 fangcun_*。
      if (!isEnabled(liveSettings)) {
        toolState.disabled = true
        logWarn('总开关是 off —— 模型工具一个都没注册')
        return () => { toolState.disabled = true }
      }
      toolState.disabled = false

      const attach = (svc) => {
        if (disposed || !svc || typeof svc.register !== 'function') return false
        const tools = buildTools({
          callTool: makePipeCallTool({ pipePath: resolvePipePath(), version: PLUGIN_VERSION }),
          activeScopes: (sessionId) => sessionScopes.list(sessionId),
          shapeAsk: (sessionId, args) => {
            const dir = resolveDataDir().dir
            if (!dir) return { ok: false, error: '读不到方寸数据根 —— 不能摆题' }
            return askShape(dir, String(sessionId || ''), args && typeof args === 'object' ? args : {})
          },
          shapeFinalize: (sessionId, args) => {
            const dir = resolveDataDir().dir
            if (!dir) return { ok: false, error: '读不到方寸数据根 —— 说明写不出去' }
            return finalizeShape(dir, String(sessionId || ''), args && typeof args === 'object' ? args : {})
          },
          planningProjectOf: (sessionId) => {
            try {
              const dir = resolveDataDir().dir
              const binding = dir ? planningBindingOf(dir, sessionId) : null
              return binding ? binding.project : ''
            } catch {
              return ''
            }
          },
        })
        const offs = []
        try {
          for (const def of tools) {
            const off = svc.register(def)
            if (typeof off === 'function') offs.push(off)
            toolState.names.push(def.name)
          }
        } catch (e) {
          // 单个工具注册失败不连坐：已经注册上的照常工作，但状态如实记
          toolState.error = '注册失败：' + String((e && e.message) || e)
          for (const off of offs) { try { off() } catch { /* ignore */ } }
          toolState.names = []
          return false
        }
        toolState.registered = toolState.names.length > 0
        if (toolState.registered) toolState.error = ''
        return toolState.registered
      }

      let attempts = 0
      let retryTimer = null
      const tryAttach = () => {
        if (disposed) return
        const svc = typeof root.get === 'function' ? root.get('tools') : undefined
        if (attach(svc)) { retryTimer = null; return }
        attempts += 1
        if (attempts >= 10) {
          retryTimer = null
          if (!toolState.error) toolState.error = 'tools 服务不可用（老宿主？）—— 模型工具没有注册'
          return
        }
        if (!toolState.error) toolState.error = `tools 服务暂不可用，正在重试（${attempts}/10）`
        retryTimer = setTimeout(tryAttach, 1000)
        if (typeof retryTimer.unref === 'function') retryTimer.unref()
      }
      tryAttach()

      return () => {
        disposed = true
        if (retryTimer) clearTimeout(retryTimer)
        toolState.registered = false
        toolState.names = []
      }
    }
    const toolsEffect = typeof root.effect === 'function'
      ? root.effect(setupTools, PLUGIN_NAME + ': tools')
      : (setupTools(), () => {})

    /**
     * 总开关的重放器（2026-12-07 · 暮雨「插件设置里居然连开关都没有」）。
     *
     * 关 = 把提示词段与模型工具一起撤掉；开 = 重新装配。现场闸在它自己的 effect 里，
     * 但同一个 disposer 通道，这里一并重放。
     * 注意：**不动挂件与账本** —— 那不是"注入"，关掉开关也不该让账目丢数据。
     */
    replayInjectable = () => {
      for (const d of [promptEffect, toolsEffect]) {
        try { if (typeof d === 'function') d() } catch { /* 已注销 */ }
      }
      if (typeof root.effect === 'function') {
        root.effect(isEnabled(liveSettings) ? setupPrompt : () => () => {}, PLUGIN_NAME + ': prompt(r)')
        root.effect(isEnabled(liveSettings) ? setupTools : () => () => {}, PLUGIN_NAME + ': tools(r)')
      } else {
        setupPrompt()
        setupTools()
      }
      logWarn(`总开关已切到 ${isEnabled(liveSettings) ? 'on' : 'off'}（立即生效，不用重启）`)
      return true
    }

    // ② 只读路由
    root.inject(['webServer'], (ctx) => {
      const registerAll = () => {
        const disposers = []
        for (const r of ROUTES) {
          const d = ctx.webServer.register(r)
          if (typeof d === 'function') disposers.push(d)
        }
        return () => {
          for (const d of disposers) {
            try { d() } catch { /* 已注销 */ }
          }
        }
      }
      if (typeof ctx.effect === 'function') {
        ctx.effect(registerAll, PLUGIN_NAME + ': routes')
      } else {
        registerAll()
      }
    })

    // 2026-12-16（D-549 · 用户：“在A的基础上改DSH，直接在DSH内聊项目”）：
    // 在 DSH 自己的 `/` 命令面里给一个“聊项目”的入口。模型循环、上下文、会话存档
    // 全是宿主的，插件不再造一套。
    // · 默认：把一条用户消息交给当前会话的 agent（第一刀）；
    // · `--new`：用宿主 `agents.create` 新开一个 cwd=项目仓库的项目会话（第二刀），
    //   会话 id ↔ 项目写进 `<数据根>/.dsh-chat/sessions.jsonl`，供以后续开/回执查。
    // · `--resume`：读同一份映射，用宿主 `agents.get` / `agents.resume` 续开已有项目会话。
    const readProjectSessionMap = (dir) => {
      const file = path.join(String(dir || ''), '.dsh-chat', 'sessions.jsonl')
      const rows = []
      try {
        for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
          const s = line.trim()
          if (!s) continue
          try {
            const row = JSON.parse(s)
            if (row && typeof row === 'object') rows.push(row)
          } catch { /* 坏行跳过：续开不能因为一行垃圾丢掉全部映射 */ }
        }
      } catch { /* 还没有映射文件 = 还没新开过项目会话 */ }
      return rows
    }
    const openProjectSession = async ({ project, prompt, titlePrefix, idPrefix, kind, cwd, dataDir, agentTeams, displayTitle }) => {
      const agents = typeof root.get === 'function' ? root.get('agents') : undefined
      if (!agents || typeof agents.create !== 'function') {
        return { ok: false, error: '宿主没有 agents 服务（老宿主？）—— 新会话建不了' }
      }
      const dir = dataDir || resolveDataDir().dir
      if (agentTeams === true) {
        const cap = projectTeamCapability(root)
        if (!cap.available) {
          return { ok: false, error: cap.error + ' —— 这一单没开智能体团队协作，未建会话' }
        }
      }
      const sessionId = randomSessionId(idPrefix)
      let presets
      try { presets = typeof root.get === 'function' ? root.get('agentPresets') : undefined } catch { presets = undefined }
      let agentPreset = ''
      try {
        const r = await resolveDispatchPreset(presets)
        agentPreset = r && r.id ? String(r.id) : ''
      } catch { agentPreset = '' }
      const meta = {
        ...(cwd ? { cwd } : {}),
        ...(agentPreset ? { agentPreset } : {}),
      }
      let agentOptions
      try {
        const defaults = typeof root.get === 'function' ? root.get('agentDefaultModel') : undefined
        const sel = defaults && typeof defaults.currentSelection === 'function'
          ? defaults.currentSelection()
          : undefined
        if (sel && sel.provider && sel.model) {
          agentOptions = {
            provider: String(sel.provider),
            model: String(sel.model),
            ...(sel.reasoningEffort === undefined ? {} : { reasoningEffort: sel.reasoningEffort }),
          }
        }
      } catch { /* 拿不到就退化成宿主默认；真跑不起来时 followup 的错会如实报 */ }
      const setupPreset = presets && agentPreset && typeof presets.mount === 'function'
        ? async (agentCtx) => { await presets.mount(agentCtx, agentPreset) }
        : undefined
      let handle
      try {
        handle = await agents.create({
          sessionId,
          meta,
          ...(agentOptions === undefined ? {} : { agentOptions }),
          ...(setupPreset === undefined ? {} : { setup: setupPreset }),
        })
      } catch (e) {
        return { ok: false, error: '建会话失败：' + String((e && e.message) || e) }
      }
      const agent = handle && handle.agent
      const session = agent && agent.session
      if (!agent || typeof agent.followup !== 'function') {
        return { ok: false, sessionId: String(sessionId), error: '会话建了但拿不到 agent.followup（宿主接口变了？）' }
      }
      // 用户勾了“开启智能体团队协作”就先落 team/mode，再投第一条消息（与权限档同一原则：
      // 先设模式，再开跑）。投递前失手就明说，不假装这单带上了团队协作。
      if (typeof agentTeams === 'boolean') {
        const team = await applySessionAgentTeams(root, agent, agentTeams)
        if (!team.ok) return { ok: false, sessionId: String(sessionId), error: team.error }
      }
      const title = String(displayTitle || '') || (titlePrefix + project)
      // 规划绑定要早于首条消息：模型可能在 followup 之后马上调 fangcun_plan_state / submit。
      if (String(kind) === 'plan' && dir) {
        try {
          bindPlanningSession(dir, {
            sessionId: String(sessionId),
            project,
            title: String(title),
            cwd: String(cwd || ''),
            kind: 'plan',
          })
        } catch { /* 绑定记不上时，工具前闸会拒绝；不连累会话本身 */ }
      }
      if (String(kind) === 'shape' && dir) {
        try {
          attachShapeSession(dir, {
            sessionId: String(sessionId),
            recordId: project,
            title: String(title),
            cwd: String(cwd || ''),
          })
        } catch { /* 绑定记不上时，筹划面板找不到这一间；会话本身仍会建出来 */ }
      }
      try {
        agent.followup({
          id: idPrefix + 'msg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
          role: 'user',
          content: [{ type: 'text', text: prompt }],
          source: { kind: 'user' },
        })
      } catch (e) {
        return { ok: false, sessionId: String(sessionId), error: '投递项目聊天消息失败：' + String((e && e.message) || e) }
      }
      if (session) {
        try {
          const titleSvc = typeof root.get === 'function' ? root.get('sessionTitle') : undefined
          if (titleSvc && typeof titleSvc.rename === 'function') titleSvc.rename(session, title)
        } catch { /* 标题是锦上添花 */ }
        // 先落盘：attach 里的 readSessionHeader 对冷会话要能读到持久头
        try {
          const sessions = typeof root.get === 'function' ? root.get('sessions') : undefined
          if (sessions && typeof sessions.flush === 'function') await sessions.flush(session)
        } catch { /* 下一轮结束还会冲一次 */ }
        if (cwd) {
          try {
            const vis = await ensureSessionVisible(root, sessionId, cwd)
            if (vis.ok) trackSessionVisibility(sessionId, cwd)
            else logWarn('项目会话 ' + sessionId + ' 没挂进工作区可见列表：' + String(vis.error || ''))
          } catch { /* 没挂进工作区也比建不出会话强 */ }
        }
      }
      // 桥数据落自己目录，不碰 task-data；以后“续开某个项目的会话”从这里找。
      if (dir) {
        try {
          const chatDir = path.join(dir, '.dsh-chat')
          fs.mkdirSync(chatDir, { recursive: true })
          fs.appendFileSync(path.join(chatDir, 'sessions.jsonl'), JSON.stringify({
            at: new Date().toISOString(),
            sessionId: String(sessionId),
            project,
            title,
            cwd,
            kind,
          }) + '\n', 'utf8')
        } catch { /* 映射记不上不影响聊天 */ }
      }
      return { ok: true, sessionId: String(sessionId), title, kind }
    }
    const openProjectChatSession = async (project, firstLine, agentTeams) => {
      const dir = resolveDataDir().dir
      const cwd = dir ? absoluteDirOf(projectRepoOf(dir, project)) : ''
      return openProjectSession({
        project, prompt: buildProjectChatPrompt(project, firstLine),
        titlePrefix: '聊项目 · ', idPrefix: 'fangcun-chat-', kind: 'chat', cwd, dataDir: dir, agentTeams,
      })
    }
    const openProjectPlanSession = async (project, focus, agentTeams, mode) => {
      const round = await ensurePlanningRoundForCommand(project, focus, mode)
      if (!round.ok) return { ok: false, error: round.error }
      const dir = resolveDataDir().dir
      // 规划会写数据根下的 task-data/规划/<项目>.md：新会话的 cwd 用数据根，写盘不靠运气。
      const cwd = dir ? absoluteDirOf(dir) : ''
      return openProjectSession({
        project, prompt: buildPlanningRoundPrompt(round.state, { focus, continued: round.opened !== true, dataDir: dir }),
        titlePrefix: '规划 · ', idPrefix: 'fangcun-plan-', kind: 'plan', cwd, dataDir: dir, agentTeams,
      })
    }
    // 2026-12-19（规划重做）：方寸「让 DSH 做规划」按钮 → 规划对话会话（不是回合）。
    // DSH 读上下文、在会话里问用户；聊成的结论用 fangcun_write 落回任务卡 / 待审批决定。
    // 2026-12-19 晚（用户：东西要叠加组合、直接抄 WorkBuddy 专家团）：规划会话默认开
    // DSH 自带的 Agent Teams（专家团/子代理）；宿主没有这个服务才退回单模型，不假装带上了。
    const planTeamFor = (agentTeams) => {
      if (typeof agentTeams === 'boolean') return { want: agentTeams, expertTeam: agentTeams }
      const cap = projectTeamCapability(root)
      return cap.available ? { want: true, expertTeam: true } : { want: undefined, expertTeam: false }
    }
    const openProjectPlanChatSession = async (project, firstLine, agentTeams, preface) => {
      const dir = resolveDataDir().dir
      const cwd = dir ? absoluteDirOf(projectRepoOf(dir, project)) : ''
      const team = planTeamFor(agentTeams)
      return openProjectSession({
        project, prompt: buildProjectPlanChatPrompt(project, firstLine, { dataDir: dir, expertTeam: team.expertTeam, preface }),
        titlePrefix: '规划 · ', idPrefix: 'fangcun-plan-', kind: 'plan', cwd, dataDir: dir, agentTeams: team.want,
      })
    }
    // 2026-12-22：筹划会话 —— 从一句话起家，不读项目上下文 / 卡 / 问卷；
    // 记录就是 task-data/筹划/<id>.json；cwd 用数据根，工具只写这一份记录（由筹划工具改）。
    const openShapeSession = async (recordId) => {
      const dir = resolveDataDir().dir
      if (!dir) return { ok: false, error: '读不到方寸数据根 —— 开不了筹划会话' }
      const rr = readShapeRecord(dir, recordId)
      if (!rr.ok) return { ok: false, error: rr.error || '读不到这间筹划' }
      if (!rr.exists || !rr.record) return { ok: false, error: '没有这间筹划（记录可能被删了）' }
      const rec = rr.record
      return openProjectSession({
        project: recordId,
        prompt: buildShapePrompt(rec, { dataDir: dir }),
        titlePrefix: '筹划 · ',
        idPrefix: 'fangcun-shape-',
        kind: 'shape',
        cwd: dir,
        dataDir: dir,
        displayTitle: '筹划 · ' + (rec.title || recordId),
      })
    }
    const resumeProjectPlanChatSession = async (project, firstLine, agentTeams, preface) => {
      const dir = resolveDataDir().dir
      if (!dir) return { ok: false, error: '读不到方寸数据根 —— 没法找项目会话映射' }
      const team = planTeamFor(agentTeams)
      return resumeProjectSession({
        project, prompt: buildProjectPlanChatPrompt(project, firstLine, { dataDir: dir, expertTeam: team.expertTeam, preface }),
        kind: 'plan', strictKind: true, dataDir: dir, agentTeams: team.want,
      })
    }
    const resumeProjectSession = async ({ project, prompt, kind, strictKind = false, dataDir, agentTeams }) => {
      const dir = dataDir || resolveDataDir().dir
      if (!dir) return { ok: false, error: '读不到方寸数据根 —— 没法找项目会话映射' }
      const rows = readProjectSessionMap(dir)
      const candidates = strictKind ? rows.filter((r) => String(r.kind || '') === kind) : rows
      const row = pickProjectSession(candidates, project, kind)
      if (!row) {
        const via = kind === 'plan' ? '/fangcun-plan --new ' : '/fangcun-chat --new '
        return {
          ok: false,
          error: `还没有「${project}」的${kind === 'plan' ? '规划' : '项目聊天'}会话记录 —— 先 ${via}${project} 新开一个`,
        }
      }
      const agents = typeof root.get === 'function' ? root.get('agents') : undefined
      if (!agents) return { ok: false, error: '宿主没有 agents 服务（老宿主？）—— 续不了项目会话' }
      let agent
      try {
        if (typeof agents.get === 'function') agent = await agents.get(row.sessionId)
      } catch { agent = undefined }
      if (!agent) {
        if (typeof agents.resume !== 'function') {
          return { ok: false, error: '宿主 agents 服务不支持 resume —— 续不了旧的项目会话' }
        }
        try {
          const handle = await agents.resume({ resumeSessionId: row.sessionId })
          agent = handle && handle.agent
        } catch (e) {
          return { ok: false, error: '续开项目会话失败：' + String((e && e.message) || e) }
        }
      }
      if (!agent || typeof agent.followup !== 'function') {
        return { ok: false, error: '续开了项目会话但拿不到 agent.followup（宿主接口变了？）' }
      }
      // 续开的会话也按复选框落 team/mode（只在真的变了时写，免得每次续开都加一条 team/mode）。
      if (typeof agentTeams === 'boolean') {
        const team = await applySessionAgentTeams(root, agent, agentTeams)
        if (!team.ok) return { ok: false, error: team.error }
      }
      if (kind === 'plan') {
        try {
          bindPlanningSession(dir, {
            sessionId: String(row.sessionId),
            project,
            title: String(row.title || ''),
            cwd: String(row.cwd || ''),
            kind: 'plan',
          })
        } catch { /* 绑定记不上不影响续开；工具前闸会如实拒绝 */ }
      }
      try {
        agent.followup({
          id: (kind === 'plan' ? 'fangcun-plan-msg-' : 'fangcun-chat-msg-') + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
          role: 'user',
          content: [{ type: 'text', text: prompt }],
          source: { kind: 'user' },
        })
      } catch (e) {
        return { ok: false, error: '把请求交给续开的会话失败：' + String((e && e.message) || e) }
      }
      // 续开的会话也交给看门狗：DSH 运行中掉出工作区列表时自愈（见 ensureSessionVisible）
      try { if (row.cwd) trackSessionVisibility(row.sessionId, row.cwd) } catch { /* ignore */ }
      return {
        ok: true,
        sessionId: String(row.sessionId),
        title: String(row.title || ''),
        cwd: String(row.cwd || ''),
        resumed: true,
      }
    }
    const resumeProjectChatSession = async (project, firstLine, agentTeams) => {
      const dir = resolveDataDir().dir
      return resumeProjectSession({
        project, prompt: buildProjectChatPrompt(project, firstLine),
        // 只续开 kind=chat 的映射：只有规划会话时，/fangcun-chat --resume 不能把规划会话劫来聊项目。
        kind: 'chat', strictKind: true, dataDir: dir, agentTeams,
      })
    }
    const resumeProjectPlanSession = async (project, focus, agentTeams, mode) => {
      const dir = resolveDataDir().dir
      if (!dir) return { ok: false, error: '读不到方寸数据根 —— 没法找项目会话映射' }
      const row = pickProjectSession(
        readProjectSessionMap(dir).filter((r) => String(r.kind || '') === 'plan'),
        project,
        'plan',
      )
      if (!row) {
        return {
          ok: false,
          error: '还没有“' + project + '”的规划会话记录 —— 先 /fangcun-plan --new ' + project + ' 新开一个',
        }
      }
      const round = await ensurePlanningRoundForCommand(project, focus, mode)
      if (!round.ok) return { ok: false, error: round.error }
      return resumeProjectSession({
        project, prompt: buildPlanningRoundPrompt(round.state, { focus, continued: round.opened !== true, dataDir: dir }),
        kind: 'plan', strictKind: true, dataDir: dir, agentTeams,
      })
    }
    // 2026-12-16 晚（用户：「做个按钮很难吗？」）：客户端按钮的后端只用同一套会话语义。
    projectChatImpl = {
      async list() {
        if (!isEnabled(liveSettings)) {
          return { ok: false, error: '插件总开关关着 —— 先在方寸设置页把插件打开' }
        }
        const dir = resolveDataDir().dir
        if (!dir) return { ok: false, error: '读不到方寸数据根（先在设置页填好或打开方寸）' }
        const rows = readProjectSessionMap(dir)
        const projects = projectReposOf(dir).map((p) => {
          const mine = rows.filter((r) => r && String(r.project || '') === p.id)
          return {
            id: p.id,
            name: p.id,
            repo: String(p.repo || ''),
            chat: mine.some((r) => r.sessionId && String(r.kind || '') === 'chat'),
            plan: mine.some((r) => r.sessionId && String(r.kind || '') === 'plan'),
          }
        })
        return { ok: true, projects, agentTeams: projectTeamCapability(root) }
      },
      async open(input) {
        if (!isEnabled(liveSettings)) {
          return { ok: false, error: '插件总开关关着 —— 先在方寸设置页把插件打开' }
        }
        const project = String((input && input.project) || '').trim()
        const mode = input && input.mode === 'plan' ? 'plan' : 'chat'
        const resume = !!(input && input.resume)
        const wantTeam = typeof (input && input.agentTeams) === 'boolean' ? input.agentTeams : undefined
        if (wantTeam === true) {
          const cap = projectTeamCapability(root)
          if (!cap.available) {
            return { ok: false, error: cap.error + ' —— 这一单没开智能体团队协作，未打开会话' }
          }
        }
        const dir = resolveDataDir().dir
        if (!dir) return { ok: false, error: '读不到方寸数据根 —— 没法打开项目会话' }
        const known = projectReposOf(dir).map((p) => p.id)
        if (!project || !known.includes(project)) {
          return { ok: false, error: '没登记过项目「' + project + '」—— 先在方寸登记项目' }
        }
        const r = resume
          ? (mode === 'plan' ? await resumeProjectPlanSession(project, '', wantTeam) : await resumeProjectChatSession(project, '', wantTeam))
          : (mode === 'plan' ? await openProjectPlanSession(project, '', wantTeam) : await openProjectChatSession(project, '', wantTeam))
        if (!r || !r.ok) return { ok: false, error: String((r && r.error) || '打开项目会话失败') }
        return {
          ok: true,
          sessionId: String(r.sessionId || ''),
          title: String(r.title || ''),
          mode,
          resumed: resume,
          agentTeams: projectTeamCapability(root),
        }
      },
    }

    /**
     * 筹划面板点了之后：把这条用户动作投回同一个 DSH 会话（2026-12-22）。
     * 不新建会话；冷会话用宿主 agents.resume 续上。
     */
    const deliverShapeFollowup = async (sessionId, text) => {
      const agents = typeof root.get === 'function' ? root.get('agents') : undefined
      if (!agents) return { ok: false, error: '宿主没有 agents 服务 —— 续不了筹划会话' }
      let agent
      try { if (typeof agents.get === 'function') agent = await agents.get(sessionId) } catch { agent = undefined }
      if (!agent) {
        if (typeof agents.resume !== 'function') return { ok: false, error: '宿主 agents 服务不支持 resume —— 续不了筹划会话' }
        try {
          const handle = await agents.resume({ resumeSessionId: sessionId })
          agent = handle && handle.agent
        } catch (e) {
          return { ok: false, error: '续开筹划会话失败：' + String((e && e.message) || e) }
        }
      }
      if (!agent || typeof agent.followup !== 'function') {
        return { ok: false, error: '续开筹划会话但拿不到 agent.followup（宿主接口变了？）' }
      }
      try {
        agent.followup({
          id: 'fangcun-shape-msg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        })
      } catch (e) {
        return { ok: false, error: '把用户点击交给筹划会话失败：' + String((e && e.message) || e) }
      }
      return { ok: true }
    }

    shapeImpl = {
      async state(sessionId) {
        if (!isEnabled(liveSettings)) return { ok: false, error: '插件总开关关着 —— 先在方寸设置页把插件打开' }
        const dir = resolveDataDir().dir
        if (!dir) return { ok: false, error: '读不到方寸数据根' }
        return shapeStateBySession(dir, sessionId)
      },
      async act(sessionId, body) {
        if (!isEnabled(liveSettings)) return { ok: false, error: '插件总开关关着 —— 先在方寸设置页把插件打开' }
        const dir = resolveDataDir().dir
        if (!dir) return { ok: false, error: '读不到方寸数据根' }
        let r
        try {
          r = applyShapeAnswer(dir, sessionId, body || {})
        } catch (e) {
          r = { ok: false, error: String((e && e.message) || e) }
        }
        if (!r || !r.ok) {
          return { ok: false, error: String((r && r.error) || '筹划面板操作失败'), state: r && r.state }
        }
        if (r.wake && r.message) {
          const sent = await deliverShapeFollowup(sessionId, r.message)
          if (!sent || !sent.ok) {
            // 记录已经改了；这次只是没把会话叫醒 —— 不让界面假装没事，但也不让用户重选一次。
            return { ok: true, state: r.state, woke: false, warning: String((sent && sent.error) || '未能唤醒筹划会话') }
          }
          return { ok: true, state: r.state, woke: true }
        }
        return { ok: true, state: r.state, woke: false }
      },
    }
    if (typeof root.inject === 'function') {
      root.inject(['commands'], (ctx) => {
        const commands = ctx && ctx.commands
        if (!commands || typeof commands.register !== 'function') {
          logWarn('commands 服务没有 register —— /fangcun-chat、/fangcun-plan、/fangcun-save 没有注册')
          return
        }
        const register = () => {
          const offChat = commands.register({
            name: 'fangcun-chat',
            description: '和方寸的一个项目聊起来：先读项目上下文，只聊不自动写卡；--new 新开项目会话，--resume 续开已有项目会话',
            input: { hint: '<项目 id> [想聊的第一句]（加 --new 新开 / --resume 续开项目会话）' },
            handler: async ({ agent, rawInput } = {}) => {
              if (!isEnabled(liveSettings)) {
                return { kind: 'error', text: '方寸插件的总开关是关的：在 DSH 设置 → 方寸里打开再来。' }
              }
              const parsed = parseProjectChatInput(rawInput)
              if (!parsed.project) {
                let known = []
                try { known = projectReposOf(resolveDataDir().dir).map((p) => p.id) } catch { known = [] }
                return {
                  kind: 'error',
                  text: '用法：/fangcun-chat [--new|--resume] <项目 id> [想聊的第一句]' +
                    (known.length ? '。已登记项目：' + known.join(' / ') : ''),
                }
              }
              if (parsed.newSession && parsed.resume) {
                return { kind: 'error', text: '--new（新开）与 --resume（续开）不能同时用；选一个。' }
              }
              if (parsed.resume) {
                const r = await resumeProjectChatSession(parsed.project, parsed.firstLine)
                if (!r || !r.ok) return { kind: 'error', text: String((r && r.error) || '续开项目会话失败') }
                return {
                  kind: 'success',
                  text: '已续开项目会话「' + (r.title || r.sessionId) + '」，并把聊天请求交给它。',
                }
              }
              if (parsed.newSession) {
                const r = await openProjectChatSession(parsed.project, parsed.firstLine)
                if (!r || !r.ok) return { kind: 'error', text: String((r && r.error) || '新开项目会话失败') }
                return {
                  kind: 'success',
                  text: '已新开项目会话「' + r.title + '」，并让它先读这个项目的上下文；去会话列表打开它。',
                }
              }
              if (!agent || typeof agent.followup !== 'function') {
                return { kind: 'error', text: '这个会话拿不到 agent.followup，没法开始聊（宿主接口变了？）' }
              }
              try {
                agent.followup({
                  id: 'fangcun-chat-msg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
                  role: 'user',
                  content: [{ type: 'text', text: buildProjectChatPrompt(parsed.project, parsed.firstLine) }],
                  source: { kind: 'user' },
                })
              } catch (e) {
                return { kind: 'error', text: '把聊天请求交给当前会话失败：' + String((e && e.message) || e) }
              }
              return {
                kind: 'success',
                text: parsed.firstLine
                  ? '已把「' + parsed.project + '」的聊天请求交给当前会话'
                  : '已把「' + parsed.project + '」的聊天请求交给当前会话；接着说你第一句',
              }
            },
          })
          const offPlan = commands.register({
            name: 'fangcun-plan',
            description: '在 DSH 会话里跑方寸规划回合（方寸控制面开回合、限提交；--new 新开规划会话，--resume 续开已有规划会话）',
            input: { hint: '<项目 id> [这次想先规划什么]（方寸有现状包才能开回合；加 --new 新开 / --resume 续开）' },
            handler: async ({ agent, rawInput } = {}) => {
              if (!isEnabled(liveSettings)) {
                return { kind: 'error', text: '方寸插件的总开关是关的：在 DSH 设置 → 方寸里打开再来。' }
              }
              const parsed = parseProjectPlanInput(rawInput)
              if (!parsed.project) {
                let known = []
                try { known = projectReposOf(resolveDataDir().dir).map((p) => p.id) } catch { known = [] }
                return {
                  kind: 'error',
                  text: '用法：/fangcun-plan [--new|--resume] <项目 id> [这次想先规划什么]' +
                    (known.length ? '。已登记项目：' + known.join(' / ') : ''),
                }
              }
              if (parsed.newSession && parsed.resume) {
                return { kind: 'error', text: '--new（新开）与 --resume（续开）不能同时用；选一个。' }
              }
              if (parsed.resume) {
                const r = await resumeProjectPlanSession(parsed.project, parsed.focus)
                if (!r || !r.ok) return { kind: 'error', text: String((r && r.error) || '续开规划会话失败') }
                return {
                  kind: 'success',
                  text: '已续开规划会话“' + (r.title || r.sessionId) + '”，方寸当前回合已交给它继续。',
                }
              }
              if (parsed.newSession) {
                const r = await openProjectPlanSession(parsed.project, parsed.focus)
                if (!r || !r.ok) return { kind: 'error', text: String((r && r.error) || '新开规划会话失败') }
                return {
                  kind: 'success',
                  text: '已新开规划会话“' + r.title + '”，方寸已经开了规划回合；去会话列表打开它。',
                }
              }
              if (!agent || typeof agent.followup !== 'function') {
                return { kind: 'error', text: '这个会话拿不到 agent.followup，没法开始规划（宿主接口变了？）' }
              }
              const round = await ensurePlanningRoundForCommand(parsed.project, parsed.focus)
              if (!round.ok) return { kind: 'error', text: round.error }
              // 2026-12-18（第二刀 A-2）：当前会话也写规划绑定，规划工具先认得项目。
              // 回合开不开仍由方寸控制面算；这一步只记“这个 DSH 会话正在做哪个项目”。
              try {
                const sid = sessionIdOfAgent(agent)
                const dir = resolveDataDir().dir
                if (sid && dir) {
                  bindPlanningSession(dir, {
                    sessionId: sid,
                    project: parsed.project,
                    title: '规划 · ' + parsed.project,
                    cwd: String(agent?.session?.header?.cwd || agent?.session?.cwd || ''),
                    kind: 'plan',
                  })
                }
              } catch { /* 绑定写不进时，工具前闸仍会拒绝提交；不让命令失败 */ }
              try {
                agent.followup({
                  id: 'fangcun-plan-msg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
                  role: 'user',
                  content: [{ type: 'text', text: buildPlanningRoundPrompt(round.state, { focus: parsed.focus, continued: round.opened !== true, dataDir: resolveDataDir().dir || '' }) }],
                  source: { kind: 'user' },
                })
              } catch (e) {
                return { kind: 'error', text: '把规划请求交给当前会话失败：' + String((e && e.message) || e) }
              }
              return {
                kind: 'success',
                text: '已把“' + parsed.project + '”的规划回合交给当前会话（方寸开回合，模型只能通过 fangcun_plan_submit 提交）。',
              }
            },
          })
          const offSave = commands.register({
            name: 'fangcun-save',
            description: '把这次聊项目的结论经 fangcun_write 写回方寸卡 / 待审批决定（用户点名触发，不自动写）',
            input: { hint: '<项目 id> <结论原文>' },
            handler: async ({ agent, rawInput } = {}) => {
              if (!isEnabled(liveSettings)) {
                return { kind: 'error', text: '方寸插件的总开关是关的：在 DSH 设置 → 方寸里打开再来。' }
              }
              const parsed = parseProjectChatInput(rawInput)
              if (!parsed.project || !parsed.firstLine) {
                let known = []
                try { known = projectReposOf(resolveDataDir().dir).map((p) => p.id) } catch { known = [] }
                return {
                  kind: 'error',
                  text: '用法：/fangcun-save <项目 id> <结论原文>' +
                    (known.length ? '。已登记项目：' + known.join(' / ') : ''),
                }
              }
              if (!agent || typeof agent.followup !== 'function') {
                return { kind: 'error', text: '这个会话拿不到 agent.followup，没法触发回写（宿主接口变了？）' }
              }
              try {
                agent.followup({
                  id: 'fangcun-save-msg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
                  role: 'user',
                  content: [{ type: 'text', text: buildProjectSavePrompt(parsed.project, parsed.firstLine) }],
                  source: { kind: 'user' },
                })
              } catch (e) {
                return { kind: 'error', text: '把结论交给当前会话失败：' + String((e && e.message) || e) }
              }
              return {
                kind: 'success',
                text: '已把「' + parsed.project + '」的聊项目结论交给当前会话，经 fangcun_write 写回卡 / 待审批决定（不会自动批准）。',
              }
            },
          })
          const offPlanAnswer = commands.register({
            name: 'fangcun-plan-answer',
            description: '用户在 DSH 规划会话里回答方寸选出的“想要”（用户动作；不替用户编答案）',
            input: { hint: '<项目 id> <你的原话>' },
            handler: async ({ agent, rawInput } = {}) => {
              if (!isEnabled(liveSettings)) {
                return { kind: 'error', text: '方寸插件的总开关是关的：在 DSH 设置 → 方寸里打开再来。' }
              }
              const parsed = parseProjectChatInput(rawInput)
              if (!parsed.project || !parsed.firstLine) {
                return { kind: 'error', text: '用法：/fangcun-plan-answer <项目 id> <你的原话>' }
              }
              const callTool = makePipeCallTool({ pipePath: resolvePipePath(), version: PLUGIN_VERSION })
              let state
              try {
                state = await fetchPlanningState(callTool, parsed.project)
              } catch (e) {
                return { kind: 'error', text: '读不到方寸规划状态：' + String((e && e.message) || e) }
              }
              if (!state || state.ok !== true) {
                return { kind: 'error', text: '读不到方寸规划状态：' + String((state && state.error) || '未知错误') }
              }
              const question = state.selectedQuestion
              if (state.nextAction !== 'ask_user' || !question || !question.rowId) {
                return { kind: 'error', text: '现在没有待回答的用户问题（当前下一步：' + String(state.nextAction || '?') + '）。' }
              }
              let result
              try {
                result = await callPlanningUserAction(callTool, 'answer', parsed.project, {
                  row_id: question.rowId,
                  answer: parsed.firstLine,
                })
              } catch (e) {
                return { kind: 'error', text: '把回答交给方寸失败：' + String((e && e.message) || e) }
              }
              if (!result || result.ok !== true) {
                return { kind: 'error', text: planningUserActionText(result, 'answer') }
              }
              const next = String(result.nextAction || '')
              let extra = ''
              if (next === 'plan_round' || next === 'gate_round' || next === 'delivery') {
                const opened = await openNextRoundIntoAgentAfterUserAction(parsed.project, agent, '')
                extra = opened.opened
                  ? '\n下一回合已开，回合包投给当前会话。'
                  : '\n下一回合没开：' + String(opened.error || opened.nextAction || '未知原因')
              }
              return { kind: 'success', text: planningUserActionText(result, 'answer') + extra }
            },
          })
          const offPlanConfirm = commands.register({
            name: 'fangcun-plan-confirm',
            description: '用户确认规划会话（唯一写 commit 的用户动作；模型不能代点）',
            input: { hint: '<项目 id>' },
            handler: async ({ rawInput } = {}) => {
              if (!isEnabled(liveSettings)) {
                return { kind: 'error', text: '方寸插件的总开关是关的：在 DSH 设置 → 方寸里打开再来。' }
              }
              const parsed = parseProjectChatInput(rawInput)
              if (!parsed.project) {
                return { kind: 'error', text: '用法：/fangcun-plan-confirm <项目 id>' }
              }
              const callTool = makePipeCallTool({ pipePath: resolvePipePath(), version: PLUGIN_VERSION })
              let result
              try {
                result = await callPlanningUserAction(callTool, 'confirm', parsed.project)
              } catch (e) {
                return { kind: 'error', text: '把确认交给方寸失败：' + String((e && e.message) || e) }
              }
              if (!result || result.ok !== true) {
                return { kind: 'error', text: planningUserActionText(result, 'confirm') }
              }
              let text = planningUserActionText(result, 'confirm')
              if (String(result.nextAction || '') === 'export') {
                try {
                  const exp = await callPlanningExport(callTool, parsed.project)
                  text += '\n' + planningExportText(exp)
                } catch (e) {
                  text += '\n导出失败：' + String((e && e.message) || e)
                }
              }
              return { kind: 'success', text }
            },
          })
          const offPlanResume = commands.register({
            name: 'fangcun-plan-resume',
            description: '用户恢复被阻断的规划会话（用户动作；不开新回合就只回状态）',
            input: { hint: '<项目 id>' },
            handler: async ({ agent, rawInput } = {}) => {
              if (!isEnabled(liveSettings)) {
                return { kind: 'error', text: '方寸插件的总开关是关的：在 DSH 设置 → 方寸里打开再来。' }
              }
              const parsed = parseProjectChatInput(rawInput)
              if (!parsed.project) {
                return { kind: 'error', text: '用法：/fangcun-plan-resume <项目 id>' }
              }
              const callTool = makePipeCallTool({ pipePath: resolvePipePath(), version: PLUGIN_VERSION })
              let result
              try {
                result = await callPlanningUserAction(callTool, 'resume', parsed.project)
              } catch (e) {
                return { kind: 'error', text: '把恢复交给方寸失败：' + String((e && e.message) || e) }
              }
              if (!result || result.ok !== true) {
                return { kind: 'error', text: planningUserActionText(result, 'resume') }
              }
              const next = String(result.nextAction || '')
              let extra = ''
              if (next === 'plan_round' || next === 'gate_round' || next === 'delivery') {
                const opened = await openNextRoundIntoAgentAfterUserAction(parsed.project, agent, '')
                extra = opened.opened
                  ? '\n下一回合已开，回合包投给当前会话。'
                  : '\n下一回合没开：' + String(opened.error || opened.nextAction || '未知原因')
              }
              return { kind: 'success', text: planningUserActionText(result, 'resume') + extra }
            },
          })
          const offPlanEdit = commands.register({
            name: 'fangcun-plan-edit',
            description: '用户直接改规划账本一行的文本（用户动作；不要求新证据）',
            input: { hint: '<项目 id> <行 id> <新文本>' },
            handler: async ({ rawInput } = {}) => {
              if (!isEnabled(liveSettings)) {
                return { kind: 'error', text: '方寸插件的总开关是关的：在 DSH 设置 → 方寸里打开再来。' }
              }
              const parsed = parseProjectRowEditInput(rawInput)
              if (!parsed.project || !parsed.rowId || !parsed.text) {
                return { kind: 'error', text: '用法：/fangcun-plan-edit <项目 id> <行 id> <新文本>' }
              }
              const callTool = makePipeCallTool({ pipePath: resolvePipePath(), version: PLUGIN_VERSION })
              let result
              try {
                result = await callPlanningUserAction(callTool, 'edit', parsed.project, {
                  op: { id: parsed.rowId, text: parsed.text },
                })
              } catch (e) {
                return { kind: 'error', text: '把改行交给方寸失败：' + String((e && e.message) || e) }
              }
              if (!result || result.ok !== true) {
                return { kind: 'error', text: planningUserActionText(result, 'edit') }
              }
              return { kind: 'success', text: planningUserActionText(result, 'edit') }
            },
          })
          const offPlanExport = commands.register({
            name: 'fangcun-plan-export',
            description: '把已确认的规划会话导出为施工任务卡（用户动作；幂等，不重复建卡）',
            input: { hint: '<项目 id>' },
            handler: async ({ rawInput } = {}) => {
              if (!isEnabled(liveSettings)) {
                return { kind: 'error', text: '方寸插件的总开关是关的：在 DSH 设置 → 方寸里打开再来。' }
              }
              const parsed = parseProjectChatInput(rawInput)
              if (!parsed.project) {
                return { kind: 'error', text: '用法：/fangcun-plan-export <项目 id>' }
              }
              const callTool = makePipeCallTool({ pipePath: resolvePipePath(), version: PLUGIN_VERSION })
              let result
              try {
                result = await callPlanningExport(callTool, parsed.project)
              } catch (e) {
                return { kind: 'error', text: '把导出交给方寸失败：' + String((e && e.message) || e) }
              }
              if (!result || result.ok !== true) {
                return { kind: 'error', text: planningExportText(result) }
              }
              return { kind: 'success', text: planningExportText(result) }
            },
          })
          return () => {
            if (typeof offChat === 'function') offChat()
            if (typeof offPlan === 'function') offPlan()
            if (typeof offSave === 'function') offSave()
            if (typeof offPlanAnswer === 'function') offPlanAnswer()
            if (typeof offPlanConfirm === 'function') offPlanConfirm()
            if (typeof offPlanResume === 'function') offPlanResume()
            if (typeof offPlanEdit === 'function') offPlanEdit()
            if (typeof offPlanExport === 'function') offPlanExport()
          }
        }
        if (typeof ctx.effect === 'function') {
          ctx.effect(register, PLUGIN_NAME + ': chat-plan-commands')
        } else {
          register()
        }
      })
    }

    // ⑤ 宿主兼容性体检（用户 2026-11-17："只提醒而不是退出服务，能不能用随缘"）。
    //
    // 为什么放在**最后**：前面的注册都跑完了，`root` 上该有的服务此时才定型；
    // 在这之前判会把"还没轮到注册"误报成"宿主没这个服务"。
    //
    // 为什么宽限重试：宿主装配有先后，`webServer` / `tools` 可能比插件晚到几十毫秒。
    // 一次就下结论会造出假警报 —— 假警报比不报更糟（会让人以为 DSH 升级坏了）。
    const runCompatCheck = () => {
      let rounds = 0
      let timer = null
      const tick = () => {
        const result = checkHost(root)
        hostCompat = result
        // 全都正常就定稿；有缺口再等一轮，避免把"还没注册完"当成"没有"。
        // ⚠ 后挂服务（configEditor / clientModules / agents）实测比插件晚几秒才进上下文：
        //   只差这几项时把窗口拉到 ~15 秒，别把"还没挂上"报成"宿主没有" —— 假警报比不报更糟。
        const bad = Object.entries(result.capabilities).filter(([, v]) => v !== 'ok').map(([k]) => k)
        const hardBad = bad.some((k) => !LATE_CAPABILITIES.has(k))
        rounds += 1
        if (bad.length === 0) return
        if (hardBad && rounds >= 3) return
        if (rounds >= (hardBad ? 3 : 10)) return
        timer = setTimeout(tick, 1500)
        if (typeof timer.unref === 'function') timer.unref()
      }
      tick()
      return () => { if (timer) clearTimeout(timer) }
    }
    if (typeof root.effect === 'function') root.effect(runCompatCheck, PLUGIN_NAME + ': compat')
    else runCompatCheck()

    // ⑥ 派单消费（那根管子 · 2026-11-17）。
    //
    // 方向：**方寸 → DSH**。方寸在界面上点「派给 DSH」→ 落一份派单文件 →
    // 插件在这里看见 → 在 DSH 里开一个新会话，第一条消息就是那个项目的上下文包。
    //
    // 为什么由插件做而不是方寸做：方寸连"DSH 装没装"都只是只读探测，
    // 让它去 spawn 一个 GUI 应用会踩一串环境坑（PATH / 单实例锁 / 谁来收结果）。
    // 插件本来就在 DSH 进程里跑着，天然知道 profile、也知道干完怎么回写方寸。
    //
    // ⚠ **不开新的 agent 循环**（REV-014 定案：借 DSH，不自研）——
    //   这里只调宿主的 `agents.create`，循环归宿主。
    const runDispatch = () => {
      const dir = collectHealth().fangcun.dataDir
      if (!dir) return () => {}       // 没找到数据根 = 没法知道派单在哪，安静退场
      let active = 0
      const inFlight = new Set()
      let timer = null

      const openSession = async (payload) => {
        // `agents` 是可选的（老宿主没有）——拿不到就**明说派不出去**，不假装
        const agents = typeof root.get === 'function' ? root.get('agents') : undefined
        if (!agents || typeof agents.create !== 'function') {
          return { ok: false, error: '宿主没有 agents 服务（老宿主？）—— 派单建不了会话' }
        }
        const sessionId = randomSessionId()
        // 派单用途（work / plan）要能被看出来：否则用户在侧边栏看到两个同名会话，
        // 不知道哪个是"干活"哪个是"做规划"。
        const kind = payload && payload.kind === 'plan' ? 'plan' : 'work'
        // 2026-12-19（用户：永不敲命令，只点按钮）：方寸控制台的“开始规划”也写派单，
        // 但正文带 `fc-plan mode: control`——不走旧规划任务书，按方寸当前 PlanningSession 开/续回合。
        if (kind === 'plan') {
          const marker = parsePlanMarker(payload && payload.body ? payload.body : '')
          if (marker.present && marker.mode === 'chat') {
            // 2026-12-19（规划重做）：方寸「让 DSH 做规划」按钮 —— 开/续规划对话会话，
            // 不开回合、不碰 PlanningSession。项目映射里有规划会话就续开，没有就新开。
            const project = String((payload && payload.project) || '').trim()
            if (!project) return { ok: false, error: '规划对话信号缺项目 id' }
            let r = null
            // 2026-12-19 晚：派单正文里方寸已经塞好的东西（上下文包 / 项目模板配置 / 硬证据包）原样带进规划会话，别再丢掉。
            const preface = marker.body
            try { r = await resumeProjectPlanChatSession(project, marker.focus || '', undefined, preface) } catch { r = null }
            if (!r || !r.ok) {
              try { r = await openProjectPlanChatSession(project, marker.focus || '', undefined, preface) } catch (e) {
                r = { ok: false, error: String((e && e.message) || e) }
              }
            }
            if (!r || !r.ok) return { ok: false, error: String((r && r.error) || '打开规划会话失败') }
            return { ok: true, sessionId: String(r.sessionId || ''), title: String(r.title || ''), kind: 'plan' }
          }
          if (marker.present && marker.mode === 'control') {
            const project = String((payload && payload.project) || '').trim()
            if (!project) return { ok: false, error: '规划控制信号缺项目 id' }
            let r = null
            if (marker.resume) {
              try { r = await resumeProjectPlanSession(project, marker.focus || '', undefined, marker.planMode) } catch { r = null }
            }
            if (!r || !r.ok) {
              try { r = await openProjectPlanSession(project, marker.focus || '', undefined, marker.planMode) } catch (e) {
                r = { ok: false, error: String((e && e.message) || e) }
              }
            }
            if (!r || !r.ok) return { ok: false, error: String((r && r.error) || '打开规划会话失败') }
            return { ok: true, sessionId: String(r.sessionId || ''), title: String(r.title || ''), kind: 'plan' }
          }
          if (marker.present && marker.mode === 'shape') {
            // 2026-12-22：方寸「筹划」按钮 —— 不读项目上下文 / 卡 / 问卷；
            // 按 task-data/筹划/<id>.json 开筹划会话，标题「筹划 · <标题>」。
            const recordId = String((payload && payload.project) || '').trim()
            if (!recordId) return { ok: false, error: '筹划信号缺记录 id' }
            let r = null
            try { r = await openShapeSession(recordId) } catch (e) {
              r = { ok: false, error: String((e && e.message) || e) }
            }
            if (!r || !r.ok) return { ok: false, error: String((r && r.error) || '打开筹划会话失败') }
            return { ok: true, sessionId: String(r.sessionId || ''), title: String(r.title || ''), kind: 'shape' }
          }
        }
        let title = `方寸派单 · ${kind === 'plan' ? '规划' : '开工'} · ${(payload && payload.project) || ''}`
        // 仓库目录：**落错地方等于派进真空**（2026-11-17 真机会话落在 `_no-cwd`）。
        // 先认派单文件里的 cwd（方寸知道），再回退到 registry.yaml 里的 repo。
        // 两个都没有就**不传** —— 让宿主用默认目录，而不是瞎猜一个。
        const cwd = absoluteDirOf(payload && payload.cwd)
          || absoluteDirOf(projectRepoOf(dir, payload && payload.project))
        // 技能档（2026-11-21 · 卡 `ee53ff26`）：
        // 真机取证：手开会话的 `session.v4` 头有 `"agentPreset":"standard"`，
        // 派单会话没有这一行 → 落到最小档，只有插件工具，**没有文件/终端**，
        // 于是"派出去能读板子、改不了一行代码"。
        // DSH 的 `agents.create` 支持 `meta.agentPreset`（官方 session-controller 同写法），
        // 这里取宿主**当前默认档**，与手开会话对齐；取不到就不传（不因查档失败丢掉整单）。
        let agentPreset = ''
        let presets
        // 这一单的权限档状态每单重算：上一单的 false/note 不许留到下一单冒充。
        dispatchState.permissionResolved = null
        dispatchState.permissionNote = ''
        try {
          presets = typeof root.get === 'function' ? root.get('agentPresets') : undefined
          // 2026-11-24（暮雨第 3 条）：「方寸插件能不能增加一个设置选项，
          // 可以让用户更改派单任务的默认权限（当前默认为工作区内修改）？」
          //
          // 能。**权限档就是这个 `agentPreset`** —— 它不是"记账字段"，
          // 而是真正决定挂哪些工具（含文件/终端写权限）的那个档。
          // 所以"改默认权限"= 改这一档，而不用碰 DSH 的 Agent 预设本体
          // （暮雨原话：「DSH的Agent预设太复杂，别去碰它」）。
          //
          // 优先级：**设置页显式指定 > 宿主当前默认档 > 不传（宿主兜底）**。
          // 显式指定为空 = 跟宿主默认走（不是"最小档"，那样会静默降权）。
          const wanted = String((liveSettings && liveSettings.dispatchPreset) || '').trim()
          if (wanted) {
            // 设置页显式指定，优先。
            agentPreset = wanted
            dispatchState.presetResolved = true
            dispatchState.presetNote = 'agentPreset=' + agentPreset + '（设置页显式指定）'
          } else if (presets) {
            // ⚠ 2026-11-24 修两个真 bug —— 详见 `resolveDispatchPreset()` 的注释。
            const r = await resolveDispatchPreset(presets)
            agentPreset = r.id
            dispatchState.presetResolved = r.resolved
            dispatchState.presetNote = r.note
          }
        } catch (e) { /* 查不到默认档：退回宿主默认行为，但这单仍要能派出去 */
          dispatchState.presetResolved = false
          dispatchState.presetNote = '解析默认档抛错：' + String((e && e.message) || e)
        }
        const meta = {
          ...(cwd ? { cwd } : {}),
          ...(agentPreset ? { agentPreset } : {}),
        }
        // 模型路由：**不传就等于建了一个不会思考的会话**。
        // 宿主的 `agent.model.current()` 在没有 provider/model 时会抛
        // "has no provider/model: set AgentOptions.provider and AgentOptions.model"
        // —— 那正是"会话开出来了，但你说话它不回"的样子。
        // 口径与宿主自己的新会话完全一致：取 `agentDefaultModel` 的当前选择。
        const defaults = typeof root.get === 'function' ? root.get('agentDefaultModel') : undefined
        let agentOptions
        try {
          const sel = defaults && typeof defaults.currentSelection === 'function'
            ? defaults.currentSelection()
            : undefined
          if (sel && sel.provider && sel.model) {
            agentOptions = {
              provider: String(sel.provider),
              model: String(sel.model),
              ...sel.reasoningEffort === undefined ? {} : { reasoningEffort: sel.reasoningEffort },
            }
          }
        } catch { /* 拿不到就退化成宿主默认；真跑不起来时 flush/followup 的错会如实报 */ }
        // ⚠ **`meta.agentPreset` 只是记账，不装配**（2026-11-21 真机取证）：
        // 派单会话头里已经有 `"agentPreset":"standard"`，可它依然只有插件工具、
        // 没有文件/终端 —— 因为 header 只记录"这单是哪个档"，**真正把该档的工具挂到
        // agent 作用域上的，是 create 时的 `setup` 回调**。
        // 宿主自己的 `session.create` 就是两件事一起做（见 dsh-api-session-controller
        // 的 composeAgent：先 `presets.resolve()`，再 `setup: (agentCtx) => presets.mount(agentCtx, id)`）。
        // 只传 meta 不传 setup = 档案写着 standard、跑的是空壳，比不传更难查。
        const setupPreset = presets && agentPreset && typeof presets.mount === 'function'
          ? async (agentCtx) => { await presets.mount(agentCtx, agentPreset) }
          : undefined
        let handle
        try {
          handle = await agents.create({
            sessionId,
            meta,
            ...agentOptions === undefined ? {} : { agentOptions },
            ...setupPreset === undefined ? {} : { setup: setupPreset },
          })
        } catch (e) {
          return { ok: false, error: '建会话失败：' + String((e && e.message) || e) }
        }
        const agent = handle && handle.agent
        const session = agent && agent.session
        // 2026-12-21（拷问第二刀）：点“深入拷问”派来的单——正文单行标记 fc-interrogate card:<id>。
        // 这个会话是独立拷问方（二次意见）：绑成 interrogator（插件只读闸），标题写清卡号。
        const deepIq = parseDeepInterrogationMarker(payload && payload.body)
        if (deepIq) {
          title = `方寸·深入拷问 · ${deepIq.cardId}`
          try {
            bindInterrogationSession(dir, {
              sessionId,
              project: String((payload && payload.project) || ''),
              cardId: deepIq.cardId,
              role: 'interrogator',
              title,
            })
          } catch { /* 绑定记不上只是少一只只读闸；不连累会话本身 */ }
        }
        // 2026-11-25：**权限档**（sandbox + 审批）——与工具档是两件事，必须在投递前落好。
        // 为什么放在 followup 之前：followup 一叫，agent 就开跑；等它跑起来再改权限，
        // 第一轮已经按旧权限执行过了（越权写入/该拦没拦都发生在那一轮）。
        // 为什么显式设了却应用失败就**不投递**：用户填权限档就是为了约束这一单，
        // 拿错的权限把它叫起来 = 比派单失败更糟（"派单成功"却是满权）。
        {
          const permissionPresets = typeof root.get === 'function' ? root.get('permissionPresets') : undefined
          const perm = await applyDispatchPermission(
            permissionPresets,
            session,
            liveSettings && liveSettings.dispatchPermission,
          )
          dispatchState.permissionResolved = perm.resolved
          dispatchState.permissionNote = perm.note
          if (!perm.resolved) {
            return {
              ok: false,
              fatal: true,
              sessionId: String(sessionId),
              error: '派单权限没应用：' + perm.note,
            }
          }
        }
        // 把上下文包作为这个会话的**第一条用户消息**塞进去。
        // 为什么不是 systemPrompt：包是"这一次派单的快照"，属于这一轮历史，
        // 不该跟着每一轮重新装配（那会让历史里出现一份永远在变的"派单"）。
        //
        // ⚠ 2026-11-17 真机抓到的两个 bug（本机探针派的那个会话是空的）：
        //   ① **直接 `session.append('user/message')` 不会让 agent 跑起来** ——
        //      宿主的轮次由 Agent 的 inbox 驱动（`agent.followup(message)`），
        //      往日志里补一条消息只是"历史里多了一句"，模型永远不会被叫醒。
        //   ② 手写的消息**必须有 `id` 与 `source`** —— 校验（assertMessageEventShape）
        //      要求 `id` 非空、`source.kind` 非空，缺了就是坏事件。
        //   所以走 `followup`，并且自己造一个合法的 UserMessage。
        if (agent && typeof agent.followup === 'function') {
          const message = {
            id: 'fangcun-dispatch-msg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
            role: 'user',
            content: [{ type: 'text', text: dispatchPrompt(payload) }],
            source: { kind: 'user' },
          }
          try {
            agent.followup(message)
          } catch (e) {
            return { ok: false, sessionId: String(sessionId), error: '投递上下文包失败：' + String((e && e.message) || e) }
          }
        } else if (session && typeof session.append === 'function') {
          // 老/异形宿主没有 followup：退回"只补历史"，但**明说它不会自己跑**
          try {
            session.append('user/message', {
              id: 'fangcun-dispatch-msg-' + Date.now().toString(36),
              role: 'user',
              content: [{ type: 'text', text: dispatchPrompt(payload) }],
              source: { kind: 'user' },
            }, { surfaceOp: 'append' })
          } catch (e) {
            return { ok: false, sessionId: String(sessionId), error: '塞上下文包失败：' + String((e && e.message) || e) }
          }
        } else {
          return { ok: false, sessionId: String(sessionId), error: '会话建了但拿不到 agent（形状变了）' }
        }
        // 让它进侧边栏、有个能认的名字；两件事都是 best-effort ——
        // 做不到也不许把整根管子弄断（会话已经带着包开着了）。
        if (session) {
          const titles = typeof root.get === 'function' ? root.get('sessionTitle') : undefined
          if (titles && typeof titles.rename === 'function') {
            try { titles.rename(session, title) } catch { /* 名字是锦上添花 */ }
          }
          // 先落盘：attach 里的 readSessionHeader 对冷会话要能读到持久头
          const sessions = typeof root.get === 'function' ? root.get('sessions') : undefined
          if (sessions && typeof sessions.flush === 'function') {
            try { await sessions.flush(session) } catch { /* 下一轮结束还会冲一次 */ }
          }
          if (cwd) {
            try {
              const vis = await ensureSessionVisible(root, sessionId, cwd)
              if (vis.ok) trackSessionVisibility(sessionId, cwd)
              else logWarn('派单会话 ' + sessionId + ' 没挂进工作区可见列表：' + String(vis.error || ''))
            } catch { /* 没挂进工作区也比派不出去强 */ }
          }
        }
        return { ok: true, sessionId: String(sessionId) }
      }

      const reject = (row, reason, payload, source) => {
        // 移到 rejected/ 保留证据；主目录只看 dispatch-*.md，不会再被消费
        const rejDir = path.join(dir, '.dispatch-dsh', 'rejected')
        try {
          fs.mkdirSync(rejDir, { recursive: true })
          fs.renameSync(row.path, path.join(rejDir, `${Date.now()}-${path.basename(row.path)}`))
        } catch { /* 移不动也别重复开；下一轮还会看到同一份，至少审计已经写过 */ }
        appendDispatchAudit(dir, {
          ok: false,
          reason,
          source: source || 'agent',
          claimedSource: payload ? String(payload.source || '') : '',
          project: payload ? String(payload.project || '') : '',
          kind: payload ? String(payload.kind || '') : '',
          file: row.name,
        })
        dispatchState.lastReject = reason
        dispatchState.lastError = '派单被拒：' + reason
      }

      const handleRow = async (row, settingsInfo, inFlightBefore) => {
        let raw = ''
        try { raw = fs.readFileSync(row.path, 'utf-8') } catch { return }
        const payload = parseDispatch(raw)
        if (!payload) { reject(row, 'bad-format', null, 'agent'); return }
        // ① 用户手势凭证：只有方寸 GUI 写的派单才有 source=gui + nonce + sig
        if (payload.source !== 'gui' || !payload.nonce || !payload.sig) {
          reject(row, 'unsigned', payload, 'agent'); return
        }
        // ② 密钥：从 userData 读，读不到就**拒绝**，绝不退回无签名直开
        const secret = readDispatchSecret(resolveDispatchSecret())
        dispatchState.secretFound = !!secret
        if (!secret) { reject(row, 'no-secret', payload, 'gui'); return }
        // ③ 签名：正文/元数据改一个字都对不上
        if (!verifyDispatchSignature(secret, payload, payload.sig)) {
          reject(row, 'bad-signature', payload, 'agent'); return
        }
        // ④ 统一闸门（与方寸写侧、health 同一个判据）：
        //    总闸 / 日上限 / 在途 / 同项目冷却。只数真实开过的会话，被拒文件不占额度。
        const gate = checkDispatchGate({
          project: payload.project,
          settings: settingsInfo.settings,
          rows: readDispatchAudit(dir),
          inFlight: Math.max(0, Number(inFlightBefore) || 0),
        })
        dispatchState.todayCount = Number(gate.today) || 0
        if (!gate.ok) { reject(row, gate.reason, payload, 'gui'); return }
        // ⑤ 并发上限由 tick 控制；成功才删文件，失败留着下次重试
        const r = await consumeDispatch(row, openSession)
        if (r.ok) {
          dispatchState.lastAt = new Date().toISOString()
          appendDispatchAudit(dir, {
            ok: true, source: 'gui', project: payload.project, kind: payload.kind,
            sessionId: r.sessionId || '', file: row.name,
            // ── 2026-11-24（卡 `948feaa9` / `e50f0a18` 的守卫层）──
            // 暮雨：「本来就是 AI 自己的问题，要弹也是去弹给 AI 看」+「A 居然还没修好」。
            //
            // 这一行回答一个界面永远答不出的问题：**这一单实际挂到了哪个档**。
            // 现场教训：卡 `a87d57bf` 明写「三件事 3/3，工具档真的生效了」，
            // 而下一单从同一个入口派出来**一个文件工具都没有** ——
            // 「验证过一次通过」和「现在通过」是两件事，而卡面分不清。
            //
            // 所以每次派单成功都留一行 `dispatch-capability`：
            //   presetResolved=false（或 preset 为空）= 这一单**只会拿到插件工具**，
            //   事后一查就知道，不用等人记得去翻 session.v4。
            capability: 'dispatch-capability',
            preset: dispatchState.presetNote || '',
            presetResolved: Boolean(dispatchState.presetResolved),
            // 权限档与工具档**分开留痕**：只写一个 preset 会让人以为"档对了权限就对了"。
            permission: dispatchState.permissionNote || '',
            permissionResolved: Boolean(dispatchState.permissionResolved),
          })
        } else {
          appendDispatchAudit(dir, {
            ok: false, reason: 'open-failed', source: 'gui', project: payload.project,
            kind: payload.kind, file: row.name, error: r.error || '',
          })
        }
        dispatchState.lastResult = r
        if (r.project) dispatchState.lastProject = r.project
        // 今天已开几个 = 只数 ok:true（被拒的行不占额度）
        dispatchState.todayCount = countToday(readDispatchAudit(dir), Date.now())
      }

      // 规划控制面的“继续规划 / 回答后下一回合”信号（control-*.md）：
      // 已经存在规划会话、用户点了方寸按钮才写；不是新开会话，不吃派单冷却/日上限。
      const handleControlRow = async (row) => {
        let raw = ''
        try { raw = fs.readFileSync(row.path, 'utf-8') } catch { return }
        const payload = parseDispatch(raw)
        if (!payload) { reject(row, 'bad-format', null, 'agent'); return }
        if (payload.source !== 'gui' || !payload.nonce || !payload.sig) {
          reject(row, 'unsigned', payload, 'agent'); return
        }
        const secret = readDispatchSecret(resolveDispatchSecret())
        dispatchState.secretFound = !!secret
        if (!secret) { reject(row, 'no-secret', payload, 'gui'); return }
        if (!verifyDispatchSignature(secret, payload, payload.sig)) {
          reject(row, 'bad-signature', payload, 'agent'); return
        }
        const marker = parsePlanMarker(payload.body)
        if (!marker.present || marker.mode !== 'control') {
          reject(row, 'control-format', payload, 'gui'); return
        }
        const r = await consumeDispatch(row, openSession)
        if (!r.ok) {
          dispatchState.lastError = '规划继续失败：' + String((r && r.error) || '未知原因')
        }
      }

      const tick = () => {
        try {
          const settingsInfo = readDispatchSettings(dir)
          // 出厂默认关：**整目录拒收**（不是延迟消费、不是"文件在就开"）。
          // 手写文件、别的 agent 写、旧残留被重建 —— 一样开不出会话，并逐份留审计。
          if (!settingsInfo.settings.enabled) {
            for (const row of listDispatches(dir)) {
              if (inFlight.has(row.name)) continue
              let payload = null
              try { payload = parseDispatch(fs.readFileSync(row.path, 'utf-8')) } catch { payload = null }
              reject(row, 'disabled', payload, payload && payload.source === 'gui' ? 'gui' : 'agent')
            }
            return
          }
          const lim = settingsInfo.settings
          // 先把“继续规划”控制信号消费掉：它们只续已有会话，不占派单并发/冷却。
          for (const crow of listControlDispatches(dir)) {
            if (inFlight.has(crow.name)) continue
            inFlight.add(crow.name)
            handleControlRow(crow)
              .catch((e) => { dispatchState.lastError = String((e && e.message) || e) })
              .finally(() => { inFlight.delete(crow.name) })
          }
          if (active >= lim.concurrency) return
          const rows = listDispatches(dir)
          for (const row of rows) {
            if (active >= lim.concurrency) break
            if (inFlight.has(row.name)) continue
            inFlight.add(row.name)
            active += 1
            handleRow(row, settingsInfo, active - 1)
              .catch((e) => { dispatchState.lastError = String((e && e.message) || e) })
              .finally(() => { inFlight.delete(row.name); active -= 1 })
          }
        } catch (e) {
          dispatchState.lastError = String((e && e.message) || e)
        }
      }
      // 8 秒一拍：比 usage 的 60 秒快，因为这是"人点了按钮在等着看"。
      // 再快就是空转（人不会每 2 秒点一次）。
      timer = setInterval(tick, 8_000)
      if (typeof timer.unref === 'function') timer.unref()
      tick()
      return () => { if (timer) clearInterval(timer) }
    }
    if (typeof root.effect === 'function') root.effect(runDispatch, PLUGIN_NAME + ': dispatch')
    else runDispatch()
  },
}
