/**
 * dsh-fangcun 契约测试（node --test）
 *
 * 这个仓是**独立仓**（2026-11-03 从方寸仓 `git subtree split -P dsh` 拆出）。
 * 这里钉的不是"代码长什么样"，而是"拆出去还能不能用、发布会不会翻车"：
 *
 *  ① 包元数据自洽：patch 指向的文件真存在、main 真存在、files 白名单没漏；
 *     `repository` 必须指向本仓 —— 它是 DSH 自动更新**唯一的来源线索**，缺了就没有更新。
 *  ② 挂载声明 id/name 必须等于包名（不一致 = 装了但插件不出现）。
 *  ③ 边界：不许 import 方寸代码 / 不许 import electron（守住它，两仓才互不锁死）。
 *  ④ 路由形状必须是 `{ kind: 'exact', path, handler }`（不是 `{ method, … }`）。
 *  ⑤ health 只说能自证的事实；认不出数据根时返回空串，不猜路径。
 *  ⑥ 对象级 inject 必须不存在（否则 apply 被推迟，index-inject 行永远进不了表）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { signDispatch } from '../lib/dispatch.js'
import {
  attachShapeSession, normalizeShapeRecord, readShapeRecord, writeShapeRecord,
} from '../lib/shape.js'
import {
  checkDispatchGate, dispatchSettingsPathOf, normalizeDispatchSettings,
  readDispatchSettings, writeDispatchSettings,
} from '../lib/dispatch.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8').replace(/\r\n/g, '\n')
const pkg = JSON.parse(read('package.json'))
const mod = await import(pathToFileURL(path.join(ROOT, 'lib/index.js')).href)

/**
 * 假方寸 MCP（initialize + planning_round_open + 老 planning_taskbook）：
 * 验证插件真的去方寸控制面开回合，而不是自己拍板。老 taskbook 只留给兼容测试。
 */
