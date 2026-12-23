#!/usr/bin/env node
/**
 * 筹划面板的**组件预览**（2026-12-22）。
 *
 * 这不是 DSH 真机截图：它把 `client.js` 里真正的 `ShapeDock` 组件（同一个 factory、同一段 CSS、
 * 同一套 host 令牌）用最小 React 运行时渲染成 HTML，再用宿主配色近似做视觉目检。
 * 真机仍要在 DSH 里 reload 插件后点一次；这里先保证间距 / 字号 / 层级 / 对比度不是盲的。
 *
 * 用法：node scripts/preview-shape-dock.mjs <输出目录> <状态: question|ready>
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const CLIENT = path.join(ROOT, 'client.js')

const outDir = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'fc-shape-dock-preview'))
const mode = process.argv[3] === 'ready' ? 'ready' : 'question'
fs.mkdirSync(outDir, { recursive: true })

const sampleQuestion = {
  recordId: 'sh-preview-1',
  title: '施工调度小工具',
  status: 'talking',
  answered: 1,
  lastAnswerKind: 'pick',
  rejected: [{ key: 'C', title: '先给一张角色列表', reason: '不需要', roundId: 'q1' }],
  question: {
    id: 'q2',
    stage: 'ui',
    question: '界面先让你看到什么？',
    options: [
      {
        key: 'A',
        title: '左边工程清单，右边一屏时间线',
        summary: '选工程，右边看阶段、卡点和责任人',
        includes: '一屏时间线',
        excludes: '甘特图',
        cost: '先做只读，不接写回',
        risk: '工程多了左栏会挤',
        recommended: true,
        confidence: 'high',
        sketchText: '┌ 工程 ┬──────── 时间线 ────────┐\n│ 一工 │ ●──●──○ 卡点 · 张工       │\n│ 二工 │ ●──○                     │\n└──────┴──────────────────────────┘',
      },
      {
        key: 'B',
        title: '顶部一条流程，下面各工程卡片',
        summary: '按阶段分列，卡片拖进列里',
        includes: '阶段列',
        excludes: '时间线',
        cost: '更熟',
        risk: '看不到前后关系',
        confidence: 'medium',
      },
      {
        key: 'C',
        title: '只给一张总表：工程 × 阶段',
        summary: '一张表看全，手机上也能用',
        includes: '总表',
        excludes: '时间线',
        cost: '最小',
        risk: '像表格，不够像调度',
        confidence: 'low',
      },
    ],
    recommendation: '推荐 A：这张屏的主角是“进度前后关系”；B 看不到前后，C 更像表格。我的把握：中。',
    allowMore: true,
    allowSkip: true,
  },
}

const sampleReady = {
  recordId: 'sh-preview-1',
  title: '施工调度小工具',
  status: 'ready',
  answered: 3,
  lastAnswerKind: 'done',
  rejected: [],
  question: null,
}

function loadRecordSample() {
  const file = process.env.FC_SHAPE_RECORD_PATH
  if (!file) return null
  let rec
  try { rec = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
  const rounds = Array.isArray(rec.rounds) ? rec.rounds : []
  if (!rounds.length) return null
  const want = process.env.FC_SHAPE_ROUND_ID || ''
  const round = (want && rounds.find((r) => String(r.id) === want))
    || [...rounds].reverse().find((r) => !r.answer)
    || rounds[rounds.length - 1]
  const idx = rounds.indexOf(round)
  const prev = idx > 0 ? rounds[idx - 1] : null
  return {
    recordId: rec.id || 'sh-preview-1',
    title: rec.title || '',
    idea: rec.idea || '',
    status: 'talking',
    answered: idx,
    lastAnswerKind: prev && prev.answer ? String(prev.answer.kind || '') : '',
    rejected: process.env.FC_SHAPE_IGNORE_REJECTED === '1'
      ? []
      : (Array.isArray(rec.rejected) ? rec.rejected : [])
        .filter((x) => String((x && x.roundId) || '') === String(round.id || '')),
    question: {
      id: round.id,
      stage: round.stage,
      question: round.question,
      options: round.options,
      recommendation: round.recommendation,
      allowMore: round.allowMore !== false,
      allowSkip: round.allowSkip !== false,
    },
  }
}

const sample = mode === 'ready' ? sampleReady : (loadRecordSample() || sampleQuestion)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let capturedDef = null
const fakeWindow = {
  __ModuleLoader__: { load(def) { capturedDef = def } },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  open() {},
}

const shapeFetch = async (url, opts) => {
  if (String(url).startsWith('/fangcun/api/shape')) {
    const body = opts && opts.method === 'POST'
      ? { ok: true, state: sample, woke: true }
      : { ok: true, active: true, ...sample }
    return { ok: true, status: 200, json: async () => body }
  }
  return { ok: true, status: 200, json: async () => ({ ok: true }) }
}

const fakeDocument = {
  hidden: false,
  createElement() { return { setAttribute() {}, appendChild() {}, textContent: '' } },
  head: { appendChild() {} },
  documentElement: { appendChild() {} },
  getElementById() { return null },
}

const src = fs.readFileSync(CLIENT, 'utf8')
new Function('window', 'fetch', 'document', src)(fakeWindow, shapeFetch, fakeDocument)
if (!capturedDef) throw new Error('client.js 没有注册模块')

let hooks = []
let hookIndex = 0
let pendingEffects = []
let dirty = false
const fakeReact = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children }
  },
  useState(init) {
    const i = hookIndex++
    if (!(i in hooks)) hooks[i] = typeof init === 'function' ? init() : init
    const set = (v) => {
      hooks[i] = typeof v === 'function' ? v(hooks[i]) : v
      dirty = true
    }
    return [hooks[i], set]
  },
  useEffect(fn, deps) {
    const i = hookIndex++
    const prev = hooks[i]
    const changed = !prev || !Array.isArray(deps)
      || deps.length !== prev.deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]))
    if (changed) {
      hooks[i] = { deps: deps || null }
      pendingEffects.push(fn)
    }
  },
  useRef(init) {
    const i = hookIndex++
    if (!(i in hooks)) hooks[i] = { current: init }
    return hooks[i]
  },
}

const mod = capturedDef.factory((name) => {
  if (name !== 'react') throw new Error('意外的模块：' + name)
  return fakeReact
})

const regs = []
mod.apply({
  get(name) {
    if (name !== 'slots') return undefined
    return {
      inject(_name, fn) { fn() },
      register(options, component) { regs.push({ options, component }); return () => {} },
    }
  },
})
const dock = regs.find((r) => r.options && r.options.name === 'conversation.input.dock')
if (!dock || typeof dock.component !== 'function') throw new Error('没有注册筹划面板')
const ShapeDock = dock.component

const fakeTimers = {
  setInterval() { return 1 },
  clearInterval() {},
}
const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval
globalThis.setInterval = fakeTimers.setInterval
globalThis.clearInterval = fakeTimers.clearInterval

let lastTree = null
function renderOnce() {
  hookIndex = 0
  pendingEffects = []
  dirty = false
  const tree = ShapeDock({ sessionId: 'preview-session' })
  lastTree = tree
  const effects = pendingEffects.slice()
  pendingEffects = []
  for (const fn of effects) {
    try { fn() } catch { /* preview */ }
  }
  return tree
}

