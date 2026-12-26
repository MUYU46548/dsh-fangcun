/**
 * 模型工具（REV-014 ②）的测试。
 *
 * 这三条是"插件是挂件还是智能层"的分界线：
 *  ① 注册上的是**真工具定义**（name/description/parameters/output/execute 齐全，形状按 contracts.ts）；
 *  ② 只白名单转发（不做任意工具转发 —— 那是提权），参数不全就抛、绝不猜；
 *  ③ 输出**有界**（用户 2026-11-17："每次一共就那么多上下文空间，占满对话就死了"）。
 *
 * 并且钉住：方寸没开时**如实说没连上**，不假装写进去了。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  buildTools, makePipeCallTool, shapeTasks, shapeCard, shapeLogs, shapeLog, shapeSearch,
  writeCallOf, TOOL_ROUTES, WRITE_ACTIONS, SIGNOFF_STATUSES, NEVER_ROUTED, OFFLINE_HINT,
} from '../lib/tool.js'

/** 假管道：按工具名回预设结果，并记录调用 */
function fakeDeps(resultByTool = {}) {
  const calls = []
  return {
    calls,
    deps: {
      async callTool(name, args) {
        calls.push({ name, args })
        const r = resultByTool[name]
        if (typeof r === 'function') return r(name, args)
        if (r === undefined) return { content: [{ type: 'text', text: '[]' }] }
        return { content: [{ type: 'text', text: JSON.stringify(r) }] }
      },
    },
  }
}

const byName = (tools) => Object.fromEntries(tools.map((t) => [t.name, t]))

test('① 造出真工具，定义字段齐全', () => {
  const { deps } = fakeDeps()
  const tools = buildTools(deps)
  assert.equal(tools.length, 25)
  const t = byName(tools)
  assert.deepEqual(Object.keys(t).sort(), [
    'fangcun_audit_observe',
    'fangcun_card', 'fangcun_context', 'fangcun_input_gate', 'fangcun_interrogation_answer', 'fangcun_interrogation_state', 'fangcun_log',
    'fangcun_logs', 'fangcun_memory_briefing', 'fangcun_memory_core',
    'fangcun_memory_organize', 'fangcun_memory_read', 'fangcun_memory_search', 'fangcun_memory_write',
    'fangcun_project_memory', 'fangcun_qa_answer',
    // P24（2026-12-06）：问卷四口升为一等工具 + 观察事实口
    'fangcun_qn_bank_import', 'fangcun_qn_get', 'fangcun_qn_list', 'fangcun_qn_propose',
    'fangcun_search', 'fangcun_shape_ask', 'fangcun_shape_finalize', 'fangcun_tasks', 'fangcun_write',
  ])

  for (const def of tools) {
    // contracts.ts：ToolDefinition extends ToolSchema，且 output 是**必须**的
    assert.equal(typeof def.name, 'string')
    assert.ok(def.description.length > 20, def.name + ' 的描述太短，模型看不出用途')
    assert.equal(typeof def.parameters, 'object')
    assert.ok(def.output && def.output.schema, def.name + ' 缺 output.schema')
    assert.equal(typeof def.output.render, 'function')
    assert.equal(typeof def.execute, 'function', def.name + ' 缺 execute')
  }

  // 命名不能撞 mcp__fangcun__*：MCP 客户端断开时这两个仍要能用（卡 140864fa）
  for (const def of tools) assert.ok(!def.name.startsWith('mcp__'), def.name + ' 不该占 MCP 命名空间')
})

test('② 只白名单转发：读只碰 list_tasks / get_task / list_logs / get_log，写只碰写工具', async () => {
  // TOOL_ROUTES 只能指向读工具或 null（null = 按 action 分发）
  assert.equal(TOOL_ROUTES.fangcun_tasks, 'list_tasks')
  assert.equal(TOOL_ROUTES.fangcun_card, 'get_task')
  assert.equal(TOOL_ROUTES.fangcun_search, 'search_tasks')
  assert.equal(TOOL_ROUTES.fangcun_logs, 'list_logs')
  assert.equal(TOOL_ROUTES.fangcun_log, 'get_log')
  assert.equal(TOOL_ROUTES.fangcun_write, null)
  // 记忆 5 口（2026-11-25 · P16.1）：提示词点名了它们，工具面就必须真有
  assert.equal(TOOL_ROUTES.fangcun_memory_search, 'memory_search')
  assert.equal(TOOL_ROUTES.fangcun_memory_read, 'memory_read')
  assert.equal(TOOL_ROUTES.fangcun_memory_core, 'memory_core')
  assert.equal(TOOL_ROUTES.fangcun_memory_briefing, 'memory_briefing')
  assert.equal(TOOL_ROUTES.fangcun_memory_write, 'memory_write')
  // 2026-12-11：每项目一页项目记忆（只读；不是 claim 检索）
  assert.equal(TOOL_ROUTES.fangcun_project_memory, 'project_memory')
  // P24（2026-12-06）：问卷四口进白名单 —— 技能教了、工具没有，是 0 次调用的真因
  assert.equal(TOOL_ROUTES.fangcun_qn_list, 'qn_list')
  assert.equal(TOOL_ROUTES.fangcun_qn_get, 'qn_get')
  assert.equal(TOOL_ROUTES.fangcun_qn_propose, 'qn_propose')
  // 2026-12-23（硬骨头 1 · 输入层）：用前检索走 input_gate
  assert.equal(TOOL_ROUTES.fangcun_input_gate, 'input_gate')
  assert.equal(TOOL_ROUTES.fangcun_qn_bank_import, 'qn_bank_import')
  assert.equal(TOOL_ROUTES.fangcun_audit_observe, 'audit_observe')
  // 2026-11-19：日志写口对 agent 关闭 —— 路由表里不该再有它
  assert.equal('fangcun_log_write' in TOOL_ROUTES, false)
  // 2026-11-24（K3 拍板 A：四个口一起补）：写口从 3 个变 7 个。
  // 这一条**是白名单**：多出来的每一个都必须在这里点名，否则就是"悄悄开了个新写口"。
  assert.deepEqual(Object.keys(WRITE_ACTIONS).sort(), [
    'create', 'decision_propose', 'flag_add', 'move', 'qn_propose', 'smap_propose', 'stage_plan_propose', 'update',
  ])

  const { calls, deps } = fakeDeps({
    list_tasks: [], get_task: { id: 'c1', title: 't' }, list_logs: [], get_log: { id: 'l1', title: 't' },
    search_tasks: [],
  })
  const t = byName(buildTools(deps))

  await t.fangcun_tasks.execute({ view: 'active' })
  assert.equal(calls[0].name, 'list_tasks')

  await t.fangcun_card.execute({ id: 'c1' })
  assert.equal(calls[1].name, 'get_task')

  await t.fangcun_search.execute({ query: '派单' })
  assert.equal(calls[2].name, 'search_tasks')
  assert.equal(calls[2].args.query, '派单')

  await t.fangcun_logs.execute({ project: 'dsh-fangcun' })
  assert.equal(calls[3].name, 'list_logs')

  await t.fangcun_log.execute({ id: 'l1' })
  assert.equal(calls[4].name, 'get_log')

  // 不允许调用任意工具名（提权）：action 不在白名单就是抛
  await assert.rejects(() => t.fangcun_write.execute({ action: 'delete_task', id: 'c1' }))
  await assert.rejects(() => t.fangcun_write.execute({ action: 'get_data_dir' }))
  // 日志写工具已不在工具面（2026-11-19）—— 模型连"调用它"的机会都不该有
  assert.equal(t.fangcun_log_write, undefined)
})

test('②b 记忆 5 口：转发到方寸 MCP memory_*；没连上如实说、写口只说待审批', async () => {
  const { calls, deps } = fakeDeps({
    memory_search: {
      ok: true, total: 1, returned: 1, truncated: false,
      hint: '要原文/证据用 memory_read({file})；默认 memory_search 不返回待审批。',
      next: '要原文用 fangcun_memory_read',
      items: [{ id: 'mem-20261124-06', type: '教训', project: '跨项目', claim: 'BOM 分场景', score: 0.5 }],
    },
    memory_read: () => ({ content: [{ type: 'text', text: '## 证据\n逐字原文' }] }),
    memory_core: {
      ok: true, enabled: true, subEnabled: true, text: '核心正文', chars: 4,
      budget: 800, pinnedCount: 1, hint: '',
    },
    memory_briefing: {
      ok: true, project: 'p', total: 1, returned: 1, reviewOverdue: 0,
      items: [{ id: 'mem-1', type: '纪律', claim: '一句话' }], hint: '',
    },
    memory_organize: {
      ok: true, mode: 'handoff', count: 2,
      prompt: '你是 DSH 里的方寸记忆整理助手。\n[source: log-1] 项目: p 标题: 一件活',
      sources: [{ id: 'log-1', project: 'p', title: '一件活' }],
    },
    memory_write: {
      ok: true, id: 'mem-9', file: 'memory/claims/mem-9.md', status: '待审批', hint: '等用户点通过',
    },
  })
  const t = byName(buildTools(deps))

  const s = await t.fangcun_memory_search.execute({ q: 'BOM', limit: 5 })
  assert.equal(calls[0].name, 'memory_search')
  assert.deepEqual(calls[0].args, { q: 'BOM', limit: 5 })
  assert.match(s.text, /mem-20261124-06/)
  assert.match(s.text, /BOM 分场景/)
  // 方寸 MCP 的提示语写的是 MCP 工具名（memory_read），插件里必须换成真实工具名
  assert.match(s.text, /fangcun_memory_read/)
  assert.doesNotMatch(s.text, /(?<!fangcun_)memory_(read|search)/)

  // memory_read 回的是**纯文本**，不是 JSON —— 解析成 JSON 会把证据吞成 error
  const r = await t.fangcun_memory_read.execute({ file: 'memory/claims/mem-20261124-06.md' })
  assert.equal(calls[1].name, 'memory_read')
  assert.match(r.text, /逐字原文/)

  const c = await t.fangcun_memory_core.execute({})
  assert.equal(calls[2].name, 'memory_core')
  assert.match(c.text, /核心正文/)

  const b = await t.fangcun_memory_briefing.execute({ project: 'p' })
  assert.equal(calls[3].name, 'memory_briefing')
  assert.match(b.text, /一句话/)

  // 整理包（P16.2）：只读、给候选来源，不写任何东西
  const o = await t.fangcun_memory_organize.execute({ project: 'p', limit: 5 })
  assert.equal(calls[4].name, 'memory_organize')
  assert.deepEqual(calls[4].args, { project: 'p', limit: 5 })
  assert.match(o.text, /整理包/)
  assert.match(o.text, /source: log-1/)

  const w = await t.fangcun_memory_write.execute({ type: '教训', claim: 'x', evidence: 'y', source: 'z' })
  assert.equal(calls[5].name, 'memory_write')
  assert.deepEqual(calls[5].args, { type: '教训', claim: 'x', evidence: 'y', source: 'z' })
  assert.match(w.text, /待审批/)

  // 方寸没连上：必须说"读不到"（不许说成"没有记忆"）
  const off = byName(buildTools({ async callTool() { throw new Error('EPIPE') } }))
  const down = await off.fangcun_memory_search.execute({ q: 'x' })
  assert.equal(down.connected, false)
  assert.match(down.text, /未连接/)
  assert.match(down.text, /不是"没有记忆"/)
})

