/**
 * 提示词（规则段 + 一行现状）与自证 sidecar 的测试。
 *
 * 这里的判据都对应契约 ②⑦–⑩：开工触发 / 收工回写 / 新问题建卡 / 不过度触发。
 * 它们原本只能"人看对话"，现在由三样东西变成机器可读：
 *  · 规则段文本里有四个触发点（模型看得到才会照做）；
 *  · 一行现状是同步缓存（不卡每一轮）、方寸没开就明说未连接；
 *  · `tool/call` 落 `tools.jsonl`（事后对账用）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  BoardStatus, countOpen, formatStatusLine, formatContextLine, CLOSED_STATUSES, STATUS_REFRESH_MS,
} from '../lib/status.js'
import { ToolProof, isFangcunTool, MAX_PROOF_ROWS, proofPaths, FANGCUN_TOOL_PREFIX } from '../lib/proof.js'
import {
  RULES_TEXT, SHORT_RULES_TEXT, RULES_SECTION_NAME, STATUS_CONTEXT_NAME, MEMORY_CONTEXT_NAME,
  RULES_ORDER, STATUS_ORDER, registerPrompt, isFangcunSession, rulesTextForAssembly,
} from '../lib/prompt.js'

const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fc-prompt-'))

test('①b 规则段必须同时给出两条路径（MCP 掉线时不能变成死指令）', () => {
  // 2026-11-17：原来只写 `mcp__fangcun__*`。那批属于方寸 MCP 客户端，
  // 掉线时工具表里根本没有这些名字 → 模型照着调会报"没有这个工具"。
  // 所以规则段要同时给出插件工具名，并说明优先用哪个。
  assert.match(RULES_TEXT, /fangcun_tasks/, '要给出插件工具名')
  assert.match(RULES_TEXT, /fangcun_card/)
  assert.match(RULES_TEXT, /fangcun_write/)
  assert.match(RULES_TEXT, /mcp__fangcun__list_tasks/, 'MCP 那套也要留着（连上时它更直接）')
  assert.match(RULES_TEXT, /不依赖 MCP 客户端/, '要说清插件工具为什么不依赖 MCP')
  assert.match(RULES_TEXT, /优先插件工具/, '两个都有时要给明确优先级，别让模型自己猜')
})

test('①c 规则段钉住「只到待验收」—— 两道锁的第一道（第二道在方寸本体）', () => {
  // 梅林 2026-11-17："DSH 也得过闸……智能层不豁免治理层"。
  // 真正的硬拒在方寸 `mcp/tools.ts` 的 move_status（完成/驳回直接报错），
  // 但模型不该先撞墙才知道 —— 规则段要提前说清。
  assert.match(RULES_TEXT, /待验收/, '要写明只到待验收')
  assert.match(RULES_TEXT, /完成.*驳回.*签字|签字/, '要说清完成/驳回是用户的签字')
  assert.match(RULES_TEXT, /拒绝|硬拒/, '要说明方寸会拒绝，别让模型去试')
})

test('①c2 规则段要求驳回卡先读理由再动（2026-12-02：列表带 rework/rejectReason）', () => {
  // 病根：`fangcun_tasks` 旧输出只有 id/title/status/project，而"退回返工"后状态是「待办」——
  // 被驳回的卡和普通待办长得一模一样，agent 不看理由就可能按错方向重做。
  assert.match(RULES_TEXT, /rejectReason/, '要告诉模型列表里这个字段是什么')
  assert.match(RULES_TEXT, /先 `fangcun_card` 读完整理由/, '要给出动作，不是只描述字段')
  assert.match(RULES_TEXT, /不许不看理由就 move/, '要把"不看理由就动状态"写成禁止项')
})
test('①d 「待验收」= 验收项全部验过，不是「差不多了」（用户 2026-11-17 的原话）', () => {
  // 用户："没做完的东西就不该这样放，我除了签完成只有驳回"。
  // 我把一张标题写着"待重启复核"的卡送进待验收，逼他在两个都不对的选项里选 —— 这条钉住它。
  assert.match(RULES_TEXT, /验收项全部验过/, '要把"待验收"的定义写死，不能只写"移到待验收就停手"')
  assert.match(RULES_TEXT, /不是"差不多了"|不是「差不多了」/, '要显式否掉"差不多了"这个理解')
  // 三类"还没验完"的字样必须被点名：卡上留着这些就不许送签
  for (const word of ['待复核', '待真机', '待重启']) {
    assert.ok(RULES_TEXT.includes(word), '要点名「' + word + '」这类字样 —— 卡上留着它就不许进待验收')
  }
  assert.match(RULES_TEXT, /留在 `进行中`/, '没验完该去哪儿：留在进行中')
  assert.match(RULES_TEXT, /二选一/, '要说清害处：逼用户在完成/驳回里二选一，两个都不对')
  assert.match(RULES_TEXT, /我的错/, '这是 agent 的错，不许写成用户的负担')
})

test('① 规则段钉住四个触发点（⑦开工第一件事 / ⑧收工回写 / ⑨新问题建卡 / ⑩不过度触发）', () => {
  // 2026-11-17 改：`开工先查` → `开工第一件事是 fangcun_context`。
  // 原话术只说"先查"，模型可以理解成"先 list_tasks 看一眼"（真机实测：插件工具 0 次使用）。
  // 现在把**具体是哪个工具、为什么不是 MCP 那五跳**写死在规则段里。
  assert.match(RULES_TEXT, /开工第一件事/)
  assert.match(RULES_TEXT, /fangcun_context/, '必须点名这一次调用，不能说"先查方寸"了事')
  assert.match(RULES_TEXT, /五次/, '要说清 MCP 那条路要五跳 —— 这是模型换用插件工具的唯一理由')
  assert.match(RULES_TEXT, /收工回写/)
  assert.match(RULES_TEXT, /新问题建卡/)
  // 「不过度触发」是反例条款：闲聊不查
  assert.match(RULES_TEXT, /闲聊/)
  // 不许假装写成功
  assert.match(RULES_TEXT, /不要声称已经改好/)
  // 工具名要写对（模型照着调），并且明确不许手改数据文件
  assert.match(RULES_TEXT, /mcp__fangcun__list_tasks/)
  assert.match(RULES_TEXT, /不要手改 `task-data\/`/)
})

test('①b 记忆规则：工具名真实存在、写口只说待审批、触发白名单与旧“收尾自检”说法已消失', () => {
  // 2026-11-25（P16.1/P16.2）：提示词点名的记忆工具必须和工具面一致 ——
  // 0.7.8 的病根就是「教了 memory_search、工具面没有」，模型只能空转。
  for (const name of [
    'fangcun_memory_search',
    'fangcun_memory_read',
    'fangcun_memory_write',
    'fangcun_memory_organize',
  ]) {
    assert.match(RULES_TEXT, new RegExp(name), '提示词必须点名 ' + name)
  }
  assert.match(RULES_TEXT, /待审批/, '写口必须说清永远落待审批')
  assert.match(RULES_TEXT, /不能自批/, '要显式禁止自批')
  assert.match(RULES_TEXT, /触发白名单/, '触发必须改成事件白名单')
  assert.match(RULES_TEXT, /事故 \/ 被驳回/, '白名单要列出六类痛点事件')
  assert.match(RULES_TEXT, /没有事件就答“没有事件，不记”/, '没有痛点事件时不许催记')
  assert.match(RULES_TEXT, /why/, '候选必须填 why（为什么值得记）')
  assert.doesNotMatch(RULES_TEXT, /收尾自检/, '旧的每轮收尾自检说法必须消失')
  assert.doesNotMatch(RULES_TEXT, /一件活做完[^\\n]*值得进记忆/, '不许每轮收尾催交记忆')
  assert.doesNotMatch(RULES_TEXT, /这轮有没有值得进记忆/, '旧的收尾追问必须消失')
  assert.doesNotMatch(RULES_TEXT, /(?<!fangcun_)memory_(search|read|write|organize)/, '不许出现裸的 MCP 名')
})

test('② registerPrompt：段 + 两块 context（现状 / 记忆）都注册，名字/顺序对得上，disposer 全撤', () => {
  const calls = []
  const sp = {
    section(input) { calls.push(['section', input]); return () => calls.push(['off-section']) },
    context(input) { calls.push(['context', input]); return () => calls.push(['off-context']) },
  }
  // ⚠ 2026-11-24 改（问卷 B6=C：自动推一屏）：context 从 1 块变成 2 块 ——
  //   `status`（一行现状，随卡数微动）与 `memory`（记忆核心，只在记忆真改了才动）**节奏不同**，
  //   合在一处会让"卡数变一次 → 记忆也重发一次"。
  const dispose = registerPrompt(sp, {
    line: () => '全部项目 · 未完成 3 张 · 截至 18:30',
    memoryLine: () => '- [D5] 禁止 agent 自行 kill 宿主。 → mem-1',
  })

  const section = calls.find(([kind]) => kind === 'section')[1]
  const contexts = calls.filter(([kind]) => kind === 'context').map(([, v]) => v)
  assert.equal(section.name, RULES_SECTION_NAME)
  assert.equal(section.order, RULES_ORDER)
  assert.equal(typeof section.text, 'function', '规则段按会话类型选文本（2026-12-23 · 问卷 S1=A）')
  assert.equal(section.text({ session: { id: 'fangcun-dispatch-test' } }), RULES_TEXT,
    '方寸会话拿到静态完整规则段（不掺动态数据，提示词缓存靠这个）')

  assert.equal(contexts.length, 2, '现状 + 记忆，两块')

  const status = contexts.find((c) => c.name === STATUS_CONTEXT_NAME)
  assert.equal(status.order, STATUS_ORDER)
  assert.equal(status.text(), '全部项目 · 未完成 3 张 · 截至 18:30')

  const memory = contexts.find((c) => c.name === MEMORY_CONTEXT_NAME)
  assert.ok(memory, '记忆块必须注册（否则 agent 永远看不到记忆 —— 这就是「开一百次会话一次不看」）')
  assert.equal(memory.order, STATUS_ORDER + 1, '记忆排在现状之后')
  assert.match(memory.text(), /禁止 agent 自行 kill/, '记忆块的正文来自 memory_core')

  dispose()
  assert.deepEqual(
    calls.slice(3),
    [['off-section'], ['off-context'], ['off-context']],
    'disposer 要把三块都撤掉（漏一块就会留一条僵尸提示）',
  )
})

test('②b 记忆块：内容必须**稳定**（不稳定会让 DSH 每分钟重发一条运行时提醒）', () => {
  // 这不是洁癖：formatContextLine 上面那段事故说明——DSH 拿所有 section 的**原文**逐字比较，
  // 变了就追加一条 system-reminder。方寸那行原来带分钟级时间戳，结果**每分钟一条**，
  // 把 DSH 自己 10 分钟的时钟节流完全绕过。记忆块若带"刚刚刷新/截至 HH:MM"就是同一个病。
  const calls = []
  const sp = {
    section() { return () => {} },
    context(input) { calls.push(input); return () => {} },
  }
  registerPrompt(sp, {
    line: () => '全部项目 · 未完成 3 张',
    memoryLine: () => '- [D5] 禁止 agent 自行 kill 宿主。 → mem-1',
  })
  const memory = calls.find((c) => c.name === MEMORY_CONTEXT_NAME)
  const a = memory.text()
  // 隔开一段时间再取一次 —— 真实现里这中间会刷新 N 次
  const b = memory.text()
  assert.equal(a, b, '同样输入必须给同样输出')
  assert.doesNotMatch(a, /\d{1,2}:\d{2}/, '**不许带时刻**（HH:MM 会让 DSH 每分钟判定"变了"）')
  assert.doesNotMatch(a, /截至|刚刚|刚刚刷新/, '不许带"截至/刚刚"这类会随时间变的词')
})

test('②c 记忆块为空时不许编、不许说"没有记忆"', () => {
  const calls = []
  const sp = {
    section() { return () => {} },
    context(input) { calls.push(input); return () => {} },
  }
  // memoryLine 给空串（= 没连上 / 记忆关着 / core 为空）时，context 的文本必须是空串，
  // 而不是"（没有记忆）"这种谎话 —— 空、关、读失败、没连上是四件事。
  registerPrompt(sp, { line: () => 'x', memoryLine: () => '' })
  const memory = calls.find((c) => c.name === MEMORY_CONTEXT_NAME)
  assert.equal(memory.text(), '', '空就是空，不许编一句话')
})

test('②d 约束注入按会话类型默认（2026-12-23 · 问卷 S1=A）：方寸会话完整规则，普通会话只一行提示', () => {
  // 用户 2026-12-21：「有时候只是闲聊或者问简单问题，也要被卡半小时，花一堆钱」。
  // 拍板选 A：按会话类型默认，不新增设置项；方寸派单/方寸相关会话注入完整规则段，
  // 普通会话只保留工具提示一行（不含开工/收工硬闸文案）。
  for (const id of ['fangcun-dispatch-abc-123', 'fangcun-chat-x', 'fangcun-plan-x', 'fangcun-shape-x', 'fangcun-qa-x']) {
    assert.equal(isFangcunSession({ session: { id } }), true, id + ' 是方寸会话')
    assert.equal(rulesTextForAssembly({ session: { id } }), RULES_TEXT, id + ' 拿完整规则')
  }
  for (const ctx of [
    { session: { id: 'chat-2026-abc' } },
    { session: { id: '9f8e7d6c-1234-4abc-9def-0123456789ab' } },
    { session: {} },
    {},
    null,
  ]) {
    assert.equal(isFangcunSession(ctx), false, '普通会话不命中')
    assert.equal(rulesTextForAssembly(ctx), SHORT_RULES_TEXT, '普通会话只拿一行工具提示')
  }
  // 一行提示里要有工具名，但**不能**带完整规则段里的硬闸 / 纪律文案
  assert.match(SHORT_RULES_TEXT, /fangcun_context/)
  assert.match(SHORT_RULES_TEXT, /fangcun_tasks/)
  assert.match(SHORT_RULES_TEXT, /闲聊/)
  for (const banned of ['开工拷问', '待验收', '收工回写', '方寸硬闸', '方案拷问', '待审批', '用前检索', '开工第一件事']) {
    assert.equal(SHORT_RULES_TEXT.includes(banned), false, '普通会话一行里不许出现硬闸文案：' + banned)
  }
  assert.ok(SHORT_RULES_TEXT.length < RULES_TEXT.length / 4, '一行提示要明显短于完整规则段')
  // 装配函数崩了也不能把整轮提示词打挂：退回一行提示
  const calls = []
  const sp = {
    section(input) { calls.push(input); return () => {} },
    context() { return () => {} },
  }
  registerPrompt(sp, { line: () => 'x', rulesFor: () => { throw new Error('挂了') } })
  assert.equal(calls[0].text({ session: { id: 'fangcun-dispatch-x' } }), SHORT_RULES_TEXT)
})

test('③ provider 抛错不能带崩整轮提示词装配', () => {
  let captured = null
  const sp = {
    section() { return () => {} },
    context(input) { captured = input; return () => {} },
  }
  registerPrompt(sp, { line: () => { throw new Error('方寸炸了') } })
  assert.equal(captured.text(), '', 'provider 抛错要吞掉并给空串')
})

test('④ 一行现状的格式：全部项目 / 指定项目 / 未连接 / 未知都不糊弄', () => {
  const at = new Date(2026, 10, 3, 18, 6).getTime()
  assert.equal(formatStatusLine({ total: 114, at, project: '' }), '全部项目 · 未完成 114 张 · 截至 18:06')
  assert.equal(formatStatusLine({ total: 54, at, project: 'sitian' }), 'sitian · 未完成 54 张 · 截至 18:06')
  assert.equal(formatStatusLine({ total: null, at, error: 'ECONNREFUSED' }), '方寸 · 未连接')
  assert.equal(formatStatusLine({ total: null, at }), '方寸 · 未连接', '没数据就说没连上，不显示 0 张')
  assert.equal(formatStatusLine({ total: null, at, installed: false }), '方寸 · 未安装',
    '没装本体 ≠ 没连上：前者要请用户去下载')
  assert.equal(formatStatusLine({ total: 3, at, installed: false }), '方寸 · 未安装', '未安装优先于任何旧数字')
  assert.equal(formatStatusLine(null), '方寸 · 未连接')
})

test('④-b 给 agent 的 context 行**会话内静态**：卡数/时间变了文本也不变（否则每轮追加一条运行时快照）', () => {
  const a = formatContextLine({ total: 114, at: new Date(2026, 10, 3, 18, 6).getTime(), project: '' })
  const b = formatContextLine({ total: 3, at: new Date(2026, 11, 22, 23, 59).getTime(), project: '' })
  assert.equal(a, '全部项目 · 方寸已接入（卡数会变不注入；要看卡用 fangcun_tasks / fangcun_context）')
  assert.equal(a, b, '卡数不同、时间不同 → 文本必须逐字相同（DSH 靠这个判定"没变"；2026-12-17 改掉未完成 N 张）')
  assert.ok(!/\d/.test(a), 'agent 那份不许带任何会随轮次变的数字')
  assert.ok(!a.includes('截至'), 'agent 那份不许出现“截至”')
  assert.equal(
    formatContextLine({ total: 54, at: 1, project: 'sitian' }),
    'sitian · 方寸已接入（卡数会变不注入；要看卡用 fangcun_tasks / fangcun_context）',
  )
  assert.equal(formatContextLine({ total: null, at: 1, error: 'ECONNREFUSED' }), '方寸 · 未连接')
  assert.equal(formatContextLine({ total: null, at: 1, installed: false }), '方寸 · 未安装')
  assert.equal(formatContextLine({ total: 3, at: 1, installed: false }), '方寸 · 未安装')
  assert.equal(formatContextLine(null), '方寸 · 未连接')
  // 给人看的那一份仍然保留时间（health 要靠它说"最后一次成功是什么时候"）
  assert.match(formatStatusLine({ total: 114, at: 1, project: '' }), /截至 \d\d:\d\d$/)
  // 动态数字只留在给人看的那一行
  assert.match(formatStatusLine({ total: 114, at: 1, project: '' }), /未完成 114 张/)
})

test('⑤ 未完成口径：完成/驳回不算，空状态算（没填 ≠ 做完）', () => {
  assert.deepEqual([...CLOSED_STATUSES], ['完成', '驳回'])
  const tasks = [
    { status: '待办' }, { status: '进行中' }, { status: '' },
    { status: '完成' }, { status: '驳回' }, null, {},
  ]
  assert.equal(countOpen(tasks), 4)
  assert.equal(countOpen(null), 0)
})

/** 起一个假方寸管道，只答 list_tasks */
async function fakePipe(pipePath, { tasks, fail }) {
  const server = net.createServer((socket) => {
    let buf = ''
    socket.setEncoding('utf-8')
    socket.on('data', (chunk) => {
      buf += chunk
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        const req = JSON.parse(line)
        if (req.id === undefined) continue
        const reply = (result) => socket.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n')
        if (req.method === 'initialize') {
          reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fangcun', version: 'test' } })
        } else if (req.method === 'tools/call') {
          if (fail) {
            reply({ content: [{ type: 'text', text: JSON.stringify({ ok: false }) }], isError: true })
            continue
          }
          reply({ content: [{ type: 'text', text: JSON.stringify(tasks) }] })
        }
      }
    })
    socket.on('error', () => {})
  })
  await new Promise((resolve) => server.listen(pipePath, resolve))
  return server
}

