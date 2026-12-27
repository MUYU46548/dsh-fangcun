import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  applyShapeAnswer,
  askShape,
  attachShapeSession,
  finalizeShape,
  normalizeShapeRecord,
  readShapeRecord,
  shapeBindingOfRecord,
  shapeBindingOfSession,
  shapeToolDenied,
  shapeRecordPath,
  shapeStateBySession,
  writeShapeRecord,
} from '../lib/shape.js'
import { buildShapePrompt } from '../lib/chat.js'
import { parsePlanMarker } from '../lib/dispatch.js'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fc-shape-'))
}

function seedRecord(dir, id = 'sh-test-1', extra = {}) {
  const rec = normalizeShapeRecord({
    version: 1,
    id,
    title: '一个小工具',
    idea: '做一个能一眼看全施工进度的小工具',
    status: 'draft',
    createdAt: '2026-12-22T01:00:00.000Z',
    updatedAt: '2026-12-22T01:00:00.000Z',
    rounds: [],
    rejected: [],
    open: [],
    doc: null,
    sheet: null,
    ...extra,
  }, id)
  writeShapeRecord(dir, rec)
  attachShapeSession(dir, { sessionId: 'sess-1', recordId: id, title: '筹划 · 一个小工具', cwd: dir })
  return rec
}

function fullFinal() {
  return {
    doc: {
      what: '一个一屏看施工进度的小工具',
      problem: '进度散在表格里，问“到哪了”要翻好久',
      usage: '打开 → 选工程 → 一屏看阶段与卡点',
      principles: '进度以人工确认的为准；不替用户排期',
      tech: '先做本地网页；否掉桌面壳',
      rules: '打开即看，不登录；空数据写“还没有工程”',
      acceptance: '打开无报错；三个工程都能显示；用户看一眼能说出卡在哪',
    },
    sheet: {
      flow: '打开 → 选工程 → 一屏看 → 派单',
      scope: [{ item: '进度屏', do: '一屏看阶段与卡点', dont: '排班、成本', later: '多人协作', why: '先解决看不全' }],
      decisions: [{ question: '先给谁用？', chosen: '项目经理', rejected: '班组长', why: '先解决看不全' }],
    },
    brief: [
      '- 目标与交付物：一屏看清三个工程的进度与卡点，交付一个本地网页。',
      '- 硬边界：不排班、不算成本、不自动改状态；空数据写“还没有工程”。',
      '- 已定技术约束：本地网页双击开，先不装依赖、不连服务器；不做桌面壳。',
    ].join('\n'),
    open: ['要不要导出 Excel？'],
  }
}

test('① 筹划记录独立：只在 task-data/筹划 下，不碰任务卡 / 问卷 / 决定', () => {
  const dir = tmpDir()
  seedRecord(dir)
  const file = shapeRecordPath(dir, 'sh-test-1')
  assert.ok(fs.existsSync(file), '记录要真落盘')
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(rec.id, 'sh-test-1')
  assert.equal(rec.status, 'talking', '第一次会话绑定后是已发起')
  assert.equal(fs.existsSync(path.join(dir, 'task-data', '规划')), false)
  assert.equal(fs.existsSync(path.join(dir, 'task-data', '需求')), false)
  assert.equal(fs.existsSync(path.join(dir, 'task-data', '已排除.md')), false)
})

test('② 一次一问：摆题要 2–4 个选项；上一问没答不许再摆', () => {
  const dir = tmpDir()
  seedRecord(dir)
  const r = askShape(dir, 'sess-1', {
    question: '这个工具先给谁用？',
    stage: 'shape',
    options: [
      { key: 'A', title: '项目经理：一屏看全局', summary: '一眼看全', recommended: true, confidence: 'high' },
      { key: 'B', title: '班组长：只看今天', summary: '今日清单', confidence: 'medium' },
    ],
    recommendation: '推荐 A：先解决看不全',
  })
  assert.equal(r.ok, true)
  assert.equal(r.roundId, 'q1')
  assert.equal(r.round.options.length, 2)
  const state = shapeStateBySession(dir, 'sess-1')
  assert.equal(state.active, true)
  assert.equal(state.question.question, '这个工具先给谁用？')
  assert.equal(state.question.options[0].recommended, true)

  const bad = askShape(dir, 'sess-1', {
    question: '再问一个？',
    options: [{ title: '一' }, { title: '二' }],
  })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /上一问还没答/)

  const tooFew = askShape(dir, 'sess-9', { question: 'x', options: [{ title: '一' }, { title: '二' }] })
  assert.equal(tooFew.ok, false, '没绑定的会话根本不能摆题')
})

