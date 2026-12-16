/**
 * 用量账本：会话事件 → 每轮聚合 → 报回方寸。
 *
 * 判据（都在测试里钉着）：
 *  ① **不丢**：方寸没开、管道断了、DSH 崩了 → 记录留在本地 outbox，下次再发；
 *  ② **不重**：幂等键 = `sessionId#turn`，同一轮结算两次只记一次；
 *  ③ **不猜**：报的是 token（供应商返回的硬数据），不报金额 —— 金额要自己维护价目表，
 *     那是估算，塞进标着 "Provider-reported cost" 的字段里就是让账本说假话；
 *  ④ **不吵**：任何失败只回调 onError，绝不抛进 DSH 的主流程。
 *
 * 口径：`prompt_tokens = inputTokens + cacheReadTokens`（缓存读也是输入侧的 token，
 * 拆分写进 note，不让人误以为全价）；`completion_tokens = outputTokens`
 * （DSH 保证 reasoning ⊆ output，不重复计）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { McpPipeClient, toolResultToJson } from './mcp-pipe.js'

/** DSH 主目录：环境变量优先，默认 `~/.dsh`（与 DSH 自己的口径一致） */
export function dshHome(env = process.env) {
  const fromEnv = String(env.DSH_HOME || '').trim()
  if (fromEnv) return fromEnv
  return path.join(env.USERPROFILE || env.HOME || os.homedir(), '.dsh')
}

/**
 * 会话 id 归一化 —— **宿主派发的是 Session 对象，不是字符串**。
 *
 * 2026-11-03 真机验收抓到的：`session/event` 的签名是
 * `(session, event)`，`session` 是对象、真 id 在 `session.id`（= `session.header.id`）。
 * 旧实现写的是 `String(sessionId)`，于是每个会话都被拍成 `"[object Object]"`，
 * 幂等键退化成 `[object Object]#<turn>`：**不同会话的同一 turn 互相顶掉**，
 * 结果是"某些轮次静默漏报"——账本看起来有数据，少的那些没有任何痕迹。
 *
 * 所以这里既认对象也认字符串（测试与老调用方给的是字符串），
 * 并且**显式拒绝 `"[object Object]"`** —— 让这个 bug 没有第二次复活的机会。
 * 取不出 id 就返回空串，由调用方报错跳过，**绝不编一个 id**（编了就是往账本里写假数据）。
 */
export function sessionIdOf(session) {
  if (typeof session === 'string') {
    const s = session.trim()
    return s === '[object Object]' ? '' : s
  }
  if (!session || typeof session !== 'object') return ''
  const header = session.header
  for (const candidate of [session.id, session.sessionId, header && header.id]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return ''
}

/** note 里的会话短名：`session-4b103f0f-…` 取 8 位（直接 slice(0,8) 会得到没信息量的 "session-"） */
export function shortSessionId(id) {
  const s = String(id || '')
  if (s.startsWith('session-')) return s.slice(8, 16)
  // 方寸派单会话的 id 形如 `fangcun-dispatch-<8位>-<8位>`：
  // 直接取前 8 位会让**所有派单会话**都变成 "fangcun-"，账本里再也分不清是哪一次。
  // 取派单 id 里第一段唯一值（dispatch- 之后那 8 位）。
  const m = /^fangcun-dispatch-([^-]+)/.exec(s)
  if (m && m[1]) return m[1].slice(0, 8)
  return s.slice(0, 8)
}

/**
 * 这一轮是不是子代理花的钱。
 *
 * ⚠ 宿主里**没有** `subagent/start` / `subagent/end` 事件（那是想当然）。
 * 真有的事实写在 `SessionHeader` 里（宿主类型声明原文）：
 *   `parentSession?: SessionId` / `origin?: 'subagent'` / `delegationDepth?: number`
 * 所以判子代理看 header，不看事件名。
 *
 * 为什么要标：子代理的 token 是真花的钱，必须报；但它混在主会话账里会让人
 * 对不上"我这个会话怎么花了这么多"。标出来由方寸那边决定怎么归集。
 */
export function isSubagentSession(session) {
  if (!session || typeof session !== 'object') return false
  const header = session.header
  if (!header || typeof header !== 'object') return false
  if (header.origin === 'subagent') return true
  if (Number(header.delegationDepth) > 0) return true
  return typeof header.parentSession === 'string' && header.parentSession.length > 0
}

export function usagePaths(home) {
  const dir = path.join(home, 'dsh-fangcun')
  return { dir, outbox: path.join(dir, 'outbox.jsonl'), sent: path.join(dir, 'sent.jsonl') }
}

function readJsonl(file) {
  let raw = ''
  try { raw = fs.readFileSync(file, 'utf-8') } catch { return [] }
  const out = []
  for (const line of raw.split('\n')) {
    const s = line.trim()
    if (!s) continue
    try { out.push(JSON.parse(s)) } catch { /* 坏行跳过，不因一行坏数据整份作废 */ }
  }
  return out
}

function writeJsonlAtomic(file, rows) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf-8')
  fs.renameSync(tmp, file)
}

