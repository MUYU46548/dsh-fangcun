/**
 * P26 现场闸 · 纯逻辑 + 接线（2026-12-06）
 *
 * 为什么先测纯函数：钩子挂在宿主里，单元测试不该起真会话；但“判定”必须能直接断言。
 * 钉四件事：
 *  ① 绑定：cwd 落在登记 repo 下才算；司天 / 绒花墨坊这类别的项目也要能绑；
 *  ② 写前闸：绑定项目 + write/edit/multi_edit + 没读 fangcun_context → deny；
 *     记忆三刀 A（2026-12-14）：读过上下文但没按本项目读 fangcun_memory_briefing → deny（need-briefing）；
 *  ③ 阶段卡：stage_plan_propose 无 deck → deny；
 *  ④ turn-stopping：每 turn 最多 1 次，session 上限 3，回写/整理后不再 steer。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  bindProject, gateToolCall, isUnder, normalizePath,
  TurnStopTracker, FILE_WRITE_TOOLS, MEMORY_TOOL_SHORTS,
} from '../lib/gate.js'
import { projectReposOf } from '../lib/dispatch.js'
import { installSessionGate } from '../lib/sessionGate.js'

const PROJECTS = [
  { id: 'fangcun-base', repo: 'E:/CODE/CangKu/fangcun' },
  { id: 'sitian', repo: 'E:/CODE/CangKu/SiTian' },
  { id: 'ronghuamofang', repo: 'E:/CODE/CangKu/ronghuamofang' },
]

test('① 绑定：cwd 落在任意登记 repo 下都算（不只方寸自己）', () => {
  for (const p of PROJECTS) {
    const b = bindProject({ cwd: p.repo + '/sub/dir', projects: PROJECTS })
    assert.equal(b.bound, true, p.id)
    assert.equal(b.project, p.id)
    assert.equal(b.via, 'cwd')
  }
  assert.equal(bindProject({ cwd: 'E:/CODE/CangKu/fangcun-other', projects: PROJECTS }).bound, false)
  assert.equal(bindProject({ cwd: 'C:/Users/muyu', projects: PROJECTS }).bound, false)
  // Windows 大小写 / 反斜杠
  assert.equal(isUnder('E:\\CODE\\CANGKU\\SITIAN\\x', 'e:/code/cangku/sitian'), true)
  assert.equal(normalizePath('E:\\CODE\\CangKu\\fangcun\\'), 'e:/code/cangku/fangcun')
})

test('② 写前闸：只 deny 绑定项目；没读 context 不放行', () => {
  const base = { cwd: 'E:/CODE/CangKu/fangcun/desktop', projects: PROJECTS }
  for (const tool of ['write', 'edit', 'multi_edit']) {
    const bad = gateToolCall({ ...base, tool, contextLoaded: false })
    assert.equal(bad.kind, 'deny', tool)
    assert.equal(bad.info.code, 'need-context')
    const ok = gateToolCall({ ...base, tool, contextLoaded: true, briefingLoaded: true })
    assert.equal(ok.kind, 'allow', tool)
  }
  // 未绑定：零影响
  assert.equal(gateToolCall({ cwd: 'C:/tmp', projects: PROJECTS, tool: 'write', contextLoaded: false }).kind, 'allow')
  // 只读工具不受影响
  assert.equal(gateToolCall({ ...base, tool: 'read_file', contextLoaded: false }).kind, 'allow')
  assert.equal(FILE_WRITE_TOOLS.has('pwsh'), false, 'pwsh 分不出 ls/写文件，不许当成写闸')
})

// ── ②b 记忆三刀 A：读过上下文 ≠ 读过这个项目的规矩 ────────────────────
test('②b 记忆三刀 A：context 读了、briefing 没读 → need-briefing；两样都读才放行', () => {
  const base = { cwd: 'E:/CODE/CangKu/fangcun/desktop', projects: PROJECTS, tool: 'write' }

  // 两条都缺 → 先报 need-context（一次只砸一个错，别让人猜先补哪条）
  const bothMissing = gateToolCall({ ...base, contextLoaded: false, briefingLoaded: false })
  assert.equal(bothMissing.info.code, 'need-context')

  const need = gateToolCall({ ...base, contextLoaded: true, briefingLoaded: false })
  assert.equal(need.kind, 'deny')
  assert.equal(need.info.code, 'need-briefing')
  // reason 必须点名工具与项目 id（否则 agent 不知道去哪补）
  assert.match(need.reason, /fangcun_memory_briefing/)
  assert.match(need.reason, /fangcun-base/)
  assert.match(need.reason, /force: true/, '开关关着时要给出路')

  // 两样都真读过：放行
  assert.equal(gateToolCall({ ...base, contextLoaded: true, briefingLoaded: true }).kind, 'allow')

  // 未绑定：零影响（只拦绑定项目）
  assert.equal(gateToolCall({
    cwd: 'C:/tmp', projects: PROJECTS, tool: 'write', contextLoaded: true, briefingLoaded: false,
  }).kind, 'allow')

  // 只读工具不受影响
  assert.equal(gateToolCall({ ...base, tool: 'read_file', contextLoaded: true, briefingLoaded: false }).kind, 'allow')

  // 短名白名单：插件名与 MCP 归一短名都算；search / organize 不算“读过本项目规矩”
  assert.equal(MEMORY_TOOL_SHORTS.has('fangcun_memory_briefing'), true)
  assert.equal(MEMORY_TOOL_SHORTS.has('memory_briefing'), true)
  assert.equal(MEMORY_TOOL_SHORTS.has('fangcun_memory_search'), false)
  assert.equal(MEMORY_TOOL_SHORTS.has('fangcun_memory_organize'), false)
})

test('③ 阶段卡：无 deck → deny；有 deck → allow', () => {
  const base = { cwd: 'E:/CODE/CangKu/fangcun', projects: PROJECTS, tool: 'stage_plan_propose' }
  const bad = gateToolCall({ ...base, args: {} })
  assert.equal(bad.kind, 'deny')
  assert.equal(bad.info.code, 'need-deck')
  assert.equal(gateToolCall({ ...base, args: { deck: '已批准卷' } }).kind, 'allow')
  const viaWrite = gateToolCall({ ...base, tool: 'fangcun_write', args: { action: 'stage_plan_propose' } })
  assert.equal(viaWrite.kind, 'deny')
  assert.equal(viaWrite.info.code, 'need-deck')
})

// ══ ④ 开工头【2026-12-07 废除】══════════════════════════════════════════
// 暮雨原话：「开工头直接废除吧，感觉没什么用。」
//
// 三版都试过了，问题不在内容，在**时机**：会话刚建立时用户还没说要干什么，
// 插件却拿「项目最新一条日志的下一步」去注入 —— 实测用户在问 OB35 修改建议，
// 收到的却是「来自 OB37扩写 · 下一步：开始逐章扩写…」。模型会把别的活的指令当成本次目标。
// **项目级状态 ≠ 会话级上下文**，这是语义错位，不是措辞问题。
//
// 所以现在判据只有两条：
//   ① 会话建立时**一个字节都不许注入**（不再 buildHeaderInjection，也不再读方寸）；
//   ② 上下文一律按需 —— 由 agent 在**用户提出任务之后**自己调 `fangcun_context`。
test('④ 开工头已废除：会话建立时不许注入任何东西', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-noheader-'))
  fs.writeFileSync(path.join(tmp, 'registry.yaml'), [
    'members: []',
    'projects:',
    '  - id: fangcun-base',
    '    name: 方寸',
    '    repo: E:/CODE/CangKu/fangcun',
    'released: []',
  ].join('\n'), 'utf-8')

  const handlers = {}
  const root = { on(name, fn) { handlers[name] = fn; return () => { delete handlers[name] } } }
  const wrap = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })

  // 记账：会话建立时方寸到底有没有被读
  const touched = []
  const callTool = async (name) => {
    touched.push(name)
    if (name === 'list_logs') return wrap([{ id: 'log_1', title: 'OB37扩写', created: '2026-12-07T00:00:00Z' }])
    if (name === 'get_log') return wrap({ ok: true, nextSteps: '开始逐章扩写' })
    if (name === 'project_charter') return wrap({ ok: true, mission: '方寸' })
    return wrap({ ok: true })
  }

  const injected = []
  const agent = { session: { id: 's1', header: { cwd: 'E:/CODE/CangKu/fangcun/desktop' } }, inject(m) { injected.push(m) }, steer() {} }
  const ctl = installSessionGate(root, { dataDir: tmp, callTool, log: () => {} })

  // 三种来源都不许注入（尤其 startup —— 那正是注入错误内容的路径）
  for (const source of ['startup', 'resume', undefined]) {
    await handlers['agent/created']({ agent, source })
  }

  assert.equal(injected.length, 0, '会话建立时一个字节都不许注入')
  assert.equal(touched.length, 0, '会话建立时不许去读方寸（读了就会拿到"项目最新日志"= 别人的活）')

  // 钩子仍然注册着（只留痕），不是被删掉了 —— 删掉会让"为什么没注入"无从查起
  assert.equal(typeof handlers['agent/created'], 'function')

  ctl.dispose()
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('⑤ turn-stopping：每 turn 1 次、回写/整理后不再 steer、session 上限 3', () => {
  const tr = new TurnStopTracker({ maxPerSession: 3 })
  const ev = (sid, turn, name) => ({ type: 'tool/call', data: { turn, name } })
  tr.observe('s1', ev('s1', 1, 'write'))
  assert.equal(tr.shouldSteer('s1', 1), true)
  tr.markSteered('s1', 1)
  assert.equal(tr.shouldSteer('s1', 1), false, '同一 turn 不许第二次')

  tr.observe('s1', ev('s1', 2, 'edit'))
  tr.observe('s1', ev('s1', 2, 'fangcun_write')) // 回写卡了
  assert.equal(tr.shouldSteer('s1', 2), false, '回写后不 steer')

  tr.observe('s1', ev('s1', 3, 'write'))
  tr.observe('s1', ev('s1', 3, 'fangcun_memory_organize'))
  assert.equal(tr.shouldSteer('s1', 3), false, '调过 organize 不 steer')

  // 上面的 s1 已经用掉 1 次（turn 1）；换一个干净的 tracker 验“上限 3”
  const cap = new TurnStopTracker({ maxPerSession: 3 })
  cap.observe('c1', ev('c1', 4, 'write'))
  cap.observe('c1', ev('c1', 5, 'write'))
  cap.observe('c1', ev('c1', 6, 'write'))
  assert.equal(cap.shouldSteer('c1', 4), true)
  cap.markSteered('c1', 4)
  assert.equal(cap.shouldSteer('c1', 5), true)
  cap.markSteered('c1', 5)
  assert.equal(cap.shouldSteer('c1', 6), true)
  cap.markSteered('c1', 6)
  cap.observe('c1', ev('c1', 7, 'write'))
  assert.equal(cap.shouldSteer('c1', 7), false, 'session 上限 3 次')

  const quiet = new TurnStopTracker()
  quiet.observe('s2', ev('s2', 1, 'read_file'))
  assert.equal(quiet.shouldSteer('s2', 1), false, '没改文件不 steer')
})

test('⑥ 接线：三个事件都真注册了（不是只写了函数）', () => {
  const src = fs.readFileSync(new URL('../lib/sessionGate.js', import.meta.url), 'utf-8')
  assert.match(src, /tools\/pre-execute/)
  assert.match(src, /agent\/created/)
  assert.match(src, /agent\/turn-stopping/)
  assert.match(src, /kind: 'deny'/)
  assert.ok(!/kind: 'ask'/.test(src), '本机 approval: never，ask = 确定性失败，禁用')
  const idx = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf-8')
  assert.match(idx, /installSessionGate\(/)
})

test('⑦ registry 解析：任意登记项目都能拿到 repo（司天/绒花墨坊不是特例）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-reg-'))
  fs.writeFileSync(path.join(tmp, 'registry.yaml'), [
    'members: []',
    'projects:',
    '  - id: fangcun-base',
    '    name: 方寸',
    '    repo: E:/CODE/CangKu/fangcun',
    '  - id: sitian',
    '    name: 司天',
    '    repo: "E:\\\\CODE\\\\CangKu\\\\SiTian"',
    '  - id: ronghuamofang',
    '    name: 绒花墨坊',
    '    repo: E:/CODE/CangKu/ronghuamofang',
    'released: []',
  ].join('\n'), 'utf-8')
  const rows = projectReposOf(tmp)
  assert.equal(rows.length, 3)
  assert.deepEqual(rows.map((r) => r.id).sort(), ['fangcun-base', 'ronghuamofang', 'sitian'])
  assert.ok(rows.some((r) => r.id === 'sitian' && /SiTian$/.test(r.repo.replace(/\\/g, '/'))))
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* noop */ }
})

