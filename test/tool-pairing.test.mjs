/**
 * 孤儿 tool 消息自愈的判据（2026-12-07）。
 *
 * 这些用例直接对应本机对 commandcode 的复现结论：
 *   · 有配对 → 上游 200
 *   · 无配对 → 上游 400「refused as malformed」
 * 所以测试要钉的是：**任何孤儿都必须被丢掉**，且不许把正常的配上对的消息误伤。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { repairToolPairing } from '../lib/toolPairing.js'

const assistantWithCalls = (ids, text = '') => ({
  role: 'assistant',
  content: [
    ...(text ? [{ type: 'text', text }] : []),
    ...ids.map((id) => ({ type: 'tool-call', id, name: 'x', arguments: '{}' })),
  ],
})
const toolResult = (callId, text = 'ok') => ({ role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] })
const user = (text = 'hi') => ({ role: 'user', content: [{ type: 'text', text }] })

test('正常的工具轮次：原样保留，一条都不丢', () => {
  const input = [user(), assistantWithCalls(['a', 'b']), toolResult('a'), toolResult('b')]
  const r = repairToolPairing(input)
  assert.equal(r.dropped, 0)
  assert.equal(r.droppedAssistantBlocks, 0)
  assert.equal(r.messages.length, input.length)
})

test('孤儿 tool 消息（前面没有 assistant）必须被丢掉', () => {
  // 这一条就是上游 400 的最小形状：只有 tool，前面是 user
  const input = [user(), toolResult('ghost')]
  const r = repairToolPairing(input)
  assert.equal(r.dropped, 1)
  assert.deepEqual(r.droppedIds, ['ghost'])
  assert.equal(r.messages.length, 1, '只留下 user')
  assert.equal(r.messages[0].role, 'user')
})

test('assistant 被跳过（aborted）后留下的孤儿：整串丢掉，其余不动', () => {
  // 复刻真实缺陷：assistant 被 pi-ai 的 skip 规则跳过，它的 tool 结果却发了
  const input = [
    user('第一问'),
    assistantWithCalls(['a']), toolResult('a'),          // 正常轮
    user('第二问'),
    toolResult('b'), toolResult('c'),                     // 孤儿：对应 b/c 的 assistant 被丢了
    assistantWithCalls(['d']), toolResult('d'),          // 后面的正常轮
  ]
  const r = repairToolPairing(input)
  assert.equal(r.dropped, 2, 'b 与 c 都要丢')
  assert.equal(r.droppedAssistantBlocks, 0, '没有残缺的 tool-call 块')
  assert.equal(r.messages.length, input.length - 2)
  // 正常的 a / d 轮必须还在
  const ids = r.messages.filter((m) => m.role === 'tool').map((m) => m.toolCallId)
  assert.deepEqual(ids, ['a', 'd'])
})

test('tool_calls 为空数组的 assistant 也留不住它的 tool 结果', () => {
  const input = [user(), { role: 'assistant', content: [{ type: 'text', text: '我查' }] }, toolResult('a')]
  const r = repairToolPairing(input)
  assert.equal(r.dropped, 1, 'assistant 没有 tool-call 块 → tool 结果是孤儿')
})

test('残缺轮次：tool-call 块没有对应结果 → 删掉那个块，消息留着', () => {
  const input = [user(), assistantWithCalls(['a', 'b'], '要调用两个'), toolResult('a')]
  const r = repairToolPairing(input)
  assert.equal(r.dropped, 0, 'tool 结果 a 是配上的，不丢')
  assert.equal(r.droppedAssistantBlocks, 1, 'b 没有结果，删块')
  const assistant = r.messages.find((m) => m.role === 'assistant')
  const remained = assistant.content.filter((x) => x.type === 'tool-call').map((x) => x.id)
  assert.deepEqual(remained, ['a'])
  assert.ok(assistant.content.some((x) => x.type === 'text'), '文字部分不许被误删')
})

test('不改入参（纯函数）', () => {
  const input = [user(), toolResult('ghost')]
  const before = JSON.stringify(input)
  repairToolPairing(input)
  assert.equal(JSON.stringify(input), before, '修的是"发出去的那份"，不许就地改会话历史')
})

test('空 / 坏输入不炸', () => {
  assert.equal(repairToolPairing(null).dropped, 0)
  assert.equal(repairToolPairing([]).dropped, 0)
  const r = repairToolPairing([null, undefined, 42, user()])
  assert.equal(r.messages.length, 4, '认不出的元素原样放行，不丢')
})

test('同 id 的 tool 结果只销一次账（重复结果算孤儿）', () => {
  const input = [user(), assistantWithCalls(['a']), toolResult('a'), toolResult('a')]
  const r = repairToolPairing(input)
  assert.equal(r.dropped, 1, '第二个重复的 a 没有对应 call，丢掉')
})
