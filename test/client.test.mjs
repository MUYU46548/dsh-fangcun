/**
 * client half 的契约：它必须能被 DSH 的模块加载器认出来，并注册到 `settings.section`。
 *
 * 这里不渲染 React（那要整套 DOM），只钉三件容易在打包/清单上翻车的事：
 *  ① package.json 的 `dsh.client` / `./client` / files 三处齐全；
 *  ② 模块格式是 `window.__ModuleLoader__.load({ id: <包名>, factory })`；
 *  ③ apply 真的把「方寸」注册成 settings.section，且不碰 Node API、不 append body。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'))
const src = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf-8')

test('① 清单：dsh.client / ./client / files 三处同步', () => {
  assert.equal(pkg.dsh?.client?.platform, 'web')
  assert.equal(pkg.exports?.['./client'], './client.js')
  assert.ok(pkg.files.includes('client.js'))
  assert.ok(fs.existsSync(path.join(ROOT, 'client.js')))
  assert.equal(pkg.dependencies, undefined, '零依赖')
  assert.equal(pkg.peerDependencies, undefined, '零依赖（连 peer 都不许）')
})

test('② 模块格式：__ModuleLoader__.load + id 等于包名 + 工厂返回 apply/inject', () => {
  assert.match(src, /window\.__ModuleLoader__\.load\(\s*\{/)
  assert.match(src, new RegExp("id:\\s*'" + pkg.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + "'"))
  assert.match(src, /factory\s*\(\s*require\s*\)/)
  // ⚠ 这里钉的是**契约的两个键**，不是那一行的字面量。
  // 2026-11-25：`presetLabel` 为了能被真跑断言而一并导出（它决定"这单能不能干活"这句话），
  // 旧断言 `/return \{ inject: \['slots'\], apply \}/` 是**逐字节**匹配，多一个字段就红 ——
  // 那会让"多导出一个纯函数"看起来像破坏了宿主契约。
  // 真正的契约由 ③（真执行工厂、断言 resolve 出的 inject 与 apply）兜着，这里只管源码形态。
  assert.match(src, /return \{[^}]*\binject: \['slots'\]/, '工厂必须声明 inject: [\'slots\']')
  assert.match(src, /return \{[^}]*\bapply\b/, '工厂必须返回 apply')
  assert.match(src, /return \{[^}]*presetLabel\b/, 'presetLabel 必须可被测试直接调用（不许埋在闭包里）')
  assert.match(src, /return \{[^}]*permissionLabel\b/, 'permissionLabel 同样必须可被测试直接调用')
  assert.doesNotMatch(src, /^\s*import\s/m, '浏览器侧模块不许用 ESM import')
  assert.doesNotMatch(src, /from\s+['"]node:/, '不许碰 Node 内置模块')
  assert.doesNotMatch(src, /document\.body\.appendChild|document\.body\.append\(/, '不许往 body 塞第二个应用')
})

test('③ 真执行工厂：apply 注册 settings.section「方寸」', () => {
  let def = null
  const storage = new Map()
  const fakeWindow = {
    __ModuleLoader__: { load(d) { def = d } },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    open() {},
  }
  const fakeFetch = async () => ({ ok: true, json: async () => ({ ok: true }) })
  // client.js 是给浏览器直接执行的非模块脚本：用 Function 注入 window/fetch
  const run = new Function('window', 'fetch', src)
  run(fakeWindow, fakeFetch)
  assert.ok(def, '必须调用 __ModuleLoader__.load')
  assert.equal(def.id, 'dsh-fangcun')

  const fakeReact = {
    createElement: () => ({}),
    useState: (v) => [v, () => {}],
    useEffect: () => {},
    useRef: (v) => ({ current: v }),
  }
  const mod = def.factory((name) => {
    assert.equal(name, 'react')
    return fakeReact
  })
  assert.equal(typeof mod.apply, 'function')
  assert.deepEqual(mod.inject, ['slots'])

  const registered = []
  const injected = []
  const slots = {
    inject(name, fn) {
      injected.push(name)
      assert.ok(
        name === 'settings.section' || name === 'conversation.input.left'
          || name === 'sidebar.footer.action' || name === 'conversation.input.dock',
        '只往四个已知 slot 注入，拿到：' + name,
      )
      fn()
    },
    register(options, component) {
      registered.push({ options, component })
      return () => {}
    },
  }
  mod.apply({ get: (name) => (name === 'slots' ? slots : undefined) })
  assert.deepEqual(
    injected.slice().sort(),
    ['conversation.input.left', 'conversation.input.dock', 'settings.section', 'sidebar.footer.action'].sort(),
  )
  assert.equal(registered.length, 4, '必须注册设置一节 + composer 工具行按钮 + 侧栏底部入口 + 筹划面板')
  const section = registered.find((r) => r.options.name === 'settings.section')
  const seat = registered.find((r) => r.options.name === 'conversation.input.left')
  const foot = registered.find((r) => r.options.name === 'sidebar.footer.action')
  assert.ok(section && seat)
  assert.equal(section.options.id, 'dsh-fangcun')
  assert.equal(typeof section.options.label, 'function')
  assert.equal(section.options.label(), '方寸')
  assert.equal(typeof section.component, 'function')
  assert.equal(seat.options.id, 'fangcun-project-chat')
  assert.equal(seat.options.label, '聊项目')
  assert.equal(typeof seat.component, 'function')
  assert.ok(foot, '根作用域的侧栏底部入口必须注册（没有会话时 composer 不渲染）')
  assert.equal(foot.options.id, 'fangcun-project-chat-foot')
  assert.equal(foot.options.label, '聊项目')
  assert.equal(typeof foot.component, 'function')
  const dock = registered.find((r) => r.options.name === 'conversation.input.dock')
  assert.ok(dock, '筹划面板必须注册在会话输入框上方（conversation.input.dock）')
  assert.equal(dock.options.id, 'fangcun-shape-dock-v2')
  assert.equal(dock.options.label, '筹划')
  assert.equal(typeof dock.component, 'function')
})

test('④ 没 slots 服务时安静退场（老宿主不炸）', () => {
  let def = null
  const fakeWindow = {
    __ModuleLoader__: { load(d) { def = d } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    open() {},
  }
  new Function('window', 'fetch', src)(fakeWindow, async () => ({}))
  const fakeReact = { createElement: () => ({}), useState: (v) => [v, () => {}], useEffect() {}, useRef: (v) => ({ current: v }) }
  const mod = def.factory(() => fakeReact)
  assert.doesNotThrow(() => mod.apply({ get: () => undefined }))
})

/**
 * ⑤ 「这一单到底能不能干活」必须在界面上说得出来。
 *
 * ## 这条为什么必须存在
 *
 * `presetResolved` / `presetNote` 从 2026-11-24 起就写进 `health.dispatch` 了，
 * 但 `client.js` **一次都没渲染过它** —— 「写了没接线」，正是 D-181 判据③。
 * 后果：界面上「派单成功」和「派单成功但空手」长得一模一样，
 * 而卡 `948feaa9` 正文点名要治的就是这句：「界面永远显示派单成功」。
 *
 * 所以判据不是"字符串出现在源码里"，而是**真调用那个函数**，三种状态各说各的话：
 *   · true  → 说清挂到了哪一档；
 *   · false → **必须明说没有文件/终端工具**（不美化、不省略）；
 *   · 没字段 → 空串（不猜、不编）。
 */
