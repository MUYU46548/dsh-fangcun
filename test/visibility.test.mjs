/**
 * 会话可见性自愈测试（2026-12-17）
 *
 * 复刻 DSH 0.3.0 工作区的成员判定：
 *   sessionIds = record.sessionIds.filter(id => 内存索引 sessionPaths 有它)
 *   attachSession 在 record 已含 id 时跳过 remember（索引不写），mutate 又按索引过滤。
 * 所以“记录里有 id、内存索引丢了它”时第一次 attach 只会把它剔出记录，第二次才真正加回。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ensureSessionVisible,
  defaultWorkspaceCwd,
  trackSessionVisibility,
  forgetSessionVisibility,
  watchedVisibilityCount,
  visibilityWatchTick,
} from '../lib/index.js'

/** 模仿 DSH 0.3.0 的 Workspace 实体 */
function fakeWorkspace(cwd, { record = [], index = new Set(), failAttach = false } = {}) {
  const ws = {
    cwdPath: cwd,
    record,
    index,
    fails: failAttach,
    attachCalls: 0,
    get sessionIds() { return ws.record.filter((x) => ws.index.has(x)) },
    async attachSession(sid) {
      ws.attachCalls++
      if (ws.fails) throw new Error('session persistence holds no such session')
      if (!ws.record.includes(sid)) ws.index.add(sid)
      if (!ws.record.includes(sid)) ws.record = [sid, ...ws.record]
      ws.record = ws.record.filter((x) => ws.index.has(x))
    },
  }
  return ws
}

