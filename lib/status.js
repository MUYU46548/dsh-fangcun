/**
 * 一行现状：给 `systemPrompt.context()` 用的**同步缓存**。
 *
 * 为什么要有这个文件：宿主拼提示词时调的是同步 provider（`text: () => string`），
 * 而方寸的数据要走命名管道 MCP（异步）。**绝不能在 provider 里 await** ——
 * 那会把每一轮模型调用卡在管道上，方寸没开就是每轮都卡。所以：
 *   后台定时把 `list_tasks` 的结果抄进内存 → provider 只读这份快照。
 * 快照永远是"上一份成功的"，读它不需要任何 IO，也不会抛。
 *
 * 口径（③#8 的底线）：数字直接用 `list_tasks` 的结果，**不自己判优先级、不分组、不做摘要**。
 * 未完成 = 状态不是「完成」「驳回」（空状态算未完成 —— 没填 ≠ 做完）。
 */
import { McpPipeClient, toolResultToJson, isTimeoutError } from './mcp-pipe.js'

/** 方寸的终态。与 index.js 的 `CLOSED_STATUSES` 同一口径 */
export const CLOSED_STATUSES = new Set(['完成', '驳回'])

/** 快照多久刷新一次。比挂件的 60 秒轮询同一节奏：都是"给人看个大概"的量级 */
export const STATUS_REFRESH_MS = 60_000

/** 一行现状的查询预算（2026-12-17：跟着客户端默认 8s 走，别用 3s 被“方寸在忙”打成未连接） */
export const BOARD_QUERY_TIMEOUT_MS = 15_000

export function countOpen(tasks) {
  if (!Array.isArray(tasks)) return 0
  return tasks.filter((t) => {
    if (!t || typeof t !== 'object') return false // 坏数据不算一张卡
    return !CLOSED_STATUSES.has(String(t.status || ''))
  }).length
}

function hhmm(at) {
  const d = new Date(Number(at) || Date.now())
  const pad = (n) => String(n).padStart(2, '0')
  return pad(d.getHours()) + ':' + pad(d.getMinutes())
}

/**
 * 一行文本。契约 ⑥#4 的形状：`<项目> · 未完成 <N> 张 · 截至 <时间>`。
 * 不列标题、不分组、不做摘要 —— 那是 ③#4 明确不要的东西。
 * 方寸没连上就明说「未连接」，不拿旧数字假装新鲜。
 *
 * ⚠ 这是**给人看**的口径（health / 面板），带“最后多久刷新的”。
 * 给 agent 的那一行用 `formatContextLine`（不带时间，理由见那边）。
 */
export function formatStatusLine(snapshot) {
  const s = snapshot || {}
  // 没装本体 ≠ 没连上：前者要请用户去下载，后者要请用户打开方寸。别混成一句话。
  if (s.installed === false) return '方寸 · 未安装'
  if (s.error) return '方寸 · 未连接'
  if (!Number.isFinite(s.total)) return '方寸 · 未连接'
  const scope = s.project ? String(s.project) : '全部项目'
  return scope + ' · 未完成 ' + s.total + ' 张 · 截至 ' + hhmm(s.at)
}

/**
 * 给 agent 的 `systemPrompt.context` 那一行：**会话内静态**（2026-12-17 改）。
 *
 * 事故/成本（同一根因犯了两次）：DSH 的运行时上下文（`dsh-agent-loop`）拿所有 section 的
 * **原文**与上一份快照逐字比较，变了才追加一条 `<system-reminder>`。
 *   ① 2026-11-22：原来的行带“截至 HH:MM”，快照每 60 秒刷新 → 每分钟都“变了”。
 *   ② 2026-12-17：去掉时间后仍带「未完成 N 张」—— 每一轮 agent 都在建卡/移卡，
 *      N 一轮一变 → 每题追加一份运行时快照，上下文越滚越大，前缀缓存也跟着掉。
 * 结论：**agent 那一行只报“连没连上”（这才是它要的），不带任何会变的数字**；
 * 数量与时间只留在给人看的 `formatStatusLine` / health 里，要看卡用 `fangcun_tasks` /
 * `fangcun_context`（它们才是实时真源，这一行从来不是）。
 * “未安装 / 未连接 / 已接入”仍是状态变化 —— 那时追加一条提醒是有意义的。
 */
