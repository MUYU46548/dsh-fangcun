/**
 * 拷问系统第一刀 · 插件侧纯判定（2026-12-21）
 * 钉住：待验收状态转换才拦；没有 accepted 一律 deny；读不到状态 fail-closed；
 * stale（改卡正文后基准变化）放给方寸主进程按新基准开新回合（主进程再重出题/重核证据）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  interrogationTargetOf,
  interrogationGateDecision,
  interrogationStateText,
  interrogationSubmitText,
  observedRefsOfToolCall,
  bindInterrogationSession,
  interrogationBindingOf,
  parseDeepInterrogationMarker,
  interrogatorDenyReason,
} from '../lib/interrogationRounds.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

test('① 只认待验收的状态写口（move_status / update_task / fangcun_write）', () => {
  assert.deepEqual(interrogationTargetOf('mcp__fangcun__move_status', { id: 'c1', status: '待验收' }), { cardId: 'c1', status: '待验收' })
  assert.deepEqual(interrogationTargetOf('update_task', { id: 'c2', fields: { status: '待验收' } }), { cardId: 'c2', status: '待验收' })
  assert.deepEqual(interrogationTargetOf('fangcun_write', { action: 'move', id: 'c3', status: '待验收' }), { cardId: 'c3', status: '待验收' })
  assert.deepEqual(interrogationTargetOf('fangcun_write', { action: 'update', id: 'c4', fields: { status: '待验收' } }), { cardId: 'c4', status: '待验收' })
  assert.equal(interrogationTargetOf('fangcun_write', { action: 'move', id: 'c5', status: '进行中' }), null)
  assert.equal(interrogationTargetOf('write', { id: 'c6', status: '待验收' }), null)
})

test('② 没有 accepted 就 deny；accepted 才 allow', () => {
  const ok = interrogationGateDecision({ tool: 'move_status', args: { id: 'c1', status: '待验收' }, state: { ok: true, accepted: true } })
  assert.equal(ok.kind, 'allow')
  const open = interrogationGateDecision({
    tool: 'move_status', args: { id: 'c1', status: '待验收' },
    state: { ok: true, accepted: false, status: 'open', blocking: 1, questions: [{ id: 'q1', text: '请给真实证据', blocking: true }] },
  })
  assert.equal(open.kind, 'deny')
  assert.equal(open.info.code, 'interrogation-required')
  assert.match(open.reason, /q1/)
  assert.match(open.reason, /fangcun_interrogation_answer/)
  // 还没有回合记录时不能插件先 deny（否则主进程永远开不出第一回合）；放给主进程去开回合
  const unopened = interrogationGateDecision({
    tool: 'move_status', args: { id: 'c1', status: '待验收' },
    state: { ok: true, exists: false, accepted: false },
  })
  assert.equal(unopened.kind, 'allow')
  assert.equal(unopened.info.code, 'interrogation-not-opened')
  // 2026-12-23：改卡正文 → 基准变化 → stale；插件不能先 deny，否则 move 永远停在旧 stale 上。
  const stale = interrogationGateDecision({
    tool: 'update_task', args: { id: 'c2', fields: { status: '待验收' } },
    state: { ok: true, accepted: false, stale: true, status: 'stale' },
  })
  assert.equal(stale.kind, 'allow')
  assert.equal(stale.info.code, 'interrogation-base-changed')
})

test('③ 读不到状态 = fail-closed（deny），不是放行', () => {
  const none = interrogationGateDecision({ tool: 'move_status', args: { id: 'c1', status: '待验收' }, state: null })
  assert.equal(none.kind, 'deny')
  assert.equal(none.info.code, 'interrogation-required')
  const no = interrogationGateDecision({ tool: 'move_status', args: { id: 'c1', status: '待验收' }, state: { ok: false, error: 'pipe down' } })
  assert.equal(no.kind, 'deny')
})

test('④ 状态/提交文案说清 accepted 与否与待答问题', () => {
  const t = interrogationStateText({
    ok: true, exists: true, card_id: 'c1', accepted: false, status: 'rejected', blocking: 1, round_id: 'iq-1',
    questions: [{ id: 'q1', text: '请给 file 证据', blocking: true }], reason: '证据核不到',
  })
  assert.match(t, /accepted=false/)
  assert.match(t, /q1/)
  assert.match(t, /证据核不到/)
  assert.match(interrogationSubmitText({ accepted: true, round_id: 'iq-1' }), /通过/)
  assert.match(interrogationSubmitText({ accepted: false, error: '证据核不到', status: 'rejected', remaining_questions: [{ id: 'q1', text: '补证据' }] }), /q1/)
})

test('⑤ 观察事实：只记改文件与跑命令两类', () => {
  assert.deepEqual(observedRefsOfToolCall('write', { file_path: 'a/b.ts' }), [{ kind: 'file', id: 'a/b.ts' }])
  assert.deepEqual(observedRefsOfToolCall('edit', { path: 'c.ts' }), [{ kind: 'file', id: 'c.ts' }])
  assert.deepEqual(observedRefsOfToolCall('pwsh', { command: 'node x.cjs' }), [{ kind: 'cmd', id: 'node x.cjs' }])
  assert.deepEqual(observedRefsOfToolCall('bash', { cmd: 'npm test' }), [{ kind: 'cmd', id: 'npm test' }])
  assert.ok(observedRefsOfToolCall('apply_patch', { patch: '*** Update File: d/e.ts' }).some((r) => r.kind === 'file' && r.id === 'd/e.ts'))
  assert.deepEqual(observedRefsOfToolCall('read', { file_path: 'a/b.ts' }), [])
  assert.deepEqual(observedRefsOfToolCall('write', { file_path: '' }), [])
})

test('⑥ 深入拷问会话：标记、绑定与只读闸', () => {
  assert.deepEqual(parseDeepInterrogationMarker('fc-interrogate card:card-abc\n\n【方寸 · 深入拷问】'), { cardId: 'card-abc' })
  assert.equal(parseDeepInterrogationMarker('普通派单正文没有标记'), null)
  assert.equal(parseDeepInterrogationMarker('fc-interrogate card:'), null)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-iq-bind-'))
  assert.equal(bindInterrogationSession(tmp, { sessionId: 's-deep', project: 'fangcun-base', cardId: 'card-abc', role: 'interrogator' }), true)
  assert.equal(interrogationBindingOf(tmp, 's-deep')?.cardId, 'card-abc')
  assert.equal(interrogationBindingOf(tmp, 's-deep')?.role, 'interrogator')
  // 只读闸：写文件/改卡/交回答/出问卷被拒；读与跑命令允许
  for (const [tool, args] of [
    ['write', { file_path: 'a.ts' }], ['edit', { file_path: 'a.ts' }], ['apply_patch', { patch: 'x' }],
    ['fangcun_write', { action: 'move', id: 'c1', status: '待验收' }], ['move_status', { id: 'c1', status: '待验收' }],
    ['update_task', { id: 'c1', fields: { status: '待验收' } }], ['fangcun_interrogation_answer', { id: 'c1', answers: [] }],
    ['fangcun_plan_submit', { summary: 'x' }], ['fangcun_qn_propose', { title: 't' }],
  ]) {
    assert.match(interrogatorDenyReason(tool, args), /只读|二次意见/, tool + ' 应被只读闸拒')
  }
  for (const [tool, args] of [
    ['read', { file_path: 'a.ts' }], ['pwsh', { command: 'git diff' }], ['fangcun_card', { id: 'c1' }],
    ['fangcun_interrogation_state', { id: 'c1' }], ['fangcun_context', { project: 'fangcun-base' }],
  ]) {
    assert.equal(interrogatorDenyReason(tool, args), '', tool + ' 不该被只读闸拒')
  }
  fs.rmSync(tmp, { recursive: true, force: true })
})