test('②c search 自动带 file 作用域（P16.3 自动绑定）', async () => {
  // 用户拍板的机制：模型读/写/改过哪个文件，检索就自动带哪个文件的 `file:` 作用域，
  // 不让它自己记得传。身份来自 `exec.agent.id`（DSH Agent 的公开 id 就是 SessionId）。
  const seen = []
  const tools = byName(buildTools({
    async callTool(name, args) {
      seen.push({ name, args })
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ ok: true, total: 0, returned: 0, items: [], hint: '' }),
        }],
      }
    },
    activeScopes: (id) => (id === 's1' ? ['file:E:/hot.ts'] : []),
  }))

  await tools.fangcun_memory_search.execute({ q: 'x' }, { agent: { id: 's1' } })
  assert.deepEqual(seen[0], { name: 'memory_search', args: { q: 'x', scopes: ['file:E:/hot.ts'] } })

  // 显式给了 scopes = 它知道自己在筛什么 → 不覆盖
  await tools.fangcun_memory_search.execute({ q: 'x', scopes: ['topic:t'] }, { agent: { id: 's1' } })
  assert.deepEqual(seen[1].args, { q: 'x', scopes: ['topic:t'] })

  // 别的会话：不带
  await tools.fangcun_memory_search.execute({ q: 'x' }, { agent: { id: 's2' } })
  assert.deepEqual(seen[2].args, { q: 'x' })

  // 老宿主没有 exec：不带，也不许抛
  await tools.fangcun_memory_search.execute({ q: 'x' })
  assert.deepEqual(seen[3].args, { q: 'x' })
})

test('③ writeCallOf：参数不全就抛，绝不猜；只放模型真给了的字段', () => {
  // create 必须有 title
  assert.throws(() => writeCallOf({ action: 'create' }), /title/)
  // 2026-12-25（筹划 sh-20261223-20lqur）：create 必答 waiting_on（在等谁，可为“无”）。
  assert.throws(() => writeCallOf({ action: 'create', title: '新卡' }), /在等谁/)
  assert.deepEqual(writeCallOf({ action: 'create', title: '新卡', waiting_on: '无' }), {
    tool: 'create_task', args: { title: '新卡', waiting_on: '无' },
  })
  // 全字段都带上
  const full = writeCallOf({
    action: 'create', title: 'T', waiting_on: '无', project: 'p', body: 'B', priority: '高', tags: ['a', 'b'],
  })
  assert.deepEqual(full.args, { title: 'T', waiting_on: '无', project: 'p', body: 'B', priority: '高', tags: ['a', 'b'] })

  // ⚠ 2026-11-17 真机抓到的 bug：上面这条「全字段」断言**自己就漏了 status**，
  //   于是代码也漏了 —— 两边一起错，测试是绿的。症状：模型传 status:'草稿'，
  //   插件静默忽略 → 方寸落成默认的「待办」（那是要过进队列闸的正式状态，草稿不是）。
  //   ⭐ 教训：「全字段」这类断言必须**对着参数声明逐字段数**，不能凭记忆列。
  assert.deepEqual(
    writeCallOf({ action: 'create', title: 'T', waiting_on: '无', status: '草稿' }),
    { tool: 'create_task', args: { title: 'T', waiting_on: '无', status: '草稿' } },
    'create 必须转发 status（否则静默落成默认值「待办」）',
  )
  // 空 status = 没给，不许写进去凭空造一个
  assert.deepEqual(writeCallOf({ action: 'create', title: 'T', waiting_on: '无', status: '   ' }),
    { tool: 'create_task', args: { title: 'T', waiting_on: '无' } })
  // 创建时也不许直接落成终态 —— 与 move 同一道锁
  for (const s of ['完成', '驳回']) {
    assert.throws(() => writeCallOf({ action: 'create', title: 'T', waiting_on: '无', status: s }), /签字|验收/,
      `create 不许直接把状态设成「${s}」`)
  }

  // update / move 必须有 id
  assert.throws(() => writeCallOf({ action: 'update', title: 'x' }), /id/)
  assert.throws(() => writeCallOf({ action: 'move', status: '待验收' }), /id/)
  // move 必须有 status
  assert.throws(() => writeCallOf({ action: 'move', id: 'c1' }), /status/)
  assert.deepEqual(writeCallOf({ action: 'move', id: 'c1', status: '待验收' }), {
    tool: 'move_status', args: { id: 'c1', status: '待验收' },
  })

  // update：空字段等于没给，必须抛（别发一个什么都没改的写请求）
  assert.throws(() => writeCallOf({ action: 'update', id: 'c1' }), /至少/)
  // update：只带真给了的字段
  assert.deepEqual(writeCallOf({ action: 'update', id: 'c1', title: 'T', body: '' }), {
    tool: 'update_task', args: { id: 'c1', fields: { title: 'T' } },
  })
  assert.deepEqual(writeCallOf({ action: 'update', id: 'c1', tags: ['x'] }), {
    tool: 'update_task', args: { id: 'c1', fields: { tags: ['x'] } },
  })

  // 2026-11-26：定向规划的备忘靠 `type: plan-memo` 认，create/update 都必须转发
  assert.deepEqual(
    writeCallOf({ action: 'create', title: '[规划·定向] p · x · 2026-11-26', waiting_on: '无', type: 'plan-memo', tags: ['规划备忘'] }),
    { tool: 'create_task', args: { title: '[规划·定向] p · x · 2026-11-26', waiting_on: '无', type: 'plan-memo', tags: ['规划备忘'] } },
    'create 必须转发 type（否则备忘被当普通任务，进任务列表）',
  )
  assert.deepEqual(writeCallOf({ action: 'update', id: 'c1', type: 'plan-memo' }), {
    tool: 'update_task', args: { id: 'c1', fields: { type: 'plan-memo' } },
  })
})

test('③b 闸门：完成 / 驳回 是用户签字，agent 不许设（第一道锁）', () => {
  // 第二道锁在方寸本体（desktop/src/main/mcp/tools.ts 的 move_status，会 isError）。
  // 这道在插件侧先挡，理由：不该先撞墙才知道、且不许赌锁的位置。
  // 用户 2026-11-17 硬规则："DSH 也得过闸……智能层不豁免治理层。"
  assert.deepEqual([...SIGNOFF_STATUSES].sort(), ['完成', '驳回'])

  // move 到这两个状态：抛，且提示要能指导模型下一步
  for (const bad of ['完成', '驳回']) {
    assert.throws(
      () => writeCallOf({ action: 'move', id: 'c1', status: bad }),
      /签字|待验收/,
      `move 到「${bad}」必须被拒`,
    )
  }
  // 待验收照常放行（那是 agent 该做的最后一格）
  assert.deepEqual(writeCallOf({ action: 'move', id: 'c1', status: '待验收' }), {
    tool: 'move_status', args: { id: 'c1', status: '待验收' },
  })

  // update 也能带 status —— 同一个词必须同样被拒（否则绕路就破了）
  assert.throws(
    () => writeCallOf({ action: 'update', id: 'c1', status: '完成' }),
    /签字/,
    'update 带 status 也要过闸，不能留后门',
  )
})

test('③c 闸门不能误伤正常状态', () => {
  for (const ok of ['待办', '进行中', '待验收', '待审批']) {
    assert.doesNotThrow(() => writeCallOf({ action: 'move', id: 'c1', status: ok }))
  }
})

test('③d 输出有界：list_tasks 封顶 30 条，且 truncation 说出来', () => {
  const many = Array.from({ length: 45 }, (_, i) => ({
    id: 'c' + i, title: 't' + i, status: '进行中', body: '很长的正文'.repeat(100),
  }))
  const shaped = shapeTasks(many)
  assert.equal(shaped.total, 45)
  assert.equal(shaped.returned, 30)
  assert.equal(shaped.truncated, true)
  // 正文一律不进列表（省上下文）
  assert.equal(shaped.items[0].body, undefined)
  assert.deepEqual(Object.keys(shaped.items[0]).sort(), ['id', 'project', 'status', 'title'])

  const few = shapeTasks(many.slice(0, 3))
  assert.equal(few.truncated, false)
  // 脏输入不炸
  assert.equal(shapeTasks(null).total, 0)
  assert.equal(shapeTasks('不是数组').total, 0)
})

test('③e 返工卡在列表里带 rejectReason（agent 不用先打开卡才知道为什么被打回）', async () => {
  const { deps } = fakeDeps({
    list_tasks: [{
      id: 'r1', title: '被驳回的卡', status: '待办', project: 'demo',
      rework: true, reject_reason: '判据没补：三条只写了一条',
    }, {
      id: 'n1', title: '普通待办', status: '待办', project: 'demo',
    }],
  })
  const t = byName(buildTools(deps))
  const listed = await t.fangcun_tasks.execute({})
  assert.equal(listed.items[0].rework, true)
  assert.equal(listed.items[0].rejectReason, '判据没补：三条只写了一条')
  // 普通卡不带这两个字段：列表不被返工信息撑大
  assert.equal(listed.items[1].rework, undefined)
  assert.equal(listed.items[1].rejectReason, undefined)
  const text = t.fangcun_tasks.output.render({}, listed)[0].text
  assert.match(text, /返工（驳回理由：判据没补：三条只写了一条）/)
  // 有 rework 但没写理由：也要标出来，不能静默省略
  const noReason = shapeTasks([{ id: 'r2', title: '没写理由', status: '待办', project: 'demo', rework: true }])
  assert.equal(noReason.items[0].rework, true)
  assert.match(t.fangcun_tasks.output.render({}, noReason)[0].text, /未写理由/)
})

