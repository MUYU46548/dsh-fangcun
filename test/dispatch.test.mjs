/**
 * 派单消费（那根管子 · 方寸 → DSH）的测试。
 *
 * 暮雨 2026-11-17：「管子现在就做，它是其他一切的前提。」
 *
 * 这里钉的是**管子那一端**：插件看见方寸写的派单文件后怎么办。
 * 三条不能坏的纪律：
 *   ① 建成会话**才**删派单（建失败留着，下次还能试）；
 *   ② 坏派单**丢弃**，不许每轮都去读一个永远解不开的文件；
 *   ③ 坏文件/没目录都**不抛** —— 派单是锦上添花，不该拖垮记账与挂件。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  appendDispatchAudit, checkDispatchLimits, canonicalDispatch, consumeDispatch, dispatchDirOf,
  dispatchPrompt, listControlDispatches, listDispatches, parseDispatch, parsePlanMarker, projectRepoOf, readDispatchAudit,
  readDispatchSecret, resolveDispatchSecret, signDispatch, verifyDispatchSignature,
} from '../lib/dispatch.js'
import { absoluteDirOf, resolveDispatchPreset } from '../lib/index.js'

const tmpData = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fc-dispatch-'))

/** 造一份与方寸 `dispatchToDsh()` 同格式的派单文件 */
function writeDispatch(dataDir, { project = 'sitian', at = '2026-11-17T12:00:00.000Z', missing = [], body = '# 项目背景\n这是正文' } = {}) {
  const dir = dispatchDirOf(dataDir)
  fs.mkdirSync(dir, { recursive: true })
  const stamp = at.replace(/[-:T]/g, '').slice(0, 14)
  const p = path.join(dir, `dispatch-${project}-${stamp}.md`)
  const text = [
    '<!-- fangcun-dispatch v1',
    `project: ${project}`,
    `projectName: ${project} 项目`,
    `at: ${at}`,
    `chars: ${body.length}`,
    `missing: ${missing.join('|')}`,
    '-->',
    '',
    body,
  ].join('\n')
  fs.writeFileSync(p, text, 'utf-8')
  return p
}

test('① 派单目录口径：数据根下 .dispatch-dsh（与方寸同一处）', () => {
  assert.equal(dispatchDirOf('E:/x/fangcun'), path.join('E:/x/fangcun', '.dispatch-dsh'))
  // 没给数据根就返回空串 —— 不许拼出一个相对于 cwd 的路径
  assert.equal(dispatchDirOf(''), '')
  assert.equal(dispatchDirOf(null), '')
})