test('⑤ presetLabel 真跑：三种状态各说各的话，空手必须说出来', () => {
  let def = null
  const fakeWindow = {
    __ModuleLoader__: { load(d) { def = d } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    open() {},
  }
  new Function('window', 'fetch', src)(fakeWindow, async () => ({}))
  const mod = def.factory(() => ({
    createElement: () => ({}), useState: (v) => [v, () => {}], useEffect() {}, useRef: (v) => ({ current: v }),
  }))
  assert.equal(typeof mod.presetLabel, 'function', 'presetLabel 必须导出才能被真跑断言')

  // ① 挂上了默认档：要带出档名
  const okText = mod.presetLabel({ presetResolved: true, presetNote: 'agentPreset=standard（defaultId）' })
  assert.match(okText, /standard/, '挂上了哪一档必须看得见')

  // ② 挂上了但 note 空：仍要说"挂上了"，不许空手而归
  assert.notEqual(mod.presetLabel({ presetResolved: true, presetNote: '' }), '')

  // ③ 空手（**这条是本测试的要害**）：必须明说没有文件/终端工具
  const badText = mod.presetLabel({ presetResolved: false, presetNote: '没解析出默认档' })
  assert.match(badText, /没有文件\/终端工具/, '空手必须明说，不许只写"派单成功"')
  assert.match(badText, /没解析出默认档/, '还要带上原因（否则和"没派过单"分不清）')

  // ④ 老插件 / 还没派过单：不猜
  assert.equal(mod.presetLabel({}), '', '没有这个字段就不渲染，别编一个')
  assert.equal(mod.presetLabel(null), '', 'null 也不许炸')

  // ⑤ 源码守卫：那一行真的被渲染成**值**，而不只是拿去做条件判断。
  //
  // ⚠ 2026-11-25 第一版这里是假绿：只写了 `/presetLabel\(health(?: && health)?\.dispatch\)/`，
  // 它匹配到的是三元表达式的**条件那一处**（`presetLabel(health && health.dispatch) ? h(...)`），
  // 于是把 `h('span', …, presetLabel(health.dispatch))` 换成写死的 `'派单成功'` 之后**照样绿** ——
  // 「算了却不显示」这个真缺陷它抓不住。反例自证当场发现了这一点。
  // 现在钉的是**值的那个位置**：`styles.value` 后面接的必须是 presetLabel(...)，不是字面量。
  assert.match(
    src,
    /style:\s*styles\.value\s*\}\s*,\s*presetLabel\(/,
    '工具档那一行必须真的渲染 presetLabel(...) 的结果 —— 只拿去当条件判断 = 算了却不显示',
  )
})

/**
 * 2026-11-25：权限档与工具档**分开说**。
 * 之前把 agentPreset 叫"权限"，用户改了设置、sandbox/审批一点没变 —— 界面上还看不出来。
 * 这组钉：设了且读回一致 → 说档名；设了但没应用 → **明说这一单不会投递**；
 * 没设（跟宿主默认）→ 说"跟宿主默认权限档"；没字段 → 不渲染。
 */
test('⑥ permissionLabel 真跑 + 渲染位置守卫（权限档不是工具档）', () => {
  let def = null
  const fakeWindow = {
    __ModuleLoader__: { load(d) { def = d } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    open() {},
  }
  new Function('window', 'fetch', src)(fakeWindow, async () => ({}))
  const mod = def.factory(() => ({
    createElement: () => ({}), useState: (v) => [v, () => {}], useEffect() {}, useRef: (v) => ({ current: v }),
  }))
  assert.equal(typeof mod.permissionLabel, 'function', 'permissionLabel 必须导出才能被真跑断言')

  const configured = { configured: 'workspace-write', followsHostDefault: false }
  const okText = mod.permissionLabel({
    permissionResolved: true, permissionNote: 'permissionPreset=workspace-write', permission: configured,
  })
  assert.match(okText, /workspace-write/, '设了哪一档必须看得见')

  const badText = mod.permissionLabel({
    permissionResolved: false, permissionNote: '读回却是 danger-full-access', permission: configured,
  })
  assert.match(badText, /danger-full-access/, '要带原因')
  assert.match(badText, /不会投递/, '没应用成功必须明说这一单不跑，不许写"派单成功"')

  const follow = mod.permissionLabel({ permissionResolved: true, permission: { configured: '', followsHostDefault: true } })
  assert.match(follow, /宿主默认/, '留空 = 跟宿主默认，也要说清')

  // 还没派过单（null）不许当成失败 —— 那是假警报，会把用户吓成"设置坏了"
  const pending = mod.permissionLabel({
    permissionResolved: null, permission: { configured: 'workspace-write', followsHostDefault: false },
  })
  assert.match(pending, /还没派过单/)
  assert.doesNotMatch(pending, /不会投递/)

  assert.equal(mod.permissionLabel({}), '', '没有字段不渲染')
  assert.equal(mod.permissionLabel(null), '', 'null 不许炸')

  // 源码守卫：权限档那一行也必须真的渲染结果（和工具档同一条教训）
  assert.match(
    src,
    /style:\s*styles\.value\s*\}\s*,\s*permissionLabel\(/,
    '权限档那一行必须真的渲染 permissionLabel(...) 的结果',
  )
  // 设置页两个字段必须分开（同一个 input 既叫工具档又叫权限档 = 又回到"说成一件"）
  assert.match(src, /setField\('dispatchPreset'/, '工具档输入框必须在')
  assert.match(src, /setField\('dispatchPermission'/, '权限档输入框必须在')
})

test('⑦ 聊项目按钮：真渲染出按钮（不是只有命令），且调用项目会话后端 + uiWorkspace', () => {
  assert.match(src, /\/fangcun\/api\/project-chat/, '按钮要接项目会话后端')
  assert.match(src, /uiWorkspace/, '开会话成功后要能切到新会话')
  assert.match(src, /openSession/, '用宿主 uiWorkspace.openSession 打开会话')
  assert.match(src, /role:\s*'dialog'|role:\s*"dialog"/, '项目选择面板要有 dialog 语义')
  assert.match(src, /aria-haspopup/, '按钮要有可展开语义')
  // 2026-12-23（用户：DSH 界面别显示项目 id，要显示项目名称；只点按钮不敲命令）
  assert.match(src, /String\(p\.name \|\| '未命名项目'\)/, '项目面板显示中文项目名')
  assert.ok(!/title: String\(p\.id/.test(src), '项目提示不能显示项目 id')
  assert.match(src, /'聊项目'/, '面板有聊项目按钮')
  assert.match(src, /'规划'/, '面板有规划按钮（点了开/续规划对话）')
  assert.doesNotMatch(src, /\.innerHTML\s*=|dangerouslySetInnerHTML/, '不往宿主 DOM 塞裸 HTML')

  let def = null
  const fakeWindow = {
    __ModuleLoader__: { load(d) { def = d } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    open() {},
  }
  new Function('window', 'fetch', src)(fakeWindow, async () => ({ ok: true, json: async () => ({ ok: true }) }))
  const treeReact = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat() }
    },
    useState(v) { return [v, () => {}] },
    useEffect() {},
    useRef(v) { return { current: v } },
  }
  const mod = def.factory(() => treeReact)
  const registered = []
  mod.apply({
    get: (name) => (name === 'slots' ? {
      inject(_name, fn) { fn() },
      register(options, component) { registered.push({ options, component }); return () => {} },
    } : undefined),
  })
  const seat = registered.find((r) => r.options.name === 'conversation.input.left')
  assert.ok(seat, 'composer 工具行必须注册聊项目按钮')
  const tree = seat.component()
  const texts = []
  const walk = (node) => {
    if (node == null) return
    if (typeof node === 'string') { texts.push(node); return }
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (typeof node === 'object' && Array.isArray(node.children)) node.children.forEach(walk)
  }
  walk(tree)
  assert.equal(tree.type, 'div')
  assert.match(String(tree.props.className || ''), /fcp-wrap/)
  assert.ok(texts.includes('聊项目'), '按钮首屏要直接显示“聊项目”：' + texts.join('|'))
  // 第一版按钮是真正 button 元素，不是又让人敲命令
  const findButton = (node) => {
    if (!node || typeof node !== 'object') return null
    if (node.type === 'button') return node
    for (const c of Array.isArray(node.children) ? node.children : []) {
      const hit = findButton(c)
      if (hit) return hit
    }
    return null
  }
  const btn = findButton(tree)
  assert.ok(btn, '必须渲染一个真 button')
  assert.equal(btn.props.type, 'button')
  assert.equal(btn.props['aria-haspopup'], 'dialog')

  // 2026-12-17：侧栏底部（sidebar.footer.action → 根作用域）同一面板再挂一次。
  // 真调用两层：footer 席位组件 → 真实 ProjectChatSeat(placement=footer) 的树。
  const foot = registered.find((r) => r.options.name === 'sidebar.footer.action')
  assert.ok(foot, '侧栏底部必须注册聊项目入口')
  const footVNode = foot.component()
  assert.equal(typeof footVNode.type, 'function', '底部席位把 placement=footer 交给真实面板组件')
  const footTree = footVNode.type(footVNode.props || {})
  assert.equal(footTree.type, 'div')
  assert.match(String(footTree.props.className || ''), /fcp-wrap-foot/, '底部实例走 footer 形态')
  const footTexts = []
  const walkFoot = (node) => {
    if (node == null) return
    if (typeof node === 'string') { footTexts.push(node); return }
    if (Array.isArray(node)) { node.forEach(walkFoot); return }
    if (typeof node === 'object' && Array.isArray(node.children)) node.children.forEach(walkFoot)
  }
  walkFoot(footTree)
  assert.ok(footTexts.includes('聊项目'), '底部按钮首屏同样直接显示“聊项目”：' + footTexts.join('|'))
  const footBtn = findButton(footTree)
  assert.ok(footBtn, '底部入口也必须是真 button，不是让人敲命令')
  assert.equal(footBtn.props.type, 'button')
  assert.equal(footBtn.props['aria-haspopup'], 'dialog')
  assert.equal(typeof footBtn.props.onClick, 'function', '底部按钮点击要打开同一个项目面板')

  // 2026-12-17：sidebar.footer.action 的 ownerProps 带 wide（false = 56px 窄轨）。
  // 窄轨时不能把「聊项目 ▾」硬塞进 56px：改成一个 28×28 气泡图标按钮，名字靠 aria-label/title。
  const railVNode = foot.component({ wide: false })
  const railTree = railVNode.type(railVNode.props || {})
  assert.match(String(railTree.props.className || ''), /fcp-wrap-foot/)
  const railBtn = findButton(railTree)
  assert.ok(railBtn, '窄轨时仍要有可点的真 button')
  assert.match(String(railBtn.props.className || ''), /fcp-btn-compact/)
  assert.equal(railBtn.props['aria-label'], '聊项目')
  assert.match(String(railBtn.props.title || ''), /聊项目/)
  assert.equal(typeof railBtn.props.onClick, 'function')
})

test('⑧ 聊项目面板的 Agent Teams 复选框：能力可用才可勾、把选择写进 POST', () => {
  assert.match(src, /开启智能体团队协作/)
  assert.match(src, /agentTeams:\s*Boolean\(team && teamCap && teamCap\.available\)/, 'POST 必须带上用户的勾选')
  assert.match(src, /disabled:\s*!teamAvailable/, '宿主能力不可用时复选框必须禁用')
  assert.match(src, /fc-project-chat:agent-team/, '选择要能记住')

  let def = null
  const storage = new Map([['fc-project-chat:agent-team', '1']])
  const fakeWindow = {
    __ModuleLoader__: { load(d) { def = d } },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    open() {},
  }
  new Function('window', 'fetch', src)(fakeWindow, async () => ({ ok: true, json: async () => ({ ok: true }) }))

  let hook = 0
  const renderWithOpen = (teamCap) => {
    hook = 0
    const treeReact = {
      createElement(type, props, ...children) {
        return { type, props: props || {}, children: children.flat() }
      },
      useState(initial) {
        const i = hook++
        if (i === 0) return [true, () => {}]                       // open=true（面板展开）
        if (i === 8) return [teamCap, () => {}]                    // teamCap
        return [initial, () => {}]
      },
      useEffect() {},
      useRef(v) { return { current: v } },
    }
    const mod = def.factory(() => treeReact)
    const registered = []
    mod.apply({
      get: (name) => (name === 'slots' ? {
        inject(_name, fn) { fn() },
        register(options, component) { registered.push({ options, component }); return () => {} },
      } : undefined),
    })
    const seat = registered.find((r) => r.options.name === 'conversation.input.left')
    return seat.component()
  }
  const walk = (node, out) => {
    if (node == null) return out
    if (Array.isArray(node)) { node.forEach((n) => walk(n, out)); return out }
    if (typeof node !== 'object') return out
    out.push(node)
    if (Array.isArray(node.children)) node.children.forEach((n) => walk(n, out))
    return out
  }
  const findCheckbox = (tree) => walk(tree, []).find(
    (n) => n.type === 'input' && n.props && n.props.type === 'checkbox',
  )
  const allText = (tree) => {
    const out = []
    const collect = (node) => {
      if (node == null) return
      if (typeof node === 'string') { out.push(node); return }
      if (Array.isArray(node)) { node.forEach(collect); return }
      if (Array.isArray(node.children)) node.children.forEach(collect)
    }
    collect(tree)
    return out.join('|')
  }

  // 宿主能力可用：能勾、默认已记住上次选择（localStorage = 1）
  const openTree = renderWithOpen({ available: true, error: '' })
  const box = findCheckbox(openTree)
  assert.ok(box, '展开面板要看得见真正的 checkbox')
  assert.equal(box.props.checked, true, '记住的选择要回显')
  assert.equal(box.props.disabled, false, '宿主支持时开关必须可点')
  assert.match(allText(openTree), /开启智能体团队协作（本会话）/, '开关要有明确的文字标签')
  box.props.onChange({ target: { checked: false } })
  assert.equal(storage.get('fc-project-chat:agent-team'), '0', '取消勾选要落 localStorage')

  // 宿主能力不可用：禁用，不能假装能开，还要把原因说出来
  const disabledTree = renderWithOpen({ available: false, error: '宿主没有 agentTeams 服务（这版 DSH 没带智能体团队协作）' })
  const disabledBox = findCheckbox(disabledTree)
  assert.ok(disabledBox)
  assert.equal(disabledBox.props.disabled, true, '能力不可用时复选框必须禁用')
  assert.match(allText(disabledTree), /宿主没有 agentTeams 服务/, '不能只禁用不说话')

  // 还没确认（teamCap=null）：同样禁用，并说“正在确认”而不是假装可用
  const loadingTree = renderWithOpen(null)
  const loadingBox = findCheckbox(loadingTree)
  assert.equal(loadingBox.props.disabled, true)
  assert.match(allText(loadingTree), /正在确认宿主是否支持智能体团队协作/, '未确认状态要有说明')
})