test('③c 单卡正文也封顶，超了要说出来', () => {
  const long = 'X'.repeat(10_000)
  const c = shapeCard({ id: 'c1', title: 'T', status: '待办', body: long })
  assert.equal(c.body.length, 4000)
  assert.equal(c.bodyTruncated, true)
  assert.equal(c.bodyLength, 10_000)
  // project 是数组时拍平成一个字符串
  assert.equal(shapeCard({ project: ['a', 'b'] }).project, 'a / b')
  // 空/脏输入不炸，但**必须填满所有 required 字段**（否则 output 校验会拒掉整次调用）
  const empty = shapeCard(null)
  for (const k of ['id', 'title', 'status', 'project', 'priority', 'body']) {
    assert.equal(typeof empty[k], 'string', 'shapeCard 漏了 ' + k)
  }
  assert.equal(typeof empty.bodyTruncated, 'boolean')
  assert.equal(typeof empty.bodyLength, 'number')
})

test('④ 方寸没开：读工具如实报「未连接」，写工具如实报失败 —— 都不许撒谎', async () => {
  const boom = {
    async callTool() { throw new Error('连接失败：pipe 不存在') },
  }
  const t = byName(buildTools(boom))

  // 读：**不许回 "0 张未结"** —— 那会让模型以为方寸里没有卡，去建重复的（0.4.1 的坑）
  const listed = await t.fangcun_tasks.execute({})
  assert.equal(listed.connected, false, '连不上必须 connected=false')
  assert.equal(listed.total, 0)
  assert.match(listed.hint, /没在运行|下载/, 'hint 要给下一步，不能只说"失败"')
  // 渲染文案必须说"未连接"，且明说不是"没有卡"
  const text = t.fangcun_tasks.output.render({}, listed)[0].text
  assert.match(text, /未连接/)
  assert.match(text, /不是"没有卡"/)

  // 写：必须如实说失败（用户看不到"已写入"的谎）
  const w = await t.fangcun_write.execute({ action: 'move', id: 'c1', status: '待验收' })
  assert.equal(w.ok, false)
  assert.match(w.result, /连接失败/)
  assert.equal(w.tool, 'move_status')

  // 渲染文案要跟着 ok 走
  const wtext = t.fangcun_write.output.render({}, w)[0].text
  assert.match(wtext, /失败/)
})

test('④b 连上但没有卡：connected=true 且 total=0（与"没连上"必须能区分）', async () => {
  const { deps } = fakeDeps({ list_tasks: [] })
  const t = byName(buildTools(deps))
  const listed = await t.fangcun_tasks.execute({})
  assert.equal(listed.connected, true, '连上了就是 true，哪怕一张卡都没有')
  assert.equal(listed.total, 0)
  assert.equal(listed.hint, '', '连上时不该给"去开方寸"这种提示')
  const text = t.fangcun_tasks.output.render({}, listed)[0].text
  assert.match(text, /0 张未结/)
  assert.ok(!/未连接/.test(text))
})

test('⑤ 工具真发对参数：list_tasks 带 view/project/status，create 带全字段', async () => {
  const { calls, deps } = fakeDeps({ list_tasks: [], create_task: { ok: true } })
  const t = byName(buildTools(deps))

  await t.fangcun_tasks.execute({ project: 'dsh-fangcun', status: '待验收' })
  assert.deepEqual(calls[0], {
    name: 'list_tasks',
    args: { view: 'active', project: 'dsh-fangcun', status: '待验收' },
  })

  const w = await t.fangcun_write.execute({
    action: 'create', title: 'T', waiting_on: '无', project: 'p', body: 'B', priority: '中', tags: ['x'],
  })
  assert.equal(w.ok, true)
  assert.equal(calls[1].name, 'create_task')
  assert.deepEqual(calls[1].args, { title: 'T', waiting_on: '无', project: 'p', body: 'B', priority: '中', tags: ['x'] })
})