test('③ 否定便宜：一点就否、理由可空、可撤销；被否的标题不再摆', () => {
  const dir = tmpDir()
  seedRecord(dir)
  askShape(dir, 'sess-1', {
    question: '给谁用？',
    options: [
      { key: 'A', title: '项目经理' },
      { key: 'B', title: '班组长' },
    ],
  })
  const rej = applyShapeAnswer(dir, 'sess-1', { action: 'reject', optionKey: 'B' })
  assert.equal(rej.ok, true)
  assert.equal(rej.wake, false, '否定不叫醒模型，用户还能继续否或选')
  assert.equal(rej.state.rejected.length, 1)
  assert.equal(rej.state.rejected[0].key, 'B')
  assert.equal(rej.state.rejected[0].reason, '')

  const why = applyShapeAnswer(dir, 'sess-1', { action: 'rejectReason', optionKey: 'B', reason: '不需要' })
  assert.equal(why.ok, true)
  assert.equal(why.wake, false)
  assert.equal(why.state.rejected[0].reason, '不需要')

  const undo = applyShapeAnswer(dir, 'sess-1', { action: 'undoReject', optionKey: 'B' })
  assert.equal(undo.ok, true)
  assert.equal(undo.state.rejected.length, 0)

  const rej2 = applyShapeAnswer(dir, 'sess-1', { action: 'reject', optionKey: 'B' })
  assert.equal(rej2.ok, true)
  const pick = applyShapeAnswer(dir, 'sess-1', { action: 'pick', optionKey: 'A' })
  assert.equal(pick.ok, true)
  assert.equal(pick.wake, true)
  assert.match(pick.message, /用户选了：A「项目经理」/)
  assert.match(pick.message, /已经被否掉的（不要重复摆）/)
  assert.match(pick.message, /班组长/)
  assert.match(pick.message, /fangcun_shape_ask/)

  const again = askShape(dir, 'sess-1', {
    question: '第二个问题',
    options: [{ key: 'A', title: '班组长' }, { key: 'B', title: '另一个真的不同的样子' }],
  })
  assert.equal(again.ok, false)
  assert.match(again.error, /已经被用户否过/)
})

test('④ 再摆几个 / 跳过 / 都不对：各是各的答复，且都会叫醒同一个会话', () => {
  const dir = tmpDir()
  seedRecord(dir)
  askShape(dir, 'sess-1', { question: '第一问？', options: [{ key: 'A', title: '甲' }, { key: 'B', title: '乙' }] })
  const more = applyShapeAnswer(dir, 'sess-1', { action: 'more' })
  assert.equal(more.ok, true)
  assert.equal(more.wake, true)
  assert.match(more.message, /再摆几个/)

  askShape(dir, 'sess-1', { question: '第二问？', options: [{ key: 'A', title: '甲2' }, { key: 'B', title: '乙2' }] })
  const skip = applyShapeAnswer(dir, 'sess-1', { action: 'skip' })
  assert.equal(skip.ok, true)
  assert.match(skip.message, /跳过这一问/)

  askShape(dir, 'sess-1', { question: '第三问？', options: [{ key: 'A', title: '甲3' }, { key: 'B', title: '乙3' }] })
  const free = applyShapeAnswer(dir, 'sess-1', { action: 'free', text: '我想要的是另一种：给客户看的对外页' })
  assert.equal(free.ok, true)
  assert.match(free.message, /给客户看的对外页/)
})

test('⑤ 用户点了“行了”才出稿；出稿只到“待签收”，不自己签', () => {
  const dir = tmpDir()
  seedRecord(dir)
  askShape(dir, 'sess-1', { question: '第一问？', options: [{ key: 'A', title: '甲' }, { key: 'B', title: '乙' }] })

  const missing = finalizeShape(dir, 'sess-1', { doc: {}, sheet: {} })
  assert.equal(missing.ok, false)
  assert.match(missing.error, /说明七节还缺内容/)

  const incomplete = fullFinal()
  incomplete.doc.tech = ''
  const missingTech = finalizeShape(dir, 'sess-1', incomplete)
  assert.equal(missingTech.ok, false)
  assert.match(missingTech.error, /tech/)

  const withoutBrief = fullFinal()
  delete withoutBrief.brief
  const missingBrief = finalizeShape(dir, 'sess-1', withoutBrief)
  assert.equal(missingBrief.ok, false)
  assert.match(missingBrief.error, /开工简报/)

  const tooLongBrief = fullFinal()
  tooLongBrief.brief = '字'.repeat(801)
  const longBrief = finalizeShape(dir, 'sess-1', tooLongBrief)
  assert.equal(longBrief.ok, false)
  assert.match(longBrief.error, /太长/)

  const done = applyShapeAnswer(dir, 'sess-1', { action: 'done' })
  assert.equal(done.ok, true)
  assert.equal(done.wake, true)
  assert.match(done.message, /行了，出稿/)
  assert.match(done.message, /fangcun_shape_finalize/)

  const fin = finalizeShape(dir, 'sess-1', fullFinal())
  assert.equal(fin.ok, true)
  assert.equal(fin.record.status, 'ready', '只到待用户签收')
  const rec = JSON.parse(fs.readFileSync(shapeRecordPath(dir, 'sh-test-1'), 'utf8'))
  assert.equal(rec.status, 'ready')
  assert.equal(rec.doc.tech, '先做本地网页；否掉桌面壳')
  assert.match(rec.brief, /目标与交付物/)
  assert.ok(Array.from(rec.brief).length <= 800, '开工简报不超过 800 字')
  assert.equal(rec.sheet.scope.length, 1)
  assert.deepEqual(rec.open, ['要不要导出 Excel？'])
  const state = shapeStateBySession(dir, 'sess-1')
  assert.equal(state.hasArtifact, true)
  assert.equal(state.question, null)
})