const uniquePipe = () => `\\\\.\\pipe\\dsh-fangcun-status-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`

test('⑥ BoardStatus：刷新后只读内存，数字来自 list_tasks；方寸没开就是未连接', async () => {
  const pipePath = uniquePipe()
  const server = await fakePipe(pipePath, {
    tasks: [{ status: '待办' }, { status: '完成' }, { status: '进行中' }, { status: '' }],
  })
  try {
    const board = new BoardStatus({ pipePath, clientVersion: 'test' })
    assert.equal(board.line(), '方寸 · 未连接', '还没刷新时不能说 0 张')
    await board.refresh()
    assert.match(board.line(), /^全部项目 · 未完成 3 张 · 截至 \d\d:\d\d$/)
    assert.equal(board.contextLine(), '全部项目 · 方寸已接入（卡数会变不注入；要看卡用 fangcun_tasks / fangcun_context）',
      '注册给 agent 的那一行是静态的（不带时间/卡数；否则每轮都算“快照变了”）')
    assert.equal(board.state().total, 3)

    // provider 只读快照：再调一百次也不碰管道
    const before = Date.now()
    for (let i = 0; i < 100; i++) assert.match(board.line(), /未完成 3 张/)
    assert.ok(Date.now() - before < 1000, 'line() 必须是纯内存')
    assert.equal(STATUS_REFRESH_MS, 60_000)
  } finally {
    server.close()
  }

  // 管道不在：不抛，给"未连接"
  const dead = new BoardStatus({ pipePath: uniquePipe(), clientVersion: 'test' })
  await dead.refresh()
  assert.equal(dead.line(), '方寸 · 未连接')
  assert.ok(dead.state().error, '失败原因要留在 state 里')
})