test('⑦ fangcun_context：一屏说完「项目要变成什么 + 定过什么 + 手上还有什么 + 踩过什么坑 + 上次做到哪」', async () => {
  const { deps, calls } = fakeDeps({
    project_charter: {
      mission: '世界观地图可视化。',
      goal: '做完底图生成。',
      scenario: '',                 // 空着 → 不许编
      boundary: '只认机检。',
      structureMapAgeDays: 51,
    },
    decision_list: { decisions: [{ id: 'D-101', '内容': '选 A 主线', '日期': '2026-11-12', '状态': '有效' }], total: 1 },
    list_tasks: [
      { id: 'c1', title: '做底图', status: '进行中' },
      { id: 'c2', title: '已关的', status: '完成' },
    ],
    list_logs: [
      { id: 'log_1', title: '底图第一版', status: '待处理', created: '2026-11-16' },
      { id: 'log_0', title: '更早的一条', status: '已完成', created: '2026-11-10' },
    ],
    // 只有最新那条会被 get_log 补下一步
    get_log: { id: 'log_1', nextSteps: '先把路网画出来，再对一次坐标。' },
    // 2026-11-20：context 只注入**固定核心**（≤800 字），不注入归档列表。
    // 抄 Letta core memory + Claude just-in-time：归档条数只报数，不塞标题/摘要。
    memory_core: {
      text: '# 记忆核心\n\n- D1 征询≠授权（lesson-20261117-01）\n- D3 正式写入先过清单闸门（lesson-20261117-01）',
      chars: 55,
      budget: 800,
      archived: 6,
      truncated: false,
      missing: false,
      enabled: true,
      updatedAt: '2026-11-19T12:10:00+08:00',
    },
    // 2026-12-05（卡 项目记忆…8b256e2d）：项目自己的记忆要进开工上下文
    memory_briefing: {
      ok: true,
      items: [
        { id: 'mem-1', claim: 'Word 成品已跑通多次；源码不入库是设计，别再要求重证', type: '事实', confidence: 0.9 },
      ],
      hint: '',
    },
    // 2026-12-11：每项目一页项目记忆；草稿状态也要进来，但要标明
    project_memory: {
      ok: true,
      project: 'sitian',
      name: '司天',
      status: '草稿',
      updated: '2026-12-11',
      review: '',
      reviewAgeDays: null,
      stale: false,
      missing: false,
      file: 'memory/projects/sitian.md',
      chars: 120,
      truncated: false,
      text: '# 司天 · 项目记忆\n\n## 是什么\n\n- 世界观地图可视化。\n\n## 下一步\n\n- 修标签重叠。',
      hint: '状态是「草稿」：agent 生成、用户还没批；可以当线索，不能当用户拍板的规矩。',
    },
    // 2026-12-14（卡 `1213-方寸还在丢东西--记不住项目司-e2df34de`）：
    // 司天两小时 62M token 的事故 —— 卡上写「已修」，磁盘上是未提交重写。
    // 2026-12-23（硬骨头 1）：已定案旧答摘要进 fangcun_context，模型不必再重问旧题
    input_gate: {
      ok: true,
      total: 2,
      answers: [
        { id: 'Q-0001', ask: '待办和任务卡的区别是什么？', answer: '待办是给用户看的纯记事；任务卡是给 AI 的工作单元', status: '已答', source: '问卷 1219 · Q1', firstAsked: '2026-12-19' },
        { id: 'Q-0002', ask: '想法页要不要现在做？', answer: '反问：先别问这个，定义还没定', status: '否决', source: '问卷 1219 · Q2', firstAsked: '2026-12-19' },
      ],
    },
    git_facts: {
      ok: true,
      project: 'sitian',
      repo: 'E:/CODE/CangKu/SiTian',
      branch: 'main',
      head: '2d572fcef4239d0c28f4abb0db03add441e33da0',
      headShort: '2d572fc',
      subject: '几何：Laplacian 由 3 次改为 40 次',
      committedAt: '2026-12-13T18:13:59+08:00',
      dirtyCount: 551,
      dirtyModified: 0,
      dirtyUntracked: 551,
      dirtySample: ['?? build/ab/'],
      lastCommitFiles: 1,
      reason: '',
      readOnly: '只读：只跑 git rev-parse / log / status',
    },
  })
  const t = byName(buildTools(deps))
  const r = await t.fangcun_context.execute({ project: 'sitian' })

  assert.equal(r.connected, true)
  assert.equal(r.mission, '世界观地图可视化。')
  assert.equal(r.boundary, '只认机检。')
  // 空节必须标出来，而不是空字符串糊过去
  assert.deepEqual(r.missingSections, ['场景'])
  assert.equal(r.structureMapAgeDays, 51)
  // 2026-12-05（卡 `日志下一步…9d9d959a`）：有日志 → 续接注入。
  // 判据：卡墙为 0、最新日志原文在、四样提示在。
  assert.equal(r.mode, 'continuation')
  assert.equal(r.decisions.length, 0, '续接注入不再拽决策清单')
  assert.equal(r.cards.length, 0, '续接注入不再拽卡墙（判据：卡标题条数 == 0）')
  assert.equal(r.handoff.id, 'log_1')
  assert.match(r.handoff.text, /先把路网画出来/)
  assert.equal(r.handoff.truncated, false)
  // 「上次做到哪」摘要字段仍保留（没日志时的回落路径还用它）
  assert.equal(r.lastLog.id, 'log_1')
  assert.equal(r.lastLog.nextSteps, '先把路网画出来，再对一次坐标。')
  assert.equal(r.logsTotal, 2)
  // 记忆层：只注入固定核心（有字符预算），归档只报数，不塞标题/摘要
  assert.match(r.memoryCore, /D1 征询≠授权/)
  assert.equal(r.memoryChars, 55)
  assert.equal(r.memoryBudget, 800)
  assert.equal(r.memoryArchived, 6)
  assert.equal(r.memoryTruncated, false)
  assert.equal(r.memoryEnabled, true)
  assert.equal(r.memoryUnavailable, false)
  // 2026-12-11：项目记忆页（一页）要在；草稿状态要保留
  assert.equal(r.projectMemory.missing, false)
  assert.equal(r.projectMemory.status, '草稿')
  assert.match(r.projectMemory.text, /修标签重叠/)

  // 七处是并行拉的（不串行）；get_log 只补最新那一条
  // 2026-12-14：第八处是 git_facts（代码事实），与其余七处并行
  const parallel = calls.filter((c) => c.name !== 'get_log').map((c) => c.name).sort()
  assert.deepEqual(parallel, ['decision_list', 'git_facts', 'input_gate', 'list_logs', 'list_tasks', 'memory_briefing', 'memory_core', 'project_charter', 'project_memory'])
  // 旧答摘要必须进返回与渲染（问了旧题先找旧答，不重问）
  assert.equal(r.oldAnswers.length, 2)
  assert.equal(r.oldAnswers[0].id, 'Q-0001')
  assert.equal(r.oldAnswersTotal, 2)
  assert.equal(r.oldAnswersUnavailable, false)
  const getLogs = calls.filter((c) => c.name === 'get_log')
  assert.equal(getLogs.length, 1, '只为最新一条日志补下一步，不是整页拉')

  // 渲染：缺节那句必须说"真没写，不许替它填"
  const text = t.fangcun_context.output.render({}, r)[0].text
  assert.match(text, /使命：世界观地图可视化/)
  assert.match(text, /真没写/)
  assert.match(text, /场景/)
  assert.match(text, /上次做到哪/)
  assert.match(text, /先把路网画出来/)
  // 续接注入要告诉 AI「拆四样」，否则它会把日志当摘要读完就开工
  assert.match(text, /拆四样/)
  assert.match(text, /下一步动作/)
  assert.match(text, /证据在哪/)
  assert.match(text, /怎么算做完/)
  assert.match(text, /原文/)
  // 2026-12-05 校正二：「下一步」可能含硬指示 —— 注入必须让 AI 逐条照做，不能当背景笔记
  assert.match(text, /指示/)
  assert.match(text, /该修的直接修/)
  // 2026-12-05：项目自己的记忆（briefing）要出现在开工上下文里，且排在全局核心之前
  assert.equal(r.briefing.length, 1, JSON.stringify(r.briefing))
  assert.equal(r.briefing[0].claim.includes('Word 成品已跑通'), true)
  assert.match(text, /这个项目的记忆/)
  assert.match(text, /Word 成品已跑通/)
  // 2026-12-11：项目记忆页要排在项目简报之前（一页整体 > 碎片 claim）
  assert.match(text, /项目记忆（每个项目一页/)
  assert.match(text, /修标签重叠/)
  assert.match(text, /草稿/)
  assert.ok(text.indexOf('项目记忆（每个项目一页') < text.indexOf('这个项目的记忆'), '项目记忆页要排在项目简报前面')
  assert.ok(text.indexOf('这个项目的记忆') < text.indexOf('记忆核心'), '项目记忆要排在全局核心前面')
  // 2026-12-14：代码事实（HEAD / 工作区脏文件数）必须进包，且是卡片格式那一行
  assert.equal(r.gitFacts.available, true)
  assert.equal(r.gitFacts.head, '2d572fc')
  assert.equal(r.gitFacts.dirtyCount, 551)
  assert.match(text, /代码事实：HEAD=2d572fc（几何：Laplacian 由 3 次改为 40 次）· 工作区脏 551 文件/)
  assert.match(text, /其中已跟踪改动 0 · 未跟踪 551/)
  assert.match(text, /未提交改动|卡里写的「已修」/)
  // 记忆核心要真的出现在一屏里；归档只报数，不把标题/摘要塞进来
  // 2026-12-23：旧答摘要 + 用前检索提示要出现在一屏里
  assert.match(text, /## 旧答（已答过的问卷题 · 不要再问）/)
  assert.match(text, /待办和任务卡的区别是什么/)
  assert.match(text, /待办是给用户看的纯记事/)
  assert.match(text, /fangcun_input_gate/)
  assert.match(text, /记忆核心/)
  assert.match(text, /D1 征询≠授权/)
  assert.match(text, /6 条归档记忆/)
  assert.match(text, /不自动注入/)
  assert.doesNotMatch(text, /底图坐标错位/, '归档标题不该被自动注入')
})

test('⑦b 五处都没拉到才算「没连上」；只缺一处仍算连上', async () => {
  // 全挂 → connected:false
  const allDown = { async callTool() { throw new Error('no pipe') } }
  const t1 = byName(buildTools(allDown))
  const down = await t1.fangcun_context.execute({ project: 'x' })
  assert.equal(down.connected, false)
  assert.match(down.hint, /没在运行|下载/)

  // 只有 charter 成功 → 仍算连上，其余空
  const partial = {
    async callTool(name) {
      if (name === 'project_charter') {
        return { content: [{ type: 'text', text: JSON.stringify({ mission: 'M' }) }] }
      }
      throw new Error('boom')
    },
  }
  const t2 = byName(buildTools(partial))
  const r = await t2.fangcun_context.execute({ project: 'x' })
  assert.equal(r.connected, true, '有一处通就说方寸在')
  assert.equal(r.mission, 'M')
  assert.deepEqual(r.decisions, [])
  assert.deepEqual(r.cards, [])
  assert.equal(r.lastLog.id, '', '没有日志时 lastLog 必须是空壳，不许编一条')
  assert.equal(r.logsTotal, 0)
  assert.equal(r.mode, 'full', '没有日志 → 回落完整包（项目是什么 + 手上有什么）')
  assert.equal(r.handoff.text, '', '没有日志就没有续接原文')
  // 记忆拉失败 ≠ 没有记忆：这格必须单独标出来
  assert.equal(r.memoryCore, '')
  assert.equal(r.memoryUnavailable, true, '记忆读口失败要单独说，不许说成"这个项目没踩过坑"')
  assert.deepEqual(r.briefing, [])
  assert.equal(r.briefingUnavailable, true, 'briefing 读失败同样要单独说')
})

test('⑦c 缺 project 就抛（不许默认成"全部项目"去猜）', async () => {
  const { deps } = fakeDeps()
  const t = byName(buildTools(deps))
  await assert.rejects(() => t.fangcun_context.execute({}), /project/)
})

test('⑦d 记忆开关关闭：说已关闭，不说 core.md 没写', async () => {
  const { deps } = fakeDeps({
    memory_core: {
      enabled: false, text: '（记忆开关已关闭）', chars: 0, budget: 800,
      archived: 6, truncated: false, missing: false,
    },
    memory_briefing: { ok: true, subEnabled: false, items: [] },
  })
  const t = byName(buildTools(deps))
  const r = await t.fangcun_context.execute({ project: 'x' })
  assert.equal(r.memoryEnabled, false)
  const text = t.fangcun_context.output.render({}, r)[0].text
  assert.match(text, /记忆核心（已关闭）/)
  assert.match(text, /设置/)
  assert.doesNotMatch(text, /还没写|core\.md/)
  assert.match(text, /这个项目的记忆（\*\*已关闭\*\*）/)
  assert.match(text, /按项目开工简报/)
})

// ── ⑦e 续接注入：原文进包、超 6000 字截断 ─────────────────────────────
test('⑦e 续接注入：原文进包、超 6000 字截断并标「已截断」、卡墙为 0', async () => {
  const long = '甲'.repeat(7000)
  const { deps } = fakeDeps({
    project_charter: { mission: 'M', goal: '', scenario: '', boundary: '', structureMapAgeDays: 0 },
    decision_list: { decisions: [{ id: 'D-1', '内容': 'x', '日期': '', '状态': '有效' }], total: 1 },
    list_tasks: [{ id: 'c1', title: '卡1', status: '进行中' }],
    list_logs: [{ id: 'log_x', title: 'T', status: '待处理', created: '2026-12-05' }],
    get_log: { id: 'log_x', title: 'T', status: '待处理', created: '2026-12-05', content: long, nextSteps: '下一步 X' },
    memory_core: { text: '', chars: 0, budget: 800, archived: 0, truncated: false, missing: false, enabled: true },
  })
  const t = byName(buildTools(deps))
  const r = await t.fangcun_context.execute({ project: 'p' })
  assert.equal(r.mode, 'continuation')
  assert.equal(r.cards.length, 0, '续接注入不许带卡墙')
  assert.equal(r.decisions.length, 0, '续接注入不许带决策清单')
  assert.equal(r.handoff.truncated, true)
  assert.ok(r.handoff.chars > 7000, 'chars 报的是原文长度，不是截断后长度')
  assert.match(r.handoff.text, /已截断/)
  assert.ok(r.handoff.text.length < 7000, '截断后文本必须短于原文')
  const text = t.fangcun_context.output.render({}, r)[0].text
  assert.match(text, /已截断/)
  assert.match(text, /拆四样/)
  assert.doesNotMatch(text, /卡1/, '续接注入不许把卡墙带回来')
})

// ── ⑦f 代码事实读不到：说「没拉到」，绝不说「工作区脏 0」 ──────────────
test('⑦f 代码事实读不到（没 repo / 旧方寸）：明说没拉到，绝不回「工作区脏 0 文件」', async () => {
  const { deps } = fakeDeps({
    project_charter: { mission: 'M' },
    git_facts: {
      ok: false,
      project: 'x',
      repo: '',
      branch: '',
      head: '',
      headShort: '',
      subject: '',
      committedAt: '',
      dirtyCount: -1,
      dirtyModified: -1,
      dirtyUntracked: -1,
      dirtySample: [],
      lastCommitFiles: -1,
      reason: '项目没登记工作目录（registry.yaml 的 repo 为空）-- 没有代码可查，这不等于"工作区干净"。',
      readOnly: '只读',
    },
  })
  const t = byName(buildTools(deps))
  const r = await t.fangcun_context.execute({ project: 'x' })
  assert.equal(r.gitFacts.available, false)
  assert.equal(r.gitFacts.dirtyCount, -1, '读不到不许回 0')
  const text = t.fangcun_context.output.render({}, r)[0].text
  assert.match(text, /代码事实：/)
  assert.match(text, /没拉到/)
  assert.match(text, /没登记工作目录/)
  assert.doesNotMatch(text, /工作区脏 0 文件/, '这是最要命的一句：读不到不能写成干净')

  // 老版方寸根本没有 git_facts：调用直接失败，也不能因此判「没连上」
  const old = {
    async callTool(name) {
      if (name === 'git_facts') throw new Error('unknown tool')
      if (name === 'project_charter') return { content: [{ type: 'text', text: JSON.stringify({ mission: 'M' }) }] }
      throw new Error('boom')
    },
  }
  const t2 = byName(buildTools(old))
  const r2 = await t2.fangcun_context.execute({ project: 'x' })
  assert.equal(r2.connected, true, '旧方寸缺一个口仍算连上')
  assert.equal(r2.gitFacts.available, false)
  assert.match(r2.gitFacts.reason, /旧版本|没有 git_facts/)
})


// ── ⑧ 执行日志三件套（2026-11-17 补）──────────────────────────────────
//
// 为什么补这一组：P0 调查（tools.jsonl 500 行 + 会话原文）证明插件工具**有能力时模型就走插件**
// （新会话 63 : 6），剩下的 MCP 流量几乎全是**能力缺口**。日志是缺口里最要命的一处，
// 因为暮雨 2026-11-17 原话：「真正派活最常用的是从日志走」。缺了它，插件只能从
// `fangcun_context` 看见最新一条日志，翻第二条就得回 MCP。

test('⑧ fangcun_logs：有界、连不上不撒谎、截断说出来', async () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    id: 'log_' + i, title: 'T' + i, status: '进行中', project: 'p', running: i === 0,
    created: '2026-11-17T00:00:0' + (i % 10) + 'Z', continuesFrom: i === 1 ? 'log_0' : '',
  }))
  const v = shapeLogs(rows, { project: 'p' }, true)
  assert.equal(v.connected, true)
  assert.equal(v.total, 40)
  assert.equal(v.returned, 20, '列表封顶 20 条')
  assert.equal(v.truncated, true, '截断必须说出来')
  assert.equal(v.items[0].running, true)
  assert.equal(v.items[1].continuesFrom, 'log_0', '接力链上游要带上（派活靠它知道上一棒是谁）')

  // 连不上：**不许回 0 条冒充"没有日志"**（与 list_tasks 同一条纪律）
  const off = shapeLogs([], {}, false)
  assert.equal(off.connected, false)
  assert.match(off.hint, /没在运行|下载/)
})

