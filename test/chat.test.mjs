import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildProjectChatPrompt, buildProjectPlanPrompt, buildProjectSavePrompt,
  parseProjectChatInput, parseProjectPlanInput, pickProjectSession,
} from '../lib/chat.js'

test('聊项目命令输入：项目 id + 可选第一句', () => {
  assert.deepEqual(parseProjectChatInput(''), { project: '', firstLine: '', newSession: false, resume: false })
  assert.deepEqual(parseProjectChatInput('   '), { project: '', firstLine: '', newSession: false, resume: false })
  assert.deepEqual(parseProjectChatInput('demo'), { project: 'demo', firstLine: '', newSession: false, resume: false })
  assert.deepEqual(parseProjectChatInput('demo 这个项目卡在哪？'), { project: 'demo', firstLine: '这个项目卡在哪？', newSession: false, resume: false })
  assert.deepEqual(parseProjectChatInput('  demo   第一行\n第二行  '), { project: 'demo', firstLine: '第一行\n第二行', newSession: false, resume: false })
  assert.deepEqual(parseProjectChatInput('--new demo 现在卡在哪'), { project: 'demo', firstLine: '现在卡在哪', newSession: true, resume: false })
  assert.deepEqual(parseProjectChatInput('  --new   demo  '), { project: 'demo', firstLine: '', newSession: true, resume: false })
  assert.deepEqual(parseProjectChatInput('--resume demo 接着聊入口'), { project: 'demo', firstLine: '接着聊入口', newSession: false, resume: true })
  assert.deepEqual(parseProjectChatInput('  --resume   demo  '), { project: 'demo', firstLine: '', newSession: false, resume: true })
  assert.deepEqual(parseProjectChatInput('--new --resume demo x'), { project: 'demo', firstLine: 'x', newSession: true, resume: true })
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

test('规划命令输入：项目 id + 关注点 + --new', () => {
  assert.deepEqual(parseProjectPlanInput(''), { project: '', focus: '', newSession: false, resume: false })
  assert.deepEqual(parseProjectPlanInput('demo 先把切片状态做对'), { project: 'demo', focus: '先把切片状态做对', newSession: false, resume: false })
  assert.deepEqual(parseProjectPlanInput('--new demo 先问清最小成品'), { project: 'demo', focus: '先问清最小成品', newSession: true, resume: false })
  assert.deepEqual(parseProjectPlanInput('--resume demo 继续上次规划'), { project: 'demo', focus: '继续上次规划', newSession: false, resume: true })
})

test('会话映射选行：优先本轮 preferredKind，不猜别项目', () => {
  const rows = [
    { project: 'demo', sessionId: 's-chat', kind: 'chat', title: '聊项目 · demo' },
    { project: 'other', sessionId: 's-other', kind: 'chat', title: '聊项目 · other' },
    { project: 'demo', sessionId: 's-plan', kind: 'plan', title: '规划 · demo' },
  ]
  assert.equal(pickProjectSession(rows, 'demo', 'chat').sessionId, 's-chat')
  assert.equal(pickProjectSession(rows, 'demo', 'plan').sessionId, 's-plan')
  assert.equal(pickProjectSession(rows, 'demo', 'missing').sessionId, 's-plan', '没有同类就退回最近一条本项目会话')
  assert.equal(pickProjectSession(rows, 'nope', 'chat'), null)
  assert.equal(pickProjectSession([{ project: 'demo' }], 'demo', 'chat'), null, '没有 sessionId 不算')
})

test('结论回写消息：点名 fangcun_write / decision_propose 只能待审批', () => {
  const text = buildProjectSavePrompt('sitian', '先做入口一条，不再铺第二摊')
  assert.match(text, /项目「sitian」/)
  assert.match(text, /fangcun_search \/ fangcun_card/)
  assert.match(text, /fangcun_write/)
  assert.match(text, /decision_propose/)
  assert.match(text, /待审批/)
  assert.match(text, /不要替项目编/)
  assert.match(text, /结论原文：先做入口一条，不再铺第二摊/)
})

test('规划启动消息：先问清再写规划，绝不先写文件', () => {
  const text = buildProjectPlanPrompt('sitian', '先问清最小成品', {
    dataDir: 'E:/data/fangcun', repo: 'E:/code/sitian',
  })
  assert.match(text, /项目「sitian」/)
  assert.match(text, /不是施工/)
  assert.match(text, /fangcun_context（project="sitian"）/)
  assert.match(text, /fangcun_memory_briefing（project="sitian"）/)
  assert.match(text, /E:\/data\/fangcun\/task-data\/需求\/sitian\.md/)
  assert.match(text, /E:\/data\/fangcun\/task-data\/现状包\/sitian\.md/)
  assert.match(text, /先问清楚/)
  assert.match(text, /没问清之前不要写/)
  assert.match(text, /ask_user_question/)
  assert.match(text, /用户这次先给的关注点：先问清最小成品/)

  const writeAt = text.indexOf('第三步：用户回答后再写规划产物')
  const askAt = text.indexOf('第二步：**先问清楚')
  assert.ok(askAt >= 0 && writeAt > askAt, '必须先问清楚，再写规划')
  assert.match(text, /E:\/data\/fangcun\/task-data\/规划\/sitian\.md/)
  assert.match(text, /## 交付物切片/)
  assert.match(text, /## 风险与依赖/)
  assert.match(text, /不要把仓库回归测试数|不要拿仓库回归测试数/)
  assert.match(text, /不要替用户批准规划/)
  const withoutDir = buildProjectPlanPrompt('sitian', '')
  assert.match(withoutDir, /用户还没有给具体关注点/)
  assert.match(withoutDir, /task-data\/规划\/sitian\.md/)
  assert.ok(!withoutDir.includes('用户这次先给的关注点'), '没给关注点就不要编一句')
})