test('⑦ 一行现状按项目过滤时把项目名带上', async () => {
  const pipePath = uniquePipe()
  const server = await fakePipe(pipePath, { tasks: [{ status: '待办' }, { status: '' }] })
  try {
    const board = new BoardStatus({ pipePath, project: 'sitian', clientVersion: 'test' })
    await board.refresh()
    assert.match(board.line(), /^sitian · 未完成 2 张 · 截至 \d\d:\d\d$/)
    assert.equal(board.contextLine(), 'sitian · 方寸已接入（卡数会变不注入；要看卡用 fangcun_tasks / fangcun_context）')
    assert.equal(board.state().project, 'sitian')
  } finally {
    server.close()
  }
})

test('⑧ 自证 sidecar：只记方寸工具、只记名字不记参数、按会话归一化 id', () => {
  const home = tmpHome()
  const proof = new ToolProof({ home })
  const session = { id: 'session-abc12345', header: { id: 'session-abc12345' } }

  const row = proof.record(session, {
    type: 'tool/call',
    data: { turn: 3, step: 1, callId: 'c1', name: FANGCUN_TOOL_PREFIX + 'list_tasks', arguments: '{"secret":"x"}' },
  })
  assert.ok(row)
  assert.equal(row.session, 'session-abc12345')
  assert.equal(row.turn, 3)
  assert.equal(row.tool, FANGCUN_TOOL_PREFIX + 'list_tasks')
  assert.equal(JSON.stringify(row).includes('secret'), false, '参数里有用户私事，绝不落盘')

  // 非方寸工具、非 tool/call、取不出会话 id —— 都不记
  assert.equal(proof.record(session, { type: 'tool/call', data: { name: 'read' } }), null)
  assert.equal(proof.record(session, { type: 'assistant/message', data: { name: FANGCUN_TOOL_PREFIX + 'list_tasks' } }), null)
  assert.equal(proof.record('[object Object]', { type: 'tool/call', data: { name: FANGCUN_TOOL_PREFIX + 'list_tasks' } }), null)

  const file = proofPaths(home).tools
  const lines = fs.readFileSync(file, 'utf-8').trim().split('\n')
  assert.equal(lines.length, 1, '只该有那一条')
  assert.equal(proof.state().rows, 1)
  assert.ok(proof.state().lastAt, '要记最后一次时间')
  assert.equal(isFangcunTool('mcp__fangcun__create_task'), true)
  assert.equal(isFangcunTool('mcp__other__x'), false)

  fs.rmSync(home, { recursive: true, force: true })
})