test('⑧ 假 ctx：三个钩子真的按预期 deny / inject / steer', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-ctx-'))
  fs.writeFileSync(path.join(tmp, 'registry.yaml'), [
    'members: []',
    'projects:',
    '  - id: fangcun-base',
    '    name: 方寸',
    '    repo: E:/CODE/CangKu/fangcun',
    'released: []',
  ].join('\n'), 'utf-8')

  const handlers = {}
  const root = {
    on(name, fn) { handlers[name] = fn; return () => { delete handlers[name] } },
  }
  const wrap = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })
  const fakeTool = async (name) => {
    if (name === 'project_charter') return wrap({ ok: true, mission: '方寸' })
    // 2026-12-07 重新设计后，头只吃「上轮交接」这两样
    if (name === 'list_logs') return wrap([{ id: 'log_1', title: '方寸后续-1206', status: '进行中', created: '2026-12-06T14:41:59.807Z' }])
    if (name === 'get_log') return wrap({ ok: true, id: 'log_1', title: '方寸后续-1206', nextSteps: '从 cost 屏开始收口，然后 logs → memory' })
    return wrap({ ok: true })
  }
  const injected = []
  const steered = []
  const session = { id: 's1', header: { cwd: 'E:/CODE/CangKu/fangcun/desktop' } }
  const agent = {
    session,
    inject(message) { injected.push(message) },
    steer(message) { steered.push(message) },
  }
  const ctl = installSessionGate(root, { dataDir: tmp, callTool: fakeTool, log: () => {} })
  assert.equal(typeof handlers['tools/pre-execute'], 'function')
  assert.equal(typeof handlers['agent/created'], 'function')
  assert.equal(typeof handlers['agent/turn-stopping'], 'function')

  // ① 写前闸
  const deny = await handlers['tools/pre-execute']({ name: 'write', agent }, () => ({ kind: 'allow' }))
  assert.equal(deny.kind, 'deny')
  assert.equal(deny.info.code, 'need-context')
  // 读过 context（由 index.js 的 session/event 转调 observe）→ 还差本项目规矩
  ctl.observe(session, { type: 'tool/call', data: { name: 'fangcun_context', turn: 1 } })
  const needBrief = await handlers['tools/pre-execute']({ name: 'write', agent }, () => ({ kind: 'allow' }))
  assert.equal(needBrief.kind, 'deny', '记忆三刀 A：读过上下文不等于读过规矩')
  assert.equal(needBrief.info.code, 'need-briefing')
  // 读**别的项目**的 briefing 不算数
  ctl.observe(session, { type: 'tool/call', data: { name: 'fangcun_memory_briefing', arguments: { project: 'sitian' }, turn: 1 } })
  assert.equal((await handlers['tools/pre-execute']({ name: 'write', agent }, () => ({ kind: 'allow' }))).kind, 'deny')
  // 读本项目 → 放（这一次用 MCP 短名 + JSON 字符串参数，覆盖两条真实形态）
  ctl.observe(session, { type: 'tool/call', data: { name: 'memory_briefing', arguments: JSON.stringify({ project: 'fangcun-base' }), turn: 1 } })
  const allow = await handlers['tools/pre-execute']({ name: 'write', agent }, () => ({ kind: 'allow' }))
  assert.equal(allow.kind, 'allow')

  // ② 开工头已废除：任何 source 都不许注入、也不许去读方寸
  //
  // 2026-12-07 暮雨：「开工头直接废除吧，感觉没什么用。」
  // 它最后那版会拿「项目最新日志的下一步」注入给任何会话 ——
  // 实测用户在问 OB35 的修改建议，收到的是「来自 OB37扩写 · 下一步：开始逐章扩写」。
  // 项目级状态不是会话级上下文，时机也不成立（会话刚建时用户还没说要干什么）。
  for (const source of ['startup', 'resume', 'clear', undefined]) {
    await handlers['agent/created']({ agent, source })
  }
  assert.equal(injected.length, 0, '会话建立时一个字节都不许注入')
  assert.equal(typeof handlers['agent/created'], 'function', '钩子仍注册（只留痕），不是被删掉')

  // ③ turn-stopping：同一 turn 只 steer 一次
  ctl.observe(session, { type: 'tool/call', data: { name: 'write', turn: 2 } })
  await handlers['agent/turn-stopping']({ agent, turn: 2 })
  assert.equal(steered.length, 1)
  await handlers['agent/turn-stopping']({ agent, turn: 2 })
  assert.equal(steered.length, 1, '同一 turn 不许第二次')
  assert.match(steered[0].content[0].text, /fangcun_write|fangcun_memory_organize/)

  ctl.dispose()
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* noop */ }
})