test('⑤b 筹划状态 accepted / rejected 不被 normalize 吃回草稿；锁死状态不能再改', () => {
  const dir = tmpDir()
  const rejected = seedRecord(dir, 'sh-test-rej', { status: 'rejected', brief: '目标与交付物：甲' })
  const rr = readShapeRecord(dir, 'sh-test-rej')
  assert.equal(rr.record.status, 'rejected')
  assert.equal(rr.record.brief, '目标与交付物：甲')
  const blocked = askShape(dir, 'sess-1', { question: '还能问吗？', options: [{ key: 'A', title: '甲' }, { key: 'B', title: '乙' }] })
  assert.equal(blocked.ok, false)
  assert.match(blocked.error, /不能再改/)
  const accepted = normalizeShapeRecord({ ...rejected, id: 'sh-test-acc', status: 'accepted' }, 'sh-test-acc')
  assert.equal(accepted.status, 'accepted')
  const done = finalizeShape(dir, 'sess-1', fullFinal())
  assert.equal(done.ok, false, '已判否的筹划不能再出稿')
})

test('⑥ 绑定是会话级的：按 sessionId 找记录；换一个会话找不到', () => {
  const dir = tmpDir()
  seedRecord(dir)
  assert.equal(shapeBindingOfSession(dir, 'sess-1').recordId, 'sh-test-1')
  assert.equal(shapeBindingOfRecord(dir, 'sh-test-1').sessionId, 'sess-1')
  assert.equal(shapeStateBySession(dir, 'other-sess').active, false)
  assert.equal(shapeStateBySession(dir, 'sess-1').active, true)
})

test('⑦ 筹划 prompt：给记录与工具，不靠卡 / 问卷 / 旧答', () => {
  const prompt = buildShapePrompt({
    id: 'sh-test-1',
    title: '一个小工具',
    idea: '做一个能一眼看全施工进度的小工具',
    rejected: [{ roundId: 'q1', key: 'B', title: '班组长', reason: '' }],
  }, { dataDir: 'E:/demo' })
  assert.match(prompt, /sh-test-1/)
  assert.match(prompt, /fangcun_shape_ask/)
  assert.match(prompt, /fangcun_shape_finalize/)
  assert.match(prompt, /不要调用 fangcun_context/)
  assert.match(prompt, /不要用 fangcun_write 建卡/)
  assert.match(prompt, /一次只问一件/)
  assert.match(prompt, /班组长/)
  assert.match(prompt, /task-data\/筹划\/sh-test-1\.json/)
  assert.doesNotMatch(prompt, /task-data\/规划/)
})

test('⑧ fc-plan mode:shape：插件认得出筹划信号', () => {
  const m = parsePlanMarker('<!-- fc-plan v1\nmode: shape\nid: sh-test-1\n-->\n\n正文不算')
  assert.equal(m.present, true)
  assert.equal(m.mode, 'shape')
})

test('⑨ 筹划会话工具闸：只放两个筹划工具；卡 / 问卷 / 记忆 / 写文件一律不碰', () => {
  assert.equal(shapeToolDenied('fangcun_shape_ask'), '')
  assert.equal(shapeToolDenied('fangcun_shape_finalize'), '')
  assert.equal(shapeToolDenied('read'), '')
  assert.equal(shapeToolDenied('pwsh'), '')
  assert.match(shapeToolDenied('mcp__fangcun__list_tasks'), /不读卡/)
  assert.match(shapeToolDenied('fangcun_tasks'), /只用 fangcun_shape_ask/)
  assert.match(shapeToolDenied('fangcun_write'), /只用 fangcun_shape_ask/)
  assert.match(shapeToolDenied('write'), /不自己改文件/)
})