test('⑧b fangcun_log：正文封顶；**日志号不存在时不许回 ok:true 装成空日志**', () => {
  const long = 'Y'.repeat(10_000)
  const v = shapeLog({ id: 'l1', title: 'T', content: long, chain: { upstream: [{ id: 'u', title: 'U' }], downstream: [] } })
  assert.equal(v.ok, true)
  assert.equal(v.body.length, 4000)
  assert.equal(v.bodyTruncated, true)
  assert.equal(v.bodyLength, 10_000)
  assert.equal(v.upstream.length, 1, '接力链上游要带')
  assert.equal(v.upstream[0].id, 'u')
  assert.deepEqual(v.downstream, [])

  // ⚠ 2026-11-17 真管道探针抓到的真 bug：方寸对不存在的日志号回
  //   `{ok:false,error:'Log not found: …'}` + isError，第一版把它当正常日志 →
  //   模型看到 ok:true 和一片空白。读失败伪装成"这条日志是空的"是最坏的错。
  const bad = shapeLog({ ok: false, error: 'Log not found: log_nope' })
  assert.equal(bad.ok, false, '读失败必须是 ok:false')
  assert.match(bad.body, /Log not found/, '原因要带给模型，别让它以为日志是空的')
  assert.equal(bad.bodyLength, 0)

  // 2026-12-05（暮雨：「日志附件有截图等重要内容」）：附件必须逐条带绝对路径
  const withAtt = shapeLog({
    id: 'l2', title: 'T', content: 'x',
    attachments: [
      { rel: 'logs/shot.png', abs: 'E:/data/logs/shot.png', kind: 'image' },
      { rel: 'docs/a.pdf', abs: 'E:/data/docs/a.pdf', kind: 'file', missing: true },
    ],
  })
  assert.equal(withAtt.attachmentCount, 2)
  assert.equal(withAtt.attachments.length, 2)
  assert.equal(withAtt.attachments[0].abs, 'E:/data/logs/shot.png')
  assert.equal(withAtt.attachments[0].missing, false)
  assert.equal(withAtt.attachments[1].missing, true)
  {
    const { deps } = fakeDeps()
    const t = byName(buildTools(deps))
    const text = t.fangcun_log.output.render({}, withAtt)[0].text
    assert.match(text, /E:\/data\/logs\/shot\.png/, '附件绝对路径必须出现在渲染文本里')
    assert.match(text, /图片/)
    assert.match(text, /不在盘上/)
  }
  // 老方寸只给数量、不给路径 → 要说清"版本过旧"，不许假装能读
  const oldServer = shapeLog({ id: 'l3', title: 'T', content: 'x', attachmentCount: 2 })
  {
    const { deps } = fakeDeps()
    const t = byName(buildTools(deps))
    const text = t.fangcun_log.output.render({}, oldServer)[0].text
    assert.match(text, /没有返回路径|版本过旧/, text.slice(0, 200))
  }

  // 每个分支都要填满 required（少一个字段宿主会拒掉整次调用）
  for (const k of ['ok', 'id', 'title', 'status', 'project', 'created', 'completed', 'running',
    'agentName', 'body', 'nextSteps', 'continuesFrom', 'attachmentCount', 'attachmentsHint', 'attachments',
    'upstream', 'downstream', 'bodyTruncated', 'bodyLength']) {
    assert.ok(k in bad, 'shapeLog 漏了 ' + k)
  }
})

test('⑧c 日志写口已移除：agent 不许写日志（2026-11-19 暮雨拍板）', () => {
  // 日志是用户自己存上下文的私人笔记。此前只靠 `userAsked` 软闸拦，
  // 但那是模型自己填的；方寸侧 update_log 当时根本没有闸；CLI 还有一条旁路。
  // 现在工具面里**一个日志写工具都没有**。
  const tools = buildTools({ async callTool() { return { content: [{ type: 'text', text: '[]' }] } } })
  const names = tools.map((t) => t.name)
  assert.equal(names.includes('fangcun_log_write'), false, '日志写工具不许回到工具面')
  assert.equal('fangcun_log_write' in TOOL_ROUTES, false, '路由表也不许有它')
  // 读口仍在：日志是交接记录，agent 必须能读
  assert.ok(names.includes('fangcun_logs'))
  assert.ok(names.includes('fangcun_log'))
})

test('⑧d 连不上时读日志如实报失败（不假装没有日志）', async () => {
  const t = byName(buildTools({ async callTool() { throw new Error('管道已断开') } }))

  const r = await t.fangcun_logs.execute({})
  assert.equal(r.connected, false)
  assert.match(t.fangcun_logs.output.render({}, r)[0].text, /不是"没有日志"/)
})

// ── ⑨ 关键词搜索（2026-11-17，用户：「search_tasks 必须补」）────────────

test('⑨ fangcun_search：跨全部状态、有界、空查询必须拒', async () => {
  // 口径必须与 fangcun_tasks 不同：搜索**含已完成/驳回**（否则永远搜不到"上次怎么解决的"）
  const rows = [
    { id: 'a', title: '派单管子', status: '待验收', project: 'dsh-fangcun' },
    { id: 'b', title: '派单旧方案', status: '完成', project: 'fangcun-base' },
    { id: 'c', title: '派单事故', status: '驳回', project: 'project-2' },
  ]
  const v = shapeSearch(rows, '派单', true)
  assert.equal(v.connected, true)
  assert.equal(v.query, '派单')
  assert.equal(v.total, 3)
  assert.equal(v.returned, 3)
  assert.equal(v.truncated, false)
  // 三种终态都要在结果里 —— 这是它区别于 list_tasks 的全部意义
  // ⚠ 别对中文用 .sort()：它按码点排，不是拼音（第一版就写错了，测试红而不是代码红）
  assert.deepEqual(new Set(v.items.map((x) => x.status)), new Set(['完成', '驳回', '待验收']))
  assert.equal(v.items[0].project, 'dsh-fangcun', 'project 是数组时拍平')

  // 有界：封顶 30，超了明说
  const many = Array.from({ length: 40 }, (_, i) => ({ id: 'x' + i, title: 't', status: '待办', project: 'p' }))
  const big = shapeSearch(many, 'x', true)
  assert.equal(big.returned, 30)
  assert.equal(big.truncated, true)

  // 连不上：不许回"没有匹配"
  const off = shapeSearch([], '派单', false)
  assert.equal(off.connected, false)
  assert.match(off.hint, /没在运行|下载/)

  // ⚠ 空查询**必须拒**：2026-11-17 真管道实测 `search_tasks('')` 回 396 条 ——
  //   放了它 = 让模型用空字符串把整张看板拉进上下文（"占满对话就死了"）
  const t = byName(buildTools(fakeDeps({ search_tasks: rows }).deps))
  for (const bad of ['', '   ', undefined, null]) {
    await assert.rejects(() => t.fangcun_search.execute({ query: bad }), /query 不能为空/)
  }
  // 正常查询真转发
  const { calls, deps } = fakeDeps({ search_tasks: rows })
  const t2 = byName(buildTools(deps))
  const r = await t2.fangcun_search.execute({ query: ' 派单 ' })
  assert.equal(calls[0].name, 'search_tasks')
  assert.equal(calls[0].args.query, '派单', '两端空白要 trim 掉，但内容要原样')
  assert.equal(r.total, 3)

  // 「搜了没中」与「没连上」文案必须不同
  const none = await t2.fangcun_search.execute({ query: '不存在的词' })
  assert.match(t2.fangcun_search.output.render({}, { ...none, total: 0 })[0].text, /没有匹配/)
})

test('⑨b delete_task **永不进白名单**（用户 2026-11-17：「delete_task 永不做」）', () => {
  // 显式名单，不是"没写就是不做" —— 将来谁想加，这条会红，他就得回来读理由
  assert.ok(NEVER_ROUTED.has('delete_task'), 'delete_task 必须在 NEVER_ROUTED 里')

  // 白名单里**不许**出现它（任何形式：读路由、写路由、写口 action）
  for (const v of Object.values(TOOL_ROUTES)) {
    assert.notEqual(v, 'delete_task', 'TOOL_ROUTES 不许转发 delete_task')
  }
  assert.equal(Object.values(WRITE_ACTIONS).includes('delete_task'), false)
  assert.equal('delete_task' in WRITE_ACTIONS, false, '写口 action 里不许有 delete')

  // 运行时也必须打不出去：没有任何工具的 execute 会调它
  const routes = Object.values(TOOL_ROUTES).filter(Boolean)
    .concat(Object.values(WRITE_ACTIONS))
  assert.equal(routes.filter((r) => r === 'delete_task').length, 0)
  // 而且它不在任何已注册工具的返回路由集合里
  assert.equal(routes.includes(NEVER_ROUTED.values().next().value), false)
})

