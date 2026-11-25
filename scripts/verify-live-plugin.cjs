#!/usr/bin/env node
/**
 * 重启 DSH 之后跑一遍：**这一版插件到底有没有进模型工具面**。
 *
 * 为什么要有它：插件是 `link:` 安装，改源码 ≠ 运行中的进程会换血 ——
 * 「重启后才生效」这句话以前只能靠人记得去工具列表里数。这条命令把它变成退出码。
 *
 * 用法：
 *   node scripts/verify-live-plugin.cjs            # 自动找 Desktop 宿主 PID → 监听端口
 *   node scripts/verify-live-plugin.cjs --port 62825
 *
 * 判据（非零退出 = 没验过）：
 *   ① health.plugin.version 等于 package.json（跑的是这一版）；
 *   ② tools.names 含 7 个板子工具 + 6 个记忆工具；
 *   ③ health.dispatch 里有 permissionResolved 字段（说明新代码在跑）。
 *
 * 只读：只 GET `/fangcun/health.json`，不写任何文件。
 */
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const ROOT = path.join(__dirname, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'))

const EXPECTED = {
  board: ['fangcun_context', 'fangcun_card', 'fangcun_tasks', 'fangcun_search', 'fangcun_write', 'fangcun_logs', 'fangcun_log'],
  memory: [
    'fangcun_memory_search', 'fangcun_memory_read', 'fangcun_memory_core',
    'fangcun_memory_briefing', 'fangcun_memory_organize', 'fangcun_memory_write',
  ],
}

function argValue(name) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? String(process.argv[i + 1] || '') : ''
}

/** Desktop 宿主：进程名 DeepSeek Harness、命令行里有 dsh-desktop-host */
function findDesktopHostPid() {
  const script = "Get-CimInstance Win32_Process -Filter \"Name='DeepSeek Harness.exe'\" | "
    + "Where-Object { $_.CommandLine -match 'dsh-desktop-host' } | "
    + "Select-Object -First 1 -ExpandProperty ProcessId"
  const out = execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf-8',
    windowsHide: true,
    timeout: 15000,
  }).trim()
  const pid = Number(out)
  return Number.isFinite(pid) && pid > 0 ? pid : 0
}

/** 该 PID 上正在 LISTEN 的本机端口（排除 0.0.0.0 的多余项） */
function listenPortsOf(pid) {
  const script = `Get-NetTCPConnection -OwningProcess ${pid} -State Listen -ErrorAction SilentlyContinue | `
    + "Where-Object { $_.LocalAddress -in @('127.0.0.1','::1') } | "
    + 'Select-Object -ExpandProperty LocalPort'
  const out = execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf-8',
    windowsHide: true,
    timeout: 15000,
  }).trim()
  return out.split(/\r?\n/).map((x) => Number(x.trim())).filter((n) => Number.isFinite(n) && n > 0)
}

function getJson(port, routePath, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: routePath, timeout: timeoutMs }, (res) => {
      let body = ''
      res.setEncoding('utf-8')
      res.on('data', (c) => { body += c })
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(body) }) } catch (e) {
          reject(new Error(`HTTP ${res.statusCode}，回包不是 JSON：${body.slice(0, 120)}`))
        }
      })
    })
    req.on('timeout', () => { req.destroy(new Error('请求超时')) })
    req.on('error', reject)
  })
}

async function main() {
  const explicit = Number(argValue('--port'))
  const pid = findDesktopHostPid()
  const ports = explicit > 0 ? [explicit] : (pid ? listenPortsOf(pid) : [])
  if (!ports.length) {
    console.error('✗ 没找到 Desktop 宿主的监听端口。用 --port <端口> 指定（GUI 地址里的端口）。')
    process.exit(1)
  }

  let lastError = ''
  for (const port of ports) {
    try {
      const { status, json } = await getJson(port, '/fangcun/health.json')
      if (status !== 200 || !json || json.ok !== true) { lastError = `HTTP ${status}`; continue }
      const names = (json.tools && json.tools.names) || []
      const missing = [...EXPECTED.board, ...EXPECTED.memory].filter((n) => !names.includes(n))
      const version = (json.plugin && json.plugin.version) || ''
      const dispatch = json.dispatch || {}
      console.log(`宿主 PID ${pid || '?'} · 端口 ${port}`)
      console.log(`插件版本 ${version}（package.json ${pkg.version}）`)
      console.log(`注册工具 ${names.length} 个：${names.join(', ') || '（无）'}`)
      console.log(`派单权限字段 permissionResolved = ${JSON.stringify(dispatch.permissionResolved)}`
        + `（配置：${JSON.stringify((dispatch.permission && dispatch.permission.configured) || '')}）`)
      if (version !== pkg.version) {
        console.error(`✗ 跑的不是这一版（${version} ≠ ${pkg.version}）—— DSH 还没重启？`)
        process.exit(1)
      }
      if (missing.length) {
        console.error(`✗ 缺 ${missing.length} 个工具：${missing.join(', ')}`)
        process.exit(1)
      }
      if (!Object.prototype.hasOwnProperty.call(dispatch, 'permissionResolved')) {
        console.error('✗ health.dispatch 没有 permissionResolved —— 跑的还是旧代码')
        process.exit(1)
      }
      console.log('✓ 工具面与权限字段都在（这一版真的进运行进程了）')
      return
    } catch (e) {
      lastError = String((e && e.message) || e)
    }
  }
  console.error('✗ 读不到 /fangcun/health.json：' + lastError)
  process.exit(1)
}

main().catch((e) => {
  console.error('✗ ' + String((e && e.message) || e))
  process.exit(1)
})