function fakeRoot(workspaces) {
  return {
    get(name) {
      if (name === 'workspaceRegistry') {
        return {
          async resolveByPath(cwd) {
            const norm = (p) => String(p).replace(/\//g, '\\').toLowerCase()
            return workspaces.find((w) => norm(w.cwdPath) === norm(cwd))
          },
        }
      }
      return undefined
    },
  }
}

const CWD = 'E:\\demo\\proj'

test('已可见：空操作，不调 attach', async () => {
  const ws = fakeWorkspace(CWD, { record: ['s1'], index: new Set(['s1']) })
  const r = await ensureSessionVisible(fakeRoot([ws]), 's1', 'E:/demo/proj')
  assert.equal(r.ok, true)
  assert.equal(r.already, true)
  assert.equal(r.attachCalls, 0)
  assert.equal(ws.attachCalls, 0)
})

test('记录里有、内存索引丢了：连 attach 两次自愈', async () => {
  const ws = fakeWorkspace(CWD, { record: ['s-old', 's1'], index: new Set(['s-old']) })
  const r = await ensureSessionVisible(fakeRoot([ws]), 's1', CWD)
  assert.equal(r.ok, true)
  assert.equal(r.repaired, true)
  assert.equal(r.attachCalls, 2, '第一次只把 s1 剔出记录；第二次 readSessionHeader → remember → 加回')
  assert.equal(ws.index.has('s1'), true)
  assert.deepEqual(ws.sessionIds, ['s1', 's-old'], '加回后排在最前')
  assert.equal(ws.attachCalls, 2)
})

test('记录里也没有（初次挂）：一次 attach 就够', async () => {
  const ws = fakeWorkspace(CWD, { record: ['s-old'], index: new Set(['s-old']) })
  const r = await ensureSessionVisible(fakeRoot([ws]), 's1', CWD)
  assert.equal(r.ok, true)
  assert.equal(r.attachCalls, 1)
  assert.equal(ws.sessionIds[0], 's1')
})

test('会话不存在/attach 一直失败：如实返回失败，不无限重试', async () => {
  const ws = fakeWorkspace(CWD, { record: [], index: new Set(), failAttach: true })
  const r = await ensureSessionVisible(fakeRoot([ws]), 's-gone', CWD)
  assert.equal(r.ok, false)
  assert.equal(r.attachCalls, 3)
  assert.match(String(r.error), /no such session/)
  assert.equal(ws.attachCalls, 3)
})

test('找不到工作区/没有服务：返回失败而不是抛异常', async () => {
  assert.equal((await ensureSessionVisible(fakeRoot([]), 's1', CWD)).ok, false)
  assert.equal((await ensureSessionVisible({}, 's1', CWD)).ok, false)
  assert.equal((await ensureSessionVisible(fakeRoot([]), '', CWD)).ok, false)
})

test('异形/老宿主没暴露 sessionIds：attach 成功一次算挂上（unverified）', async () => {
  let calls = 0
  const ws = { attachSession: async () => { calls++ } }
  const root = { get: (n) => (n === 'workspaceRegistry' ? { resolveByPath: async () => ws } : undefined) }
  const r = await ensureSessionVisible(root, 's1', CWD)
  assert.equal(r.ok, true)
  assert.equal(r.unverified, true)
  assert.equal(r.attachCalls, 1)
  assert.equal(calls, 1)
  let bad = 0
  const wsBad = { attachSession: async () => { bad++; throw new Error('boom') } }
  const rootBad = { get: (n) => (n === 'workspaceRegistry' ? { resolveByPath: async () => wsBad } : undefined) }
  const rb = await ensureSessionVisible(rootBad, 's1', CWD)
  assert.equal(rb.ok, false)
  assert.match(String(rb.error), /boom/)
  assert.equal(bad, 1, '没法核对也没必要重试')
})

test('看门狗一拍：掉出去的拉回、盯丢的移除、日志各记一次', async () => {
  const broken = fakeWorkspace('E:\\demo\\a', { record: ['sa'], index: new Set() })
  const gone = fakeWorkspace('E:\\demo\\b', { record: [], index: new Set(), failAttach: true })
  const root = fakeRoot([broken, gone])
  trackSessionVisibility('sa', 'E:/demo/a')
  trackSessionVisibility('sg', 'E:/demo/b')
  const logs = []
  try {
    assert.equal(watchedVisibilityCount(), 2)
    await visibilityWatchTick(root, (m) => logs.push(String(m)))
    assert.equal(broken.sessionIds.includes('sa'), true, '掉出去的会话已自愈')
    assert.equal(watchedVisibilityCount(), 1, '自愈失败的会话停止盯守')
    assert.equal(logs.length, 2)
    assert.match(logs[0], /已自愈/)
    assert.match(logs[1], /自愈失败，停止盯守/)
    // 第二拍：已可见的不再 attach、不再刷日志
    const before = broken.attachCalls
    await visibilityWatchTick(root, (m) => logs.push(String(m)))
    assert.equal(broken.attachCalls, before)
    assert.equal(logs.length, 2)
  } finally {
    forgetSessionVisibility('sa')
    forgetSessionVisibility('sg')
  }
})

test('trackSessionVisibility：空 id 或空 cwd 不记', () => {
  const before = watchedVisibilityCount()
  trackSessionVisibility('', CWD)
  trackSessionVisibility('s-x', '')
  assert.equal(watchedVisibilityCount(), before)
})

test('defaultWorkspaceCwd：只认 DSH 默认工作区，不拿项目工作区充数', () => {
  const root = {
    get(name) {
      if (name !== 'workspaceRegistry') return undefined
      return {
        list: () => [
          { title: '绒花墨坊', defaultEnvironmentId: 'e1' },
          { title: 'default-workspace', defaultEnvironmentId: 'e2' },
        ],
        environments: {
          mainDirectory: (id) => (id === 'e2'
            ? 'C:/Users/demo/Documents/deepseek-harness/default-workspace'
            : 'E:/CODE/CangKu/ronghuamofang'),
        },
      }
    },
  }
  assert.equal(
    defaultWorkspaceCwd(root).replace(/\//g, '\\'),
    'C:\\Users\\demo\\Documents\\deepseek-harness\\default-workspace')
})

test('defaultWorkspaceCwd：标题被本地化时按路径仍能认出默认工作区', () => {
  const root = {
    get: () => ({
      list: () => [{ title: '默认工作区', defaultEnvironmentId: 'e1' }],
      environments: { mainDirectory: () => 'C:\\Users\\demo\\Documents\\deepseek-harness\\default-workspace' },
    }),
  }
  assert.match(defaultWorkspaceCwd(root), /deepseek-harness[\\/]default-workspace$/i)
})

test('defaultWorkspaceCwd：没有默认工作区返回空串（不退回 _no-cwd）', () => {
  assert.equal(defaultWorkspaceCwd({}), '')
  assert.equal(defaultWorkspaceCwd({
    get: () => ({
      list: () => [{ title: '绒花墨坊', defaultEnvironmentId: 'e1' }],
      environments: { mainDirectory: () => 'E:/CODE/CangKu/ronghuamofang' },
    }),
  }), '')
  assert.equal(defaultWorkspaceCwd({
    get: () => ({ list: () => [{ title: 'default-workspace', defaultEnvironmentId: 'e2' }] }),
  }), '')
})
