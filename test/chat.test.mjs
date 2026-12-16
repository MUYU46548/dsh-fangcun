import test from 'node:test'
import assert from 'node:assert/strict'
import { buildProjectChatPrompt, parseProjectChatInput } from '../lib/chat.js'

test('聊项目命令输入：项目 id + 可选第一句', () => {
  assert.deepEqual(parseProjectChatInput(''), { project: '', firstLine: '', newSession: false })
  assert.deepEqual(parseProjectChatInput('   '), { project: '', firstLine: '', newSession: false })
  assert.deepEqual(parseProjectChatInput('demo'), { project: 'demo', firstLine: '', newSession: false })
  assert.deepEqual(parseProjectChatInput('demo 这个项目卡在哪？'), { project: 'demo', firstLine: '这个项目卡在哪？', newSession: false })
  assert.deepEqual(parseProjectChatInput('  demo   第一行\n第二行  '), { project: 'demo', firstLine: '第一行\n第二行', newSession: false })
  assert.deepEqual(parseProjectChatInput('--new demo 现在卡在哪'), { project: 'demo', firstLine: '现在卡在哪', newSession: true })
  assert.deepEqual(parseProjectChatInput('  --new   demo  '), { project: 'demo', firstLine: '', newSession: true })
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
  assert.match(noFirst, /用户还没说具体聊什么/, '没给第一句时让它先汇报已读到的项目事实再问用户')
})