/** 方寸 outbox 里还有几条没发出去（health 用） */
export function pendingCount(env = process.env) {
  return readJsonl(usagePaths(dshHome(env)).outbox).length
}

const SENT_KEEP = 2000

/**
 * outbox 上限。方寸长期不开时 outbox 会一直涨，而它每轮都要整份重写
 * （`writeJsonlAtomic`），无上限就等于让磁盘和 CPU 一起慢慢爆。
 * 超了丢**最旧**的（最新的更能反映"刚刚欠的账"），并且报一次错 —— 丢数据必须吵。
 */
const MAX_OUTBOX = 500

/** 方寸 `usage_report` 的 note 上限（MCP 工具声明：max 120） */
export const NOTE_MAX = 120

export class UsageLedger {
  constructor(options = {}) {
    const home = options.home || dshHome()
    const paths = usagePaths(home)
    this.outboxPath = paths.outbox
    this.sentPath = paths.sent
    this.pipePath = String(options.pipePath || '')
    this.clientVersion = String(options.clientVersion || '0.0.0')
    this.clientName = String(options.clientName || 'dsh')
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.onError = typeof options.onError === 'function' ? options.onError : () => {}
    this.maxBatch = Number(options.maxBatch) > 0 ? Number(options.maxBatch) : 20
    /**
     * `(sessionId, turn) => cardId`：这一轮在办哪张方寸卡（`lib/cards.js` 从 `tool/call`
     * 的参数里白名单取的 id）。取不到就返回空串 —— 账本不会为了"有归属"去编一个卡号。
     */
    this.cardsFor = typeof options.cardsFor === 'function' ? options.cardsFor : null

    /** sessionId -> { turn, input, cache, output, model, at, subagent } */
    this.turns = new Map()
    this.queue = []
    this.sent = new Set()
    this.flushing = false
    this.lastError = ''
    this.lastSentAt = ''
    /** 缺 id 的告警只报一次：别让一个坏调用把日志刷爆 */
    this.warnedNoSessionId = false
    /** sessionId -> 已结算到的最大轮次（只在内存里，用来发现"轮次回绕"） */
    this.lastTurnBySession = new Map()
    /** 回绕告警按会话各报一次，别刷屏 */
    this.warnedRewind = new Set()
    this.load()
  }

  load() {
    this.sent = new Set(readJsonl(this.sentPath).map((r) => r && r.key).filter(Boolean))
    // 进程在"发出去了但没来得及落盘 sent"之间崩掉时，outbox 里会有已发过的键 → 过滤
    this.queue = readJsonl(this.outboxPath)
      .filter((r) => r && typeof r.key === 'string' && r.payload && !this.sent.has(r.key))
  }

  pendingCount() {
    return this.queue.length
  }

  /**
   * 这个幂等键是否**已经在待发队列里**。
   *
   * 为什么单靠 `sent` 不够：`sent` 由 `drain()` 在真的发出去之后才落盘。
   * 而 `assistant/message` 与 `compaction/summary` 都可能在同一个 flush 周期内
   * 来两次（重放、宿主补发、事件重复投递）—— 只看 `sent` 就会**入队两遍**，
   * 等到 flush 时两条都发出去，账本多记一次（2026-11-17 由 `usage ⑩c` 抓到）。
   */
  queued(key) {
    for (const e of this.queue) if (e && e.key === key) return true
    return false
  }