test('⑥ 拷问 turn-stopping：已取消 / 完成 / 驳回的卡不再催 stale 回合（卡 0840a7c8）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-iq-stop-'))
  const repo = path.join(tmp, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  fs.writeFileSync(path.join(tmp, 'registry.yaml'), [
    'members: []',
    'projects:',
    '  - id: fangcun-base',
    '    name: 方寸',
    '    repo: ' + JSON.stringify(repo),
  ].join('\n'), 'utf-8')

  let cardStatus = '已取消'
  const handlers = {}
  const root = { on(name, fn) { handlers[name] = fn; return () => { delete handlers[name] } } }
  const wrap = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })
  const fakeTool = async (name, args) => {
    if (name === 'interrogation_round_state') {
      return wrap({
        ok: true, accepted: false, status: 'stale', round_id: 'r-stale',
        questions: [{ id: 'q1', text: '证据口没核到', blocking: true }],
      })
    }
    if (name === 'get_task') return wrap({ id: args && args.id, status: cardStatus })
    return wrap({ ok: true })
  }
  const ctl = installSessionGate(root, { dataDir: tmp, callTool: fakeTool, log: () => {} })
  const steered = []
  const session = { id: 's-iq', header: { cwd: path.join(repo, 'sub') } }
  const agent = { session, steer(m) { steered.push(m) } }
  ctl.observe(session, { type: 'tool/call', data: { name: 'fangcun_context', turn: 1 } })
  ctl.observe(session, { type: 'tool/call', data: { name: 'fangcun_memory_briefing', arguments: { project: 'fangcun-base' }, turn: 1 } })

  // 被拷问闸拦一次 → pending 记下；随后卡已取消，收尾时不 steer
  const deny1 = await handlers['tools/pre-execute']({
    name: 'mcp__fangcun__move_status', agent,
    arguments: { id: 'card-closed', status: '待验收' },
  }, () => ({ kind: 'allow' }))
  assert.equal(deny1.kind, 'deny')
  await handlers['agent/turn-stopping']({ agent, turn: 5 })
  assert.equal(steered.length, 0, '已取消卡的 stale 回合不许再发 steer')

  // 对照：卡还在进行中 → 仍然催（不因新检查把正常催办吞掉）
  cardStatus = '进行中'
  const deny2 = await handlers['tools/pre-execute']({
    name: 'mcp__fangcun__move_status', agent,
    arguments: { id: 'card-open', status: '待验收' },
  }, () => ({ kind: 'allow' }))
  assert.equal(deny2.kind, 'deny')
  await handlers['agent/turn-stopping']({ agent, turn: 6 })
  assert.equal(steered.length, 1, '进行中的卡仍要催一次')
  assert.match(String(steered[0].content[0].text || ''), /拷问|证据/)
  await handlers['agent/turn-stopping']({ agent, turn: 7 })
  assert.equal(steered.length, 1, '同一 round 只催一次')

  // 终态三种（已取消 / 完成 / 驳回）都不催
  for (const st of ['已取消', '完成', '驳回']) {
    cardStatus = st
    await handlers['tools/pre-execute']({
      name: 'mcp__fangcun__move_status', agent,
      arguments: { id: 'card-' + st, status: '待验收' },
    }, () => ({ kind: 'allow' }))
    const before = steered.length
    await handlers['agent/turn-stopping']({ agent, turn: 8 })
    assert.equal(steered.length, before, st + ' 卡不催')
  }

  ctl.dispose()
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* noop */ }
})
