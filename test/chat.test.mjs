import test from 'node:test'
import assert from 'node:assert/strict'
import { buildProjectChatPrompt, parseProjectChatInput } from '../lib/chat.js'

test('聊项目命令输入：项目 id + 可选第一句', () => {
  assert.deepEqual(parseProjectChatInput(''), { project: '', firstLine: '' })
  assert.deepEqual(parseProjectChatInput('   '), { project: '', firstLine: '' })
  assert.deepEqual(parseProjectChatInput('demo'), { project: 'demo', firstLine: '' })
  assert.deepEqual(parseProjectChatInput('demo 这个项目卡在哪？'), { project: 'demo', firstLine: '这个项目卡在哪？' })
  assert.deepEqual(parseProjectChatInput('  demo   第一行\n第二行  '), { project: 'demo', firstLine: '第一行\n第二行' })
})

test('聊项目启动消息：先读上下文；只聊不自动写卡', () => {
  const text = buildProjectChatPrompt('sitian', '现在卡在哪？')
  assert.match(text, /项目「sitian」/)
  assert.match(text, /fangcun_context（project="sitian"）/)
  assert.match(text, /fangcun_memory_briefing（project="sitian"）/)
  assert.match(text, /不是施工/)
  assert.match(text, /不要自动建卡、改卡、改文件或派单/)
  assert.match(text, /只有用户明确说/)
  assert.match(text, /用户的第一句：现在卡在哪？/)
  const noFirst = buildProjectChatPrompt('sitian', '')
  assert.ok(!noFirst.includes('用户的第一句'), '没给第一句就不要编一句')
})