test('⑨ 自证日志有上限：超了丢最旧的，不许无限长', () => {
  const home = tmpHome()
  const proof = new ToolProof({ home })
  for (let i = 0; i < MAX_PROOF_ROWS + 3; i++) {
    proof.record({ id: 's1', header: { id: 's1' } }, { type: 'tool/call', data: { turn: i + 1, name: FANGCUN_TOOL_PREFIX + 'get_task' } })
  }
  const rows = fs.readFileSync(proofPaths(home).tools, 'utf-8').trim().split('\n')
  assert.equal(rows.length, MAX_PROOF_ROWS)
  const first = JSON.parse(rows[0])
  assert.equal(first.turn, 4, '丢掉的是最旧的那几条（前 3 轮）')
  assert.equal(proof.state().rows, MAX_PROOF_ROWS)
  fs.rmSync(home, { recursive: true, force: true })
})

// 2026-12-05（卡 规划模式-B）：DSH 侧规划纪律 —— 证据 → 方案 → 判据 → 六问。
test('规划纪律：证据 → 2–3 方案 → 可机检判据 → 六问 plan-memo', () => {
  assert.match(RULES_TEXT, /规划（在 DSH 里做/)
  assert.match(RULES_TEXT, /真读仓库/)
  assert.match(RULES_TEXT, /2–3 个方案/)
  assert.match(RULES_TEXT, /可机检判据/)
  assert.match(RULES_TEXT, /方案拷问/)
  assert.match(RULES_TEXT, /缺一条方寸拒收/)
  assert.match(RULES_TEXT, /不许把规划写成散文/)
})