test('② 解析：头部取元数据，正文原样保留', () => {
  const raw = [
    '<!-- fangcun-dispatch v1',
    'project: dsh-fangcun',
    'projectName: 方寸-DSH插件',
    'at: 2026-11-17T12:00:00.000Z',
    'chars: 42',
    'missing: 边界|场景',
    '-->',
    '',
    '# 正文第一行',
    '正文第二行',
  ].join('\n')
  const p = parseDispatch(raw)
  assert.equal(p.project, 'dsh-fangcun')
  assert.equal(p.projectName, '方寸-DSH插件')
  assert.equal(p.at, '2026-11-17T12:00:00.000Z')
  assert.deepEqual(p.missing, ['边界', '场景'])
  assert.match(p.body, /# 正文第一行\n正文第二行/, '正文必须原样保留（少一行就是漏上下文）')

  // 没有 project 的头部 = 不是派单
  assert.equal(parseDispatch('<!-- fangcun-dispatch v1\nat: x\n-->\nbody'), null)
  // 根本不是派单
  assert.equal(parseDispatch('随便什么文本'), null)
  assert.equal(parseDispatch(''), null)
})

test('③ 列出派单：最新的在前；目录不存在不算错误', () => {
  const dir = tmpData()
  // 没人派过单 = 空数组，不抛
  assert.deepEqual(listDispatches(dir), [])
  assert.deepEqual(listDispatches(''), [])

  const a = writeDispatch(dir, { project: 'p-a', at: '2026-11-17T10:00:00.000Z' })
  const b = writeDispatch(dir, { project: 'p-b', at: '2026-11-17T12:00:00.000Z' })
  // 显式把 a 的 mtime 调早（不靠写入间隔 —— 同毫秒内两次写会撞在一起，测试就假红）
  const old = new Date('2026-11-17T09:00:00Z')
  fs.utimesSync(a, old, old)
  const fresh = new Date('2026-11-17T12:00:00Z')
  fs.utimesSync(b, fresh, fresh)

  const rows = listDispatches(dir)
  assert.equal(rows.length, 2)
  assert.match(rows[0].name, /p-b/, '最新的在前')
  assert.match(rows[1].name, /p-a/)

  // 非 dispatch-*.md 的文件不算派单
  fs.writeFileSync(path.join(dispatchDirOf(dir), 'note.md'), 'x')
  assert.equal(listDispatches(dir).length, 2)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('④ 建成会话才删派单；建失败必须留着（下次还能试）', async () => {
  const dir = tmpData()
  const f = writeDispatch(dir)
  const row = listDispatches(dir)[0]

  // 建失败 → 派单还在，且如实回错误
  const bad = await consumeDispatch(row, async () => ({ ok: false, error: 'agents 服务不可用' }))
  assert.equal(bad.ok, false)
  assert.match(bad.error, /agents/)
  assert.ok(fs.existsSync(f), '建失败了不许删派单 —— 否则用户点了没反应，派单也没了')

  // 再试，成功 → 派单被消费掉
  const good = await consumeDispatch(listDispatches(dir)[0], async () => ({ ok: true, sessionId: 'session-1' }))
  assert.equal(good.ok, true)
  assert.equal(good.project, 'sitian')
  assert.equal(good.sessionId, 'session-1')
  assert.ok(!fs.existsSync(f), '建成了才删')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('⑤ 坏派单：丢弃并说明，不许每轮都卡在它上面', async () => {
  const dir = tmpData()
  fs.mkdirSync(dispatchDirOf(dir), { recursive: true })
  const bad = path.join(dispatchDirOf(dir), 'dispatch-broken-20260101000000.md')
  fs.writeFileSync(bad, '这不是派单格式', 'utf-8')

  const r = await consumeDispatch({ path: bad }, async () => ({ ok: true }))
  assert.equal(r.ok, false)
  assert.match(r.error, /格式不对/)
  assert.ok(!fs.existsSync(bad), '坏派单要删掉，否则每一拍都读它')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('⑥ open 抛异常也不外泄（派单不该拖垮记账与挂件）', async () => {
  const dir = tmpData()
  writeDispatch(dir)
  const r = await consumeDispatch(listDispatches(dir)[0], async () => { throw new Error('宿主炸了') })
  assert.equal(r.ok, false)
  assert.match(r.error, /宿主炸了/)
  // 抛异常也算"没建成" → 派单留着
  assert.equal(listDispatches(dir).length, 1)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('⑥b fatal = 重试也不会好：会话已建但投递前被权限档拦下，必须丢文件而不是每拍再建空会话', async () => {
  const dir = tmpData()
  const f = writeDispatch(dir)
  const r = await consumeDispatch(listDispatches(dir)[0], async () => ({
    ok: false, fatal: true, sessionId: 'session-x', error: '派单权限没应用',
  }))
  assert.equal(r.ok, false)
  assert.match(r.error, /权限/)
  assert.ok(!fs.existsSync(f), 'fatal 还留着文件 → 下一个 tick 又建一个空会话（一单变多单）')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('⑦ 投给会话的第一条消息：带上下文 + 明说缺哪几节 + 点名写口与两道锁', () => {
  const text = dispatchPrompt({
    project: 'sitian',
    projectName: '司天',
    body: '# 项目背景\n使命：世界观地图可视化。',
    missing: ['场景', '边界'],
  })
  assert.match(text, /方寸派单/)
  assert.match(text, /sitian/)
  assert.match(text, /使命：世界观地图可视化/, '上下文正文必须在里面')
  assert.match(text, /缺：场景、边界/, '缺节要说出来')
  assert.match(text, /真没写/, '要点明那几处是真没有，不是没读到')
  assert.match(text, /不要替项目编/, '不许替项目编目标')
  assert.match(text, /fangcun_write/, '要告诉它怎么回写')
  assert.match(text, /完成.*驳回.*签字/, '要提前说清两道锁')
  assert.match(text, /下一步该做什么/, '这就是派单的目的')
})

// ── 派单用途（2026-11-17 暮雨定案：「以后可以直接在 DSH 里派活做规划」）──
//
// 同一根管子上跑两种活：work = 马上干活，plan = 先做规划。
// 两者的话术必须不同 —— 拿开工的话术去让它规划，它会直接开始改代码。

test('⑦b 续作单（logId 非空）：话术改成"照着做"，不再要它重排计划', () => {
  const text = dispatchPrompt({
    project: 'fangcun-base', kind: 'work', logId: 'log_20261203053925_5al73s',
    body: '【方寸派单 · 开工】\n## 下一步（优先按这个）\n字号 24 个档位，你继续做吧。',
  })
  assert.match(text, /续作单/, '要说明这是续作单，不是项目页派单')
  assert.match(text, /直接做|接着做/, '要它照着任务书做')
  assert.doesNotMatch(text, /请据此判断\*\*下一步该做什么\*\*/, '续作单不许再问"下一步该做什么"')
  assert.match(text, /完成.*驳回.*签字/, '两道锁照旧要说')
  assert.match(text, /旧「下一轮」|旧计划/, '要提醒正文里的旧计划已被取代')
})

test('⑦c 项目页派单（没有 logId）行为零变化：仍然问"下一步该做什么"', () => {
  const text = dispatchPrompt({ project: 'sitian', kind: 'work', body: '现状' })
  assert.match(text, /请据此判断\*\*下一步该做什么\*\*/)
  assert.doesNotMatch(text, /续作单/)
})

test('⑦a parseDispatch 带出 logId（续作单判据；老派单为空、且不进签名口径）', () => {
  const raw = [
    '<!-- fangcun-dispatch v1',
    'project: fangcun-base',
    'logId: log_20261203053925_5al73s',
    '-->',
    '',
    '正文',
  ].join('\n')
  assert.equal(parseDispatch(raw).logId, 'log_20261203053925_5al73s')
  const old = parseDispatch(['<!-- fangcun-dispatch v1', 'project: sitian', '-->', '', '正文'].join('\n'))
  assert.equal(old.logId, '', '老派单没有 logId → 空串，行为与 0.7.13 一致')
  assert.ok(!canonicalDispatch(old).includes('logId'), 'logId 不进签名口径（只改尾句，不改"发什么"）')
})

test('⑧ 缺省 kind = work（老派单文件行为零破坏）', () => {
  const raw = [
    '<!-- fangcun-dispatch v1',
    'project: sitian',
    '-->',
    '',
    '正文',
  ].join('\n')
  assert.equal(parseDispatch(raw).kind, 'work', '没有 kind 字段的老派单必须是 work')
})

test('⑨ kind: plan 能解析，且乱写的值回落成 work（不抛、不猜新类型）', () => {
  const mk = (k) => ['<!-- fangcun-dispatch v1', 'project: sitian', 'kind: ' + k, '-->', '', '正文'].join('\n')
  assert.equal(parseDispatch(mk('plan')).kind, 'plan')
  assert.equal(parseDispatch(mk('PLAN')).kind, 'plan', '大小写不敏感')
  assert.equal(parseDispatch(mk('work')).kind, 'work')
  assert.equal(parseDispatch(mk('乱写')).kind, 'work', '认不出的用途回落 work，不许静默变成 plan')
})

test('⑩ 规划派单的话术：要求出判据、不许拿砍功能当规划、要问用户拍板', () => {
  const text = dispatchPrompt({
    project: 'sitian', projectName: '司天', kind: 'plan', body: '# 司天现状',
  })
  assert.match(text, /方寸派单 · 规划/, '标题要标出这是规划派单')
  assert.match(text, /不是让你马上改代码/, '要明确拦住直接开干')
  for (const pre of ['cmd:', 'str:', 'num:', 'file:']) {
    assert.ok(text.includes(pre), '四类判据前缀必须都提到，实际缺：' + pre)
  }
  assert.match(text, /写不出判据的条目不要写/, '没判据的条目不许写')
  assert.match(text, /引不出依据的条目\*\*不许编/, '要禁止编依据')
  assert.match(text, /不砍功能/, '用户 11-08 已定：不拿砍功能当规划')
  assert.match(text, /只有用户能拍板/, '判断半必须回给用户')
  assert.match(text, /fangcun_write/, '要告诉它怎么回写')
  assert.doesNotMatch(text, /请据此判断\*\*下一步该做什么\*\*/, '规划派单不许复用开工话术')
})

test('⑪ 开工派单的话术不许带上规划那套（否则老用户突然被要求写判据）', () => {
  const text = dispatchPrompt({ project: 'sitian', kind: 'work', body: '# 司天现状' })
  assert.match(text, /方寸派单 · 开工/)
  assert.match(text, /下一步该做什么/)
  assert.doesNotMatch(text, /不是让你马上改代码/, 'work 派单不该说这句')
  assert.doesNotMatch(text, /四类前缀|cmd:.*str:.*num:/, 'work 派单不该要求四类判据')
})

test('⑫ 两种派单的正文都原样带上（不许因为换用途把上下文丢了）', () => {
  for (const kind of ['work', 'plan']) {
    const text = dispatchPrompt({ project: 'sitian', kind, body: '使命：世界观地图可视化' })
    assert.match(text, /使命：世界观地图可视化/, kind + ' 派单丢了正文')
  }
})

// ── 规划模式标记（2026-11-26 · 用户三问之后）────────────────────────────
//
// 用户拍板：定向要有「规划备忘」；全项目没澄清卷先出卷；全项目产物逐格提成。
// 模式写在正文注释里（签名头不动），插件读出来剥掉，再按模式收窄。

test('⑫a fc-plan 标记：读得出 mode / focus，并且从投给会话的正文里剥掉', () => {
  const body = [
    '<!-- fc-plan v1',
    'mode: targeted',
    'focus: 只规划记忆系统',
    '-->',
    '',
    '【方寸 · 定向规划】只规划：只规划记忆系统',
  ].join('\n')
  const m = parsePlanMarker(body)
  assert.equal(m.present, true)
  assert.equal(m.mode, 'targeted')
  assert.equal(m.focus, '只规划记忆系统')
  assert.ok(!m.body.includes('fc-plan'), '标记必须被剥掉，不能原样喂给模型')
  assert.match(m.body, /【方寸 · 定向规划】/, '任务书正文要保留')

  const text = dispatchPrompt({ project: 'fangcun-base', kind: 'plan', body })
  assert.match(text, /【方寸 · 定向规划】/)
  assert.ok(!text.includes('fc-plan'), '会话里不该再出现标记')
  assert.match(text, /不要建阶段卡/, '定向的落地方式必须说清：不建阶段卡')
  assert.match(text, /plan-memo|规划备忘/, '定向产物要落到规划备忘')
})

test('⑫b 坏 focus（空 / 带 --> / 超长）一律回退全项目，不拿它当范围', () => {
  const mk = (focus) => ['<!-- fc-plan v1', 'mode: targeted', 'focus: ' + focus, '-->', '正文'].join('\n')
  for (const bad of ['', 'a --> b', 'x'.repeat(501)]) {
    const m = parsePlanMarker(mk(bad))
    assert.equal(m.mode, 'full', '坏 focus 不许继续当定向：' + JSON.stringify(bad.slice(0, 12)))
    assert.equal(m.focus, '')
  }
})

test('⑫b2 fc-plan control 标记：方寸控制台按钮的“开始/继续”信号（resume + focus）', () => {
  const body = [
    '<!-- fc-plan v1',
    'mode: control',
    'resume: 1',
    'planMode: targeted',
    'focus: 先把按钮做出来',
    '-->',
    '',
    '方寸规划控制面：用户点了按钮',
  ].join('\n')
  const m = parsePlanMarker(body)
  assert.equal(m.present, true)
  assert.equal(m.mode, 'control')
  assert.equal(m.resume, true)
  assert.equal(m.planMode, 'targeted')
  assert.equal(m.focus, '先把按钮做出来')
  assert.ok(!m.body.includes('fc-plan'))
  const start = parsePlanMarker('<!-- fc-plan v1\nmode: control\nresume: 0\nfocus: \n-->\n正文')
  assert.equal(start.mode, 'control')
  assert.equal(start.resume, false)
  assert.equal(start.planMode, undefined, '没写 planMode 的继续信号不强行改范围')
  const bad = parsePlanMarker('<!-- fc-plan v1\nmode: control\nresume: 1\nfocus: a --> b\n-->\n正文')
  assert.equal(bad.mode, 'control', '坏 focus 不清掉 mode：仍按控制面开回合')
  assert.equal(bad.focus, '', '坏 focus 必须丢弃')
})

test('⑫b2b fc-plan chat 标记：方寸「让 DSH 做规划」按钮 —— mode=chat，focus 是用户想先问的那句话', () => {
  const body = [
    '<!-- fc-plan v1',
    'mode: chat',
    'focus: 这个项目现在最该先做什么？',
    '-->',
  ].join('\n')
  const m = parsePlanMarker(body)
  assert.equal(m.present, true)
  assert.equal(m.mode, 'chat')
  assert.equal(m.focus, '这个项目现在最该先做什么？')
  assert.ok(!m.body.includes('fc-plan'))
  const empty = parsePlanMarker('<!-- fc-plan v1\nmode: chat\n-->')
  assert.equal(empty.mode, 'chat')
  assert.equal(empty.focus, '', '没带问题就留空，不编一句')
  const bad = parsePlanMarker('<!-- fc-plan v1\nmode: chat\nfocus: a --> b\n-->\n正文')
  assert.equal(bad.mode, 'chat', '坏 focus 不清掉 mode：仍开规划对话')
  assert.equal(bad.focus, '', '坏 focus 必须丢弃')
})

test('⑫b3 listControlDispatches：只认 control-*.md，且最新在前；目录不存在不报错', () => {
  assert.deepEqual(listControlDispatches(''), [])
  const dir = tmpData()
  assert.deepEqual(listControlDispatches(dir), [])
  const d = dispatchDirOf(dir)
  fs.mkdirSync(d, { recursive: true })
  const a = path.join(d, 'control-demo-20261219000000.md')
  const b = path.join(d, 'control-demo-20261219000001.md')
  const x = path.join(d, 'dispatch-demo-20261219000002.md')
  fs.writeFileSync(a, 'a', 'utf-8')
  fs.writeFileSync(b, 'b', 'utf-8')
  fs.writeFileSync(x, 'x', 'utf-8')
  const rows = listControlDispatches(dir)
  assert.equal(rows.length, 2)
  assert.ok(rows.every((r) => r.name.startsWith('control-')), '不许把普通派单当继续信号')
  assert.ok(rows[0].mtime >= rows[1].mtime)
})

test('⑫c 老派单（没有 fc-plan 标记）仍按全项目默认话术跑，且新规矩必须写进去', () => {
  const text = dispatchPrompt({ project: 'sitian', kind: 'plan', body: '# 司天现状' })
  assert.match(text, /全项目规划/)
  assert.match(text, /qn_list/, '第一步必须先查澄清卷')
  assert.match(text, /没有已批准的卷/, '没卷时要说清走哪条')
  assert.match(text, /先出卷/, '没卷 → 先出卷（不许落任务卡替代）')
  assert.match(text, /qn_propose/, '出卷工具要点名')
  assert.match(text, /立刻停手/, '出完卷必须停，不许顺手出阶段')
  assert.match(text, /逐格/, '有卷 → 逐格提成')
  assert.match(text, /stage_plan_propose/)
  assert.match(text, /不要先把 2–5 个阶段攒成一份草案/, '不许再引导先攒整份草案')
})

test('⑫d 带任务书的规划派单：插件不再重复整套落地顺序，只补模式一句', () => {
  const body = [
    '<!-- fc-plan v1', 'mode: full', 'focus: ', '-->', '',
    '【方寸 · 全项目规划】任务书正文', '',
    '## 落地顺序（不许跳步）', '1. 先查澄清卷',
  ].join('\n')
  const text = dispatchPrompt({ project: 'fangcun-base', kind: 'plan', body })
  assert.match(text, /【方寸 · 全项目规划】任务书正文/)
  assert.match(text, /任务书里的落地顺序优先/)
  // 默认那套细节不应再重复一遍（重复两套顺序会让模型挑一套执行）
  const hits = (text.match(/先出卷/g) || []).length
  assert.ok(hits <= 2, '任务书在场时不该再讲一遍完整默认话术，实际出现 ' + hits + ' 次')
})

// ── 会话落在哪个目录（2026-11-17 真机：派单会话落在 `_no-cwd`，等于派进真空）──

test('⑬ projectRepoOf：从 registry.yaml 里认出仓库，边界收得很紧', () => {
  const dir = tmpData()
  fs.writeFileSync(path.join(dir, 'registry.yaml'), [
    '# 注释',
    'members:',
    '  - human',
    'projects:',
    '  - id: fangcun-base',
    '    name: 方寸',
    '    repo: "E:/CODE/CangKu/fangcun"',
    '  - id: dsh-fangcun',
    '    name: 方寸-DSH插件',
    '    repo: "E:\\CODE\\CangKu\\dsh-fangcun"',
    '    tools: []',
    '  - id: no-repo',
    '    name: 没有仓库的项目',
    'released:',
    '  - id: old',
    '    repo: E:/x/old',
  ].join('\n'), 'utf-8')

  assert.equal(projectRepoOf(dir, 'fangcun-base'), 'E:/CODE/CangKu/fangcun')
  assert.equal(projectRepoOf(dir, 'dsh-fangcun'), 'E:\\CODE\\CangKu\\dsh-fangcun')
  // 该项目没写 repo → 空串；**不许**串到下一块
  assert.equal(projectRepoOf(dir, 'no-repo'), '')
  // `released:` 段里的条目同样是 `- id:` 开头 —— 认它是**对的**（归档项目也可能被派单），
  // 这里钉的是"按 id 找块"这件事本身没被段名干扰。
  assert.equal(projectRepoOf(dir, 'old'), 'E:/x/old')
  // 不存在的项目、没数据根、文件缺失都不抛
  assert.equal(projectRepoOf(dir, 'nope'), '')
  assert.equal(projectRepoOf('', 'x'), '')
  assert.equal(projectRepoOf(path.join(dir, 'nowhere'), 'x'), '')
})

test('⑬b projectRepoOf：相对路径不认（落错地方比不落更糟）', () => {
  const dir = tmpData()
  fs.writeFileSync(path.join(dir, 'registry.yaml'), [
    'projects:',
    '  - id: rel',
    '    repo: ./relative/path',
  ].join('\n'), 'utf-8')
  assert.equal(projectRepoOf(dir, 'rel'), '', '相对路径在不同进程的 cwd 下含义不同，一律不认')
})

test('⑭ parseDispatch：可选的 cwd 字段（方寸知道就带，不知道不影响老派单）', () => {
  const withCwd = parseDispatch([
    '<!-- fangcun-dispatch v1',
    'project: sitian',
    'cwd: E:\\CODE\\CangKu\\SiTian',
    '-->',
    '',
    '正文',
  ].join('\n'))
  assert.equal(withCwd.cwd, 'E:\\CODE\\CangKu\\SiTian')

  const noCwd = parseDispatch(['<!-- fangcun-dispatch v1', 'project: sitian', '-->', '', '正文'].join('\n'))
  assert.equal(noCwd.cwd, '', '老派单没有 cwd 行 → 空串，由插件回退到 registry 或宿主的默认目录')
})

// ── 会话头 cwd 规范化（2026-11-26 事故的拦网）──────────────────────────
//
// 事故：插件把 `E:/CODE/CangKu/SiTian` 原样写进会话头 cwd，而 DSH 按**字符串**
// 比较工作区（`E:\CODE\CangKu\SiTian`），于是会话一变冷就从列表消失。
// 修复是 `path.resolve(v)`；这条测试钉住"不许再原样返回正斜杠"。

test('⑭b absoluteDirOf：`E:/...` 必须变成平台规范形，相对路径与空值一律不给', (t) => {
  if (process.platform !== 'win32') return t.skip('这是 Windows 专属的路径写法')
  assert.equal(absoluteDirOf('E:/CODE/CangKu/SiTian'),
    path.resolve('E:/CODE/CangKu/SiTian'), '正斜杠必须被 path.resolve 规范化（会话消失的根因）')
  assert.equal(absoluteDirOf('E:\\CODE\\CangKu\\fangcun\\'),
    path.resolve('E:\\CODE\\CangKu\\fangcun'), '末尾斜杠也要收干净')
  assert.equal(absoluteDirOf('   '), '', '空值不给路径 —— 让宿主用自己的默认目录，而不是 _no-cwd')
  assert.equal(absoluteDirOf('relative/path'), '', '相对路径在不同进程里含义不同，一律不认')
})

// ── 2026-11-20 · 父卡「派单防滥用」：签名 / 限流 / 审计 ──────────────────
test('⑮ 签名：同一口径固定向量；改一个字/换密钥都过不了', () => {
  const secret = 'a'.repeat(64)
  const payload = {
    source: 'gui', project: 'sitian', at: '2026-11-20T00:00:00.000Z', kind: 'plan',
    nonce: 'b'.repeat(32), chars: 8, missing: ['场景'], body: '正文\n第二行',
  }
  const sig = signDispatch(secret, payload)
  assert.match(sig, /^[0-9a-f]{64}$/)
  assert.equal(verifyDispatchSignature(secret, payload, sig), true)
  assert.equal(verifyDispatchSignature(secret, { ...payload, body: '正文\n第二行x' }, sig), false, '正文被改必须失败')
  assert.equal(verifyDispatchSignature(secret, { ...payload, project: 'other' }, sig), false, '项目被改必须失败')
  assert.equal(verifyDispatchSignature('c'.repeat(64), payload, sig), false, '换密钥必须失败')
  assert.ok(canonicalDispatch(payload).startsWith('gui\nsitian\n2026-11-20T00:00:00.000Z\nplan\n'))
})

test('⑯ parseDispatch 带出 source/nonce/sig（老派单缺省为空）', () => {
  const p = parseDispatch([
    '<!-- fangcun-dispatch v1', 'project: sitian', 'source: gui',
    'nonce: ' + 'b'.repeat(32), 'sig: ' + 'd'.repeat(64), '-->', '', '正文',
  ].join('\n'))
  assert.equal(p.source, 'gui')
  assert.equal(p.nonce, 'b'.repeat(32))
  assert.equal(p.sig, 'd'.repeat(64))
  const old = parseDispatch(['<!-- fangcun-dispatch v1', 'project: sitian', '-->', '', '正文'].join('\n'))
  assert.equal(old.source, '')
  assert.equal(old.sig, '')
})

test('⑰ 冷却 / 日上限：默认不冷却、不限次数；显式设置才限；被拒文件不占额度', () => {
  const now = Date.parse('2026-11-20T12:00:00.000Z')
  assert.equal(checkDispatchLimits([], now).ok, true)
  const recent = { ok: true, at: new Date(now - 60_000).toISOString() }
  // 2026-11-20 暮雨：默认不冷却 —— 刚开过也能再开
  assert.equal(checkDispatchLimits([recent], now).ok, true)
  const cool = checkDispatchLimits([recent], now, { cooldownMs: 2 * 60 * 1000, dailyCap: 0 })
  assert.equal(cool.ok, false)
  assert.equal(cool.reason, 'cooldown')
  assert.ok(cool.leftMs > 0 && cool.leftMs <= 2 * 60 * 1000)
  const todayA = { ok: true, at: new Date(now - 30 * 60_000).toISOString() }
  const todayB = { ok: true, at: new Date(now - 20 * 60_000).toISOString() }
  const cap = checkDispatchLimits([todayA, todayB], now, { dailyCap: 2, cooldownMs: 0 })
  assert.equal(cap.ok, false)
  assert.equal(cap.reason, 'daily-cap')
  // 0 = 不限：同一天很多条也不拒
  assert.equal(checkDispatchLimits([todayA, todayB], now, { dailyCap: 0, cooldownMs: 0 }).ok, true)
  // 被拒的行（ok:false）不占额度
  const rejects = [{ ok: false, at: new Date(now).toISOString() }, { ok: false, at: new Date(now).toISOString() }]
  assert.equal(checkDispatchLimits(rejects, now, { dailyCap: 1, cooldownMs: 0 }).ok, true)
})

test('⑱ 审计落盘 + 密钥路径：显式路径 / APPDATA 回退都能找到', () => {
  const dir = tmpData()
  assert.equal(appendDispatchAudit(dir, { ok: true, source: 'gui', project: 'sitian' }), true)
  appendDispatchAudit(dir, { ok: false, reason: 'unsigned', source: 'agent' })
  const rows = readDispatchAudit(dir)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].ok, true)
  assert.equal(rows[1].reason, 'unsigned')

  const secretFile = path.join(dir, 'dispatch-secret')
  fs.writeFileSync(secretFile, 'a'.repeat(64) + '\n', 'utf-8')
  assert.equal(resolveDispatchSecret({ FC_DISPATCH_SECRET_PATH: secretFile }), secretFile)
  assert.equal(readDispatchSecret(secretFile), 'a'.repeat(64))

  const appdata = tmpData()
  fs.mkdirSync(path.join(appdata, '方寸'), { recursive: true })
  const p2 = path.join(appdata, '方寸', 'dispatch-secret')
  fs.writeFileSync(p2, 'b'.repeat(64) + '\n', 'utf-8')
  assert.equal(resolveDispatchSecret({ APPDATA: appdata }), p2)
})
