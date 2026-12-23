import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  answerQa,
  attachQaSession,
  markQaUnfinished,
  normalizeQaRecord,
  qaBindingOfSession,
  qaRecordPath,
  qaToolDenied,
  readQaRecord,
  writeQaRecord,
} from '../lib/qa.js'
import { buildQaPrompt } from '../lib/chat.js'
import { parsePlanMarker } from '../lib/dispatch.js'

function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-qa-'))
  fs.mkdirSync(path.join(dir, 'qa'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'repo', 'src'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'repo', 'src', 'app.ts'), 'export const ready = true\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'registry.yaml'), [
    'members: []',
    'projects:',
    '  - id: demo',
    '    name: 演示',
    '    repo: ' + JSON.stringify(path.join(dir, 'repo')),
    '',
  ].join('\n'), 'utf8')
  return dir
}

function seedQa(dir, id = 'qa-test-1', extra = {}) {
  const rec = normalizeQaRecord({
    version: 1,
    id,
    project: 'demo',
    question: '现在改到哪了？还差什么？',
    status: '在查',
    answer: '',
    evidence: [],
    error: '',
    isNew: false,
    closed: false,
    createdAt: '2026-12-23T01:00:00.000Z',
    updatedAt: '2026-12-23T01:00:00.000Z',
    dispatchedAt: '',
    answeredAt: '',
    seenAt: '',
    sessionId: '',
    ...extra,
  }, id)
  writeQaRecord(dir, rec)
  return rec
}

test('问答记录：attach 写绑定 + sessionId；没出稿前不覆盖状态', () => {
  const dir = tmpDir()
  seedQa(dir)
  attachQaSession(dir, { sessionId: 's-qa-1', recordId: 'qa-test-1', title: '问答 · 演示', cwd: path.join(dir, 'repo') })
  const bind = qaBindingOfSession(dir, 's-qa-1')
  assert.ok(bind)
  assert.equal(bind.recordId, 'qa-test-1')
  const r = readQaRecord(dir, 'qa-test-1')
  assert.equal(r.record.sessionId, 's-qa-1')
  assert.equal(r.record.status, '在查')
  assert.ok(fs.existsSync(qaRecordPath(dir, 'qa-test-1')))
})

test('写回答案：带真实文件证据 → 有答案 + 标新；缺文件/缺证据都拒', () => {
  const dir = tmpDir()
  seedQa(dir)
  attachQaSession(dir, { sessionId: 's-qa-1', recordId: 'qa-test-1', title: '问答', cwd: path.join(dir, 'repo') })

  const badPath = answerQa(dir, 's-qa-1', {
    answer: '答',
    evidence: [{ path: 'src/not-there.ts', lines: '1' }],
  })
  assert.equal(badPath.ok, false)
  assert.match(badPath.error, /不存在/)
  assert.equal(readQaRecord(dir, 'qa-test-1').record.status, '在查')

  const noEv = answerQa(dir, 's-qa-1', { answer: '答', evidence: [] })
  assert.equal(noEv.ok, false)
  assert.match(noEv.error, /缺 evidence/)

  const good = answerQa(dir, 's-qa-1', {
    answer: '现在改到登录 + 看板；还差导出。',
    evidence: [{ path: 'src/app.ts:1', quote: 'export const ready = true', label: '入口' }],
  })
  assert.equal(good.ok, true)
  assert.equal(good.record.status, '有答案')
  assert.equal(good.record.isNew, true)
  assert.equal(good.record.evidence[0].path, 'src/app.ts')
  assert.equal(good.record.evidence[0].lines, '1')
})

test('查不了：必须说清原因；状态落 查不了', () => {
  const dir = tmpDir()
  seedQa(dir)
  attachQaSession(dir, { sessionId: 's-qa-1', recordId: 'qa-test-1', title: '问答', cwd: path.join(dir, 'repo') })
  const bad = answerQa(dir, 's-qa-1', { status: '查不了' })
  assert.equal(bad.ok, false)
  const ok = answerQa(dir, 's-qa-1', { status: '查不了', answer: '仓库里没有测试目录，无法判断测试是否全过。' })
  assert.equal(ok.ok, true)
  assert.equal(ok.record.status, '查不了')
  assert.equal(ok.record.isNew, false)
  assert.match(ok.record.answer, /没有测试目录/)
})

test('没查完：开不了会话时落“没查完”，不覆盖已有答案', () => {
  const dir = tmpDir()
  seedQa(dir, 'qa-a')
  markQaUnfinished(dir, 'qa-a', '宿主没有 agents 服务')
  assert.equal(readQaRecord(dir, 'qa-a').record.status, '没查完')
  assert.match(readQaRecord(dir, 'qa-a').record.error, /agents/)

  seedQa(dir, 'qa-b', { status: '有答案', answer: '已答' })
  markQaUnfinished(dir, 'qa-b', 'x')
  assert.equal(readQaRecord(dir, 'qa-b').record.status, '有答案')
})

test('问答会话工具前闸：只读代码，不许改文件 / 建卡 / 别家方寸工具', () => {
  assert.equal(qaToolDenied('fangcun_qa_answer'), '')
  assert.equal(qaToolDenied('read'), '')
  assert.match(qaToolDenied('write'), /只读/)
  assert.match(qaToolDenied('mcp__fangcun__create_task'), /不靠任务卡/)
  assert.match(qaToolDenied('fangcun_write'), /只用 fangcun_qa_answer/)
})

test('派单标记 mode: qa 能解析，prompt 不带任务卡/日志/决定当输入', () => {
  const marker = parsePlanMarker('<!-- fc-plan v1\nmode: qa\nid: qa-test-1\n-->')
  assert.equal(marker.mode, 'qa')
  assert.equal(marker.present, true)
  const prompt = buildQaPrompt(
    { id: 'qa-test-1', project: 'demo', question: '现在改到哪了？' },
    { dataDir: 'E:/demo', projectName: '演示', repo: 'E:/demo/repo' },
  )
  assert.match(prompt, /现在改到哪了/)
  assert.match(prompt, /fangcun_qa_answer/)
  assert.match(prompt, /不要用任务卡/)
  assert.match(prompt, /qa\/qa-test-1\.json/)
})