  /** health 用：把"发没发出去、上次失败是什么"摊开（失败要看得见，不能只写日志） */
  state() {
    return {
      outboxPending: this.queue.length,
      lastSentAt: this.lastSentAt,
      lastError: this.lastError,
    }
  }

  /** 聚合一轮：assistant/message 累加，turn/end 结算 */
  onSessionEvent(session, event) {
    try {
      const id = sessionIdOf(session)
      if (!id) {
        // 取不出会话 id：既不猜也不记 —— 记了就是拿假 key 污染幂等账本
        if (!this.warnedNoSessionId) {
          this.warnedNoSessionId = true
          this.onError('会话事件里取不出 session id，已跳过（不猜 id）；' +
            '若是宿主签名变了，请对照 AGENTS.md 事实 10')
        }
        return
      }
      if (!event || typeof event !== 'object') return
      const data = event.data
      if (event.type === 'turn/end') { this.finalize(id); return }
      // 压缩那一次调用**独立记账**（用户 2026-11-17 拍板："压缩用量该接（也算损耗）"）。
      // 为什么它不会与 assistant/message 重复（事实 10g 的疑问，已静态查明）：
      //   压缩走的是 `ctx.llm.stream(...)`（`dsh-compaction-basic` 直接调），**不经过 agent loop**，
      //   所以它不会产生 `assistant/message`；而 agent loop 里的 `assistant/message` 也从不会带
      //   `compactionId`。两条来源天然互斥 —— 接它不会多报一行。
      // 为什么不用 turn 归并：`compaction/summary` **没有 `turn` 字段**（它不属于任何一轮，
      //   手动压缩时 `compaction/start.turn` 甚至是 null）。硬并进某一轮会把压缩的钱记到那轮头上。
      if (event.type === 'compaction/summary') { this.recordCompaction(id, session, data); return }
      if (event.type !== 'assistant/message') return
      if (!data || typeof data !== 'object' || !data.usage) return
      const turn = Number(data.turn)
      if (!Number.isFinite(turn)) return

      let agg = this.turns.get(id)
      if (agg && agg.turn !== turn) this.finalize(id)
      agg = this.turns.get(id)
      if (!agg) {
        agg = {
          turn,
          input: 0,
          cache: 0,
          output: 0,
          model: '',
          at: this.now(),
          subagent: isSubagentSession(session),
        }
        this.turns.set(id, agg)
      }
      agg.input += Number(data.usage.inputTokens) || 0
      agg.cache += Number(data.usage.cacheReadTokens) || 0
      agg.output += Number(data.usage.outputTokens) || 0
      const model = data.message && data.message.source && data.message.source.model
      if (model) agg.model = String(model)
      agg.at = this.now()
    } catch (e) {
      this.onError('聚合会话事件失败：' + String((e && e.message) || e))
    }
  }

  /** 会话被销毁时也要结算，避免"中途关掉就丢了半轮" */
  onSessionDisposed(session) {
    this.finalize(sessionIdOf(session))
  }