// ── ⑩ 工具名单四处同步（2026-11-17 CI 红了一次才补的）──────────────
//
// 病：0.6.6/0.6.7 加了 `fangcun_log*` 与 `fangcun_search` 之后，`test/smoke-packed.mjs`
// 里仍钉着「四个」的旧名单 → **`npm test` 139/139 全绿，打 tag 后 CI 红**。
// 原因是 `npm test` 的脚本列表里**没有 smoke-packed.mjs**（它要先 `npm pack`），
// 所以"本地全绿"对这份名单毫无保障。工具名一共散在四处：
//   ① `lib/tool.js` buildTools（唯一真源）
//   ② `test/tool.test.mjs ①`
//   ③ `test/plugin.test.mjs ⑧`
//   ④ `test/smoke-packed.mjs`（CI 才跑）
// 本条把 ④ 也钉进 `npm test`：读它的源码，把期望数组抠出来跟真源比。
test('⑩ 工具名单四处同步：smoke-packed 的旧名单不许漂移（CI 才跑的那份）', async () => {
  const need = buildTools({ async callTool() { return { content: [{ type: 'text', text: '[]' }] } } })
    .map((t) => t.name).sort()

  const src = fs.readFileSync(new URL('./smoke-packed.mjs', import.meta.url), 'utf-8')
  // 抠出 `toolDefs.map((d) => d.name).sort(),` 后面那个数组字面量
  const m = /toolDefs\.map\(\(d\)\s*=>\s*d\.name\)\.sort\(\),\s*\[([\s\S]*?)\]/.exec(src)
  assert.ok(m, 'smoke-packed.mjs 里找不到工具名断言 —— 结构变了就更新本条')
  const listed = m[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean).sort()

  assert.deepEqual(listed, need,
    'smoke-packed.mjs 的工具名单与 lib/tool.js 漂移了（这条只有 CI 会红，所以必须在这里先红）')
})

test('⑥ makePipeCallTool 造出来的东西形状对（不真连管道）', () => {
  // 只验它是个函数、不抛：真连由 e2e/真机负责
  const fn = makePipeCallTool({ pipePath: '\\\\.\\pipe\\不存在', version: '0.0.0' })
  assert.equal(typeof fn, 'function')
})

// ── ⑦ 工具 schema 必须是**宿主认的标准 JSON Schema** ─────────────────────
//
// 病（2026-11-17 真机抓到，0.6.0 装上后）：
//   `health.tools.registered = false`
//   unsupported JSON schema: schema.properties.connected.required is not supported
//   on type "boolean"; …items.items.properties.id.required is not supported on type "string"
//
// 因为 `lib/tool.js` 把必填写成了**属性上的布尔值**：
//   `connected: { type: 'boolean', required: true }`
// 而宿主认的是标准 JSON Schema：`required` 是父对象上的**字符串数组**：
//   `{ type: 'object', properties: {...}, required: ['connected', ...] }`
//
// ⚠ 为什么原有那批断言全绿也没抓到：它们只断"定义了 output.schema"，
//   **从没把 schema 喂给宿主的校验规则**。下面两条就是那台缺席的校验器。

/** 宿主拒绝规则的口径：任何属性对象里出现 required 布尔值 → 整次注册失败 */
function collectPropertyLevelRequired(node, p, out) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) { node.forEach((x, i) => collectPropertyLevelRequired(x, p + '[' + i + ']', out)); return }
  for (const [k, v] of Object.entries(node)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('required' in v && typeof v.required === 'boolean') out.push(p + '.' + k + '.required')
      collectPropertyLevelRequired(v, p + '.' + k, out)
    }
  }
}

/** required 数组里的每个名字都必须真的在**同层** properties 里 */
function collectDanglingRequired(node, p, out) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) { node.forEach((x, i) => collectDanglingRequired(x, p + '[' + i + ']', out)); return }
  if (Array.isArray(node.required) && node.properties) {
    for (const k of node.required) {
      if (!(k in node.properties)) out.push(p + ' 要求了不存在的字段 ' + k)
    }
  }
  for (const [k, v] of Object.entries(node)) {
    if (v && typeof v === 'object') collectDanglingRequired(v, p + '.' + k, out)
  }
}

/**
 * required **数组**挂在了 properties 里面（0.6.1 的病，比 0.6.0 更隐蔽）。
 *
 * 两种写法都长这样，看着都"像标准写法"：
 *
 *   对：{ type:'object', properties:{ id:{type:'string'} }, required:['id'] }
 *   错：{ type:'object', properties:{ id:{type:'string'}, required:['id'] } }
 *                                            ^^^^^^^^ 落在 properties 里面了
 *
 * 错的这种，`required` 会被当成一个叫 "required" 的**字段**，
 * 它的值是个数组 → 宿主说 `properties.required must be a schema object` → 整批拒注册。
 *
 * ⚠ 我第一版的 ⑦ 只抓 `required: true`（布尔值）—— 于是 0.6.1 那批
 *   **数组形式**的错写法一条都没抓到，121 条全绿，真机上四个工具照样全灭。
 *   一条只能抓一半的守卫，比没有更危险：它让人以为验过了。
 */
function collectRequiredInsideProperties(node, p, out) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) { node.forEach((x, i) => collectRequiredInsideProperties(x, p + '[' + i + ']', out)); return }
  if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
    if (Object.hasOwn(node.properties, 'required')) {
      out.push(p + '.properties.required（required 数组被塞进了 properties，宿主会当成字段）')
    }
    for (const [k, v] of Object.entries(node.properties)) {
      collectRequiredInsideProperties(v, p + '.properties.' + k, out)
    }
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === 'properties') continue
    if (v && typeof v === 'object') collectRequiredInsideProperties(v, p + '.' + k, out)
  }
}

test('⑦ output.schema 里不许出现属性级 required 布尔值（宿主会拒注册整批工具）', () => {
  const tools = buildTools({ callTool: async () => ({ ok: true }) })
  const defs = Array.isArray(tools) ? tools : Object.values(tools)
  assert.ok(defs.length > 0, '一个工具都没建出来')
  const bad = []
  for (const d of defs) {
    if (d.output && d.output.schema) collectPropertyLevelRequired(d.output.schema, d.name + '.output.schema', bad)
    if (d.parameters) collectPropertyLevelRequired(d.parameters, d.name + '.parameters', bad)
  }
  assert.deepEqual(bad, [],
    '属性级 required 布尔值会被宿主拒掉整次注册 —— 改成父级 required: ["字段名"] 数组')
})

test('⑦a required 数组不许落在 properties 里面（0.6.1 的病）', () => {
  const tools = buildTools({ callTool: async () => ({ ok: true }) })
  const defs = Array.isArray(tools) ? tools : Object.values(tools)
  const bad = []
  for (const d of defs) {
    if (d.output && d.output.schema) collectRequiredInsideProperties(d.output.schema, d.name + '.output.schema', bad)
    if (d.parameters) collectRequiredInsideProperties(d.parameters, d.name + '.parameters', bad)
  }
  assert.deepEqual(bad, [],
    'required 数组被塞进 properties 里了 —— 它必须在 properties 的**同级**，否则宿主整批拒注册')
})

test('⑦b 每个 required 数组里的名字都真的在同层 properties 里（防拼错）', () => {
  const tools = buildTools({ callTool: async () => ({ ok: true }) })
  const defs = Array.isArray(tools) ? tools : Object.values(tools)
  const bad = []
  for (const d of defs) {
    if (d.output && d.output.schema) collectDanglingRequired(d.output.schema, d.name + '.output.schema', bad)
    if (d.parameters) collectDanglingRequired(d.parameters, d.name + '.parameters', bad)
  }
  assert.deepEqual(bad, [], 'required 里的名字必须在同层 properties 里 —— 拼错会被宿主拒')
})

test('⑦c parameters 必须是完整 JSON Schema：根上不许摊着属性名', () => {
  // 真机 2026-11-17：fangcun_write 的 parameters 写成了「字段名→子 schema」的扁平映射，
  // 宿主 tools.register 不编译，原样发给 provider → 根上的 `title` 成了对象，
  // 而 JSON Schema 规定 title 是字符串 → prefill 端 400，整轮对话连不上。
  const tools = buildTools({ callTool: async () => ({ ok: true }) })
  const defs = Array.isArray(tools) ? tools : Object.values(tools)
  const ALLOWED_ROOT = ['type', 'properties', 'required', 'description', 'additionalProperties', 'title']
  const bad = []
  for (const d of defs) {
    const p = d.parameters
    if (!p || typeof p !== 'object' || Array.isArray(p)) { bad.push(`${d.name}.parameters 不是对象`); continue }
    if (p.type !== 'object') bad.push(`${d.name}.parameters.type 必须是 'object'，现在是 ${JSON.stringify(p.type)}`)
    if (!p.properties || typeof p.properties !== 'object' || Array.isArray(p.properties)) {
      bad.push(`${d.name}.parameters.properties 缺失 —— 参数得放进 properties 里`)
    }
    for (const k of Object.keys(p)) {
      if (!ALLOWED_ROOT.includes(k)) bad.push(`${d.name}.parameters.${k} 摊在 schema 根部 —— 属性名必须在 properties 里`)
    }
    if (Object.hasOwn(p, 'title') && typeof p.title !== 'string') {
      bad.push(`${d.name}.parameters.title 不是字符串 —— 撞 JSON Schema 的 title 注解，provider 直接 400`)
    }
  }
  assert.deepEqual(bad, [],
    'parameters 必须是 { type:"object", properties:{…} } —— 交扁平映射等于把属性名摊到 schema 根部')
})

/**
 * 把**真实返回值**喂给声明的 `output.schema`（2026-12-12 真机）。
 *
 * 病：`fangcun_context` 返回里多了一个 `projectMemory`，`output.schema` 没声明它，
 * 宿主按 `additionalProperties:false` 拒掉**整次调用**：
 *   `value.projectMemory is not a declared property (additionalProperties: false)`
 * 于是"开工第一件事"直接报错，项目记忆再准也送不进去 —— 记忆的消费点整条断掉。
 *
 * ⚠ 原有 ⑦ / ⑦a / ⑦b / ⑦c 全绿也没抓到：它们只验 schema **自身**合法，
 *   从没把 shape* 的返回值对照 schema 跑一遍。补的就是这台缺席的校验器。
 */