/**
 * 问卷常驻规则（卡 91f13342）。
 *
 * 由来：2026-12-02 用户「连续几十次 AI 都不主动用方寸问卷问我问题，好像根本不知道有这个功能」。
 *
 * 为什么判据要钉「问卷」这个词本身，而不是只钉 `fangcun_qn_propose`：
 *   工具的**作用**是让模型"能调"，规则的**作用**是让模型"知道该调"。
 *   只写工具名时，模型读到的是一个陌生函数名；写「方寸问卷」才是它能对上号的**概念**。
 *   这条卡的原判据就是 `str: RULES_TEXT 里出现「问卷」与触发条件`，别放宽成"含工具名就算过"。
 */
test('①c 问卷必须进常驻规则：出现「问卷」+ 三条触发条件 + 聊天提问不算', () => {
  assert.match(RULES_TEXT, /问卷/, '规则里必须有「问卷」这个词 —— 只给工具名，模型对不上号')
  assert.match(RULES_TEXT, /fangcun_qn_propose/, '还要给工具名，光有概念调不出来')
  assert.match(RULES_TEXT, /fangcun_qn_list/, '先看有没有待答卷，是"该问"的第一步')
  assert.match(RULES_TEXT, /≥2 件要你拍板/, '触发条件①：要拍板的事不止一件')
  assert.match(RULES_TEXT, /不可逆/, '触发条件②')
  assert.match(RULES_TEXT, /依赖外部条件/, '触发条件③')
  // 反面：聊天里抛选项不算拍板 —— 否则模型会以为"我问过了"
  assert.match(RULES_TEXT, /聊天里.*不算拍板|不算拍板/, '必须明说：聊天里问的不算拍板')
  // 反面：不能因为"该问"就不动脑 —— 能自决的要写自决依据
  assert.match(RULES_TEXT, /自决/, '能自决的不许拿"问你"当借口')
})