  /**
   * 记一次压缩（`compaction/summary`）的用量。
   *
   * 幂等键是 `sessionId#compact-<compactionId>` —— 与轮次键（`sessionId#<turn>`）
   * **不同前缀**，所以既不会跟某一轮撞键，重放同一条事件也只记一次。
   *
   * `usage` 可以缺（老宿主 / 压缩走了别的路径），缺了就不记 —— **不写 0 也不猜**。
   * 口径与轮次记录一致：`prompt_tokens = input + cacheRead`，`completion_tokens = output`
   * （事实 10b；`note` 里写明 `cache_read=`，免得以为 prompt 全是全价 token）。
   */
  recordCompaction(id, session, data) {
    const usage = data && data.usage
    if (!usage || typeof usage !== 'object') return
    const input = Number(usage.inputTokens) || 0
    const cache = Number(usage.cacheReadTokens) || 0
    const output = Number(usage.outputTokens) || 0
    const prompt = input + cache
    if (prompt + output <= 0) return

    const compactionId = String((data && data.compactionId) || '').trim()
    // 没有 compactionId 就不记：否则重放/重启后无法判重，会反复记同一笔
    if (!compactionId) return
    const key = `${id}#compact-${compactionId}`
    // 幂等要看**两处**：已发出的（`sent`）**和还在队列里的**（本进程已入队但没发出去）。
    // 只看 `sent` 会让"同一条事件在一个 flush 周期内来两次"入队两遍 —— 2026-11-17 测试抓到的。
    if (this.sent.has(key) || this.queued(key)) return

    const base = `session=${shortSessionId(id)} compaction=1 cache_read=${cache}`;
    const note = this.withCard(base, id, null)
    this.queue.push({
      key,
      payload: {
        client: this.clientName,
        model: String((data && data.model) || '') || 'unknown',
        // 2026-12-16（卡 0b63f9b5）：把“这是本次调用/本轮的新增量”明写出来。
        // 不写 mode 时方寸只能看 turn 序列猜；回退/重号会被标 ambiguous，成本页只能当上限看。
        mode: 'delta',
        prompt_tokens: prompt,
        completion_tokens: output,
        at: new Date(this.now()).toISOString(),
        note,
      },
    })
    this.enforceOutboxCap()
    this.persist()
    void this.flush()
  }

  finalize(session) {
    const id = sessionIdOf(session)
    if (!id) return
    const agg = this.turns.get(id)
    if (!agg) return
    this.turns.delete(id)

    const prompt = agg.input + agg.cache
    const completion = agg.output
    if (prompt + completion <= 0) return

    const key = `${id}#${agg.turn}`
    // ── 轮次回绕的防守 ────────────────────────────────────────────────
    // 幂等键是 `sessionId#turn`，前提是"同一会话里 turn 只会变大"。
    // 宿主的 turn 确实是从持久日志的 turnBoundary 投影恢复的（`phase.turn + 1`，
    // 见 AGENTS.md 事实 10e），所以正常**不会**回绕；但一旦发生（投影丢了、宿主改了
    // 恢复逻辑），撞键就会让这一轮被当成"发过了"而**静默消失**。
    // 这里不做任何猜谜式的编码：只在发现回绕且真的撞上已发键时，把"丢了"喊出来。
    const previousTurn = this.lastTurnBySession.get(id)
    const rewound = previousTurn !== undefined && agg.turn < previousTurn
    this.lastTurnBySession.set(id, agg.turn)
    if (this.sent.has(key) || this.queued(key)) {
      if (rewound && !this.warnedRewind.has(id)) {
        this.warnedRewind.add(id)
        this.onError(`会话 ${shortSessionId(id)} 的轮次回绕（${previousTurn} → ${agg.turn}），` +
          `这一轮与已记录的历史撞键，按幂等丢弃 —— 账本会少这一轮，请查宿主恢复逻辑`)
      }
      return
    }
    const payload = {
      client: this.clientName,
      model: agg.model || 'unknown',
      // 本轮是 assistant/message 的增量合计，不是会话累计 —— 明写，别让方寸猜。
      mode: 'delta',
      prompt_tokens: prompt,
      completion_tokens: completion,
      at: new Date(agg.at).toISOString(),
      // 120 字上限：把口径写进来，别让人以为 prompt 全是全价 token
      note: this.noteFor(id, agg),
    }
    this.queue.push({ key, payload })
    this.enforceOutboxCap()
    this.persist()
    void this.flush()
  }

  /**
   * note 的组装口径。
   *
   * 基础 = `session=<短名> turn=<轮> cache_read=<缓存读 token>`（子代理再加 `subagent=1`）；
   * 有卡号时追加 `card=<卡号>` —— **只在整串放得下 120 字时**才加。
   * 为什么宁可少一个归属也不截断：半截卡号会归到一张并不存在的卡，
   * 比"没归属"更糟（账本里出现幽灵卡）。
   */
  noteFor(id, agg) {
    const base = `session=${shortSessionId(id)} turn=${agg.turn} cache_read=${agg.cache}`
      + (agg.subagent ? ' subagent=1' : '')
    return this.withCard(base, id, agg.turn)
  }