for (let i = 0; i < 8; i += 1) {
  renderOnce()
  await sleep(90)
  if (!dirty && i > 0) break
}
function findNode(node, predicate) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findNode(child, predicate)
      if (hit) return hit
    }
    return null
  }
  if (predicate(node)) return node
  for (const child of node.children || []) {
    const hit = findNode(child, predicate)
    if (hit) return hit
  }
  return null
}
if (process.env.FC_SHAPE_OPEN_DETAILS === '1' && lastTree) {
  const more = findNode(lastTree, (node) => node.type === 'button'
    && String((node.props && node.props.className) || '').includes('fcshx-opt-more'))
  if (more && typeof more.props.onClick === 'function') {
    more.props.onClick()
    for (let i = 0; i < 4; i += 1) {
      renderOnce()
      await sleep(60)
      if (!dirty) break
    }
  }
}
globalThis.setInterval = realSetInterval
globalThis.clearInterval = realClearInterval

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function serialize(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return esc(node)
  if (Array.isArray(node)) return node.map(serialize).join('')
  const { type, props, children } = node
  if (typeof type === 'function') return serialize(type({ ...props, children }))
  const attrs = []
  for (const [k, v] of Object.entries(props || {})) {
    if (['key', 'children', 'onClick', 'onChange', 'onKeyDown', 'ref', 'dangerouslySetInnerHTML', 'style'].includes(k)) continue
    if (v === undefined || v === null || v === false) continue
    if (k === 'className') attrs.push(`class="${esc(v)}"`)
    else if (k === 'disabled' && v === true) attrs.push('disabled')
    else if (k.startsWith('data-') || ['aria-hidden', 'aria-label', 'aria-expanded', 'aria-checked', 'aria-controls', 'role', 'title', 'type', 'placeholder', 'rows', 'value', 'id', 'viewBox', 'd', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin'].includes(k)) {
      attrs.push(`${k}="${esc(v)}"`)
    }
  }
  const a = attrs.length ? ' ' + attrs.join(' ') : ''
  if (type === 'style') return `<style>${serialize(children)}</style>`
  if (type === 'textarea') return `<textarea${a}>${props && props.value !== undefined ? esc(props.value) : ''}</textarea>`
  if (type === 'img') return `<img${a}>`
  return `<${type}${a}>${serialize(children)}</${type}>`
}

const dockHtml = serialize(lastTree)
const theme = `
:root{
  color-scheme: light;
  --dsw-alias-bg-base:rgb(255,255,255);
  --dsw-alias-bg-layer-1:rgb(245,246,247);
  --dsw-alias-bg-layer-2:rgb(249,250,251);
  --dsw-alias-label-primary:rgb(15,16,18);
  --dsw-alias-label-secondary:rgb(77,79,84);
  --dsw-alias-label-tertiary:rgb(129,133,140);
  --dsw-alias-label-caption:rgb(154,158,166);
  --dsw-alias-label-dimmed:rgb(179,183,190);
  --dsw-alias-label-primary-foreground:rgb(255,255,255);
  --dsw-alias-border-l1:rgba(0,0,0,.06);
  --dsw-alias-border-l2:rgba(0,0,0,.08);
  --dsw-alias-border-l2-darkmode-thin:rgba(0,0,0,.08);
  --dsw-alias-border-l3:rgba(0,0,0,.12);
  --dsw-alias-border-l4:rgba(0,0,0,.16);
  --dsw-alias-interactive-bg-hover:rgba(0,0,0,.04);
  --dsw-alias-interactive-bg-active:rgba(0,0,0,.06);
  --dsw-alias-bg-module-platform:rgb(249,250,251);
  --dsw-alias-state-error-primary:rgb(200,62,62);
  --dsw-alias-state-business-primary:rgb(61,99,221);
  --dsw-alias-brand-primary:rgb(77,107,254);
  --dsw-alias-button-primary-fill:rgb(77,107,254);
  --dsw-alias-button-primary-hover:rgb(61,91,235);
  --dsw-alias-button-info-fill:rgb(56,99,242);
  --dsw-specific-sidebar-nav-item-active-accent:rgb(235,238,255);
  --dsw-specific-input-major:rgb(255,255,255);
  --dsw-elevation-panel:0 0 0 .5px rgba(0,0,0,.08), 0 3px 8px rgba(0,0,0,.03), 0 0 16px rgba(0,0,0,.02);
  --dsw-elevation-soft:0 0 0 .5px rgba(0,0,0,.08), 0 4px 16px rgba(0,0,0,.03), 0 0 24px rgba(0,0,0,.03);
  --dsw-radius-xs:4px;
  --dsw-radius-sm:8px;
  --dsw-radius-md:12px;
  --dsw-radius-lg:16px;
  --dsw-radius-xl:20px;
  --dsw-radius-panel:28px;
  --dsw-focus-ring-width:2px;
  --dsw-focus-ring-color:rgb(61,99,221);
  --dsh-hairline-width:.5px;
  --dsh-button-outline-color:var(--dsw-alias-border-l3);
  --dsh-chat-content-width:680px;
  --dsh-composer-side-clearance:16px;
  --dsh-font-family-text-default:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Hiragino Sans GB','Microsoft YaHei','Helvetica Neue',Helvetica,Arial,sans-serif;
}
*{box-sizing:border-box}
html,body{margin:0;width:100%;height:100%}
body{background:rgb(255,255,255);color:var(--dsw-alias-label-primary);font:14px/22px var(--dsh-font-family-text-default);overflow:hidden}
.pv-window{width:100%;height:100%;display:flex;flex-direction:column;background:rgb(255,255,255)}
.pv-topbar{display:flex;align-items:center;gap:10px;min-height:48px;padding:0 20px;border-bottom:1px solid var(--dsw-alias-border-l1);flex:none}
.pv-topbar-title{font-size:15px;line-height:22px;font-weight:600;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.pv-mode{display:flex;align-items:center;gap:4px;flex:none;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.pv-topbar-icons{margin-left:auto;display:flex;gap:16px;flex:none;color:var(--dsw-alias-label-tertiary);font-size:14px}
.pv-tabs{display:flex;align-items:center;gap:20px;height:34px;padding:0 20px;border-bottom:1px solid var(--dsw-alias-border-l1);flex:none;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary)}
.pv-tabs .on{position:relative;color:var(--dsw-alias-label-primary);font-weight:500}
.pv-tabs .on::after{content:'';position:absolute;left:0;right:0;bottom:-7px;height:2px;border-radius:1px;background:var(--dsw-alias-label-primary)}
.pv-body{display:flex;flex:1 1 auto;flex-direction:column;min-height:0}
.pv-messages{display:flex;flex:1 1 auto;flex-direction:column;gap:14px;width:100%;max-width:712px;min-height:0;margin:0 auto;padding:18px 16px 8px;overflow:auto}
.pv-msg{font-size:14px;line-height:22px}
.pv-msg .who{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);margin-bottom:2px}
.pv-msg.user{align-self:flex-end;max-width:78%;padding:8px 12px;border-radius:12px;background:var(--dsw-alias-bg-module-platform)}
.pv-msg.assistant{max-width:100%;color:var(--dsw-alias-label-primary)}
.pv-composer-seat{flex:none;padding-bottom:4px;background:linear-gradient(180deg,rgba(255,255,255,0) 0px,rgb(255,255,255) 24px)}
.pv-dock{display:block}
.pv-input-row{padding:0 16px;margin-top:6px}
.pv-input-card{display:flex;flex-direction:column;justify-content:space-between;max-width:712px;min-height:92px;margin:0 auto;padding:14px 18px 12px;border-radius:28px;background:var(--dsw-specific-input-major);box-shadow:var(--dsw-elevation-soft)}
.pv-input-placeholder{color:var(--dsw-alias-label-tertiary);font-size:14px;line-height:22px}
.pv-input-foot{display:flex;align-items:center;gap:8px;margin-top:14px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.pv-input-foot .send{display:grid;place-items:center;width:28px;height:28px;margin-left:auto;border-radius:50%;background:var(--dsw-alias-brand-primary);color:rgb(255,255,255);font-size:14px}
`
const userLine = String(sample.idea || sample.title || '把想法说清楚，再决定下一步。')
const assistantLine = mode === 'ready'
  ? '好，我把说明和一眼全的表写好了。'
  : '我看了一眼这句，先把最挡路的地方定下来。'
const html = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>方寸筹划面板 · 组件预览</title><style>${theme}</style></head>
<body>
<div class="pv-window">
  <div class="pv-topbar">
    <div class="pv-topbar-title">筹划 · ${esc(String(sample.title || '未命名筹划'))}</div>
    <div class="pv-mode">◇ 标准模式</div>
    <div class="pv-topbar-icons">≡ ⋯ ▢</div>
  </div>
  <div class="pv-tabs"><span class="on">对话</span><span>轨迹</span><span>⋯</span></div>
  <div class="pv-body">
    <div class="pv-messages">
      <div class="pv-msg user">${esc(userLine)}</div>
      <div class="pv-msg assistant"><div class="who">DSH · 筹划</div>${esc(assistantLine)}</div>
    </div>
    <div class="pv-composer-seat">
      <div class="pv-dock">${dockHtml}</div>
      <div class="pv-input-row">
        <div class="pv-input-card">
          <div class="pv-input-placeholder">发消息或创建任务，/ 调用指令，@ 文件或对话</div>
          <div class="pv-input-foot"><span>⊕　完全权限</span><span>聊项目</span><span class="send">↑</span></div>
        </div>
      </div>
    </div>
  </div>
</div>
</body>
</html>`

const outHtml = path.join(outDir, mode === 'ready' ? 'shape-dock-ready.html' : 'shape-dock-question.html')
fs.writeFileSync(outHtml, html, 'utf8')
console.log(outHtml)
