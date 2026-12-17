/**
 * 方寸未连接 / 超时误报（2026-12-17 事故）
 *
 * 现象：插件工具动不动报「方寸未连接」，系统上下文那行也间歇变成「方寸 · 未连接」；
 * 但方寸开着、直连 \\.\pipe\tegula-mcp 1ms 就通。
 *
 * 实测根因：方寸 MCP 工具在 Electron 主进程里同步算 —— memory_organize 一次 ~2.9s（limit 8），
 * 期间排队的 list_tasks 要等到 3.1s+；插件 McpPipeClient 默认超时 3000ms → 超时被 catch
 * 一律渲染成「方寸未连接」，BoardStatus 的 60 秒刷新也把快照翻成未连接。
 *
 * 本测试钉住三件事：
 *   ① 默认超时从 3s 提到 8s；memory_organize 这类慢工具单独给 ≥20s 预算；
 *   ② 超时有 ETIMEDOUT 标记，和“连不上”分得开；
 *   ③ BoardStatus：忙超时保留上一份“已接入”，真没连上（管道不在）仍然报未连接。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import {
  McpPipeClient, McpPipeError, DEFAULT_TIMEOUT_MS, SLOW_TOOL_TIMEOUT_MS, isTimeoutError,
} from '../lib/mcp-pipe.js'
import { BoardStatus } from '../lib/status.js'
import { TIMEOUT_HINT, OFFLINE_HINT } from '../lib/tool.js'

const uniquePipe = () => `\\\\.\\pipe\\dsh-fangcun-timeout-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`

/** 起一个假方寸管道；behavior(req, reply) 决定 tools/call 怎么回（可以不回 = 忙） */
async function fakePipe(pipePath, behavior) {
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
        let req
        try { req = JSON.parse(line) } catch { continue }
        if (req.id === undefined) continue
        const reply = (result) => { try { socket.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n') } catch { /* closed */ } }
        if (req.method === 'initialize') {
          reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fangcun', version: 'test' } })
        } else if (req.method === 'tools/call') {
          behavior(req, reply)
        }
      }
    })
    socket.on('error', () => {})
  })
  await new Promise((resolve) => server.listen(pipePath, resolve))
  return server
}

test('默认超时 8s、慢工具单独宽限；超时与连不上分得开', () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 8000, '默认 3s 会在真机把“忙”打成未连接')
  assert.ok((SLOW_TOOL_TIMEOUT_MS.memory_organize || 0) >= 20000, 'memory_organize 要有 ≥20s 预算')
  const c = new McpPipeClient({ pipePath: '\\\\.\\pipe\\x' })
  assert.equal(c.timeoutMs, 8000)
  assert.equal(new McpPipeClient({ pipePath: '\\\\.\\pipe\\x', timeoutMs: 500 }).timeoutMs, 500)
  assert.equal(isTimeoutError(Object.assign(new McpPipeError('请求超时：x'), { code: 'ETIMEDOUT' })), true)
  assert.equal(isTimeoutError(new McpPipeError('连接失败：ENOENT')), false)
})

test('超时提示 ≠ 未连接提示（两种病不能混成一句话）', () => {
  assert.match(TIMEOUT_HINT, /超时/)
  assert.ok(!/未连接/.test(TIMEOUT_HINT), '超时不许说成未连接')
  assert.match(OFFLINE_HINT, /命名管道/)
})

test('memory_organize 用慢工具预算（客户端 300ms 也不被 1.2s 的回复拖死）；普通工具照常超时', async () => {
  const pipePath = uniquePipe()
  const server = await fakePipe(pipePath, (req, reply) => {
    setTimeout(() => reply({ content: [{ type: 'text', text: '{"ok":true}' }] }), 1200)
  })
  try {
    const c = new McpPipeClient({ pipePath, timeoutMs: 300, name: 't', version: '0' })
    const r = await c.callTool('memory_organize', {})
    assert.equal(r.content[0].text, '{"ok":true}', '慢工具走 30s 预算，1.2s 的回复要等得到')
    c.close()
    const c2 = new McpPipeClient({ pipePath, timeoutMs: 300, name: 't', version: '0' })
    await assert.rejects(() => c2.callTool('list_tasks', {}), (e) => isTimeoutError(e) && e.code === 'ETIMEDOUT')
    c2.close()
  } finally {
    server.close()
  }
})

test('BoardStatus：方寸忙超时保留上一份“已接入”；真没连上仍然说未连接', async () => {
  const pipePath = uniquePipe()
  let mode = 'ok'
  const server = await fakePipe(pipePath, (req, reply) => {
    if (mode === 'hang') return // 模拟主进程在同步算 memory_organize：不接单
    const name = req.params && req.params.name
    if (name === 'memory_core') { reply({ content: [{ type: 'text', text: '{}' }] }); return }
    reply({ content: [{ type: 'text', text: JSON.stringify([{ status: '待办' }, { status: '进行中' }, { status: '完成' }]) }] })
  })
  try {
    const board = new BoardStatus({ pipePath, clientVersion: 'test', timeoutMs: 200 })
    await board.refresh()
    assert.match(board.line(), /未完成 2 张/)
    assert.match(board.contextLine(), /方寸已接入/)
    mode = 'hang'
    await board.refresh()
    assert.match(board.contextLine(), /方寸已接入/, '忙超时不许把“已接入”翻成“未连接”')
    assert.match(board.line(), /未完成 2 张/, '保留上一份数字，不报 0 也不报未连接')
    assert.equal(board.state().error, '', '忙碌不是 error')
  } finally {
    server.close()
  }
  const dead = new BoardStatus({ pipePath: uniquePipe(), clientVersion: 'test', timeoutMs: 200 })
  await dead.refresh()
  assert.equal(dead.line(), '方寸 · 未连接', '管道真的不在时仍要说未连接')
  assert.ok(dead.state().error)
})
