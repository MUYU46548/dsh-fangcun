import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildProjectChatPrompt, buildProjectPlanChatPrompt, buildProjectSavePrompt,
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

test('规划对话启动消息（「让 DSH 做规划」）：读项目、用大白话聊、聊成的结论才落卡；不问模式/范围、不写旧文档', () => {
  const text = buildProjectPlanChatPrompt('sitian', '这个项目现在最该先做什么？')
  assert.match(text, /项目「sitian」/)
  assert.match(text, /fangcun_context（project="sitian"）/)
  assert.match(text, /fangcun_memory_briefing（project="sitian"）/)
  assert.match(text, /一次只问一个/)
  assert.match(text, /不要问“全项目还是定向”/)
  assert.match(text, /不要问内部字段名或卡片编号/)
  assert.match(text, /用户明确同意后/)
  assert.match(text, /action=create/)
  assert.match(text, /cmd: \/ str: \/ num: \/ file:/)
  assert.match(text, /decision_propose/)
  assert.match(text, /待审批/)
  assert.match(text, /不写 task-data\/规划\//)
  assert.match(text, /不改代码/)
  assert.match(text, /用户想先说的：这个项目现在最该先做什么？/)
  assert.ok(!/fangcun_plan_submit|fangcun_plan_state|规划回合/.test(text), '规划对话不是控制面回合')
  const noFirst = buildProjectPlanChatPrompt('sitian', '')
  assert.ok(!noFirst.includes('用户想先说的'), '没给第一句就不要编一句')
  assert.match(noFirst, /先用两三句说清你读到的项目现状/, '没给第一句时先汇报现状再问')
})

test('规划对话 prompt 要叠加现有零件 + 硬输出标准 + 专家团（2026-12-19 晚）', () => {
  const text = buildProjectPlanChatPrompt('sitian', '', { dataDir: 'E:/CODE/CangKu/fangcun', expertTeam: true })
  // 叠加：需求 / 现状包 / 决定 / 已排除 / 旧归档 / 问卷 / 卡 / 日志 / 记忆
  assert.match(text, /task-data\/需求\/sitian\.md/)
  assert.match(text, /task-data\/现状包\/sitian\.md/)
  assert.match(text, /task-data\/决定\.md/)
  assert.match(text, /task-data\/已排除\.md/)
  assert.match(text, /task-data\/规划\/sitian\.md/)
  assert.match(text, /fangcun_qn_list/)
  assert.match(text, /fangcun_tasks/)
  assert.match(text, /fangcun_logs/)
  // 专家团：4 路不同视角（异质性）+ 每一路要说得出具体错，否则砍掉
  assert.match(text, /Agent Teams/)
  assert.match(text, /产品\/用户信号/)
  assert.match(text, /代码与数据真相/)
  assert.match(text, /历史否决与红线/)
  assert.match(text, /红队挑错/)
  assert.match(text, /每一路必须说出它抓到的具体错/)
  assert.match(text, /不加人、不加轮/)
  // 硬输出标准：只有 A / B 两种合法形状，禁止复述台账与工程内部问题
  assert.match(text, /只有两种合法形状/)
  assert.match(text, /2–3 条可执行方向/)
  assert.match(text, /现在不值得规划/)
  assert.match(text, /先给判断/)
  assert.match(text, /先做功课/)
  assert.match(text, /诊断只是第一步/)
  assert.match(text, /性能、存档体积/)
  assert.match(text, /拿什么当基线/)
  assert.match(text, /去量差距/)
  assert.match(text, /验收不能只写“有报告\/有指标\/用户确认”/)
  assert.match(text, /落卡前必须已有上面的判断\+方向\+代价\+验收/)
  assert.match(text, /替哪个决定服务/)
  assert.match(text, /什么算更好（基线\/指标\/判据）/)
  assert.match(text, /禁止：复述未结卡清单/)
  assert.match(text, /复述未结卡清单/)
  assert.match(text, /工程内部的事（重启 DSH、提交\/未提交、改哪个文件/)
  assert.match(text, /一次只问一个真正需要用户决定的产品取舍/)
  // 没开专家团时不冒充
  const solo = buildProjectPlanChatPrompt('sitian', '')
  assert.ok(!/Agent Teams/.test(solo), '宿主没 Agent Teams 时不许在 prompt 里假装开了专家团')
  // 2026-12-19 晚：不再丢掉派单正文里方寸已带上的上下文（含项目模板配置 / 硬证据包），且列出项目配置文件
  assert.match(text, /task-data\/项目配置\/sitian\.md/)
  const withPreface = buildProjectPlanChatPrompt('sitian', '', { dataDir: 'E:/CODE/CangKu/fangcun', preface: '## 项目模板配置（每个任务都要遵守）\n- 规则 X' })
  assert.match(withPreface, /方寸派单时已经带上的上下文/)
  assert.match(withPreface, /## 项目模板配置（每个任务都要遵守）/)
  assert.ok(!/方寸派单时已经带上的上下文/.test(text), '没有派单正文就不摆空标题')
})

test('规划对话 prompt 瘦身（2026-12-20 用户：提示词臃肿）：短了但硬约束一条没丢', () => {
  const text = buildProjectPlanChatPrompt('sitian', '这个项目现在最该先做什么？', {
    dataDir: 'E:/CODE/CangKu/fangcun', expertTeam: true,
  })
  // 长度上限：旧版 1800 字；瘦身后 1258 字 + 余量。再胖回来就当场红。
  assert.ok(text.length <= 1350, '规划对话 prompt 必须保持瘦身：' + text.length + ' 字')
  const HARD = [
    /只有两种合法形状/,
    /先给判断/,
    /2–3 条可执行方向/,
    /现在不值得规划/,
    /先做功课/,
    /诊断只是第一步/,
    /性能、存档体积/,
    /拿什么当基线/,
    /去量差距/,
    /验收不能只写“有报告\/有指标\/用户确认”/,
    /落卡前必须已有上面的判断\+方向\+代价\+验收/,
    /复述未结卡清单/,
    /工程内部的事（重启 DSH/,
    /一次只问一个真正需要用户决定的产品取舍/,
    /不要问“全项目还是定向”/,
    /用户明确同意后/,
    /action=create/,
    /cmd: \/ str: \/ num: \/ file:/,
    /decision_propose/,
    /待审批/,
    /不写 task-data\/规划\//,
    /不改代码/,
    /不替用户确认、完成或驳回/,
  ]
  for (const re of HARD) assert.match(text, re, '硬约束丢了：' + String(re))
  // 长规则外移：完整检查清单/示例在按需文档里，不整本塞进 prompt
  assert.match(text, /更全的检查清单与示例（按需读）/)
  assert.match(text, /docs\/agent-notes\/规划对话-输出标准与规则\.md/)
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