  /**
   * 给 note 追加 `card=<卡号>`（放得下才加）。轮次与压缩**共用这一段** ——
   * 两条路径各写一套，迟早会有一边忘了卡号或忘了 120 字上限。
   *
   * `turn` 传 null 表示"不是某一轮"（压缩），此时 `cardsFor` 的轮次参数给 -1，
   * 让实现方自己决定怎么按会话取卡；取不到就不带，绝不写半截 id。
   */
  withCard(base, id, turn) {
    if (!this.cardsFor) return base
    let card = ''
    try { card = String(this.cardsFor(id, turn === null ? -1 : turn) || '').trim() } catch { card = '' }
    if (!card || /[\r\n]/.test(card)) return base
    const next = base + ' card=' + card
    return next.length <= NOTE_MAX ? next : base
  }

  /** 超上限丢最旧的：outbox 每轮整份重写，无上限会把磁盘和 CPU 一起拖死 */
  enforceOutboxCap() {
    if (this.queue.length <= MAX_OUTBOX) return
    const dropped = this.queue.length - MAX_OUTBOX
    this.queue.splice(0, dropped)
    this.lastError = `outbox 超过 ${MAX_OUTBOX} 条，丢了最旧的 ${dropped} 条`
    this.onError(this.lastError)
  }

  persist() {
    try { writeJsonlAtomic(this.outboxPath, this.queue) } catch (e) { this.onError('落盘 outbox 失败：' + String((e && e.message) || e)) }
  }

  markSent(key) {
    this.sent.add(key)
    this.lastError = ''
    this.lastSentAt = new Date().toISOString()
    try {
      fs.mkdirSync(path.dirname(this.sentPath), { recursive: true })
      fs.appendFileSync(this.sentPath, JSON.stringify({ key, at: new Date().toISOString() }) + '\n', 'utf-8')
      this.compactSent()
    } catch (e) {
      this.onError('记录已发键失败：' + String((e && e.message) || e))
    }
  }

  compactSent() {
    try {
      const rows = readJsonl(this.sentPath)
      if (rows.length <= SENT_KEEP * 2) return
      writeJsonlAtomic(this.sentPath, rows.slice(-SENT_KEEP))
    } catch { /* 压缩失败不影响主流程 */ }
  }

  /**
   * 发队列。传输失败保留队列（下次再试）；工具层拒绝则丢弃（重试也不会好）。
   * 返回的 Promise 在**这一轮发送结束**时 resolve —— 已在发送中就复用它，
   * 否则调用方 `await flush()` 会在中途返回，测试与关闭流程都会读到半截状态。
   */
  flush() {
    if (this.flushing) return this.flushPromise || Promise.resolve()
    if (!this.queue.length || !this.pipePath) return Promise.resolve()
    this.flushing = true
    this.flushPromise = this.drain()
      .finally(() => {
        this.flushing = false
        this.flushPromise = null
        this.persist()
      })
    return this.flushPromise
  }

  async drain() {
    let client = null
    try {
      client = new McpPipeClient({ pipePath: this.pipePath, version: this.clientVersion })
      let sent = 0
      while (this.queue.length > 0 && sent < this.maxBatch) {
        const entry = this.queue[0]
        if (this.sent.has(entry.key)) { this.queue.shift(); continue }
        const result = await client.callTool('usage_report', entry.payload)
        const json = toolResultToJson(result)
        if (!json || json.ok !== true) {
          this.lastError = '方寸拒绝了这条用量：' + JSON.stringify(json).slice(0, 160)
          this.onError(this.lastError)
          this.queue.shift() // 毒记录：不留在队列里挡住后面的
          continue
        }
        this.markSent(entry.key)
        this.queue.shift()
        sent++
      }
    } catch (e) {
      // 传输层失败（方寸没开 / 管道断 / 超时）：原样保留，等下一次
      this.lastError = String((e && e.message) || e)
    } finally {
      try { if (client) client.close() } catch { /* ignore */ }
    }
  }

  dispose() {
    this.persist()
  }
}