async function withPlanningPipe(reply, fn) {
  let current = reply || {}
  const calls = []
  const pipe = `\\\\.\\pipe\\dsh-fangcun-test-plan-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8')
    let buf = ''
    socket.on('data', (chunk) => {
      buf += chunk
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        let req
        try { req = JSON.parse(line) } catch { continue }
        if (req.method === 'initialize') {
          socket.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake-fangcun', version: 'test' } } }) + '\n')
          continue
        }
        if (req.method !== 'tools/call') continue
        const name = String(req.params && req.params.name || '')
        const args = (req.params && req.params.arguments) || {}
        calls.push({ name, args })
        let result
        if (name === 'planning_session_get') {
          const st = current && current.state
          result = {
            content: [{
              type: 'text',
              text: JSON.stringify(st || { ok: true, exists: false, project: args.project }),
            }],
          }
        } else if (name === 'planning_round_open') {
          if (current && current.openRound) {
            result = { content: [{ type: 'text', text: JSON.stringify(current.openRound) }] }
          } else if (current && current.ok === false) {
            result = { content: [{ type: 'text', text: JSON.stringify({
              ok: false,
              ...(current.stage ? { stage: current.stage } : {}),
              error: current.error || '方寸现在开不了规划回合',
              nextAction: current.nextAction || '',
            }) }], isError: true }
          } else {
            const round = {
              id: 'round-fixture-1', kind: 'plan', baseRevision: 1,
              openedAt: '2026-12-18T00:00:00.000Z', status: 'open',
            }
            const session = {
              schema: 1, project: args.project, id: 'planning-' + args.project, state: 'active',
              brief: {
                revision: 1,
                rows: [{
                  id: 'goal-fixture', kind: 'goal', text: '把规划做成方寸控制面',
                  evidence: ['card:fixture'], dependsOn: [],
                }],
              },
              pack: { digest: 'sha256:fixture', path: 'task-data/现状包/' + args.project + '.md' },
              round, rounds: [], noProgressStreak: 0, blockedReason: '', commit: null,
              createdAt: '2026-12-18T00:00:00.000Z',
            }
            result = { content: [{ type: 'text', text: JSON.stringify({
              ok: true, opened: true, project: args.project, file: 'task-data/规划会话/' + args.project + '.json',
              nextAction: 'await_round', round, selectedQuestion: null, session,
            }) }] }
          }
        } else if (name === 'planning_taskbook') {
          if (current && current.ok === false) {
            result = { content: [{ type: 'text', text: JSON.stringify({ ok: false, stage: current.stage || 'issue', error: current.error || '本轮问卷还没走完' }) }], isError: true }
          } else {
            const taskBook = (current && current.taskBook) || '方寸同源规划任务书（fixture）\n<!-- fc-plan v1\nmode: artifact\n-->\n先无条件刷新现状包\n写 task-data/规划/demo.md\n## 交付物切片\n## 风险与依赖\n不要替用户批准规划'
            result = { content: [{ type: 'text', text: JSON.stringify({ ok: true, project: args.project, taskBook, approvedDeck: 'deck-test' }) }] }
          }
        } else if (name === 'planning_user_confirm' || name === 'planning_user_answer' || name === 'planning_user_resume' || name === 'planning_user_edit') {
          const map = (current && current.userResults) || {}
          const value = map[name] || { ok: false, errors: ['fixture 没有配置 ' + name] }
          result = { content: [{ type: 'text', text: JSON.stringify(value) }] }
        } else if (name === 'planning_export') {
          const value = current && current.exportResult
          result = value
            ? { content: [{ type: 'text', text: JSON.stringify(value) }] }
            : { content: [{ type: 'text', text: JSON.stringify({ ok: false, errors: ['fixture 没有配置 planning_export'] }) }] }
        } else {
          result = { content: [{ type: 'text', text: 'Unknown tool: ' + name }], isError: true }
        }
        if (req.id !== undefined) socket.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n')
      }
    })
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(pipe, resolve) })
  const prev = process.env.FANGCUN_MCP_PIPE
  process.env.FANGCUN_MCP_PIPE = pipe
  try {
    return await fn({ pipe, calls, setReply(next) { current = next } })
  } finally {
    if (prev === undefined) delete process.env.FANGCUN_MCP_PIPE
    else process.env.FANGCUN_MCP_PIPE = prev
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 300)
      try { server.close(() => { clearTimeout(timer); resolve() }) } catch { clearTimeout(timer); resolve() }
    })
  }
}

test('① 包元数据自洽', () => {
  assert.equal(pkg.name, 'dsh-fangcun')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.ok(fs.existsSync(path.join(ROOT, pkg.dsh.bundle.patch)), 'patch 文件不存在')
  assert.ok(pkg.main && fs.existsSync(path.join(ROOT, pkg.main)), 'main 文件不存在')
  assert.ok(Array.isArray(pkg.files))
  for (const must of ['lib', 'cordis.patch.yml', 'README.md', 'CHANGELOG.md', 'LICENSE']) {
    assert.ok(pkg.files.includes(must), `files 里漏了 ${must}（发布时会丢文件）`)
  }
  assert.ok(pkg.icon && fs.existsSync(path.join(ROOT, pkg.icon)), 'icon 声明的文件不存在')
  assert.ok(fs.existsSync(path.join(ROOT, 'locale/en.json')))
  assert.ok(fs.existsSync(path.join(ROOT, 'locale/zh.json')))
})

test('①b repository 指向本仓（自动更新唯一的来源线索）', () => {
  const url = String(pkg.repository?.url || '')
  assert.match(url, /github\.com\/MUYU46548\/dsh-fangcun(\.git)?$/, url)
  assert.match(String(pkg.homepage || ''), /github\.com\/MUYU46548\/dsh-fangcun/)
})

test('② 挂载声明 id 与 name 都等于包名', () => {
  const patch = read('cordis.patch.yml')
  assert.match(patch, /^-\s*insert:/m)
  assert.match(patch, new RegExp('id:\\s*' + pkg.name))
  assert.match(patch, new RegExp('name:\\s*' + pkg.name))
})

test('③ 边界：不 import 方寸代码、不 import electron', () => {
  const lib = read('lib/index.js')
  assert.doesNotMatch(lib, /from\s+['"]\.\.\/\.\.\/(desktop|tegula)/)
  assert.doesNotMatch(lib, /from\s+['"]@\//)
  assert.doesNotMatch(lib, /from\s+['"]electron['"]/)
  assert.match(lib, /node:fs|from 'fs'/, '应当只用 node 内置模块')
})

test('④ 路由形状 = { kind: exact, path, handler }，且没有 method 字段', () => {
  assert.ok(Array.isArray(mod.ROUTES) && mod.ROUTES.length >= 1)
  for (const r of mod.ROUTES) {
    assert.equal(r.kind, 'exact', 'kind 必须是 exact')
    assert.equal(typeof r.path, 'string')
    assert.ok(r.path.startsWith('/'), r.path)
    assert.equal(typeof r.handler, 'function')
    assert.equal(r.method, undefined, '宿主不认 method 字段，方法要在 handler 里判')
  }
  assert.ok(mod.ROUTES.some((r) => r.path === '/fangcun/health.json'))
})

test('④b handler 真能返回可解析 JSON，且非 GET 被拒', async () => {
  const route = mod.ROUTES.find((r) => r.path === '/fangcun/health.json')
  const call = async (method) => {
    let body = ''
    const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v }, end(s) { body = String(s) } }
    await route.handler({ method }, res)
    return { status: res.statusCode, json: JSON.parse(body) }
  }
  const ok = await call('GET')
  assert.equal(ok.status, 200)
  assert.equal(ok.json.ok, true)
  assert.equal(ok.json.plugin.name, pkg.name)
  assert.equal(ok.json.plugin.version, pkg.version, 'PLUGIN_VERSION 与 package.json 漂移了')
  const bad = await call('POST')
  assert.equal(bad.status, 405)
})

test('⑤ health 只说能自证的事实：认不出数据根就空串', () => {
  assert.equal(mod.collectHealth({ APPDATA: path.join(os.tmpdir(), 'definitely-not-here') }).fangcun.dataDir, '')

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-health-'))
  try {
    fs.writeFileSync(path.join(dir, 'registry.yaml'), 'projects: []\n')
    fs.mkdirSync(path.join(dir, 'task-data'))
    const h = mod.collectHealth({ FANGCUN_DATA_DIR: dir, APPDATA: path.join(dir, 'nope') })
    assert.equal(h.fangcun.source, 'env')
    assert.deepEqual(h.fangcun.found, { registry: true, taskData: true, policies: false })
    assert.ok(Array.isArray(h.todo) && h.todo.length >= 1, 'todo 不许空（别让用户以为功能齐了）')
    assert.equal(h.contract.version, 1)
    // 凭据类字段一个都不许出现在 health 里
    const s = JSON.stringify({ plugin: h.plugin, fangcun: h.fangcun, contract: h.contract })
    assert.doesNotMatch(s, /api[_-]?key|password|secret|bearer|sk-[A-Za-z0-9]{8}/i)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('⑩ 看板链接只指向活着的方寸看板：端口文件的 PID 不在就不给链接', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-board-'))
  try {
    const env = { FANGCUN_DATA_DIR: dir, APPDATA: path.join(dir, 'nope') }

    // 端口 + 活着的 PID（自己）→ 给链接
    fs.writeFileSync(path.join(dir, '.tegula-port'), '8791\n' + process.pid + '\n1792676596\n')
    assert.equal(mod.resolveBoardUrl(env), 'http://127.0.0.1:8791')

    // 端口 + 已经退出的 PID → 不给。2026-11-07 真机：文件停在 10 月 22 日，
    // 写它的进程早没了，挂件却把「打开看板」指向一个打不开的地址。
    const dead = spawnSync(process.execPath, ['-e', '0'])
    assert.equal(typeof dead.pid, 'number', '拿不到一个已退出的 PID，测试无法继续')
    fs.writeFileSync(path.join(dir, '.tegula-port'), '8791\n' + dead.pid + '\n1792676596\n')
    assert.equal(mod.resolveBoardUrl(env), '')

    // 只有端口（旧格式）：没有判活证据，保留旧行为
    fs.writeFileSync(path.join(dir, '.tegula-port'), '8791\n')
    assert.equal(mod.resolveBoardUrl(env), 'http://127.0.0.1:8791')

    // 脏值不猜
    fs.writeFileSync(path.join(dir, '.tegula-port'), 'not-a-port\n')
    assert.equal(mod.resolveBoardUrl(env), '')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('⑥ apply 等 webServer 就绪后注册路由；无对象级 inject', async () => {
  assert.equal(mod.default.name, pkg.name)
  assert.equal(mod.default.inject, undefined, '对象级 inject 会推迟 apply，index-inject 行进不了表')

  const registered = []
  const deps = []
  const commandDefs = []
  const fakeRoot = {
    inject(list, cb) {
      deps.push(list)
      if (list.includes('commands')) {
        cb({
          commands: { register: (def) => { commandDefs.push(def); return () => {} } },
          effect: (fn) => { fn() },
        })
        return
      }
      cb({
        webServer: { register: (r) => { registered.push(r); return () => {} } },
        effect: (fn) => { fn() },
      })
    },
  }
  mod.default.apply(fakeRoot)
  assert.deepEqual(deps, [['webServer'], ['commands']])
  assert.equal(registered.length, mod.ROUTES.length)
  assert.equal(registered[0].path, '/fangcun/health.json')
  // 2026-12-16（D-549）：DSH 内聊项目 / 开始项目规划命令 —— 只把一条用户消息交给当前会话的 agent。
  // 2026-12-23（旧规划链退场）：/fangcun-plan* 六个旧命令已移除；只剩 chat / save
  assert.equal(commandDefs.length, 2)
  assert.deepEqual(commandDefs.map((d) => d.name), ['fangcun-chat', 'fangcun-save'])
  const chatCommand = commandDefs.find((d) => d.name === 'fangcun-chat')
  const saveCommand = commandDefs.find((d) => d.name === 'fangcun-save')
  const followups = []
  const reply = await chatCommand.handler({
    agent: { followup: (m) => { followups.push(m) } },
    rawInput: ' demo 这个项目卡在哪',
  })
  assert.equal(reply.kind, 'success')
  assert.equal(followups.length, 1)
  assert.equal(followups[0].role, 'user')
  assert.equal(followups[0].source.kind, 'user')
  assert.match(followups[0].content[0].text, /fangcun_context/)
  assert.match(followups[0].content[0].text, /demo/)
  assert.match(followups[0].content[0].text, /这个项目卡在哪/)
  assert.equal((await chatCommand.handler({ rawInput: '' })).kind, 'error')
  assert.equal((await chatCommand.handler({ agent: {}, rawInput: 'demo' })).kind, 'error')

  // 结论回写（2026-12-16 · D-549 续作）：用户点名才触发，交给当前会话经 fangcun_write 回写。
  const saveFollowups = []
  const saveReply = await saveCommand.handler({
    agent: { followup: (m) => { saveFollowups.push(m) } },
    rawInput: 'demo 结论是先把入口收成一条',
  })
  assert.equal(saveReply.kind, 'success')
  assert.equal(saveFollowups.length, 1)
  assert.equal(saveFollowups[0].role, 'user')
  assert.equal(saveFollowups[0].source.kind, 'user')
  assert.match(saveFollowups[0].content[0].text, /fangcun_write/)
  assert.match(saveFollowups[0].content[0].text, /decision_propose/)
  assert.match(saveFollowups[0].content[0].text, /先把入口收成一条/)
  assert.equal((await saveCommand.handler({ rawInput: 'demo' })).kind, 'error')
  assert.equal((await saveCommand.handler({ agent: {}, rawInput: 'demo 结论' })).kind, 'error')

})

/**
 * ⑦ 接线：`apply()` 订阅 `session/event` 时，必须把**宿主的原样参数**交给账本。
 *
 * ⑥ 只钉了账本类能处理对象；真机上出错的恰恰是"接线把对象变成字符串"这一层。
 * 所以这里从 `apply()` 出发、模拟宿主派发一个 Session 对象，一路走到 outbox 的 key。
 */
test('⑦ 接线：宿主派发 Session 对象 → outbox 的 key 是真 id（不是 [object Object]）', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fangcun-wire-'))
  const prevHome = process.env.DSH_HOME
  const prevPipe = process.env.FANGCUN_MCP_PIPE
  process.env.DSH_HOME = home
  process.env.FANGCUN_MCP_PIPE = '' // 空 = 不连管道，只落 outbox
  try {
    const listeners = new Map()
    mod.default.apply({
      on(name, fn) { listeners.set(name, fn); return () => {} },
      effect(fn) { fn() },
      inject(_l, cb) { cb({ webServer: { register: () => () => {} }, effect: (fn) => { fn() } }) },
    })

    const emit = listeners.get('session/event')
    assert.equal(typeof emit, 'function', '必须订阅 session/event')

    const session = { id: 'session-9f8e7d6c-1111-2222-3333-444455556666', header: { id: 'session-9f8e7d6c-1111-2222-3333-444455556666' } }
    emit(session, {
      type: 'assistant/message',
      data: { turn: 1, usage: { inputTokens: 30, cacheReadTokens: 0, outputTokens: 7 }, message: { source: { model: 'm' } } },
    })
    emit(session, { type: 'turn/end', data: { turn: 1, reason: 'done' } })

    const outbox = path.join(home, 'dsh-fangcun', 'outbox.jsonl')
    const rows = fs.readFileSync(outbox, 'utf-8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(rows.length, 1)
    assert.equal(rows[0].key, 'session-9f8e7d6c-1111-2222-3333-444455556666#1')
    assert.match(rows[0].payload.note, /session=9f8e7d6c/)
    assert.equal(rows[0].payload.prompt_tokens, 30)
    assert.equal(rows[0].payload.completion_tokens, 7)

    // health 此时应当报的是活账本的状态（能看到这次积压）
    assert.equal(mod.collectHealth().usage.outboxPending, 1)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevPipe === undefined) delete process.env.FANGCUN_MCP_PIPE
    else process.env.FANGCUN_MCP_PIPE = prevPipe
    fs.rmSync(home, { recursive: true, force: true })
  }
})

/**
 * ⑧ 提示词与自证的接线：`apply()` 拿到 `systemPrompt` 就注册规则段 + 一行现状，
 * 并且 `tool/call` 里的方寸工具会落进 `tools.jsonl`。
 *
 * 为什么要在 apply 层面测：这两块都在"装了但没生效"的盲区里 ——
 * 单测过了、注册没发生，真机只能靠 health 才看得出来。
 */
test('⑧ apply：注册规则段 + 一行现状，方寸工具调用落自证日志', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fangcun-prompt-'))
  const prevHome = process.env.DSH_HOME
  const prevPipe = process.env.FANGCUN_MCP_PIPE
  process.env.DSH_HOME = home
  process.env.FANGCUN_MCP_PIPE = `\\\\.\\pipe\\dsh-fangcun-absent-${process.pid}-${Date.now()}`
  try {
    const sections = []
    const contexts = []
    const toolDefs = []
    const listeners = new Map()
    mod.default.apply({
      on(name, fn) { listeners.set(name, fn); return () => {} },
      effect(fn) { fn() },
      inject(_l, cb) { cb({ webServer: { register: () => () => {} }, effect: (fn) => { fn() } }) },
      get(name) {
        if (name === 'tools') {
          return { register(def) { toolDefs.push(def); return () => {} } }
        }
        if (name !== 'systemPrompt') return undefined
        return {
          section(input) { sections.push(input); return () => {} },
          context(input) { contexts.push(input); return () => {} },
        }
      },
    })

    assert.equal(sections.length, 1, '规则段必须注册')
    assert.equal(sections[0].name, 'dsh-fangcun:rules')
    // 2026-12-23（问卷 S1=A）：规则段按会话类型选文本 —— 方寸会话拿完整规则段
    const fullRules = sections[0].text({ session: { id: 'fangcun-dispatch-test' } })
    assert.match(fullRules, /开工第一件事/, '开工那一步必须点名 fangcun_context，不能含糊成"先查方寸"')
    assert.match(fullRules, /fangcun_context/)
    assert.doesNotMatch(sections[0].text({ session: { id: 'ordinary-chat-1' } }), /开工第一件事/,
      '普通会话不许注入完整规则段（只留工具提示一行）')
    // ⚠ 2026-12-07 改（memory-inject-off）：默认**不注册**记忆块。
    //   原因见 lib/index.js 的 memory-inject-off 注释：core.md 正文挂 context 时，
    //   DSH 逐字比对会反复 append（实测一个会话 27 份 / 112 KB），且内容是全局的
    //   （改小说也要看司天纪律）。记忆改为按需读：briefing / core / search 四口仍在工具面。
    //   所以这里断言 context 只有 1 块（现状），且**没有** memory 块。
    assert.equal(contexts.length, 1, '默认只注册一行现状；记忆块不再每轮注入')
    const cStatus = contexts.find((c) => c.name === 'dsh-fangcun:status')
    assert.ok(cStatus, '一行现状必须注册')
    assert.equal(contexts.find((c) => c.name === 'dsh-fangcun:memory'), undefined,
      '记忆块默认不注册（memory-inject-off）；要恢复必须显式传 memoryLine')
    assert.equal(typeof cStatus.text, 'function', '一行现状是动态 provider')
    assert.equal(typeof cStatus.text(), 'string', 'provider 必须同步给字符串')

    // REV-014 ②：模型工具真的注册上了（这是"挂件 vs 智能层"的分界线）
    assert.deepEqual(toolDefs.map((d) => d.name).sort(), [
      'fangcun_audit_observe',
      'fangcun_card', 'fangcun_context', 'fangcun_input_gate', 'fangcun_interrogation_answer', 'fangcun_interrogation_state', 'fangcun_log',
      'fangcun_logs', 'fangcun_memory_briefing', 'fangcun_memory_core',
      'fangcun_memory_organize', 'fangcun_memory_read', 'fangcun_memory_search', 'fangcun_memory_write',
      'fangcun_project_memory', 'fangcun_qa_answer',
      'fangcun_qn_bank_import', 'fangcun_qn_get', 'fangcun_qn_list', 'fangcun_qn_propose',
      'fangcun_search', 'fangcun_shape_ask', 'fangcun_shape_finalize', 'fangcun_tasks', 'fangcun_write',
    ])
    for (const d of toolDefs) {
      assert.ok(d.output && d.output.schema, d.name + ' 缺 output.schema')
      assert.equal(typeof d.execute, 'function')
    }
    const ht = mod.collectHealth().tools
    assert.equal(ht.registered, true)
    assert.equal(ht.names.length, 25)
    assert.equal(ht.error, '')

    const hp = mod.collectHealth().prompt
    assert.equal(hp.rules, true)
    assert.equal(hp.status, true)
    assert.equal(hp.error, '')
    assert.ok(typeof hp.line === 'string')

    // 自证：方寸工具调用 → tools.jsonl 一行；别的工具不留
    const emit = listeners.get('session/event')
    const session = { id: 'session-aaaabbbb', header: { id: 'session-aaaabbbb' } }
    emit(session, { type: 'tool/call', data: { turn: 2, name: 'mcp__fangcun__list_tasks', arguments: '{}' } })
    emit(session, { type: 'tool/call', data: { turn: 2, name: 'pwsh', arguments: '{}' } })

    const proofFile = path.join(home, 'dsh-fangcun', 'tools.jsonl')
    const rows = fs.readFileSync(proofFile, 'utf-8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(rows.length, 1, '只该记方寸那一条')
    assert.equal(rows[0].tool, 'mcp__fangcun__list_tasks')
    assert.equal(rows[0].session, 'session-aaaabbbb')
    assert.equal(mod.collectHealth().proof.rows, 1)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevPipe === undefined) delete process.env.FANGCUN_MCP_PIPE
    else process.env.FANGCUN_MCP_PIPE = prevPipe
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('⑩ 派单消费：真的投给 Agent（followup），不是往会话日志里补一句话', async () => {
  // 2026-11-17 真机探针抓到的 bug：`session.append('user/message')` 只让历史里多了一句，
  // **agent 永远不会跑**（轮次由 inbox 驱动），而且手写的消息缺 `id`/`source` 是坏事件。
  // 所以这里钉住：必须有 followup、消息形状合法、没 followup 时才退回 append。
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fangcun-dispatch-'))
  const dataDir = path.join(home, 'fangcun')
  const prevHome = process.env.DSH_HOME
  const prevData = process.env.FANGCUN_DATA_DIR
  const prevPipe = process.env.FANGCUN_MCP_PIPE
  const prevSecret = process.env.FC_DISPATCH_SECRET_PATH
  process.env.DSH_HOME = home
  process.env.FANGCUN_DATA_DIR = dataDir
  process.env.FANGCUN_MCP_PIPE = `\\\\.\\pipe\\dsh-fangcun-absent3-${process.pid}-${Date.now()}`
  // 2026-11-20：派单必须有 GUI 签名；测试自己造一把临时密钥并签
  const secret = 'a'.repeat(64)
  const secretPath = path.join(home, 'dispatch-secret')
  fs.writeFileSync(secretPath, secret + '\n', 'utf-8')
  process.env.FC_DISPATCH_SECRET_PATH = secretPath

  const followups = []
  const appends = []
  const renamed = []
  const flushed = []
  const created = []
  const mounted = []
  // 造一份派单，落在插件会去读的目录
  const dispatchDir = path.join(dataDir, '.dispatch-dsh')
  fs.mkdirSync(dispatchDir, { recursive: true })
  // 2026-11-21：派单总闸默认关。这条测试验的是"消费链路"，所以显式打开
  // （关着时的拒收由下面 ⑩b 单独钉）。
  fs.writeFileSync(path.join(dispatchDir, 'dispatch-settings.json'),
    JSON.stringify({ enabled: true, cooldownSec: 0, dailyCap: 0, concurrency: 1 }, null, 2), 'utf-8')
  fs.writeFileSync(path.join(dataDir, 'registry.yaml'),
    'projects:\n  - id: dsh-fangcun\n    repo: "E:\\\\CODE\\\\CangKu\\\\dsh-fangcun"\n', 'utf-8')
  const body = '# 项目背景\n使命：把方寸接进 DSH。'
  const nonce = 'b'.repeat(32)
  const at = '2026-11-17T12:00:00.000Z'
  const sig = signDispatch(secret, {
    source: 'gui', project: 'dsh-fangcun', at, kind: 'plan', nonce,
    chars: body.length, missing: [], body,
  })
  fs.writeFileSync(path.join(dispatchDir, 'dispatch-dsh-fangcun-20261117120000.md'), [
    '<!-- fangcun-dispatch v1',
    'project: dsh-fangcun',
    'at: ' + at,
    'kind: plan',
    'source: gui',
    'nonce: ' + nonce,
    'sig: ' + sig,
    'chars: ' + body.length,
    '-->',
    '',
    body,
  ].join('\n'), 'utf-8')

  try {
    const handled = new Promise((resolve) => {
      mod.default.apply({
        on() { return () => {} },
        effect(fn) { fn() },
        inject(_l, cb) { cb({ webServer: { register: () => () => {} }, effect: (fn) => { fn() } }) },
        get(name) {
          if (name === 'agents') {
            return {
              async create(opts) {
                created.push(opts)
                // 宿主在发布 Agent 之前会 await `setup(agentCtx)`（见 CreateAgentOptions.setup）。
                // 这里照做，否则"只记账不装配"的 bug 照样能绿。
                if (typeof opts.setup === 'function') await opts.setup({ stub: 'agentCtx' })
                const session = {
                  header: { cwd: opts && opts.meta && opts.meta.cwd },
                  append: (type, data, o) => appends.push({ type, data, o }),
                }
                const agent = {
                  id: opts.sessionId,
                  session,
                  followup(message) {
                    followups.push(message)
                    resolve()
                  },
                }
                return { agent, dispose: async () => {} }
              },
            }
          }
          if (name === 'sessionTitle') return { rename: (s, t) => renamed.push(t) }
          if (name === 'sessions') return { flush: async (s) => { flushed.push(s); return true } }
          if (name === 'agentDefaultModel') {
            return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4.1', reasoningEffort: 'medium' }) }
          }
          // 2026-11-21（卡 ee53ff26）：派单会话必须带上宿主默认 agentPreset，
          // 否则落到最小档（没有文件/终端）。真实宿主服务名是 agentPresets。
          if (name === 'agentPresets') {
            return {
              resolve: async () => ({ id: 'standard' }),
              mount: async (agentCtx, id) => { mounted.push({ agentCtx, id }); return { id } },
            }
          }
          return undefined
        },
      })
    })

    await Promise.race([handled, new Promise((r) => setTimeout(r, 3000))])

    assert.equal(followups.length, 1, '必须走 agent.followup —— 否则模型永远不会被叫醒')
    assert.equal(appends.length, 0, '有 followup 时就不许再往日志里硬塞一条')
    const msg = followups[0]
    assert.equal(msg.role, 'user')
    assert.ok(msg.id && msg.id.length > 5, '消息必须有 id（校验要求非空，缺了就是坏事件）')
    assert.deepEqual(msg.source, { kind: 'user' }, 'source.kind 必须给，否则 assertMessageEventShape 会拒')
    assert.match(msg.content[0].text, /方寸派单 · 规划/)
    assert.match(msg.content[0].text, /使命：把方寸接进 DSH/)
    // 名字挂上、落盘冲一次 —— 落盘那一步不做的话，磁盘上只有会话头
    assert.ok(renamed.some((t) => /方寸派单 · 规划 · dsh-fangcun/.test(t)), '会话要有能认的名字')
    assert.equal(flushed.length, 1, '派单消息必须 flush，否则只活在内存里')

    // 模型路由：不传 provider/model，会话建得出来但第一轮就抛
    // "has no provider/model" —— 用户看到的是"开出来了，但说话不回"。
    assert.equal(created.length, 1)
    assert.deepEqual(created[0].agentOptions, {
      provider: 'deepseek', model: 'deepseek-v4.1', reasoningEffort: 'medium',
    }, '必须把宿主默认模型带过去，否则新会话不会思考')
    // 2026-11-21（卡 ee53ff26）：手开会话头里有 agentPreset=standard，派单会话以前没有。
    // 不传 = 落到最小工具档（只有插件工具，没有文件/终端）—— 派出去也改不了代码。
    assert.equal(created[0].meta.agentPreset, 'standard',
      '派单会话必须带宿主默认 agentPreset，否则只有最小工具档')
    // 2026-11-21 复测真机：会话头里**已经有** agentPreset=standard，可派单会话照样
    // 只有插件工具、没有文件/终端。原因是 meta 只记账、不装配；把该档插件挂到
    // agent 作用域上的是 create 的 `setup` 回调（宿主 session.create 同写法）。
    // 所以这里钉的是"真的 mount 了"，不是"meta 里有那行"。
    assert.equal(typeof created[0].setup, 'function',
      '必须把 preset 的 setup 传进 agents.create —— 只写 meta 等于档案写着 standard、跑的是空壳')
    assert.deepEqual(mounted.map((m) => m.id), ['standard'],
      'setup 里必须真调 agentPresets.mount，否则文件/终端工具根本不会挂到 agent 上')
    assert.equal(mounted[0].agentCtx && mounted[0].agentCtx.stub, 'agentCtx',
      'mount 必须挂在宿主给的 agentCtx 上，不能挂到插件自己的 ctx')
    // 落目录：派单文件没写 cwd 时回退到 registry.yaml 的 repo
    // （插件不实现 YAML 反转义：`"E:\\CODE\\…"` 原样取出，Windows 认重复分隔符，
    //   所以这里按分隔符归一后比 —— 别为了一个断言去写半截 YAML 解析器）
    assert.equal(String(created[0].meta.cwd).replace(/\\\\/g, '\\').replace(/\//g, '\\'),
      'E:\\CODE\\CangKu\\dsh-fangcun', '落在项目仓库里，不是 _no-cwd')
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevData === undefined) delete process.env.FANGCUN_DATA_DIR
    else process.env.FANGCUN_DATA_DIR = prevData
    if (prevPipe === undefined) delete process.env.FANGCUN_MCP_PIPE
    else process.env.FANGCUN_MCP_PIPE = prevPipe
    if (prevSecret === undefined) delete process.env.FC_DISPATCH_SECRET_PATH
    else process.env.FC_DISPATCH_SECRET_PATH = prevSecret
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('⑩-c 无项目派单：落到 DSH 默认工作区，不是 _no-cwd', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fangcun-nowork-'))
  const dataDir = path.join(home, 'fangcun')
  const prevHome = process.env.DSH_HOME
  const prevData = process.env.FANGCUN_DATA_DIR
  const prevPipe = process.env.FANGCUN_MCP_PIPE
  const prevSecret = process.env.FC_DISPATCH_SECRET_PATH
  process.env.DSH_HOME = home
  process.env.FANGCUN_DATA_DIR = dataDir
  process.env.FANGCUN_MCP_PIPE = `\\\\.\\pipe\\dsh-fangcun-nowork-${process.pid}-${Date.now()}`
  const secret = 'c'.repeat(64)
  const secretPath = path.join(home, 'dispatch-secret')
  fs.writeFileSync(secretPath, secret + '\n', 'utf-8')
  process.env.FC_DISPATCH_SECRET_PATH = secretPath

  const created = []
  const attached = []
  const defaultDir = 'C:\\Users\\demo\\Documents\\deepseek-harness\\default-workspace'
  const fakeWs = {
    sessionIds: [],
    async attachSession(id) { attached.push(id); if (!fakeWs.sessionIds.includes(id)) fakeWs.sessionIds.push(id) },
  }
  const dispatchDir = path.join(dataDir, '.dispatch-dsh')
  fs.mkdirSync(dispatchDir, { recursive: true })
  fs.writeFileSync(path.join(dispatchDir, 'dispatch-settings.json'),
    JSON.stringify({ enabled: true, cooldownSec: 0, dailyCap: 0, concurrency: 1 }, null, 2), 'utf-8')
  fs.writeFileSync(path.join(dataDir, 'registry.yaml'), 'projects: []\n', 'utf-8')
  const body = '# 无项目开工\n按筹划说明推进。'
  const nonce = 'c'.repeat(32)
  const at = '2026-12-27T08:16:09.000Z'
  const sig = signDispatch(secret, {
    source: 'gui', project: '无项目', at, kind: 'work', nonce,
    chars: body.length, missing: [], body,
  })
  const dispatchFile = path.join(dispatchDir, 'dispatch-无项目-20261227081609.md')
  fs.writeFileSync(dispatchFile, [
    '<!-- fangcun-dispatch v1',
    'project: 无项目',
    'at: ' + at,
    'kind: work',
    'source: gui',
    'nonce: ' + nonce,
    'sig: ' + sig,
    'chars: ' + body.length,
    '-->',
    '',
    body,
  ].join('\n'), 'utf-8')

  try {
    const handled = new Promise((resolve) => {
      mod.default.apply({
        on() { return () => {} },
        effect(fn) { fn() },
        inject(_l, cb) { cb({ webServer: { register: () => () => {} }, effect: (fn) => { fn() } }) },
        get(name) {
          if (name === 'agents') {
            return {
              async create(opts) {
                created.push(opts)
                if (typeof opts.setup === 'function') await opts.setup({ stub: 'agentCtx' })
                const session = { header: { cwd: opts && opts.meta && opts.meta.cwd }, append() {} }
                const agent = {
                  id: opts.sessionId,
                  session,
                  followup() { resolve() },
                }
                return { agent, dispose: async () => {} }
              },
            }
          }
          if (name === 'sessionTitle') return { rename: () => {} }
          if (name === 'sessions') return { flush: async () => true }
          if (name === 'agentDefaultModel') {
            return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4.1', reasoningEffort: 'medium' }) }
          }
          if (name === 'agentPresets') {
            return { resolve: async () => ({ id: 'standard' }), mount: async () => ({ id: 'standard' }) }
          }
          if (name === 'workspaceRegistry') {
            return {
              list: () => [{ title: 'default-workspace', defaultEnvironmentId: 'env-default' }],
              environments: { mainDirectory: (id) => (id === 'env-default' ? defaultDir : '') },
              resolveByPath: async (p) => (String(p).toLowerCase() === defaultDir.toLowerCase() ? fakeWs : undefined),
            }
          }
          return undefined
        },
      })
    })
    await Promise.race([handled, new Promise((r) => setTimeout(r, 3000))])
    for (let i = 0; i < 40 && attached.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.equal(created.length, 1, '应建一个会话')
    assert.equal(String(created[0].meta.cwd).toLowerCase(), defaultDir.toLowerCase(),
      '无项目派单必须落 DSH 默认工作区，不许漏 cwd 落进 _no-cwd')
    assert.equal(attached.length, 1, '建完要挂进默认工作区可见列表')
    assert.equal(attached[0], created[0].sessionId)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevData === undefined) delete process.env.FANGCUN_DATA_DIR
    else process.env.FANGCUN_DATA_DIR = prevData
    if (prevPipe === undefined) delete process.env.FANGCUN_MCP_PIPE
    else process.env.FANGCUN_MCP_PIPE = prevPipe
    if (prevSecret === undefined) delete process.env.FC_DISPATCH_SECRET_PATH
    else process.env.FC_DISPATCH_SECRET_PATH = prevSecret
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('⑩-d 无项目且没有 DSH 默认工作区：拒单，不建幽灵会话', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fangcun-nowork2-'))
  const dataDir = path.join(home, 'fangcun')
  const prevHome = process.env.DSH_HOME
  const prevData = process.env.FANGCUN_DATA_DIR
  const prevPipe = process.env.FANGCUN_MCP_PIPE
  const prevSecret = process.env.FC_DISPATCH_SECRET_PATH
  process.env.DSH_HOME = home
  process.env.FANGCUN_DATA_DIR = dataDir
  process.env.FANGCUN_MCP_PIPE = `\\\\.\\pipe\\dsh-fangcun-nowork2-${process.pid}-${Date.now()}`
  const secret = 'd'.repeat(64)
  const secretPath = path.join(home, 'dispatch-secret')
  fs.writeFileSync(secretPath, secret + '\n', 'utf-8')
  process.env.FC_DISPATCH_SECRET_PATH = secretPath

  const created = []
  const dispatchDir = path.join(dataDir, '.dispatch-dsh')
  fs.mkdirSync(dispatchDir, { recursive: true })
  fs.writeFileSync(path.join(dispatchDir, 'dispatch-settings.json'),
    JSON.stringify({ enabled: true, cooldownSec: 0, dailyCap: 0, concurrency: 1 }, null, 2), 'utf-8')
  fs.writeFileSync(path.join(dataDir, 'registry.yaml'), 'projects: []\n', 'utf-8')
  const body = '# 无项目开工\n按筹划说明推进。'
  const nonce = 'd'.repeat(32)
  const at = '2026-12-27T08:16:09.000Z'
  const sig = signDispatch(secret, {
    source: 'gui', project: '无项目', at, kind: 'work', nonce,
    chars: body.length, missing: [], body,
  })
  const dispatchFile = path.join(dispatchDir, 'dispatch-无项目-20261227081609.md')
  fs.writeFileSync(dispatchFile, [
    '<!-- fangcun-dispatch v1',
    'project: 无项目',
    'at: ' + at,
    'kind: work',
    'source: gui',
    'nonce: ' + nonce,
    'sig: ' + sig,
    'chars: ' + body.length,
    '-->',
    '',
    body,
  ].join('\n'), 'utf-8')

  try {
    mod.default.apply({
      on() { return () => {} },
      effect(fn) { fn() },
      inject(_l, cb) { cb({ webServer: { register: () => () => {} }, effect: (fn) => { fn() } }) },
      get(name) {
        if (name === 'agents') {
          return { async create(opts) { created.push(opts); return { agent: { id: opts.sessionId, session: {} } } } }
        }
        if (name === 'sessionTitle') return { rename: () => {} }
        if (name === 'sessions') return { flush: async () => true }
        if (name === 'agentDefaultModel') {
          return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4.1' }) }
        }
        if (name === 'agentPresets') {
          return { resolve: async () => ({ id: 'standard' }), mount: async () => ({ id: 'standard' }) }
        }
        if (name === 'workspaceRegistry') {
          return { list: () => [], environments: { mainDirectory: () => '' }, resolveByPath: async () => undefined }
        }
        return undefined
      },
    })
    for (let i = 0; i < 40; i++) {
      if (!fs.existsSync(dispatchFile)) break
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.equal(created.length, 0, '找不到默认工作区就不许建会话（不能造 _no-cwd 幽灵）')
    assert.equal(fs.existsSync(dispatchFile), false, '拒单后必须把文件移出队列，不能每 8 秒重试')
    const audit = fs.readFileSync(path.join(dispatchDir, 'audit.jsonl'), 'utf-8')
    assert.match(audit, /"reason":"open-failed"/)
    assert.match(audit, /默认工作区/)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevData === undefined) delete process.env.FANGCUN_DATA_DIR
    else process.env.FANGCUN_DATA_DIR = prevData
    if (prevPipe === undefined) delete process.env.FANGCUN_MCP_PIPE
    else process.env.FANGCUN_MCP_PIPE = prevPipe
    if (prevSecret === undefined) delete process.env.FC_DISPATCH_SECRET_PATH
    else process.env.FC_DISPATCH_SECRET_PATH = prevSecret
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('⑩-qa 问答派单：开后台答题会话（cwd=项目仓库、prompt 带问题与 fangcun_qa_answer）并写绑定', async () => {
  // 2026-12-23：项目问答的重头在插件消费 mode:qa 派单 → 开一个后台会话读真实仓库。
  // 这里用假宿主钉住：拿到对的 cwd、prompt 里带问题与写回工具、会话绑定落盘、派单消费掉。
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fangcun-qa-dispatch-'))
  const dataDir = path.join(home, 'fangcun')
  const repoDir = path.join(home, 'repo-demo')
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true })
  fs.mkdirSync(path.join(dataDir, 'qa'), { recursive: true })
  const prevHome = process.env.DSH_HOME
  const prevData = process.env.FANGCUN_DATA_DIR
  const prevPipe = process.env.FANGCUN_MCP_PIPE
  const prevSecret = process.env.FC_DISPATCH_SECRET_PATH
  process.env.DSH_HOME = home
  process.env.FANGCUN_DATA_DIR = dataDir
  process.env.FANGCUN_MCP_PIPE = `\\\\.\\pipe\\dsh-fangcun-qa-${process.pid}-${Date.now()}`
  const secret = 'b'.repeat(64)
  const secretPath = path.join(home, 'dispatch-secret')
  fs.writeFileSync(secretPath, secret + '\n', 'utf-8')
  process.env.FC_DISPATCH_SECRET_PATH = secretPath

  fs.writeFileSync(path.join(dataDir, 'registry.yaml'), [
    'projects:',
    '  - id: demo',
    '    name: 演示项目',
    '    repo: ' + JSON.stringify(repoDir),
    '',
  ].join('\n'), 'utf-8')
  const qaId = 'qa-plugin-test-1'
  fs.writeFileSync(path.join(dataDir, 'qa', qaId + '.json'), JSON.stringify({
    version: 1, id: qaId, project: 'demo', question: '现在改到哪了？还差什么？',
    status: '在查', answer: '', evidence: [], error: '', isNew: false, closed: false,
    createdAt: '2026-12-23T01:00:00.000Z', updatedAt: '2026-12-23T01:00:00.000Z',
    dispatchedAt: '', answeredAt: '', seenAt: '', sessionId: '',
  }, null, 2), 'utf-8')

  const dispatchDir = path.join(dataDir, '.dispatch-dsh')
  fs.mkdirSync(dispatchDir, { recursive: true })
  fs.writeFileSync(path.join(dispatchDir, 'dispatch-settings.json'),
    JSON.stringify({ enabled: true, cooldownSec: 0, dailyCap: 0, concurrency: 1 }), 'utf-8')
  const body = ['<!-- fc-plan v1', 'mode: qa', `id: ${qaId}`, '-->'].join('\n')
  const nonce = 'c'.repeat(32)
  const at = '2026-12-23T01:00:05.000Z'
  const sig = signDispatch(secret, {
    source: 'gui', project: qaId, at, kind: 'plan', nonce,
    chars: body.length, missing: [], body,
  })
  fs.writeFileSync(path.join(dispatchDir, `dispatch-${qaId}-20261223010005.md`), [
    '<!-- fangcun-dispatch v1',
    `project: ${qaId}`,
    'at: ' + at,
    'kind: plan',
    'source: gui',
    'nonce: ' + nonce,
    'sig: ' + sig,
    `chars: ${body.length}`,
    '-->',
    '',
    body,
  ].join('\n'), 'utf-8')

  const followups = []
  const created = []
  const renamed = []
  try {
    const handled = new Promise((resolve) => {
      mod.default.apply({
        on() { return () => {} },
        effect(fn) { fn() },
        inject(_l, cb) { cb({ webServer: { register: () => () => {} }, effect: (fn) => { fn() } }) },
        get(name) {
          if (name === 'agents') {
            return {
              async create(opts) {
                created.push(opts)
                if (typeof opts.setup === 'function') await opts.setup({ stub: 'agentCtx' })
                const session = {
                  header: { cwd: opts && opts.meta && opts.meta.cwd },
                  append: () => {},
                }
                const agent = {
                  id: opts.sessionId,
                  session,
                  followup(message) { followups.push(message); resolve() },
                }
                return { agent, dispose: async () => {} }
              },
            }
          }
          if (name === 'sessionTitle') return { rename: (s, t) => renamed.push(t) }
          if (name === 'sessions') return { flush: async () => true }
          if (name === 'agentDefaultModel') {
            return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4.1' }) }
          }
          if (name === 'agentPresets') {
            return { resolve: async () => ({ id: 'standard' }), mount: async () => ({ id: 'standard' }) }
          }
          return undefined
        },
      })
    })
    await Promise.race([handled, new Promise((r) => setTimeout(r, 3000))])
    // followup 先被 resolve，consumeDispatch 还要等 open 返回后才删派单文件
    await new Promise((r) => setTimeout(r, 120))

    assert.equal(followups.length, 1, '问答派单必须起一个后台答题会话')
    const prompt = String(followups[0].content[0].text || '')
    assert.match(prompt, /现在改到哪了？还差什么？/, 'prompt 必须带上用户的问题')
    assert.match(prompt, /fangcun_qa_answer/, 'prompt 必须告诉模型用写回工具')
    assert.match(prompt, /不要用任务卡/, '答案只认真实产物，不靠卡 / 日志 / 决定')
    assert.equal(String(created[0].meta.cwd).replace(/\\\\/g, '\\').replace(/\//g, '\\'), repoDir,
      '后台答题会话的工作目录必须是项目仓库')
    assert.ok(renamed.some((t) => /问答 · 演示项目/.test(t)), '会话标题要能认（问答 · 项目名）')
    const left = fs.readdirSync(dispatchDir).filter((n) => /^dispatch-.*\.md$/.test(n))
    assert.equal(left.length, 0, '派单被消费后要删掉，不许重复开')
    const bindFile = path.join(dataDir, '.dsh-chat', 'qa-sessions.json')
    assert.ok(fs.existsSync(bindFile), '必须写问答会话绑定（fangcun_qa_answer 靠它找到问答记录）')
    const binds = JSON.parse(fs.readFileSync(bindFile, 'utf-8'))
    assert.equal(binds[binds.length - 1].recordId, qaId)
    const rec = JSON.parse(fs.readFileSync(path.join(dataDir, 'qa', qaId + '.json'), 'utf-8'))
    assert.equal(rec.sessionId, binds[binds.length - 1].sessionId, '问答记录要回填 sessionId')
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevData === undefined) delete process.env.FANGCUN_DATA_DIR
    else process.env.FANGCUN_DATA_DIR = prevData
    if (prevPipe === undefined) delete process.env.FANGCUN_MCP_PIPE
    else process.env.FANGCUN_MCP_PIPE = prevPipe
    if (prevSecret === undefined) delete process.env.FC_DISPATCH_SECRET_PATH
    else process.env.FC_DISPATCH_SECRET_PATH = prevSecret
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('⑩b 默认关：手写派单（含签过名的）也整目录拒收，不建任何会话', async () => {
  // 2026-11-21 暮雨定案：「不做上限，做出厂不发车」。
  // 没打开 `dispatch-settings.json` 之前，插件必须**整目录拒收**：
  // 手写文件、别的 agent 写、旧残留被重建，一样开不出会话。
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fangcun-dispatch-off-'))
  const dataDir = path.join(home, 'fangcun')
  const prevHome = process.env.DSH_HOME
  const prevData = process.env.FANGCUN_DATA_DIR
  const prevPipe = process.env.FANGCUN_MCP_PIPE
  const prevSecret = process.env.FC_DISPATCH_SECRET_PATH
  process.env.DSH_HOME = home
  process.env.FANGCUN_DATA_DIR = dataDir
  process.env.FANGCUN_MCP_PIPE = `\\\\.\\pipe\\dsh-fangcun-absent-off-${process.pid}-${Date.now()}`
  const secret = 'a'.repeat(64)
  const secretPath = path.join(home, 'dispatch-secret')
  fs.writeFileSync(secretPath, secret + '\n', 'utf-8')
  process.env.FC_DISPATCH_SECRET_PATH = secretPath

  const dispatchDir = path.join(dataDir, '.dispatch-dsh')
  fs.mkdirSync(dispatchDir, { recursive: true })
  // ① 手写、无签名
  fs.writeFileSync(path.join(dispatchDir, 'dispatch-evil-20261121120000.md'), [
    '<!-- fangcun-dispatch v1', 'project: evil', '-->', '', '手写正文',
  ].join('\n'), 'utf-8')
  // ② 连"看起来合法"的签名派单也一样拒（默认关先于验签）
  const body = '# 正文'
  const nonce = 'b'.repeat(32)
  const at = '2026-11-21T12:00:00.000Z'
  const sig = signDispatch(secret, {
    source: 'gui', project: 'dsh-fangcun', at, kind: 'work', nonce,
    chars: body.length, missing: [], body,
  })
  fs.writeFileSync(path.join(dispatchDir, 'dispatch-dsh-fangcun-20261121120001.md'), [
    '<!-- fangcun-dispatch v1', 'project: dsh-fangcun', 'at: ' + at, 'kind: work',
    'source: gui', 'nonce: ' + nonce, 'sig: ' + sig, 'chars: ' + body.length, '-->', '', body,
  ].join('\n'), 'utf-8')

  const created = []
  try {
    mod.default.apply({
      on() { return () => {} },
      effect(fn) { fn() },
      inject(_l, cb) { cb({ webServer: { register: () => () => {} }, effect: (fn) => { fn() } }) },
      get(name) {
        if (name === 'agents') {
          return { async create(opts) { created.push(opts); throw new Error('默认关时不该建会话') } }
        }
        return undefined
      },
    })
    await new Promise((r) => setTimeout(r, 800))

    assert.equal(created.length, 0, '默认关：agent 一次都不许被创建')
    const left = fs.readdirSync(dispatchDir).filter((n) => /^dispatch-.*\.md$/.test(n))
    assert.deepEqual(left, [], '主目录必须一份不剩（整目录拒收，不是延迟消费）')
    const rejected = fs.readdirSync(path.join(dispatchDir, 'rejected'))
    assert.equal(rejected.length, 2, '两份都进 rejected/ 留证据')
    const audit = fs.readFileSync(path.join(dispatchDir, 'audit.jsonl'), 'utf-8')
    const rows = audit.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
    assert.equal(rows.filter((r) => r.reason === 'disabled').length, 2, '每份都留一行 reason=disabled')
    assert.ok(rows.every((r) => r.ok === false), '拒收不能记成成功')
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevData === undefined) delete process.env.FANGCUN_DATA_DIR
    else process.env.FANGCUN_DATA_DIR = prevData
    if (prevPipe === undefined) delete process.env.FANGCUN_MCP_PIPE
    else process.env.FANGCUN_MCP_PIPE = prevPipe
    if (prevSecret === undefined) delete process.env.FC_DISPATCH_SECRET_PATH
    else process.env.FC_DISPATCH_SECRET_PATH = prevSecret
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('⑪ 派单总闸：默认关、共用设置文件、判据与方寸同一口径', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-dispatch-gate-'))
  try {
    // 没有设置文件 → 默认关
    const st = readDispatchSettings(dir)
    assert.equal(st.exists, false)
    assert.equal(st.settings.enabled, false, '出厂默认必须关（没打开就开不出会话）')
    assert.deepEqual(st.settings, { enabled: false, cooldownSec: 30, dailyCap: 3, concurrency: 1 })
    // 垃圾 / 半截输入一律按关；`"true"` 不算 true
    assert.equal(normalizeDispatchSettings({ enabled: 'true' }).enabled, false)
    assert.equal(normalizeDispatchSettings({ enabled: 1 }).enabled, false)

    // 写四项 → 读回一致（与方寸同一个文件名）
    const w = writeDispatchSettings(dir, { enabled: true, cooldownSec: 10, dailyCap: 1, concurrency: 1 })
    assert.equal(w.ok, true)
    assert.equal(fs.existsSync(dispatchSettingsPathOf(dir)), true)
    assert.equal(readDispatchSettings(dir).settings.enabled, true)
    // 非法 patch 不落盘
    assert.equal(writeDispatchSettings(dir, { enabled: 'yes' }).ok, false)
    assert.equal(writeDispatchSettings(dir, { cooldownSec: -1 }).ok, false)

    const now = Date.now()
    const rows = [{ at: new Date(now).toISOString(), ok: true, project: 'p1' }]
    const settings = readDispatchSettings(dir).settings
    const disabled = checkDispatchGate({ project: 'p1', settings: { ...settings, enabled: false }, rows, now })
    assert.equal(disabled.reason, 'disabled')
    const cool = checkDispatchGate({ project: 'p1', settings: { ...settings, dailyCap: 0 }, rows, now })
    assert.equal(cool.reason, 'cooldown', '同项目冷却（与方寸写侧同一套）')
    assert.ok(cool.leftMs > 0)
    const other = checkDispatchGate({ project: 'p2', settings: { ...settings, dailyCap: 0 }, rows, now })
    assert.equal(other.ok, true, '冷却不连坐别的项目')
    const cap = checkDispatchGate({ project: 'p2', settings, rows, now })
    assert.equal(cap.reason, 'daily-cap', '日上限按全局算')
    assert.equal(cap.today, 1)
    const busy = checkDispatchGate({ project: 'p1', settings: { ...settings, cooldownSec: 0, dailyCap: 0 }, rows: [], now, inFlight: 1 })
    assert.equal(busy.reason, 'concurrency')
    // 本地日：26 小时前的成功不算今天
    const old = new Date(now - 26 * 3600 * 1000).toISOString()
    const onlyOld = checkDispatchGate({ project: 'p1', settings: { ...settings, cooldownSec: 0 }, rows: [{ at: old, ok: true, project: 'p1' }], now })
    assert.equal(onlyOld.ok, true)
    assert.equal(onlyOld.today, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('⑨ 宿主没有 systemPrompt 服务时：不假装注册，health 如实写原因，其它功能照旧', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fangcun-noprompt-'))
  const prevHome = process.env.DSH_HOME
  const prevPipe = process.env.FANGCUN_MCP_PIPE
  process.env.DSH_HOME = home
  process.env.FANGCUN_MCP_PIPE = `\\\\.\\pipe\\dsh-fangcun-absent2-${process.pid}-${Date.now()}`
  try {
    const registered = []
    mod.default.apply({
      on() { return () => {} },
      effect(fn) { fn() },
      inject(_l, cb) { cb({ webServer: { register: (r) => { registered.push(r); return () => {} } }, effect: (fn) => { fn() } }) },
      get() { return undefined }, // 老宿主：没有 systemPrompt，也没有 tools
    })
    const hp = mod.collectHealth().prompt
    assert.equal(hp.rules, false, '没注册就写 false，不许假装成功')
    assert.match(hp.error, /重试|不可用/)
    // REV-014 ②：没有 tools 服务时同样不假装，如实写原因
    const ht = mod.collectHealth().tools
    assert.equal(ht.registered, false, '没注册工具就写 false')
    assert.deepEqual(ht.names, [])
    assert.match(ht.error, /重试|不可用/)
    assert.equal(registered.length, mod.ROUTES.length, '提示词拿不到时，路由照旧注册')
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevPipe === undefined) delete process.env.FANGCUN_MCP_PIPE
    else process.env.FANGCUN_MCP_PIPE = prevPipe
    fs.rmSync(home, { recursive: true, force: true })
  }
})

// ── ⑪ 路由名单两处同步（2026-11-19）─────────────────────────────────────────
//
// 病：0.7.0 加了 `/fangcun/api/settings`（5 条路由），而 `test/smoke-packed.mjs`
// 仍钉着 4 条的旧名单。`npm test` 的脚本列表里**没有** smoke-packed（它要求先 npm pack），
// 所以本地 152/152 全绿，**打 tag 后 CI 必红** —— 与 0.6.7 工具名单那次是同一类事故。
// 修法不是"下次记得"：这里读 smoke 源码，把期望数组抠出来跟 `ROUTES` 比。
test('⑪ 路由名单两处同步：smoke-packed 的旧名单不许漂移（CI 才跑的那份）', () => {
  const src = read('test/smoke-packed.mjs')
  const m = /registered\.map\(\(r\)\s*=>\s*r\.path\)\.sort\(\),\s*\[([\s\S]*?)\]/.exec(src)
  assert.ok(m, 'smoke-packed.mjs 里找不到路由断言 —— 结构变了就更新本条')
  const listed = m[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean).sort()
  const need = mod.ROUTES.map((r) => r.path).sort()
  assert.deepEqual(listed, need,
    'smoke-packed.mjs 的路由名单与 ROUTES 漂移了（这条只有 CI 会红，所以必须在这里先红）')
})

// ── ⑫ 在途计数只数派单会话，不数 DSH 会话树/子代理（2026-11-21 · 卡 2bd6106a B）──
//
// 暮雨问：「同时在途是否会意外限制子代理导致任务失败损耗高额费用？」
// 设计口径：`inFlight` 是**派单文件行名**的集合，只被派单消费循环 add/delete；
// 会话内起的子代理没有派单文件，也不经过 `checkDispatch`，结构上进不了这个计数。
// 这条守的是"口径不被改坏"（谁要是改成监听 session/created 数会话，这里当场红）。
test('⑫ 在途计数按派单文件行，不按 DSH 会话树（子代理结构上不受限）', () => {
  const src = read('lib/index.js')
  assert.match(src, /inFlight\.has\(row\.name\)/,
    '在途集合必须按派单文件名判重 —— 那是"方寸开出的单"，不是 DSH 会话')
  assert.match(src, /inFlight\.add\(row\.name\)/,
    '只有派单消费循环能加在途；会话内子代理没有派单文件，进不来')
  assert.ok(!/session\/created|agent\/created|subagent|agents\.list\(/.test(src),
    '插件不许监听 DSH 会话树来数在途（那才会误伤子代理）')
  const createCalls = src.match(/await agents\.create\(\{/g) || []
  assert.equal(createCalls.length, 2,
    '建会话只允许两处：派单 openSession + 项目聊天会话（2026-12-16 D-549）；多出来的才算绕过派单闸/计数')
  assert.match(src, /const openProjectChatSession = async /,
    '第二处必须是明写的项目聊天会话，不能藏在别的函数里')
})

// ── ⑱ 项目聊天会话（--new，2026-12-16 D-549）────────────────────────────
//
// 用户拍板「直接在 DSH 内聊项目」。这个测试盯四件事：
//   ① 为什么是 second create site：项目会话由宿主 agents.create 建，不自己造循环；
//   ② 会话头带项目仓库 cwd + 宿主默认 Agent 档 + 宿主默认模型（不套派单权限）；
//   ③ 首条用户消息真的是“先调 fangcun_context / 只聊不自动写卡”；
//   ④ 会话 id ↔ 项目记进数据根 .dsh-chat/sessions.jsonl，供以后续开。
test('项目聊天会话（--new）：建宿主会话、带项目上下文、写会话映射（D-549）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fangcun-chat-'))
  const repo = path.join(tmp, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  fs.writeFileSync(
    path.join(tmp, 'registry.yaml'),
    '- id: demo\n  repo: "' + repo.replace(/\\/g, '\\\\') + '"\n',
    'utf8',
  )
  try {
    const commands = []
    const created = []
    const resumed = []
    const liveAgents = new Map()
    const followups = []
    const titles = []
    const attached = []
    const flushed = []
    const fakeRoot = {
      effect(fn) { fn() },
      on() { return () => {} },
      inject(list, cb) {
        if (list.includes('commands')) {
          cb({
            commands: { register: (def) => { commands.push(def); return () => {} } },
            effect: (fn) => { fn() },
          })
          return
        }
        if (list.includes('webServer')) {
          cb({ webServer: { register: () => () => {} }, effect: (fn) => { fn() } })
          return
        }
        cb({ effect: (fn) => { fn() } })
      },
      get(name) {
        if (name === 'agents') {
          return {
            create: async (opts) => {
              created.push(opts)
              return {
                agent: {
                  session: { id: opts.sessionId, meta: opts.meta },
                  followup: (m) => { followups.push(m) },
                },
              }
            },
            get: (id) => liveAgents.get(id),
            resume: async (opts) => {
              resumed.push(opts)
              const agent = {
                session: { id: opts.resumeSessionId },
                followup: (m) => { followups.push(m) },
              }
              liveAgents.set(opts.resumeSessionId, agent)
              return { agent }
            },
          }
        }
        if (name === 'agentPresets') return { defaultId: 'standard', mount: async () => {} }
        if (name === 'agentDefaultModel') {
          return { currentSelection: () => ({ provider: 'p', model: 'm', reasoningEffort: 'max' }) }
        }
        if (name === 'sessionTitle') return { rename: (s, t) => { titles.push(t) } }
        if (name === 'workspaceRegistry') {
          return {
            resolveByPath: async (p) => ({ attachSession: async (id) => { attached.push([p, id]) } }),
          }
        }
        if (name === 'sessions') return { flush: async (s) => { flushed.push(s.id) } }
        if (name === 'tools') return { register: () => () => {} }
        if (name === 'systemPrompt') {
          return { section: () => () => {}, context: () => () => {} }
        }
        return undefined
      },
    }
    mod.default.apply(fakeRoot, { dataDir: tmp })
    assert.equal(commands.length, 2, '只注册 chat / save 两个命令（旧 /fangcun-plan* 已退场）')
    const chatCommand = commands.find((d) => d.name === 'fangcun-chat')
    assert.ok(chatCommand, '聊天命令要注册')

    const reply = await chatCommand.handler({ rawInput: '--new demo 现在卡在哪' })
    assert.equal(reply.kind, 'success', JSON.stringify(reply))
    assert.equal(created.length, 1, '只建一个项目会话')
    const opts = created[0]
    assert.match(opts.sessionId, /^fangcun-chat-/, '会话 id 必须能看出是项目聊天')
    assert.equal(opts.meta.cwd, path.resolve(repo), '会话落在项目仓库')
    assert.equal(opts.meta.agentPreset, 'standard', '用宿主默认 Agent 档，不用派单专属档')
    assert.equal(opts.agentOptions.provider, 'p')
    assert.equal(opts.agentOptions.model, 'm')
    assert.equal(followups.length, 1)
    assert.match(followups[0].content[0].text, /fangcun_context/)
    assert.match(followups[0].content[0].text, /fangcun_memory_briefing/)
    assert.match(followups[0].content[0].text, /现在卡在哪/)
    assert.equal(followups[0].source.kind, 'user')
    assert.deepEqual(titles, ['聊项目 · demo'])
    assert.equal(attached.length, 1)
    assert.equal(attached[0][0], path.resolve(repo))
    assert.equal(attached[0][1], opts.sessionId)
    assert.deepEqual(flushed, [opts.sessionId])

    const mapFile = path.join(tmp, '.dsh-chat', 'sessions.jsonl')
    assert.ok(fs.existsSync(mapFile), '会话 id ↔ 项目映射要写进数据根')
    const rows = fs.readFileSync(mapFile, 'utf-8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(rows.length, 1)
    assert.equal(rows[0].project, 'demo')
    assert.equal(rows[0].sessionId, opts.sessionId)
    assert.equal(rows[0].cwd, path.resolve(repo))
    assert.equal(rows[0].title, '聊项目 · demo')

    // 续开（--resume）：先从映射找本项目会话，再经 agents.resume 或已 live 的 agent 投递；
    // 不新建会话、不新建第三处 agents.create。
    const resumedReply = await chatCommand.handler({ rawInput: '--resume demo 接着聊入口' })
    assert.equal(resumedReply.kind, 'success', JSON.stringify(resumedReply))
    assert.equal(created.length, 1, '--resume 不许新建会话')
    assert.equal(resumed.length, 1)
    assert.equal(resumed[0].resumeSessionId, opts.sessionId)
    assert.equal(followups.length, 2)
    assert.match(followups[1].content[0].text, /fangcun_context/)
    assert.match(followups[1].content[0].text, /接着聊入口/)
    assert.equal(followups[1].source.kind, 'user')
    const liveReply = await chatCommand.handler({ rawInput: '--resume demo 再补一句' })
    assert.equal(liveReply.kind, 'success', JSON.stringify(liveReply))
    assert.equal(resumed.length, 1, '已 live 的会话直接复用，不再 resume 一次')
    assert.equal(followups.length, 3)
    assert.match(followups[2].content[0].text, /再补一句/)
    const noMap = await chatCommand.handler({ rawInput: '--resume nope 聊点' })
    assert.equal(noMap.kind, 'error')
    assert.match(noMap.text, /还没有「nope」/)
    const bothFlags = await chatCommand.handler({ rawInput: '--new --resume demo hi' })
    assert.equal(bothFlags.kind, 'error')
    assert.match(bothFlags.text, /不能同时用/)

    // 2026-12-17：只认 kind 对得上的映射 —— 只有规划会话时，/fangcun-chat --resume
    // 不能把规划会话劫来聊项目（picker 的 preferredKind 只是优先，不是过滤）。
    const mapBeforeOnlyPlan = fs.readFileSync(mapFile, 'utf-8')
    fs.appendFileSync(mapFile, JSON.stringify({
      at: new Date().toISOString(), sessionId: 'fangcun-plan-onlyplan-x1', project: 'onlyplan',
      title: '规划 · onlyplan', cwd: path.resolve(tmp), kind: 'plan',
    }) + '\n', 'utf8')
    const chatNoChat = await chatCommand.handler({ rawInput: '--resume onlyplan 聊两句' })
    assert.equal(chatNoChat.kind, 'error', '只有规划会话时不许被 --resume 聊天劫走')
    assert.match(chatNoChat.text, /还没有「onlyplan」的聊项目会话/)
    assert.equal(resumed.length, 1, '不许 resume 规划会话')
    fs.writeFileSync(mapFile, mapBeforeOnlyPlan, 'utf8')

    const missing = await chatCommand.handler({ rawInput: '--new' })
    assert.equal(missing.kind, 'error', '--new 没项目 id 不许瞎建')
    assert.equal(created.length, 1, '缺参数不调用 agents.create')

  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('㉑ 筹划面板后端：状态 / 点选与否定 / 唤醒同一个会话 / 同源闸', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fangcun-shape-api-'))
  const followups = []
  const resumed = []
  const liveAgents = new Map()
  const fakeRoot = {
    effect(fn) { fn() },
    on() { return () => {} },
    inject(list, cb) {
      if (list.includes('commands')) {
        cb({ commands: { register: () => () => {} }, effect: (fn) => { fn() } })
        return
      }
      if (list.includes('webServer')) {
        cb({ webServer: { register: () => () => {} }, effect: (fn) => { fn() } })
        return
      }
      cb({ effect: (fn) => { fn() } })
    },
    get(name) {
      if (name === 'agents') {
        return {
          create: async () => { throw new Error('筹划面板不该新建会话') },
          get: (id) => liveAgents.get(id),
          resume: async (opts) => {
            resumed.push(opts)
            const agent = {
              session: { id: opts.resumeSessionId },
              followup: (m) => { followups.push(m) },
            }
            liveAgents.set(opts.resumeSessionId, agent)
            return { agent }
          },
        }
      }
      if (name === 'agentPresets') return { defaultId: 'standard', mount: async () => {} }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      if (name === 'sessionTitle') return { rename: () => {} }
      if (name === 'workspaceRegistry') return { resolveByPath: async () => ({ attachSession: async () => {} }) }
      if (name === 'sessions') return { flush: async () => {} }
      if (name === 'tools') return { register: () => () => {} }
      if (name === 'systemPrompt') return { section: () => () => {}, context: () => () => {} }
      return undefined
    },
    logger: { warn() {} },
  }
  const id = 'sh-api-1'
  const rec = normalizeShapeRecord({
    id,
    title: '接口测试',
    idea: '做一个一屏看施工进度的小工具',
    status: 'talking',
    rounds: [{
      id: 'q1',
      question: '先给谁用？',
      options: [{ key: 'A', title: '项目经理' }, { key: 'B', title: '班组长' }],
      answer: null,
    }],
    rejected: [],
    open: [],
    doc: null,
    sheet: null,
  }, id)
  writeShapeRecord(tmp, rec)
  attachShapeSession(tmp, { sessionId: 'sess-shape-api', recordId: id, title: '筹划 · 接口测试', cwd: tmp })
  try {
    mod.default.apply(fakeRoot, { dataDir: tmp })
    const route = mod.ROUTES.find((r) => r.path === '/fangcun/api/shape')
    assert.ok(route, '筹划面板后端路由必须注册')
    const call = async (req) => {
      let body = ''
      const res = { statusCode: 0, setHeader() {}, end(s) { body = String(s) } }
      await route.handler(req, res)
      return { status: res.statusCode, json: body ? JSON.parse(body) : null }
    }
    const getReq = (extra = {}) => ({
      method: 'GET', url: '/fangcun/api/shape?sessionId=sess-shape-api',
      socket: { remoteAddress: '127.0.0.1' }, headers: {}, ...extra,
    })
    const postReq = (body, headers = {}) => ({
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:51868', 'content-type': 'application/json', ...headers },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
    })

    let r = await call(getReq())
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.active, true)
    assert.equal(r.json.recordId, id)
    assert.equal(r.json.question.id, 'q1')
    assert.equal(r.json.question.options.length, 2)

    r = await call(getReq({ url: '/fangcun/api/shape?sessionId=someone-else' }))
    assert.equal(r.status, 200)
    assert.equal(r.json.active, false)

    // 否定：一点就记，不叫醒模型；理由可空
    r = await call(postReq({ sessionId: 'sess-shape-api', action: 'reject', optionKey: 'B' }))
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.woke, false)
    assert.equal(r.json.state.rejected[0].key, 'B')
    assert.equal(r.json.state.rejected[0].reason, '')
    assert.equal(followups.length, 0, '否定不叫醒模型')

    // 点选：写回记录 + 把用户动作投回同一个会话
    r = await call(postReq({ sessionId: 'sess-shape-api', action: 'pick', optionKey: 'A' }))
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.woke, true)
    assert.equal(followups.length, 1)
    const msg = String(followups[0].content[0].text)
    assert.match(msg, /用户选了：A「项目经理」/)
    assert.match(msg, /已经被否掉的（不要重复摆）/)
    assert.match(msg, /班组长/)
    assert.match(msg, /fangcun_shape_ask/)
    assert.equal(followups[0].role, 'user')
    assert.equal(resumed.length, 1, '冷会话用宿主 resume 续上')
    assert.equal(resumed[0].resumeSessionId, 'sess-shape-api')
    assert.equal(resumed[0].agentOptions?.provider, 'p', '续开也要带当前模型，不能空手恢复')
    assert.equal(resumed[0].agentOptions?.model, 'm')
    assert.equal(typeof resumed[0].setup, 'function', '续开也要装配预设，否则恢复后没有可用工具')

    r = await call(getReq())
    assert.equal(r.json.question, null)
    assert.equal(r.json.lastAnswerKind, 'pick')
    const saved = readShapeRecord(tmp, id)
    assert.equal(saved.record.rounds[0].answer.kind, 'pick')
    assert.equal(saved.record.rounds[0].answer.keys[0], 'A')

    // 输入与安全闸
    r = await call(getReq({ socket: { remoteAddress: '10.0.0.8' } }))
    assert.equal(r.status, 403)
    r = await call(getReq({ url: '/fangcun/api/shape' }))
    assert.equal(r.status, 400)
    r = await call(postReq({ sessionId: 'sess-shape-api', action: 'pick', optionKey: 'A' }, { origin: 'http://evil.example' }))
    assert.equal(r.status, 403)
    r = await call(postReq({ sessionId: 'sess-shape-api', action: 'pick', optionKey: 'A' }, { 'content-type': 'text/plain' }))
    assert.equal(r.status, 415)
    r = await call(postReq({ sessionId: 'sess-shape-api', action: 'nonsense' }))
    assert.equal(r.status, 400)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('㉒ fc-plan mode:shape：按筹划记录开筹划会话，不读项目上下文 / 卡 / 问卷', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fangcun-shape-dispatch-'))
  const dataDir = path.join(home, 'fangcun')
  fs.mkdirSync(path.join(dataDir, 'task-data', '筹划'), { recursive: true })
  fs.mkdirSync(path.join(dataDir, '.dispatch-dsh'), { recursive: true })
  const secret = 'e'.repeat(64)
  const secretPath = path.join(home, 'dispatch-secret')
  fs.writeFileSync(secretPath, secret + '\n', 'utf-8')
  const prevEnv = {
    DSH_HOME: process.env.DSH_HOME,
    FANGCUN_DATA_DIR: process.env.FANGCUN_DATA_DIR,
    FC_DISPATCH_SECRET_PATH: process.env.FC_DISPATCH_SECRET_PATH,
  }
  process.env.DSH_HOME = home
  process.env.FANGCUN_DATA_DIR = dataDir
  process.env.FC_DISPATCH_SECRET_PATH = secretPath
  const recordId = 'sh-dispatch-1'
  const rec = normalizeShapeRecord({
    id: recordId,
    title: '施工调度小工具',
    idea: '做一个把施工进度一屏看清的本地小工具',
    status: 'draft',
    rounds: [],
    rejected: [],
    open: [],
    doc: null,
    sheet: null,
  }, recordId)
  writeShapeRecord(dataDir, rec)
  const created = []
  const resumed = []
  const followups = []
  const fakeRoot = {
    effect(fn) { fn() },
    on() { return () => {} },
    inject(list, cb) {
      if (list.includes('commands')) {
        cb({ commands: { register: () => () => {} }, effect: (fn) => { fn() } })
        return
      }
      if (list.includes('webServer')) {
        cb({ webServer: { register: () => () => {} }, effect: (fn) => { fn() } })
        return
      }
      cb({ effect: (fn) => { fn() } })
    },
    get(name) {
      if (name === 'agents') {
        return {
          create: async (opts) => {
            created.push(opts)
            if (typeof opts.setup === 'function') await opts.setup({ stub: 'agentCtx' })
            const agent = {
              id: opts.sessionId,
              session: { id: opts.sessionId, header: { cwd: opts && opts.meta && opts.meta.cwd } },
              followup: (m) => { followups.push(m) },
            }
            return { agent }
          },
          get: () => undefined,
          resume: async (opts) => {
            resumed.push(opts)
            const agent = {
              session: { id: opts.resumeSessionId },
              followup: (m) => { followups.push(m) },
            }
            return { agent }
          },
        }
      }
      if (name === 'agentPresets') return { defaultId: 'standard', mount: async () => {} }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      if (name === 'sessionTitle') return { rename: () => {} }
      if (name === 'workspaceRegistry') return { resolveByPath: async () => ({ attachSession: async () => {} }) }
      if (name === 'sessions') return { flush: async () => {} }
      if (name === 'tools') return { register: () => () => {} }
      if (name === 'systemPrompt') return { section: () => () => {}, context: () => () => {} }
      return undefined
    },
    logger: { warn() {} },
  }
  const dir = path.join(dataDir, '.dispatch-dsh')
  fs.writeFileSync(path.join(dir, 'dispatch-settings.json'),
    JSON.stringify({ enabled: true, cooldownSec: 0, dailyCap: 0, concurrency: 1 }), 'utf-8')
  const body = `<!-- fc-plan v1\nmode: shape\nid: ${recordId}\n-->`
  const at = '2026-12-22T03:00:00.000Z'
  const sig = signDispatch(secret, {
    source: 'gui', project: recordId, at, kind: 'plan',
    nonce: 'd'.repeat(32), chars: body.length, missing: [], body,
  })
  const file = `dispatch-${recordId}-20261222030000.md`
  fs.writeFileSync(path.join(dir, file), [
    '<!-- fangcun-dispatch v1',
    `project: ${recordId}`,
    `at: ${at}`,
    'kind: plan',
    'source: gui',
    `nonce: ${'d'.repeat(32)}`,
    `sig: ${sig}`,
    `chars: ${body.length}`,
    '-->',
    '',
    body,
  ].join('\n'), 'utf-8')
  const wait = async (cond, timeout = 4000) => {
    const end = Date.now() + timeout
    while (Date.now() < end) {
      if (cond()) return true
      await new Promise((r) => setTimeout(r, 25))
    }
    return false
  }
  try {
    mod.default.apply(fakeRoot, { dataDir })
    assert.ok(await wait(() => followups.length >= 1 && created.length >= 1), '筹划派单应开筹划会话')
    assert.ok(await wait(() => !fs.existsSync(path.join(dir, file))), '筹划派单成功后必须删掉')
    assert.equal(created.length, 1)
    assert.match(String(created[0].sessionId), /^fangcun-shape-/)
    assert.equal(String(created[0].meta && created[0].meta.cwd).replace(/\\/g, '/'),
      dataDir.replace(/\\/g, '/'), '筹划会话的 cwd 是数据根，不是项目仓库')
    const prompt = String(followups[0].content[0].text || '')
    assert.match(prompt, /用户第一句原文：做一个把施工进度一屏看清的本地小工具/)
    assert.match(prompt, /fangcun_shape_ask/)
    assert.match(prompt, /fangcun_shape_finalize/)
    assert.match(prompt, /不要调用 fangcun_context/)
    assert.match(prompt, /不要用 fangcun_write 建卡/)
    assert.match(prompt, /task-data\/筹划\/sh-dispatch-1\.json/)
    assert.ok(!/fangcun_context（project=/.test(prompt), '筹划不按项目上下文包抓材料')
    assert.ok(!/agent 上下文包|未结卡|卡清单/.test(prompt), '筹划 prompt 不把卡 / 上下文包当输入')

    const bindings = JSON.parse(fs.readFileSync(path.join(dataDir, '.dsh-chat', 'shape-sessions.json'), 'utf8'))
    assert.equal(bindings.length, 1)
    assert.equal(bindings[0].recordId, recordId)
    assert.equal(bindings[0].sessionId, created[0].sessionId)
    const saved = readShapeRecord(dataDir, recordId)
    assert.equal(saved.record.status, 'talking', '会话打开后筹划记录从草稿变成已发起')
    assert.equal(saved.record.sessionId, created[0].sessionId)

    // 同一间筹划再次派单（例如想法页点“继续”）：必须续开原会话，不再新建
    const at2 = '2026-12-22T03:01:00.000Z'
    const nonce2 = 'f'.repeat(32)
    const sig2 = signDispatch(secret, {
      source: 'gui', project: recordId, at: at2, kind: 'plan',
      nonce: nonce2, chars: body.length, missing: [], body,
    })
    const file2 = `dispatch-${recordId}-20261222030100.md`
    fs.writeFileSync(path.join(dir, file2), [
      '<!-- fangcun-dispatch v1',
      `project: ${recordId}`,
      `at: ${at2}`,
      'kind: plan',
      'source: gui',
      `nonce: ${nonce2}`,
      `sig: ${sig2}`,
      `chars: ${body.length}`,
      '-->',
      '',
      body,
    ].join('\n'), 'utf-8')
    assert.ok(await wait(() => followups.length >= 2, 10000), '再次派单应把接力消息投进原筹划会话')
    assert.equal(created.length, 1, '同一筹划再次派单不新建会话')
    assert.equal(resumed.length, 1, '冷恢复走 agents.resume')
    assert.equal(resumed[0].resumeSessionId, created[0].sessionId)
    assert.equal(resumed[0].agentOptions?.provider, 'p', '续开带当前模型')
    assert.equal(resumed[0].agentOptions?.model, 'm')
    assert.equal(typeof resumed[0].setup, 'function', '续开按会话装配预设')
    assert.match(String(followups[1].content[0].text || ''), /接上一轮继续/, '再次派单只发接力提示，不从头重问')
    assert.ok(await wait(() => !fs.existsSync(path.join(dir, file2))), '第二次派单成功后也要删派单文件')
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(home, { recursive: true, force: true })
  }
})

// ── ⑲ 项目聊/规划按钮后端（2026-12-16 晚 · 用户：「做个按钮很难吗？」）──
test('⑲ 项目聊/规划按钮后端：列项目、新开、续开、本机同源闸', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fangcun-project-chat-'))
  const repo = path.join(tmp, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  fs.writeFileSync(path.join(tmp, 'registry.yaml'), '- id: demo\n  name: 示例项目\n  repo: "' + repo.replace(/\\/g, '\\\\') + '"\n', 'utf8')
  const created = []
  const resumed = []
  const followups = []
  const liveAgents = new Map()
  const commands = []
  try {
    const fakeRoot = {
      effect(fn) { fn() },
      on() { return () => {} },
      inject(list, cb) {
        if (list.includes('commands')) {
          cb({
            commands: { register: (def) => { commands.push(def); return () => {} } },
            effect: (fn) => { fn() },
          })
          return
        }
        if (list.includes('webServer')) {
          cb({ webServer: { register: () => () => {} }, effect: (fn) => { fn() } })
          return
        }
        cb({ effect: (fn) => { fn() } })
      },
      get(name) {
        if (name === 'agents') {
          return {
            create: async (opts) => {
              created.push(opts)
              const agent = {
                session: { id: opts.sessionId, meta: opts.meta },
                followup: (m) => { followups.push(m) },
              }
              return { agent }
            },
            get: (id) => liveAgents.get(id),
            resume: async (opts) => {
              resumed.push(opts)
              const agent = {
                session: { id: opts.resumeSessionId },
                followup: (m) => { followups.push(m) },
              }
              liveAgents.set(opts.resumeSessionId, agent)
              return { agent }
            },
          }
        }
        if (name === 'agentPresets') return { defaultId: 'standard', mount: async () => {} }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
        if (name === 'sessionTitle') return { rename: () => {} }
        if (name === 'workspaceRegistry') return { resolveByPath: async () => ({ attachSession: async () => {} }) }
        if (name === 'sessions') return { flush: async () => {} }
        if (name === 'tools') return { register: () => () => {} }
        if (name === 'systemPrompt') return { section: () => () => {}, context: () => () => {} }
        return undefined
      },
      logger: { warn() {} },
    }
    mod.default.apply(fakeRoot, { dataDir: tmp })
    await withPlanningPipe({}, async (fakePlanning) => {
    const route = mod.ROUTES.find((r) => r.path === '/fangcun/api/project-chat')
    assert.ok(route, '必须注册项目会话按钮后端路由')
    const call = async (req) => {
      let body = ''
      const res = { statusCode: 0, setHeader() {}, end(s) { body = String(s) } }
      await route.handler(req, res)
      return { status: res.statusCode, json: body ? JSON.parse(body) : null }
    }
    const getReq = (extra = {}) => ({
      method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: {}, ...extra,
    })
    const postReq = (body, headers = {}) => ({
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:51868', 'content-type': 'application/json', ...headers },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
    })

    let r = await call(getReq())
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.ok, true)
    assert.equal(r.json.projects.length, 1)
    assert.equal(r.json.projects[0].id, 'demo')
    assert.equal(r.json.projects[0].name, '示例项目', '界面显示中文项目名，不是 id')
    assert.equal(r.json.projects[0].chat, false)
    assert.equal(r.json.projects[0].plan, false)

    // 新开聊项目：走与命令同一条 openProjectSession，写映射并返回 sessionId（界面再 openSession）
    r = await call(postReq({ project: 'demo', mode: 'chat', resume: false }))
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.ok, true)
    assert.equal(r.json.mode, 'chat')
    assert.equal(r.json.resumed, false)
    assert.match(r.json.title, /聊项目 · 示例项目/)
    const chatId = r.json.sessionId
    assert.equal(created.length, 1)
    assert.match(chatId, /^fangcun-chat-/)
    assert.equal(followups.length, 1)
    assert.match(followups[0].content[0].text, /fangcun_context/)
    assert.match(followups[0].content[0].text, /你正在和用户聊方寸项目「示例项目」/)
    assert.ok(!/你正在和用户聊方寸项目「demo」/.test(followups[0].content[0].text), '提示词展示名用中文项目名')

    r = await call(getReq())
    assert.equal(r.json.projects[0].chat, true)
    assert.equal(r.json.projects[0].plan, false)

    // 续开聊项目：从同一映射找 sessionId，host resume 后把聊天消息投进去
    r = await call(postReq({ project: 'demo', mode: 'chat', resume: true }))
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.sessionId, chatId)
    assert.equal(r.json.resumed, true)
    assert.equal(resumed.length, 1)
    assert.equal(resumed[0].resumeSessionId, chatId)
    assert.equal(followups.length, 2)

    // 2026-12-23（用户：只点按钮不敲命令 + 显示中文项目名）：
    // 面板「规划」按钮直接开新规划对话（与方寸规划页 mode:chat 同一套提示词），不再走旧控制面回合。
    r = await call(postReq({ project: 'demo', mode: 'plan', resume: false }))
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.match(r.json.title, /规划 · 示例项目/)
    const planId = r.json.sessionId
    assert.equal(created.length, 2)
    assert.match(planId, /^fangcun-plan-/)
    assert.match(followups[2].content[0].text, /你正在和用户一起做方寸项目「示例项目」的规划/)
    assert.match(followups[2].content[0].text, /fangcun_context/)
    assert.ok(!/fangcun_plan_submit|方寸规划回合/.test(followups[2].content[0].text), '按钮规划不是旧控制面回合')
    assert.equal(created[1].meta.cwd, path.resolve(repo), '规划对话会话落在项目仓库，读得到需求/现状包')

    r = await call(getReq())
    assert.equal(r.json.projects[0].chat, true)
    assert.equal(r.json.projects[0].plan, true)

    r = await call(postReq({ project: 'demo', mode: 'plan', resume: true }))
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.sessionId, planId, '规划续开必须选 kind=plan 的映射，不拿聊项目会话凑')
    assert.equal(resumed.length, 2)
    assert.match(followups[3].content[0].text, /你正在和用户一起做方寸项目「示例项目」的规划/)
    assert.equal(fakePlanning.calls.length, 0, '按钮规划不再碰旧 planning_round_open 控制面')

    // 输入与安全闸
    r = await call(postReq({ project: 'nope', mode: 'chat' }))
    assert.equal(r.status, 400)
    assert.match(r.json.error, /没登记过项目/)
    r = await call(postReq({ project: 'demo', mode: 'other' }))
    assert.equal(r.status, 400)
    assert.match(r.json.error, /mode 只能是/)
    r = await call(postReq({ project: 'demo' }, { 'content-type': 'text/plain' }))
    assert.equal(r.status, 415)
    r = await call(postReq({ project: 'demo' }, { origin: 'http://evil.example' }))
    assert.equal(r.status, 403)
    r = await call(getReq({ socket: { remoteAddress: '10.0.0.8' } }))
    assert.equal(r.status, 403)
    r = await call({ ...postReq({ project: 'demo' }), method: 'DELETE' })
    assert.equal(r.status, 405)
    })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// ── ⑲c 「让 DSH 做规划」按钮：mode: chat 开规划对话会话，不开回合、不碰控制面 ──
test('⑲c fc-plan mode:chat：开规划对话会话，读项目上下文；不开规划回合、不写旧任务书', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fangcun-plan-chat-'))
  const dataDir = path.join(home, 'fangcun')
  const repo = path.join(home, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'registry.yaml'),
    '- id: demo\n  repo: "' + repo.replace(/\\/g, '\\\\') + '"\n', 'utf-8')
  const secret = 'e'.repeat(64)
  const secretPath = path.join(home, 'dispatch-secret')
  fs.writeFileSync(secretPath, secret + '\n', 'utf-8')
  const prevEnv = {
    DSH_HOME: process.env.DSH_HOME,
    FANGCUN_DATA_DIR: process.env.FANGCUN_DATA_DIR,
    FC_DISPATCH_SECRET_PATH: process.env.FC_DISPATCH_SECRET_PATH,
  }
  process.env.DSH_HOME = home
  process.env.FANGCUN_DATA_DIR = dataDir
  process.env.FC_DISPATCH_SECRET_PATH = secretPath
  const created = []
  const followups = []
  const teamSets = []
  const fakeRoot = {
    effect(fn) { fn() },
    on() { return () => {} },
    inject(list, cb) {
      if (list.includes('commands')) {
        cb({ commands: { register: () => () => {} }, effect: (fn) => { fn() } })
        return
      }
      if (list.includes('webServer')) {
        cb({ webServer: { register: () => () => {} }, effect: (fn) => { fn() } })
        return
      }
      cb({ effect: (fn) => { fn() } })
    },
    get(name) {
      if (name === 'agents') {
        return {
          create: async (opts) => {
            created.push(opts)
            if (typeof opts.setup === 'function') await opts.setup({ stub: 'agentCtx' })
            const agent = {
              id: opts.sessionId,
              session: { id: opts.sessionId, header: { cwd: opts && opts.meta && opts.meta.cwd } },
              followup: (m) => { followups.push(m) },
            }
            return { agent }
          },
          get: () => undefined,
          resume: async () => { throw new Error('本测试不需要 resume') },
        }
      }
      if (name === 'agentPresets') return { defaultId: 'standard', mount: async () => {} }
      if (name === 'agentTeams') return { isEnabled: () => false, setEnabled: async (agent, want) => { teamSets.push({ id: agent && agent.id, want }) } }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      if (name === 'sessionTitle') return { rename: () => {} }
      if (name === 'workspaceRegistry') return { resolveByPath: async () => ({ attachSession: async () => {} }) }
      if (name === 'sessions') return { flush: async () => {} }
      if (name === 'tools') return { register: () => () => {} }
      if (name === 'systemPrompt') return { section: () => () => {}, context: () => () => {} }
      return undefined
    },
    logger: { warn() {} },
  }
  const dir = path.join(dataDir, '.dispatch-dsh')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'dispatch-settings.json'),
    JSON.stringify({ enabled: true, cooldownSec: 0, dailyCap: 0, concurrency: 1 }), 'utf-8')
  const body = '<!-- fc-plan v1\nmode: chat\nfocus: 这个项目现在最该先做什么？\n-->'
  const at = '2026-12-19T20:00:00.000Z'
  const sig = signDispatch(secret, {
    source: 'gui', project: 'demo', at, kind: 'plan',
    nonce: 'f'.repeat(32), chars: body.length, missing: [], body,
  })
  const file = 'dispatch-demo-20261219200000.md'
  fs.writeFileSync(path.join(dir, file), [
    '<!-- fangcun-dispatch v1',
    'project: demo',
    `at: ${at}`,
    'kind: plan',
    'source: gui',
    `nonce: ${'f'.repeat(32)}`,
    `sig: ${sig}`,
    `chars: ${body.length}`,
    '-->',
    '',
    body,
  ].join('\n'), 'utf-8')
  const wait = async (cond, timeout = 4000) => {
    const end = Date.now() + timeout
    while (Date.now() < end) {
      if (cond()) return true
      await new Promise((r) => setTimeout(r, 25))
    }
    return false
  }
  try {
    await withPlanningPipe({}, async (fakePlanning) => {
      mod.default.apply(fakeRoot, { dataDir })
      assert.ok(await wait(() => followups.length >= 1 && created.length >= 1), '规划对话派单应开会话')
      assert.ok(await wait(() => !fs.existsSync(path.join(dir, file))), '派单成功后必须删掉')
      assert.ok(created.every((c) => /^fangcun-plan-/.test(String(c.sessionId))))
      const prompt = String(followups[0].content[0].text || '')
      assert.match(prompt, /一起做方寸项目「demo」的规划/)
      assert.match(prompt, /fangcun_context（project="demo"）/)
      assert.match(prompt, /fangcun_memory_briefing（project="demo"）/)
      assert.match(prompt, /一次只问一个/)
      assert.match(prompt, /不要问“全项目还是定向”/)
      assert.match(prompt, /用户明确同意后/)
      assert.match(prompt, /fangcun_write/)
      assert.match(prompt, /用户想先说的：这个项目现在最该先做什么？/)
      assert.ok(!/fangcun_plan_submit|fangcun_plan_state|方寸规划回合/.test(prompt), '规划对话不是控制面回合')
      assert.ok(!/方寸派单/.test(prompt), 'chat 标记不许落回旧派单任务书')
      assert.equal(fakePlanning.calls.filter((c) => c.name === 'planning_round_open').length, 0,
        '规划对话不许开控制面回合')
      // 2026-12-19 晚：规划会话开专家团（Agent Teams）、叠加全部现有材料、带硬输出标准
      assert.ok(teamSets.some((t) => t.want === true), '宿主有 agentTeams 时规划会话默认开专家团')
      assert.match(prompt, /Agent Teams/)
      assert.match(prompt, /产品\/用户信号/)
      assert.match(prompt, /每一路必须说出它抓到的具体错/)
      // 这里的 dataDir 是临时绝对路径（比仓路径长），先把数据根路径折成占位符再数字数，
      // 与 test/chat.test.mjs 的固定短路径紧上限 1350 对齐（字数守卫不该被用户目录长度影响）。
      const dirFwd = dataDir.replace(/\\/g, '/')
      const norm = prompt.split(dirFwd).join('<DATA>')
      assert.ok(norm.length <= 1350, '规划对话 prompt 必须保持瘦身：' + norm.length + ' 字（原始 ' + prompt.length + ' 字）')
      assert.match(prompt, new RegExp('task-data/需求/demo\\.md'))
      assert.match(prompt, /只有两种合法形状/)
      assert.match(prompt, /现在不值得规划/)
    })
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(home, { recursive: true, force: true })
  }
})

// ── ⑳ Agent Teams：DSH“聊项目”面板的可选开关（2026-12-19 · 问卷 1219-dsh-agent-team S1）──
//
// 用户改答：不改方寸设置页，直接在 DSH 调方寸任务时按需选开“智能体团队协作”。
// 这里钉的是硬边界：
//   ① 新开 / 续开会话时，`agentTeams: true/false` 必须在 `followup` **之前**落好
//      （与权限档同一原则：先设模式，再开跑）；已一致就不重复写。
//   ② 宿主没有 `agentTeams` 服务却要开 → 明说失败、不投递、不建会话（不许假装成功）。
//   ③ 能力现状要能从 GET /fangcun/api/project-chat 与 health 读出来。
test('⑳ 项目会话可按需开启 DSH Agent Teams：先于 followup、能力缺失明说失败', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fangcun-agent-team-'))
  const repo = path.join(tmp, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  fs.writeFileSync(path.join(tmp, 'registry.yaml'), '- id: demo\n  repo: "' + repo.replace(/\\/g, '\\\\') + '"\n', 'utf8')
  const created = []
  const resumed = []
  const followups = []
  const liveAgents = new Map()
  const teamState = new Map()
  const events = []
  let teamSupported = true
  try {
    const teamSvc = {
      isEnabled: (agent) => teamState.get(agent) === true,
      setEnabled: async (agent, enabled) => {
        if (!teamSupported) throw new Error('TEAM_DISABLED')
        events.push(['team', agent.id, enabled])
        teamState.set(agent, enabled)
      },
    }
    const makeAgent = (id, meta) => {
      const agent = {
        id,
        session: { id, meta },
        followup: (m) => {
          events.push(['followup', id])
          followups.push(m)
        },
      }
      teamState.set(agent, false)
      liveAgents.set(id, agent)
      return agent
    }
    const fakeRoot = {
      effect(fn) { fn() },
      on() { return () => {} },
      inject(list, cb) {
        if (list.includes('commands')) {
          cb({ commands: { register: () => () => {} }, effect: (fn) => { fn() } })
          return
        }
        if (list.includes('webServer')) {
          cb({ webServer: { register: () => () => {} }, effect: (fn) => { fn() } })
          return
        }
        cb({ effect: (fn) => { fn() } })
      },
      get(name) {
        if (name === 'agents') {
          return {
            create: async (opts) => {
              created.push(opts)
              return { agent: makeAgent(opts.sessionId, opts.meta) }
            },
            get: (id) => liveAgents.get(id),
            resume: async (opts) => {
              resumed.push(opts)
              return { agent: makeAgent(opts.resumeSessionId) }
            },
          }
        }
        if (name === 'agentTeams') return teamSupported ? teamSvc : undefined
        if (name === 'agentPresets') return { defaultId: 'standard', mount: async () => {} }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
        if (name === 'sessionTitle') return { rename: () => {} }
        if (name === 'workspaceRegistry') return { resolveByPath: async () => ({ attachSession: async () => {} }) }
        if (name === 'sessions') return { flush: async () => {} }
        if (name === 'tools') return { register: () => () => {} }
        if (name === 'systemPrompt') return { section: () => () => {}, context: () => () => {} }
        return undefined
      },
      logger: { warn() {} },
    }
    mod.default.apply(fakeRoot, { dataDir: tmp })
    assert.equal(mod.collectHealth().agentTeams.available, true, 'health 要能读出宿主 Agent Teams 可用')

    const route = mod.ROUTES.find((r) => r.path === '/fangcun/api/project-chat')
    const call = async (req) => {
      let body = ''
      const res = { statusCode: 0, setHeader() {}, end(s) { body = String(s) } }
      await route.handler(req, res)
      return { status: res.statusCode, json: body ? JSON.parse(body) : null }
    }
    const getReq = (extra = {}) => ({
      method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: {}, ...extra,
    })
    const postReq = (body, headers = {}) => ({
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:51868', 'content-type': 'application/json', ...headers },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
    })

    // GET 要把能力现状带给界面（界面据此决定复选框能不能勾）
    let r = await call(getReq())
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.agentTeams.available, true, 'GET 要报 agentTeams 可用')
    assert.equal(r.json.agentTeams.error, '')

    // 新开聊项目 + 勾选：team 必须在 followup 之前
    r = await call(postReq({ project: 'demo', mode: 'chat', resume: false, agentTeams: true }))
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.ok, true)
    assert.equal(r.json.agentTeams.available, true)
    const chatId = r.json.sessionId
    assert.equal(created.length, 1)
    assert.deepEqual(
      events.filter((e) => e[1] === chatId),
      [['team', chatId, true], ['followup', chatId]],
      '必须先落 team/mode，再投第一条消息',
    )
    assert.equal(teamState.get(liveAgents.get(chatId)), true)

    // 续开 + 取消勾选：模式真的变了才写 setEnabled(false)
    r = await call(postReq({ project: 'demo', mode: 'chat', resume: true, agentTeams: false }))
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(teamState.get(liveAgents.get(chatId)), false, '续开时取消勾选要真的关闭 Team')
    assert.deepEqual(
      events.filter((e) => e[1] === chatId).slice(-2),
      [['team', chatId, false], ['followup', chatId]],
      '续开也要先改模式再投递',
    )
    const teamEventsBefore = events.filter((e) => e[0] === 'team').length
    r = await call(postReq({ project: 'demo', mode: 'chat', resume: true, agentTeams: false }))
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(events.filter((e) => e[0] === 'team').length, teamEventsBefore, '模式一致时不重复写 team/mode')

    // 参数守卫：agentTeams 只能是布尔值
    r = await call(postReq({ project: 'demo', mode: 'chat', agentTeams: 'yes' }))
    assert.equal(r.status, 400)
    assert.match(r.json.error, /布尔值/)
    assert.equal(created.length, 1, '参数不合法不许建会话')

    // 规划按钮同一条路：也按复选框落 Team，再投规划对话消息（不再走旧控制面回合）
    r = await call(postReq({ project: 'demo', mode: 'plan', resume: false, agentTeams: true }))
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.match(r.json.title, /规划 · demo/)
    const planId = r.json.sessionId
    assert.equal(created.length, 2)
    assert.deepEqual(
      events.filter((e) => e[1] === planId),
      [['team', planId, true], ['followup', planId]],
    )
    assert.match(followups[followups.length - 1].content[0].text, /fangcun_context/)
    assert.ok(!/方寸规划回合|fangcun_plan_submit/.test(followups[followups.length - 1].content[0].text))

    // 宿主没有 agentTeams 服务，且用户要开：明说失败，不建会话、不投递
    teamSupported = false
    r = await call(getReq())
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.agentTeams.available, false, '服务缺失要如实报不可用')
    assert.match(r.json.agentTeams.error, /agentTeams/)
    assert.equal(mod.collectHealth().agentTeams.available, false, 'health 同样要报不可用')
    const createdBefore = created.length
    const followupsBefore = followups.length
    r = await call(postReq({ project: 'demo', mode: 'chat', resume: false, agentTeams: true }))
    assert.equal(r.status, 400)
    assert.match(r.json.error, /agentTeams|智能体团队协作/)
    assert.equal(created.length, createdBefore, '服务缺失时不许建空会话')
    assert.equal(followups.length, followupsBefore, '服务缺失时不许投递')
    r = await call(postReq({ project: 'demo', mode: 'chat', resume: true, agentTeams: true }))
    assert.equal(r.status, 400)
    assert.match(r.json.error, /agentTeams/)
    assert.equal(followups.length, followupsBefore, '续开时服务缺失也不许投递')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