export const CONTEXT_LINE_TAIL = '方寸已接入（卡数会变不注入；要看卡用 fangcun_tasks / fangcun_context）'

export function formatContextLine(snapshot) {
  const s = snapshot || {}
  if (s.installed === false) return '方寸 · 未安装'
  if (s.error) return '方寸 · 未连接'
  if (!Number.isFinite(s.total)) return '方寸 · 未连接'
  const scope = s.project ? String(s.project) : '全部项目'
  return scope + ' · ' + CONTEXT_LINE_TAIL
}

export class BoardStatus {
  /**
   * @param {object} options
   * @param {string} options.pipePath   方寸 MCP 管道
   * @param {string} [options.project]  只统计某个项目（`FANGCUN_PROJECT`）
   * @param {string} [options.clientVersion]
   * @param {() => number} [options.now]
   * @param {(msg: string) => void} [options.onError]
   */
  constructor(options = {}) {
    this.pipePath = String(options.pipePath || '')
    this.project = String(options.project || '').trim()
    this.clientVersion = String(options.clientVersion || '0.0.0')
    /** 机器上装没装方寸本体（`lib/detect.js` 的结论）。false 时那行写「未安装」 */
    this.installed = options.installed !== false
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.onError = typeof options.onError === 'function' ? options.onError : () => {}
    this.queryTimeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : BOARD_QUERY_TIMEOUT_MS
    /** `{ total: number|null, at: number, error: string, project: string, installed: boolean }` */
    this.snapshot = { total: null, at: 0, error: '', project: this.project, installed: this.installed }
    this.refreshing = false
    this.pending = null
  }

  /** 后台刷新。并发调用复用同一个 Promise —— 别让定时器和启动各开一条管道 */
  refresh() {
    if (this.refreshing) return this.pending || Promise.resolve(this.snapshot)
    this.refreshing = true
    this.pending = this.query().finally(() => {
      this.refreshing = false
      this.pending = null
    })
    return this.pending
  }

  async query() {
    if (!this.pipePath) {
      this.snapshot = { total: null, at: this.now(), error: '没有管道路径', project: this.project, installed: this.installed }
      return this.snapshot
    }
    let lastErr = null
    for (let attempt = 0; attempt < 2; attempt++) {
      let client = null
      try {
        client = new McpPipeClient({ pipePath: this.pipePath, version: this.clientVersion, timeoutMs: this.queryTimeoutMs })
        const args = { view: 'active' }
        if (this.project) args.project = this.project
        const tasks = toolResultToJson(await client.callTool('list_tasks', args))
        if (!Array.isArray(tasks)) throw new Error('list_tasks 返回的不是数组')
        // ② 2026-11-24（问卷 B6=C：自动推一屏 + 规则段要求查）：
        //    记忆核心顺带取一份。取失败**不影响那一行现状** —— 记忆是附加信息，
        //    不能因为记忆读口失败就让"未完成几张"也变成未连接。
        let mem = null
        try {
          const mc = toolResultToJson(await client.callTool('memory_core', {}))
          // 2026-12-07：以前把 core.md 正文整段塞进快照并注入 systemPrompt.context，
          // 实测同一块在一个会话里被追加 27 份 / 112 KB，且内容是全局的（改小说也看司天纪律）。
          // 现在只要开关状态，正文按需读（briefing / core / search）。
          if (mc && mc.enabled === false) mem = { off: true }
          else if (mc && mc.missing !== true) mem = { enabled: true }
        } catch { mem = { error: true } }
        this.snapshot = { total: countOpen(tasks), at: this.now(), error: '', project: this.project, installed: this.installed, memory: mem }
        return this.snapshot
      } catch (e) {
        lastErr = e
        // 只对“超时”立刻重试一次：方寸主进程在同步算别的工具（如 memory_organize）时会短暂不接单
        if (attempt === 0 && isTimeoutError(e)) continue
        break
      } finally {
        try { if (client) client.close() } catch { /* ignore */ }
      }
    }
    const msg = String((lastErr && lastErr.message) || lastErr)
    if (isTimeoutError(lastErr) && this.snapshot && Number.isFinite(this.snapshot.total)) {
      // 方寸在跑、只是忙：保留上一份“已接入”的状态，别把忙碌翻成“未连接”
      this.snapshot = { ...this.snapshot, at: this.now() }
      this.onError('一行现状刷新超时（保留上一份）：' + msg)
    } else {
      // 方寸没开是常态，不是事故：只记在快照里，provider 读到就是"未连接"
      this.snapshot = {
        total: null,
        at: this.now(),
        error: msg,
        project: this.project,
        installed: this.installed,
        memory: this.snapshot ? this.snapshot.memory || null : null,
      }
      this.onError('一行现状刷新失败：' + this.snapshot.error)
    }
    return this.snapshot
  }