function collectValueSchemaMismatches(value, schema, at, out) {
  if (!schema || typeof schema !== 'object') return
  const type = schema.type
  if (type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      out.push(at + ' 应为对象，实际是 ' + (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value))
      return
    }
    const props = schema.properties || {}
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(value)) {
        if (!Object.hasOwn(props, k)) out.push(at + '.' + k + ' 没在 output.schema 里声明（宿主会拒掉整次调用）')
      }
    }
    for (const k of schema.required || []) {
      if (!Object.hasOwn(value, k)) out.push(at + ' 缺必填字段 ' + k)
    }
    for (const [k, v] of Object.entries(props)) {
      if (Object.hasOwn(value, k)) collectValueSchemaMismatches(value[k], v, at + '.' + k, out)
    }
    return
  }
  if (type === 'array') {
    if (!Array.isArray(value)) { out.push(at + ' 应为数组，实际是 ' + typeof value); return }
    if (schema.items) value.forEach((x, i) => collectValueSchemaMismatches(x, schema.items, at + '[' + i + ']', out))
    return
  }
  if (type === 'string' && typeof value !== 'string') out.push(at + ' 应为字符串，实际是 ' + typeof value)
  if (type === 'boolean' && typeof value !== 'boolean') out.push(at + ' 应为布尔，实际是 ' + typeof value)
  if (type === 'integer' && !(typeof value === 'number' && Number.isInteger(value))) out.push(at + ' 应为整数，实际是 ' + JSON.stringify(value))
  if (type === 'number' && !(typeof value === 'number' && Number.isFinite(value))) out.push(at + ' 应为数字，实际是 ' + JSON.stringify(value))
}

test('⑦d fangcun_context 的返回值必须整棵落在 output.schema 里（漏声明 = 整次调用被拒）', async () => {
  const { deps } = fakeDeps({
    project_charter: { mission: 'm', goal: '', scenario: '', boundary: '', structureMapAgeDays: 0 },
    // reviewAgeDays 给 null 是最刁的一格：它曾经被 shapeContext 原样透出 null，
    // 而 schema 里 integer 字段收到 null 同样会被拒。
    project_memory: {
      ok: true, project: 'sitian', name: '司天', status: '草稿', updated: '2026-12-12',
      review: '', reviewAgeDays: null, stale: false, missing: false,
      chars: 5, truncated: false, text: '# 页', hint: '',
    },
    memory_briefing: { ok: true, items: [{ id: 'm1', claim: 'c', type: '事实', confidence: 0.8 }] },
    memory_core: { text: 'core', chars: 4, budget: 800, archived: 0, truncated: false, enabled: true },
  })
  const t = byName(buildTools(deps))
  const r = await t.fangcun_context.execute({ project: 'sitian' })
  const bad = []
  collectValueSchemaMismatches(r, t.fangcun_context.output.schema, 'fangcun_context', bad)
  assert.deepEqual(bad, [], '返回值与 output.schema 不一致 —— 宿主会拒掉整次工具调用（开工注入直接失效）')
})



// ── 2026-11-24 · K3 拍板 A：四个"出卷 / 提议"口 ─────────────────────────
// 问卷《方寸-决策机制三岔路》K3 的答案：「A. 现在就做，四个口一起补」。
// 追根：2026-11-23 查实的机器真因 —— 技能卡 fangcun-bridge ①.9 早写着
// 「有 ≥2 件要拍板 → 用 qn_propose 出卷」，而插件的工具表里**根本没这个口**
// （实测 500 条插件日志 / 14 个会话，问卷类调用 0 次）。技能教了，工具没有。
//
// 这一组钉住的不是"能把参数转发出去"，而是**这四个口都只能落草稿、不能自批**：
//   · 问卷：每题 id / ≥2 选项 / 每选项写代价 / 每题写验收线，缺一项当场抛；
//   · 决策：**不接受 status** —— 决策只能落「待审批」，转正由用户点；
//   · 阶段卡：三块缺一不可，判据必须带 cmd:/str:/num:/file: 前缀；
//   · 结构地图：不碰 policies/，且 mapText 必须带 `最后核实：YYYY-MM-DD`。
test('⑬ 四个提议口：参数校验在客户端就拦，别让模型撞墙返工', () => {
  // 问卷：合法的能过
  const qn = writeCallOf({
    action: 'qn_propose',
    title: '取舍卷',
    glossary: [{ term: '夹具', plain: '测试用的固定数据' }],
    questions: [{
      id: 'S1', ask: '选哪个？', line: '选 A 后不许再出现 B 分支',
      options: [
        { k: 'A', t: '做', d: '要花两天', daily: '明天按这个方向做', rollback: '改回只需重新答一次' },
        { k: 'B', t: '不做', d: '以后还得再问一次', daily: '明天不做这一项', rollback: '改回只需重新答一次' },
      ],
      opinion: 'A：夹具里只有 1 条路，先做成',
      now: '现在还没定（夹具 1 条）',
      notAnswer: '不答就继续挂着',
    }],
  })
  assert.equal(qn.tool, 'qn_propose')
  assert.equal(qn.args.questions[0].options.length, 2)

  // 问卷：缺 id / 只一个选项 / 选项没代价 / 没验收线 —— 四种都要抛
  const qnBase = (patch) => ({
    action: 'qn_propose', title: 't',
    glossary: [{ term: '夹具', plain: '测试用的固定数据' }],
    questions: [{
      id: 'S1', line: 'l',
      now: '现在还没定（夹具 1 条）',
      notAnswer: '不答就继续挂着',
      options: [
        { k: 'A', t: 'a', d: 'd', daily: '明天按 A 走', rollback: '重新答一次即可改回' },
        { k: 'B', t: 'b', d: 'd', daily: '明天按 B 走', rollback: '重新答一次即可改回' },
      ],
      opinion: 'A：夹具里只有 1 条路',
      ...patch,
    }],
  })
  assert.throws(() => writeCallOf(qnBase({ id: '' })), /缺 id/)
  assert.throws(() => writeCallOf(qnBase({ options: [{ k: 'A', t: 'a', d: 'd' }] })), /至少要 2 个/)
  assert.throws(() => writeCallOf(qnBase({ line: '' })), /验收线/)
  assert.throws(
    () => writeCallOf(qnBase({ options: [
      { k: 'A', t: 'a', d: 'd', daily: '明天按 A 走', rollback: '重新答一次即可改回' },
      { k: 'B', t: 'b', daily: '明天按 B 走', rollback: '重新答一次即可改回' },
    ] })),
    /代价说明/,
  )
  // 2026-12-14（卡 67bcf48c）：意见必填、必须点名选项、必须带数字/路径
  assert.throws(() => writeCallOf(qnBase({ opinion: '' })), /缺【意见】/)
  assert.throws(() => writeCallOf(qnBase({ opinion: '都行，看你' })), /没点名推荐/)
  assert.throws(() => writeCallOf(qnBase({ opinion: 'A：这样更好' })), /可核对的事实/)
  assert.throws(() => writeCallOf(qnBase({ opinion: 'C：C 最好，夹具 3 条' })), /没点名推荐/)
  assert.throws(() => writeCallOf({ action: 'qn_propose', title: '', questions: [] }), /title/)

  // 决策：**不接受 status**（自批是这套闸要防的第一件事）
  const dec = writeCallOf({ action: 'decision_propose', content: '就这么定', source: '问卷 K1' })
  assert.equal(dec.tool, 'decision_propose')
  assert.equal(dec.args.status, undefined, '不许把 status 转发出去')
  assert.throws(
    () => writeCallOf({ action: 'decision_propose', content: 'x', source: 's', status: '有效' }),
    /不接受 status/,
  )
  assert.throws(() => writeCallOf({ action: 'decision_propose', content: 'x' }), /出处/)

  // 阶段卡：三块缺一 + 判据前缀
  const spBase = {
    action: 'stage_plan_propose', file: 'p.md', title: '一阶段',
    approach: ['这么做'], copyRows: [['项', '来源', '原文']], criteria: ['cmd: node x.cjs'],
  }
  assert.equal(writeCallOf(spBase).tool, 'stage_plan_propose')
  assert.throws(() => writeCallOf({ ...spBase, approach: [] }), /技术方案/)
  assert.throws(() => writeCallOf({ ...spBase, copyRows: [] }), /照抄点/)
  assert.throws(() => writeCallOf({ ...spBase, criteria: [] }), /判据/)
  assert.throws(() => writeCallOf({ ...spBase, criteria: ['跑一下测试'] }), /cmd:/)

  // 结构地图：必须带核实日期
  const sm = writeCallOf({ action: 'smap_propose', project: 'p', mapText: '最后核实：2026-11-24\n模块…' })
  assert.equal(sm.tool, 'smap_propose')
  assert.throws(
    () => writeCallOf({ action: 'smap_propose', project: 'p', mapText: '模块清单（没有日期）' }),
    /最后核实/,
  )
  assert.throws(() => writeCallOf({ action: 'smap_propose', project: '', mapText: '最后核实：2026-11-24' }), /project/)
})

test('⑭ 四个提议口真的会被转发到方寸（不是写好了却没人调）', async () => {
  const { calls, deps } = fakeDeps({
    qn_propose: { ok: true, deck: 'd-20261124' },
    decision_propose: { ok: true, id: 'D-170', status: '待审批' },
    stage_plan_propose: { ok: true, stageId: 'P8' },
    smap_propose: { ok: true, taskId: 'task-20261124-001' },
  })
  const t = byName(buildTools(deps))

  const r1 = await t.fangcun_write.execute({
    action: 'qn_propose', title: '一卷',
    glossary: [{ term: '夹具', plain: '测试用的固定数据' }],
    questions: [{ id: 'S1', line: 'l', now: '现在还没定（夹具 1 条）', notAnswer: '不答就继续挂着', options: [{ k: 'A', t: 'a', d: 'd', daily: '明天按 A 走', rollback: '重新答一次即可改回' }, { k: 'B', t: 'b', d: 'd', daily: '明天按 B 走', rollback: '重新答一次即可改回' }], opinion: 'A：夹具里只有 1 条路' }],
  })
  assert.equal(calls.at(-1).name, 'qn_propose', '问卷口要真的走方寸 qn_propose')
  assert.equal(r1.ok, true)

  await t.fangcun_write.execute({ action: 'decision_propose', content: 'c', source: 's' })
  assert.equal(calls.at(-1).name, 'decision_propose')

  await t.fangcun_write.execute({
    action: 'stage_plan_propose', file: 'p.md', title: 't',
    approach: ['a'], copyRows: [['x']], criteria: ['cmd: y'],
  })
  assert.equal(calls.at(-1).name, 'stage_plan_propose')

  await t.fangcun_write.execute({ action: 'smap_propose', project: 'p', mapText: '最后核实：2026-11-24' })
  assert.equal(calls.at(-1).name, 'smap_propose')

  // 工具的 enum 必须把八个 action 全列出来 —— 否则模型根本不知道能这么调
  const defs = buildTools(deps)
  const write = (Array.isArray(defs) ? defs : Object.values(defs)).find((d) => d.name === 'fangcun_write')
  assert.deepEqual(
    [...write.parameters.properties.action.enum].sort(),
    ['create', 'decision_propose', 'flag_add', 'move', 'qn_propose', 'smap_propose', 'stage_plan_propose', 'update'],
  )
})

