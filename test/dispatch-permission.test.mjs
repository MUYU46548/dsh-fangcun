/**
 * 派单**权限档**（2026-11-25）
 *
 * 背景：2026-11-24 的「派单权限设置」把 Agent 预设档（agentPreset）当成了权限，
 * 于是用户改了设置，sandbox 与审批**一点没变**。真正的权限档在 DSH
 * `permissionPresets`（sandbox + approval）里，名字如 `workspace-write` /
 * `danger-full-access`。
 *
 * 这一组钉四件事：
 *  ① 留空 = **不碰**（跟宿主默认），连 set 都不许调；
 *  ② 显式设了：必须 set 之后再 `current()` **读回**，只"调了 set"不算成功；
 *  ③ 读回不一致 / 服务缺失 / set 抛错 → `resolved:false`（调用方据此**不投递**）；
 *  ④ `permissionCatalogOf` 拿不到就如实说拿不到，不编一个档名。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyDispatchPermission, permissionCatalogOf } from '../lib/index.js'

function fakePresets({ currentValue = 'workspace-write', setThrows = false, calls = [] } = {}) {
  let value = currentValue
  return {
    calls,
    catalog() {
      return {
        options: [
          { value: 'workspace-write' },
          { value: 'danger-full-access' },
        ],
        defaultOptions: [{ value: 'workspace-write' }],
        defaultPreset: 'workspace-write',
      }
    },
    set(session, name) {
      calls.push(['set', session.id, name])
      if (setThrows) throw new Error('unknown preset: ' + name)
      value = name
    },
    current(session) {
      calls.push(['current', session.id])
      return value
    },
  }
}

const session = { id: 's-1' }

test('① 留空 = 跟宿主默认：不调 set、不读 current，也不算失败', async () => {
  const calls = []
  const p = fakePresets({ calls })
  const r = await applyDispatchPermission(p, session, '')
  assert.equal(r.resolved, true)
  assert.equal(r.skipped, true)
  assert.equal(r.applied, '')
  assert.deepEqual(calls, [], '留空不许去碰宿主的权限服务（更不许猜一个档）')
})

test('② 显式设了：先 set 再 current 读回，读到一致才算成功', async () => {
  const calls = []
  const p = fakePresets({ calls })
  const r = await applyDispatchPermission(p, session, 'workspace-write')
  assert.equal(r.resolved, true)
  assert.equal(r.skipped, false)
  assert.equal(r.applied, 'workspace-write')
  assert.match(r.note, /permissionPreset=workspace-write/)
  assert.deepEqual(calls, [['set', 's-1', 'workspace-write'], ['current', 's-1']],
    '必须 set 之后读回；只调 set = 没验证')
})

test('③ 反例·读回不一致：resolved=false（这一单不投递）', async () => {
  const p = {
    set() { /* 静默没落 */ },
    current() { return 'danger-full-access' },
  }
  const r = await applyDispatchPermission(p, session, 'workspace-write')
  assert.equal(r.resolved, false)
  assert.match(r.note, /读回却是 danger-full-access/)
})

test('④ 反例·set 抛错：不许把异常抛出去，要变成 resolved=false', async () => {
  const p = fakePresets({ setThrows: true })
  const r = await applyDispatchPermission(p, session, 'nope')
  assert.equal(r.resolved, false)
  assert.match(r.note, /失败/)
  assert.match(r.note, /unknown preset/)
})

test('⑤ 反例·宿主没有 permissionPresets：显式设了就不派，明说原因', async () => {
  for (const svc of [undefined, null, {}, { set: 'not-a-function' }]) {
    const r = await applyDispatchPermission(svc, session, 'workspace-write')
    assert.equal(r.resolved, false, '没有服务不能假装成功')
    assert.match(r.note, /permissionPresets/)
  }
})

test('⑥ 反例·会话还没建出来：显式设了就不派（不拿错的权限跑）', async () => {
  const p = fakePresets()
  const r = await applyDispatchPermission(p, null, 'workspace-write')
  assert.equal(r.resolved, false)
  assert.match(r.note, /会话还没建出来|无法应用/)
})

test('⑦ 宿主没有 current：set 成功也不算成功（无法读回验证）', async () => {
  const p = { set() {} }
  const r = await applyDispatchPermission(p, session, 'workspace-write')
  assert.equal(r.resolved, false, '不能读回就不能声称"设好了"')
  assert.match(r.note, /没有 current|无法读回/)
})

test('⑧ permissionCatalogOf：拿不到服务就说拿不到；形状对就原样给名字', () => {
  assert.deepEqual(permissionCatalogOf(undefined), { available: false, names: [], defaultPreset: '' })
  assert.deepEqual(permissionCatalogOf({ get: () => undefined }), { available: false, names: [], defaultPreset: '' })

  const info = permissionCatalogOf({ get: (name) => (name === 'permissionPresets' ? fakePresets() : undefined) })
  assert.equal(info.available, true)
  assert.deepEqual(info.names, ['workspace-write', 'danger-full-access'])
  assert.equal(info.defaultPreset, 'workspace-write')
})

test('⑨ catalog() 形状变了：服务在（available:true）但名字留空，不猜', () => {
  const info = permissionCatalogOf({ get: () => ({ catalog() { throw new Error('shape changed') } }) })
  assert.equal(info.available, true)
  assert.deepEqual(info.names, [])
  assert.equal(info.defaultPreset, '')
})