  /** provider 只调这个：纯内存、不抛、永不阻塞。带时间戳，给人/health 看 */
  line() {
    try { return formatStatusLine(this.snapshot) } catch { return '方寸 · 未连接' }
  }

  /**
   * 注册进 `systemPrompt.context` 的那一份：**同样的数据，不带时间**。
   * 时间戳会让 DSH 每次都判定快照变化 → 每分钟一条运行时提醒（见 formatContextLine）。
   */
  contextLine() {
    try { return formatContextLine(this.snapshot) } catch { return '方寸 · 未连接' }
  }

  /**
   * 记忆入口（**2026-12-07 改：只给指针，不再注入正文**）。
   *
   * 旧行为（2026-11-24 · 问卷 B6=C）：把 `core.md` 整段正文（约 4.2 KB）塞进
   * `systemPrompt.context`，每个会话都带一份。
   *
   * 为什么改掉，两条实测证据（2026-12-07）：
   *  ① **同一份东西被反复追加**。`systemPrompt.context` 是逐字比对的，一变就 append 一条
   *     system-reminder。`core.md` 的尾巴带「另有 N 条归档记忆」，N 每天在涨（395→410），
   *     钉住条目也会增删 —— 实测一个司天会话里同一块被追加了 **27 份、合计 112 KB**，
   *     而且旧份**不会消失**，每轮都随上下文重新上传。
   *  ② **项目错位**。core 是全局的：15 条跨项目 + 3 条 sitian + 1 条 project-2。
   *     于是在改小说的会话里被塞满司天的栅格/分支纪律（用户原话：「简直神经病」）。
   *     项目该看的记忆是 `fangcun_memory_briefing(project)`，core 只是兜底。
   *
   * 现在只输出**稳定的两行指针**：字数固定、不随归档数变化 ⇒ 一个会话最多追加一次；
   * 正文改为按需读，agent 用 `fangcun_memory_briefing`（按项目）/ `fangcun_memory_core`（全局）。
   * 稳定性仍是硬要求：这里不许出现时间戳、条数、任何会自己变的东西。
   */
  memoryLine() {
    try {
      const mem = this.snapshot && this.snapshot.memory
      if (!mem) return ''
      if (mem.off) return '## 方寸记忆（已关闭）\n- 用户在方寸里关了记忆自动注入；数据还在，要用就 `fangcun_memory_search`。'
      if (mem.error) return ''
      if (!String(mem.text || '').trim()) return ''
      // ⚠ 一个字都别带"多少条"：那个数每天都在变，会把这个块变成每轮追加一次。
      return '## 方寸记忆（按需读）\n'
        + '- 这个项目该看的记忆：`fangcun_memory_briefing`（传项目 id，含跨项目条目）。\n'
        + '- 全局钉住的少数几条：`fangcun_memory_core`。查具体坑：`fangcun_memory_search`。'
    } catch { return '' }
  }

  /** health 用：把"最后一次成功是什么时候、失败原因"摊开 */
  state() {
    const s = this.snapshot
    return {
      project: s.project || '',
      total: Number.isFinite(s.total) ? s.total : null,
      at: s.at ? new Date(s.at).toISOString() : '',
      error: s.error || '',
      installed: s.installed !== false,
      line: this.line(),
    }
  }
}