// ── ⑮ 挂旗（2026-12-06 · 卡 阻塞大改--阶段12…4998a755）────────────────
//
// 用户当面答「加工具」：AI 要能把「本项目在等谁」写进 flags.yaml。
// 钉住三条边界：只写关系（不碰卡状态）、waiting 必须有 target、**没有解旗口**（不自动关）。
test('⑮ flag_add：只写「在等谁」的关系，不碰卡状态、不给解旗口', async () => {
  assert.deepEqual(writeCallOf({ action: 'flag_add', subject: 'demo', target: '项目:绒花墨坊' }), {
    tool: 'flag_add', args: { subject: 'demo', kind: 'waiting', target: '项目:绒花墨坊' },
  })
  assert.deepEqual(
    writeCallOf({ action: 'flag_add', subject: 'task-1', kind: 'waiting', target: '外部:Steam 审核', note: '等过审' }),
    { tool: 'flag_add', args: { subject: 'task-1', kind: 'waiting', target: '外部:Steam 审核', note: '等过审' } },
  )
  assert.throws(() => writeCallOf({ action: 'flag_add' }), /subject/)
  assert.throws(() => writeCallOf({ action: 'flag_add', subject: 'demo' }), /target/)
  assert.throws(() => writeCallOf({ action: 'flag_add', subject: 'demo', kind: 'blocked', target: 'x' }), /waiting \/ parked/)
  // parked 不要求 target
  assert.deepEqual(writeCallOf({ action: 'flag_add', subject: 'demo', kind: 'parked' }), {
    tool: 'flag_add', args: { subject: 'demo', kind: 'parked' },
  })

  // 真转发：只走 flag_add，不混进 update_task / move_status
  const { calls, deps } = fakeDeps({ flag_add: { ok: true, id: 'flag-1', target_kind: '项目' } })
  const t = byName(buildTools(deps))
  const r = await t.fangcun_write.execute({ action: 'flag_add', subject: 'demo', target: '项目:绒花墨坊' })
  assert.equal(r.ok, true)
  assert.equal(calls.at(-1).name, 'flag_add')
  assert.deepEqual(calls.at(-1).args, { subject: 'demo', kind: 'waiting', target: '项目:绒花墨坊' })

  // 工具面里没有「解旗」这个动作 —— 「不自动关」是明令
  const defs = buildTools(deps)
  const write = (Array.isArray(defs) ? defs : Object.values(defs)).find((d) => d.name === 'fangcun_write')
  assert.equal(write.parameters.properties.action.enum.includes('flag_close'), false)
  assert.equal('flag_close' in WRITE_ACTIONS, false)
})

test('②c 问口四件套：一等工具真的转发到 qn_*，参数不齐当场抛', async () => {
  const { calls, deps } = fakeDeps({
    qn_list: { ok: true, decks: [], bank: { open: 3 }, next: [] },
    qn_get: { ok: true, deck: 'd1', status: '已批准' },
    qn_propose: { ok: true, deck: 'd2' },
    qn_bank_import: { ok: true, added: 2 },
  })
  const t = byName(buildTools(deps))

  const l = await t.fangcun_qn_list.execute({ project: 'fangcun-base', batch: 3 })
  assert.equal(calls.at(-1).name, 'qn_list')
  assert.deepEqual(calls.at(-1).args, { project: 'fangcun-base', batch: 3 })
  assert.equal(l.ok, true)

  await t.fangcun_qn_get.execute({ deck: 'd1' })
  assert.equal(calls.at(-1).name, 'qn_get')
  assert.deepEqual(calls.at(-1).args, { deck: 'd1' })

  await t.fangcun_qn_propose.execute({
    title: 'd2', project: 'p',
    glossary: [{ term: '夹具', plain: '测试用的固定数据' }],
    questions: [{ id: 'S1', line: 'l', now: '现在还没定（夹具 1 条）', notAnswer: '不答就继续挂着', options: [{ k: 'A', t: 'a', d: 'd', daily: '明天按 A 走', rollback: '重新答一次即可改回' }, { k: 'B', t: 'b', d: 'd', daily: '明天按 B 走', rollback: '重新答一次即可改回' }], opinion: 'A：夹具里只有 1 条路' }],
  })
  assert.equal(calls.at(-1).name, 'qn_propose')
  // 缺 id / 选项少于 2 / 缺代价 / 缺验收线：当场抛，不落半份卷
  await assert.rejects(() => t.fangcun_qn_propose.execute({
    title: 'x', questions: [{ id: 'S1', line: 'l', options: [{ k: 'A', t: 'a', d: 'd' }] }],
  }), /至少要 2 个/)
  await assert.rejects(() => t.fangcun_qn_propose.execute({
    title: 'x', questions: [{ id: 'S1', line: 'l', options: [{ k: 'A', t: 'a' }, { k: 'B', t: 'b', d: 'd' }] }],
  }), /代价/)
  // 2026-12-14（卡 67bcf48c）：没给意见 / 意见漂 / 意见里没事实 —— 三种都要在客户端就拒
  await assert.rejects(() => t.fangcun_qn_propose.execute({
    title: 'x', questions: [{ id: 'S1', line: 'l', options: [{ k: 'A', t: 'a', d: 'd' }, { k: 'B', t: 'b', d: 'd' }] }],
  }), /缺【意见】/)
  await assert.rejects(() => t.fangcun_qn_propose.execute({
    title: 'x', questions: [{ id: 'S1', line: 'l', opinion: '看你', options: [{ k: 'A', t: 'a', d: 'd' }, { k: 'B', t: 'b', d: 'd' }] }],
  }), /没点名推荐/)
  await assert.rejects(() => t.fangcun_qn_get.execute({}), /deck/)

  await t.fangcun_qn_bank_import.execute({ project: 'p', source: 's', questions: [{ ask: 'q1' }] })
  assert.equal(calls.at(-1).name, 'qn_bank_import')
  await assert.rejects(() => t.fangcun_qn_bank_import.execute({ questions: [] }), /至少一条/)

  await t.fangcun_audit_observe.execute({ session_id: 's', refs: [{ kind: 'task', id: 't1' }] })
  assert.equal(calls.at(-1).name, 'audit_observe')
  await assert.rejects(() => t.fangcun_audit_observe.execute({ refs: [] }), /至少一条/)
})

test('②d 问口没连上方寸：回“没连上”，不假装已经出好了', async () => {
  const t = byName(buildTools({ async callTool() { throw new Error('EPIPE') } }))
  const r = await t.fangcun_qn_list.execute({})
  assert.equal(r.connected, false)
  assert.match(r.text, /未连接/)
  const p = await t.fangcun_qn_propose.execute({
    title: 'x', glossary: [{ term: '夹具', plain: '测试用的固定数据' }],
    questions: [{ id: 'S1', line: 'l', now: '现在还没定（夹具 1 条）', notAnswer: '不答就继续挂着', options: [{ k: 'A', t: 'a', d: 'd', daily: '明天按 A 走', rollback: '重新答一次即可改回' }, { k: 'B', t: 'b', d: 'd', daily: '明天按 B 走', rollback: '重新答一次即可改回' }], opinion: 'A：夹具里只有 1 条路' }],
  })
  assert.equal(p.ok, false)
  assert.match(p.text, /没有落盘/)
})

test('②c2 fangcun_qn_get：view/offset/limit 原样转发；长 JSON 不再按 4000 字静默切半', async () => {
  const big = {
    ok: true,
    deck: 'd1',
    view: 'answers',
    total: 30,
    returned: 30,
    truncated: false,
    nextCursor: '',
    answers: Array.from({ length: 30 }, (_, i) => ({
      id: 'Q' + (i + 1), kind: 'amend', k: '', text: '答案原文'.repeat(20) + i, amended: true, answered: true,
    })),
  }
  const { calls, deps } = fakeDeps({ qn_get: big })
  const t = byName(buildTools(deps))
  const r = await t.fangcun_qn_get.execute({ deck: 'd1', view: 'answers', offset: 10, limit: 20 })
  assert.equal(calls.at(-1).name, 'qn_get')
  assert.deepEqual(calls.at(-1).args, { deck: 'd1', view: 'answers', offset: 10, limit: 20 })
  assert.equal(r.ok, true)
  assert.ok(r.text.length > 4000, '30 题答案不能被 4000 字上限切半')
  const parsed = JSON.parse(r.text)
  assert.equal(parsed.total, 30)
  assert.equal(parsed.answers.length, 30)
  assert.equal(parsed.answers[29].id, 'Q30')
  assert.equal(/（已截断）/.test(r.text), false, '长但合法的 JSON 不能被静默截断')
})

// 2026-12-14 卡 f30608c1：管道连不上 ≠ 方寸没在运行。
// 用户看着窗口开着却被告知“没有在运行”，下一步去重开方寸正好是最没用的动作。
test('OFFLINE_HINT：同时说“没打开”和“接线服务重绑中”，不武断说方寸没运行', () => {
  assert.doesNotMatch(OFFLINE_HINT, /^方寸桌面版没有在运行/)
  assert.match(OFFLINE_HINT, /没打开/)
  assert.match(OFFLINE_HINT, /接线服务正在重新绑定/)
  assert.match(OFFLINE_HINT, /最多 15 秒/)
  assert.match(OFFLINE_HINT, /不用重启 DSH/)
  assert.match(OFFLINE_HINT, /下载页/)
})
