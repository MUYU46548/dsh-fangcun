/**
 * P26 现场闸 · 纯逻辑 + 接线（2026-12-06）
 *
 * 为什么先测纯函数：钩子挂在宿主里，单元测试不该起真会话；但“判定”必须能直接断言。
 * 钉四件事：
 *  ① 绑定：cwd 落在登记 repo 下才算；司天 / 绒花墨坊这类别的项目也要能绑；
 *  ② 写前闸：绑定项目 + write/edit/multi_edit + 没读 fangcun_context → deny；
 *  ③ 阶段卡：stage_plan_propose 无 deck → deny；
 *  ④ turn-stopping：每 turn 最多 1 次，session 上限 3，回写/整理后不再 steer。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  bindProject, gateToolCall, isUnder, normalizePath, buildHeaderInjection,
  TurnStopTracker, FILE_WRITE_TOOLS,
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
    const ok = gateToolCall({ ...base, tool, contextLoaded: true })
    assert.equal(ok.kind, 'allow', tool)
  }
  // 未绑定：零影响
  assert.equal(gateToolCall({ cwd: 'C:/tmp', projects: PROJECTS, tool: 'write', contextLoaded: false }).kind, 'allow')
  // 只读工具不受影响
  assert.equal(gateToolCall({ ...base, tool: 'read_file', contextLoaded: false }).kind, 'allow')
  assert.equal(FILE_WRITE_TOOLS.has('pwsh'), false, 'pwsh 分不出 ls/写文件，不许当成写闸')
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

test('④ 会话头注入：≤500 字，带记忆/在办/已拍板/下一步', () => {
  const t = buildHeaderInjection({
    project: 'fangcun-base',
    memory: ['记忆一', '记忆二', '记忆三', '第四条不该进'],
    cards: ['t1 卡一', 't2 卡二', 't3 卡三', 't4 不该进'],
    decisions: ['D-378', 'D-374', 'D-372'],
  })
  assert.ok(t.length <= 500, String(t.length))
  assert.match(t, /fangcun-base/)
  assert.match(t, /记忆一/)
  assert.ok(!t.includes('第四条不该进'))
  assert.ok(!t.includes('t4 不该进'))
  assert.match(t, /D-378/)
  assert.ok(!t.includes('D-372'))
  assert.match(t, /fangcun_context/)
  assert.match(t, /fangcun_qn_propose/)
  const off = buildHeaderInjection({ project: 'p', unavailable: true })
  assert.match(off, /读不到/)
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
    if (name === 'list_tasks') return wrap([{ id: 't1', title: '卡一', status: '进行中' }])
    if (name === 'decision_list') return wrap({ items: [{ id: 'D-1', 状态: '有效' }, { id: 'D-2', 状态: '已撤销' }] })
    if (name === 'memory_briefing') return wrap({ items: [{ id: 'mem-1', claim: '记忆一' }] })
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
  // 读过 context（由 index.js 的 session/event 转调 observe）→ 放
  ctl.observe(session, { type: 'tool/call', data: { name: 'fangcun_context', turn: 1 } })
  const allow = await handlers['tools/pre-execute']({ name: 'write', agent }, () => ({ kind: 'allow' }))
  assert.equal(allow.kind, 'allow')

  // ② 会话头注入（≤500 字，带记忆/在办/决策）
  await handlers['agent/created']({ agent })
  assert.equal(injected.length, 1)
  assert.equal(injected[0].role, 'user')
  const text = injected[0].content[0].text
  assert.ok(text.length <= 500, String(text.length))
  assert.match(text, /fangcun-base/)
  assert.match(text, /记忆一/)
  assert.match(text, /t1 卡一/)
  assert.match(text, /D-1/)
  assert.ok(!text.includes('D-2'), '已撤销决策不许进头')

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
