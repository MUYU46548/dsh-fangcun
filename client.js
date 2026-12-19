/**
 * dsh-fangcun —— client half（DSH 设置里的「方寸」一节）。
 *
 * 为什么需要它：DSH 0.2 线的内置 Settings 只自动渲染插件 `Config` 里的 volatile 字段，
 * 而 `Config` 要 `@deepseek-ai/schemastery`；本仓零依赖，不能引。第三方插件的实际做法
 * （已装的 `dsh-keep-awake` 就是这样）是自带一个 client 模块，注册 `settings.section`。
 *
 * 这一节做三件事：
 *  ① 把方寸当前状态说人话（装没装 / 连没连 / 数据根从哪来 / 管道 / 在办与待拍板）；
 *  ② 编辑三项宿主设置：数据根、管道、项目范围（走 `/fangcun/api/settings`，
 *     宿主用 `configEditor` 写 profile patch，保存后插件重启一次生效）；
 *  ③ 挂件开关 / 四角摆位（写 localStorage + 调挂件暴露的 `window.__fcTodoWidget`），
 *     点完立刻作用到页面上的挂件，不用刷新。
 *
 * ⚠ 这是浏览器侧代码：不 import、不使用 Node API；React 从模块加载器的 require 取。
 */
window.__ModuleLoader__.load({
  id: 'dsh-fangcun',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    const HEALTH = '/fangcun/health.json'
    const SETTINGS = '/fangcun/api/settings'
    const TASKS = '/fangcun/api/tasks'
    const PROJECT_CHAT = '/fangcun/api/project-chat'
    const REFRESH_MS = 10_000
    const LS = {
      hidden: 'fc-todo-widget:hidden',
      corner: 'fc-todo-widget:corner',
      pos: 'fc-todo-widget:pos',
      team: 'fc-project-chat:agent-team',
    }
    const CORNERS = [
      { id: 'tr', label: '右上' },
      { id: 'br', label: '右下' },
      { id: 'bl', label: '左下' },
      { id: 'tl', label: '左上' },
    ]
    let currentCtx = null

    const styles = {
      panel: {
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        fontSize: 13,
        lineHeight: 1.6,
        color: 'var(--dsw-alias-label-primary)',
      },
      card: {
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 8,
        padding: '10px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
      },
      heading: { margin: 0, fontSize: 12, fontWeight: 600, opacity: 0.7 },
      row: { display: 'flex', alignItems: 'center', gap: 8, minHeight: 28 },
      label: { flex: '0 0 84px', color: 'var(--dsw-alias-label-secondary)' },
      value: { flex: 1, wordBreak: 'break-all' },
      dim: { opacity: 0.65, fontSize: 12 },
      error: { color: 'var(--dsw-state-error-primary)', fontSize: 12, whiteSpace: 'pre-wrap' },
      ok: { color: 'var(--dsw-state-success-primary)', fontSize: 12 },
      input: {
        flex: 1,
        minWidth: 0,
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 6,
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        padding: '4px 8px',
        font: 'inherit',
      },
      button: {
        minHeight: 30,
        padding: '0 12px',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 15,
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        cursor: 'pointer',
        font: 'inherit',
      },
      buttonOn: {
        borderColor: 'var(--dsw-alias-label-primary)',
        background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent)',
      },
      badge: {
        display: 'inline-block',
        padding: '1px 9px',
        borderRadius: 999,
        fontSize: 12,
        border: '1px solid var(--dsw-alias-border-l2)',
        whiteSpace: 'nowrap',
      },
      badgeOn: { color: 'var(--dsw-state-success-primary)' },
      badgeOff: { color: 'var(--dsw-state-warn-label)' },
      badgeErr: { color: 'var(--dsw-state-error-primary)' },
      actions: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 2 },
    }

    function readLS(key) {
      try { return window.localStorage.getItem(key) } catch { return null }
    }
    function writeLS(key, value) {
      try { window.localStorage.setItem(key, value) } catch { /* 隐私模式：记不住就记不住 */ }
    }
    function removeLS(key) {
      try { window.localStorage.removeItem(key) } catch { /* ignore */ }
    }

    function readWidgetState() {
      const api = typeof window !== 'undefined' ? window.__fcTodoWidget : null
      let snapshot = null
      try { snapshot = api && typeof api.snapshot === 'function' ? api.snapshot() : null } catch { snapshot = null }
      return {
        hidden: snapshot ? Boolean(snapshot.hidden) : readLS(LS.hidden) === '1',
        corner: (snapshot && snapshot.corner) || readLS(LS.corner) || 'tr',
        pos: (snapshot && snapshot.pos) || null,
        locked: snapshot ? Boolean(snapshot.locked) : readLS(LS.corner) !== null,
        available: Boolean(api),
      }
    }

    async function getJson(url) {
      const response = await fetch(url, { cache: 'no-store' })
      const body = await response.json().catch(() => null)
      if (!response.ok || !body || body.ok !== true) {
        throw new Error((body && body.error) || ('HTTP ' + response.status))
      }
      return body
    }

    async function putSettings(patch) {
      const response = await fetch(SETTINGS, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      })
      const body = await response.json().catch(() => null)
      if (!response.ok || !body || body.ok !== true) {
        throw new Error((body && body.error) || ('HTTP ' + response.status))
      }
      return body
    }

    function sourceLabel(source) {
      if (source === 'config') return '设置页'
      if (source === 'env') return '环境变量'
      if (source && source.startsWith('appdata:')) return '方寸自动探测'
      return '没找到'
    }

    function dispatchReasonLabel(reason) {
      if (reason === 'disabled') return '派单总闸未启用（默认关）'
      if (reason === 'cooldown') return '冷却中'
      if (reason === 'daily-cap') return '今日已达上限'
      if (reason === 'unsigned') return '文件没有 GUI 签名（agent 手写，已拒）'
      if (reason === 'bad-signature') return '签名不对（文件被改过，已拒）'
      if (reason === 'no-secret') return '插件找不到方寸签名密钥'
      if (reason === 'bad-format') return '派单格式不对'
      if (reason === 'concurrency') return '在途会话已满'
      if (reason === 'open-failed') return '会话没建起来'
      return String(reason || '')
    }

    /**
     * 「上一单实际挂到哪个工具档」的人话（2026-11-25）。
     *
     * 为什么必须显示：`presetResolved` 从 2026-11-24 起就写进 health 了，
     * 但界面一次都没渲染过它 —— 于是"派单成功"在界面上看起来永远一模一样，
     * 而那一单可能只有插件工具、连 read/write/pwsh 都没有。
     * 卡 `948feaa9` 正文点名要治的就是这个：「界面永远显示派单成功」。
     *
     * 三种状态分开说，**不合并、不美化**：
     *   · true  → 说清挂到了哪一档（note 里有 agentPreset=xxx 与来源）
     *   · false → **明说这单没有文件/终端工具**，别让用户以为能干活
     *   · 没这个字段（老插件 / 还没派过单）→ 返回空串，不猜
     */
    function presetLabel(dispatch) {
      if (!dispatch) return ''
      const note = String(dispatch.presetNote || '')
      if (dispatch.presetResolved === true) return note || '已挂上默认工具档'
      if (dispatch.presetResolved === false) {
        return (note ? note + ' —— ' : '') + '⚠ 这一单没有文件/终端工具，只会拿到插件工具'
      }
      return ''
    }

    /**
     * 2026-11-25：**这一单的权限档**（sandbox + 审批）——与工具档分开说。
     * 三种状态：true = 用户显式设的那一档已生效；false = 设了但没应用（这单不会投递）；
     * 没字段/没配 = 跟宿主默认（返回空串，不编一行）。
     */
    function permissionLabel(dispatch) {
      if (!dispatch) return ''
      const note = String(dispatch.permissionNote || '')
      const configured = String(dispatch.permission && dispatch.permission.configured || '').trim()
      // 留空 = 跟宿主默认：这一单没有"应用了哪一档"可报，别拿默认档名冒充用户设置。
      if (dispatch.permission && dispatch.permission.followsHostDefault === true && !configured) {
        return '跟宿主默认权限档'
      }
      if (dispatch.permissionResolved === true) {
        return note || '已应用设置页指定的权限档'
      }
      if (dispatch.permissionResolved === false) {
        if (!configured) return ''
        return (note ? note + ' —— ' : '') + '⚠ 权限档没应用，这一单不会投递'
      }
      // null / 没这个字段 = 还没派过单：**不许**当成失败（那是假警报），也不编"已生效"。
      if (configured) return '已设权限档 ' + configured + '（还没派过单）'
      return ''
    }

    function Section() {
      const [health, setHealth] = useState(null)
      const [settings, setSettings] = useState(null)
      const [tasks, setTasks] = useState(null)
      const [draft, setDraft] = useState({
        dataDir: '', pipePath: '', project: '',
        dispatchPreset: '', dispatchPermission: '',
        dispatchEnabled: false, dispatchCooldownSec: '', dispatchDailyCap: '', dispatchConcurrency: '',
      })
      const [widget, setWidget] = useState(readWidgetState)
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState('')
      const [error, setError] = useState('')
      const dirty = useRef(false)

      const applySettingsBody = (body) => {
        setSettings(body)
        if (body && body.values && !dirty.current) {
          const d = body.dispatch && body.dispatch.settings ? body.dispatch.settings : null
          setDraft({
            dataDir: body.values.dataDir || '',
            pipePath: body.values.pipePath || '',
            project: body.values.project || '',
            // 2026-11-24（暮雨第 3 条）：派单会话的工具档（Agent 预设）
            dispatchPreset: (body.dispatchPreset && body.dispatchPreset.configured) || '',
            // 2026-11-25：派单会话的权限档（sandbox + 审批）—— 与工具档**分开两个字段**
            dispatchPermission: (body.dispatchPermission && body.dispatchPermission.configured) || '',
            // 派单四项的真身在 body.dispatch（与方寸设置页同一个文件）
            dispatchEnabled: d ? d.enabled === true : false,
            dispatchCooldownSec: d ? String(d.cooldownSec === undefined ? '' : d.cooldownSec) : '',
            dispatchDailyCap: d ? String(d.dailyCap === undefined ? '' : d.dailyCap) : '',
            dispatchConcurrency: d ? String(d.concurrency === undefined ? '' : d.concurrency) : '',
          })
        }
        if (body && body.boardUrl) {
          setHealth((prev) => ({ ...(prev || {}), boardUrl: body.boardUrl }))
        }
      }

      const refresh = async () => {
        const next = {}
        try { next.health = await getJson(HEALTH) } catch (e) { next.healthError = String(e.message || e) }
        try { next.settings = await getJson(SETTINGS) } catch (e) { next.settingsError = String(e.message || e) }
        try { next.tasks = await getJson(TASKS) } catch (e) { next.tasksError = String(e.message || e) }
        if (next.health) setHealth((prev) => ({ ...next.health, boardUrl: (prev && prev.boardUrl) || next.health.boardUrl || '' }))
        if (next.settings) applySettingsBody(next.settings)
        if (next.tasks) setTasks(next.tasks)
        const firstError = next.healthError || next.settingsError || ''
        if (firstError) setError(firstError)
        else setError('')
      }

      useEffect(() => {
        let alive = true
        const tick = async () => {
          await refresh()
          if (!alive) return
        }
        void tick()
        const timer = setInterval(() => { void tick() }, REFRESH_MS)
        return () => { alive = false; clearInterval(timer) }
      }, [])

      const setField = (key, value) => {
        dirty.current = true
        setDraft((prev) => ({ ...prev, [key]: value }))
        setNotice('')
      }

      const save = async (patch) => {
        setBusy(true)
        setNotice('')
        setError('')
        try {
          const body = await putSettings(patch)
          dirty.current = false
          const d = body.dispatch && body.dispatch.settings ? body.dispatch.settings : null
          setDraft({
            dataDir: body.values.dataDir || '',
            pipePath: body.values.pipePath || '',
            project: body.values.project || '',
            dispatchPreset: (body.dispatchPreset && body.dispatchPreset.configured) || '',
            dispatchPermission: (body.dispatchPermission && body.dispatchPermission.configured) || '',
            dispatchEnabled: d ? d.enabled === true : false,
            dispatchCooldownSec: d ? String(d.cooldownSec === undefined ? '' : d.cooldownSec) : '',
            dispatchDailyCap: d ? String(d.dailyCap === undefined ? '' : d.dailyCap) : '',
            dispatchConcurrency: d ? String(d.concurrency === undefined ? '' : d.concurrency) : '',
          })
          setNotice(body.message || '已保存')
          applySettingsBody({ ...body, boardUrl: settings && settings.boardUrl })
          setTimeout(() => { void refresh() }, 1200)
        } catch (e) {
          setError(String(e.message || e))
        } finally {
          setBusy(false)
        }
      }

      const setWidgetHidden = (hidden) => {
        writeLS(LS.hidden, hidden ? '1' : '0')
        const api = window.__fcTodoWidget
        if (api && typeof api.setHidden === 'function') {
          try { api.setHidden(hidden) } catch { /* 挂件不在也把设置记住 */ }
        } else if (api && typeof api.applySettings === 'function') {
          try { api.applySettings() } catch { /* ignore */ }
        }
        setWidget((prev) => ({ ...prev, hidden }))
      }

      const setWidgetCorner = (corner) => {
        writeLS(LS.corner, corner)
        removeLS(LS.pos)
        const api = window.__fcTodoWidget
        if (api && typeof api.setCorner === 'function') {
          try { api.setCorner(corner) } catch { /* ignore */ }
        } else if (api && typeof api.applySettings === 'function') {
          try { api.applySettings() } catch { /* ignore */ }
        }
        setWidget((prev) => ({ ...prev, corner, pos: null }))
      }

      const link = health && health.link ? health.link : null
      const installed = Boolean(link && link.installed)
      const ready = Boolean(link && link.ready)
      const badgeText = !health
        ? '读取中'
        : installed === false
          ? '方寸未安装'
          : ready ? '已连接' : '未连接'
      const badgeStyle = !health
        ? styles.badge
        : installed === false
          ? { ...styles.badge, ...styles.badgeErr }
          : ready ? { ...styles.badge, ...styles.badgeOn } : { ...styles.badge, ...styles.badgeOff }
      const dataDir = settings && settings.effective ? settings.effective.dataDir : ''
      const dataDirSource = settings && settings.effective ? settings.effective.dataDirSource : ''
      const pipePath = settings && settings.effective ? settings.effective.pipePath : ''
      const project = settings && settings.effective ? settings.effective.project : ''
      const counts = tasks && tasks.counts ? tasks.counts : { doing: 0, waiting: 0 }
      const boardUrl = (settings && settings.boardUrl) || (health && health.boardUrl) || ''
      const writable = Boolean(settings && settings.writable)

      return h(
        'div',
        { style: styles.panel },
        h(
          'div',
          { style: styles.card },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('strong', null, '方寸'),
            h('span', { style: badgeStyle }, badgeText),
            h('span', { style: { ...styles.dim, marginLeft: 'auto' } },
              health && health.plugin ? 'v' + health.plugin.version : ''),
          ),
          h(
            'div',
            { style: styles.row },
            h('span', { style: styles.label }, '数据根'),
            h('span', { style: styles.value },
              dataDir || '（自动探测）',
              dataDirSource ? h('span', { style: styles.dim }, '  · ' + sourceLabel(dataDirSource)) : null),
          ),
          h(
            'div',
            { style: styles.row },
            h('span', { style: styles.label }, '管道'),
            h('span', { style: styles.value }, pipePath || '（默认）'),
          ),
          h(
            'div',
            { style: styles.row },
            h('span', { style: styles.label }, '项目范围'),
            h('span', { style: styles.value }, project || '全部项目'),
          ),
          h(
            'div',
            { style: styles.row },
            h('span', { style: styles.label }, '未完成'),
            h('span', { style: styles.value },
              tasks ? `${tasks.total} 张 · 在办 ${counts.doing} · 待拍板 ${counts.waiting}` : '读取中'),
          ),
          h(
            'div',
            { style: styles.row },
            h('span', { style: styles.label }, '模型工具'),
            h('span', { style: styles.value },
              health && health.tools && health.tools.registered
                ? (health.tools.names || []).length + ' 个已注册'
                : '未注册'),
          ),
          // 2026-11-20：派单自证 —— 为什么没开会话（冷却/日上限/没签名）要看得见
          h(
            'div',
            { style: styles.row },
            h('span', { style: styles.label }, '派单'),
            h('span', { style: styles.value },
              health && health.dispatch
                ? (health.dispatch.settings && health.dispatch.settings.enabled === false ? '未启用 · ' : '')
                  + '今日 ' + (health.dispatch.todayCount || 0) + '/'
                  + (Number(health.dispatch.dailyCap) > 0 ? health.dispatch.dailyCap : '不限')
                  + (health.dispatch.lastReject ? ' · 最近拒绝：' + dispatchReasonLabel(health.dispatch.lastReject) : '')
                : '未知'),
          ),
          // 2026-11-25：**这一单实际挂到哪个工具档** —— 没有这一行，
          // 界面上「派单成功」和「派单成功但空手」长得一模一样。空串 = 不渲染整行（宁缺勿滥）。
          presetLabel(health && health.dispatch)
            ? h(
              'div',
              { style: styles.row },
              h('span', { style: styles.label }, '工具档'),
              h('span', { style: styles.value }, presetLabel(health.dispatch)),
            )
            : null,
          // 2026-11-25：权限档单独一行 —— 工具档对了不代表权限对了（之前把两者说成一件）。
          permissionLabel(health && health.dispatch)
            ? h(
              'div',
              { style: styles.row },
              h('span', { style: styles.label }, '权限档'),
              h('span', { style: styles.value }, permissionLabel(health.dispatch)),
            )
            : null,
          link && link.hint ? h('div', { style: styles.dim }, link.hint) : null,
          boardUrl
            ? h(
              'div',
              { style: styles.actions },
              h('button', {
                style: styles.button,
                onClick: () => { try { window.open(boardUrl, '_blank', 'noopener') } catch { /* ignore */ } },
              }, '打开看板'),
            )
            : null,
        ),

        h('div', { style: styles.heading }, '连接设置'),
        h(
          'div',
          { style: styles.card },
          h(
            'div',
            { style: styles.row },
            h('span', { style: styles.label }, '数据根'),
            h('input', {
              style: styles.input,
              value: draft.dataDir,
              placeholder: '留空 = 自动探测（推荐）',
              onChange: (e) => setField('dataDir', e.target.value),
            }),
          ),
          h(
            'div',
            { style: styles.row },
            h('span', { style: styles.label }, '管道'),
            h('input', {
              style: styles.input,
              value: draft.pipePath,
              placeholder: '留空 = \\\\.\\pipe\\tegula-mcp',
              onChange: (e) => setField('pipePath', e.target.value),
            }),
          ),
          h(
            'div',
            { style: styles.row },
            h('span', { style: styles.label }, '项目范围'),
            h('input', {
              style: styles.input,
              value: draft.project,
              placeholder: '留空 = 全部项目',
              onChange: (e) => setField('project', e.target.value),
            }),
          ),
          // 2026-11-24（暮雨第 3 条）：「能不能增加一个设置选项，可以让用户更改
          // 派单任务的默认权限（当前默认为工作区内修改）？」
          //
          // ⚠ 2026-11-25 订正：Agent 预设档（agentPreset）决定的是**工具面**，
          // 它不改 sandbox / 审批 —— 把它叫"权限"是一句假话。两件事分两格填。
          h(
            'div',
            { style: styles.row },
            h('span', { style: styles.label }, '派单工具档'),
            h('input', {
              style: styles.input,
              value: draft.dispatchPreset,
              placeholder: '留空 = 跟 DSH 当前默认档（推荐）',
              onChange: (e) => setField('dispatchPreset', e.target.value),
            }),
          ),
          h('div', { style: styles.dim },
            'Agent 预设档 —— 决定派单会话挂哪些工具（文件 / 终端）。'
            + '留空 = 跟 DSH 当前默认档一致；⚠ 它**不改** sandbox 与审批，权限看下一格。'),
          // 2026-11-25：真正的权限档（sandbox + 审批），DSH `permissionPresets` 的名字。
          h(
            'div',
            { style: styles.row },
            h('span', { style: styles.label }, '派单权限档'),
            h('input', {
              style: styles.input,
              value: draft.dispatchPermission,
              placeholder: '留空 = 跟宿主默认权限（推荐）',
              onChange: (e) => setField('dispatchPermission', e.target.value),
            }),
          ),
          h('div', { style: styles.dim },
            '权限档 = sandbox 模式 + 审批策略。出厂两档：workspace-write（只改工作区，审批 ask —— 没人点会停下）/ '
            + 'danger-full-access（满权，不弹审批）。留空 = 跟宿主默认；填了必须被宿主接受并读回一致，否则这一单**不派**。'),
          (() => {
            const dp = settings && settings.dispatchPermission
            if (!dp) return null
            if (dp.availableKnown === false) {
              return h('div', { style: styles.dim },
                '宿主没有 permissionPresets 服务：这一格填了也不会生效（留空即可）。')
            }
            const names = Array.isArray(dp.available) ? dp.available : []
            if (!names.length) return null
            return h('div', { style: styles.dim },
              '宿主可选：' + names.join(' / ')
              + (dp.hostDefault ? '（当前默认：' + dp.hostDefault + '）' : ''))
          })(),
          h('div', { style: styles.dim }, writable
            ? '保存后写进 DSH profile，插件会重启一次让新配置生效。'
            : (settings && settings.error) || '设置不可写（宿主没有 configEditor 服务）。'),
          h(
            'div',
            { style: styles.actions },
            h('button', {
              style: styles.button,
              disabled: busy || !writable,
              onClick: () => { void save({
                dataDir: draft.dataDir, pipePath: draft.pipePath, project: draft.project,
                dispatchPreset: draft.dispatchPreset, dispatchPermission: draft.dispatchPermission,
                dispatchEnabled: draft.dispatchEnabled, dispatchCooldownSec: draft.dispatchCooldownSec,
                dispatchDailyCap: draft.dispatchDailyCap, dispatchConcurrency: draft.dispatchConcurrency,
              }) },
            }, busy ? '保存中…' : '保存'),
            h('button', {
              style: styles.button,
              disabled: busy || !writable,
              onClick: () => { void save({
                dataDir: '', pipePath: '', project: '',
                // 两个派单档也恢复"跟宿主默认"（空串 = 删掉覆盖）
                dispatchPreset: '', dispatchPermission: '',
                // 派单四项「恢复默认」= 出厂值（关 / 30 秒 / 3 / 1）
                dispatchEnabled: false, dispatchCooldownSec: '30',
                dispatchDailyCap: '3', dispatchConcurrency: '1',
              }) },
            }, '恢复默认'),
            h('button', {
              style: styles.button,
              disabled: busy,
              onClick: () => { void refresh() },
            }, '刷新'),
          ),
          notice ? h('div', { style: styles.ok }, notice) : null,
          error ? h('div', { style: styles.error }, error) : null,
        ),

        h('div', { style: styles.heading }, '派单'),
        h(
          'div',
          { style: styles.card },
          h(
            'div',
            { style: styles.row },
            h('span', { style: styles.label }, '启用派单'),
            h('input', {
              type: 'checkbox',
              checked: draft.dispatchEnabled,
              onChange: (e) => setField('dispatchEnabled', !!e.target.checked),
            }),
          ),
          h(
            'div',
            { style: styles.row },
            h('span', { style: styles.label }, '冷却（秒）'),
            h('input', {
              style: styles.input,
              value: draft.dispatchCooldownSec,
              placeholder: '默认 30（0 = 不冷却）',
              onChange: (e) => setField('dispatchCooldownSec', e.target.value),
            }),
          ),
          h(
            'div',
            { style: styles.row },
            h('span', { style: styles.label }, '每天最多'),
            h('input', {
              style: styles.input,
              value: draft.dispatchDailyCap,
              placeholder: '默认 3（0 = 不限）',
              onChange: (e) => setField('dispatchDailyCap', e.target.value),
            }),
          ),
          h(
            'div',
            { style: styles.row },
            h('span', { style: styles.label }, '同时最多'),
            h('input', {
              style: styles.input,
              value: draft.dispatchConcurrency,
              placeholder: '默认 1（1–100）',
              onChange: (e) => setField('dispatchConcurrency', e.target.value),
            }),
          ),
          h('div', { style: styles.dim },
            '默认关闭：没打开之前，插件拒绝消费任何派单（手写文件也一样）。'
            + '这四项与方寸「设置 → 通用 → DSH 派单」是同一个文件，改完立即生效，不需要重启插件。'),
        ),

        h('div', { style: styles.heading }, '挂件'),
        h(
          'div',
          { style: styles.card },
          h(
            'div',
            { style: styles.row },
            h('span', { style: styles.label }, '显示挂件'),
            h('input', {
              type: 'checkbox',
              checked: !widget.hidden,
              onChange: (e) => setWidgetHidden(!e.target.checked),
            }),
          ),
          h(
            'div',
            { style: styles.row },
            h('span', { style: styles.label }, '位置'),
            h(
              'div',
              { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
              ...CORNERS.map((c) => h('button', {
                key: c.id,
                style: !widget.pos && widget.corner === c.id ? { ...styles.button, ...styles.buttonOn } : styles.button,
                onClick: () => setWidgetCorner(c.id),
              }, c.label)),
            ),
          ),
          widget.pos
            ? h('div', { style: styles.dim }, `当前是自由摆放（${widget.pos.x}, ${widget.pos.y}）—— 点任一四角即可回到角上。`)
            : null,
          h('div', { style: styles.dim }, widget.available
            ? '挂件在页面上，改动立刻生效。取消勾选后会彻底收起（页面上不留按钮）；要恢复就回这里重新勾上。'
            : '挂件还没挂上（或这一页不是 DSH 页面）；改动已记下，挂件下次出现时生效。'),
        ),
      )
    }

    function report(event) {
      // 页面侧自证：和挂件共用同一个只读信标入口。客户端半到底有没有在这个页面里跑起来，
      // health.widget.page.events 里会出现 client-apply / client-section 两行 —— 不靠人眼猜。
      try {
        const url = '/fangcun/api/widget-report?e=' + encodeURIComponent(event) + '&t=' + Date.now()
        void fetch(url, { cache: 'no-store' }).catch(() => {})
      } catch { /* 自证坏了不能连累设置页 */ }
    }

    const PROJECT_SEAT_CSS = [
      '.fcp-wrap{position:relative;display:inline-flex;align-items:center}',
      '.fcp-btn{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 12px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:13px;line-height:20px;font-weight:500;white-space:nowrap;cursor:pointer;outline:none}',
      '.fcp-btn:hover:not(:disabled),.fcp-btn[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover)}',
      '.fcp-btn:focus-visible{box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary))}',
      '.fcp-caret{font-size:12px;line-height:1;opacity:.7}',
      '.fcp-panel{position:absolute;left:0;bottom:calc(100% + 8px);z-index:1000;box-sizing:border-box;width:360px;max-width:min(360px,calc(100vw - 24px));max-height:min(420px,70vh);overflow-y:auto;padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary);box-shadow:0 8px 24px rgba(0,0,0,.18);font-size:13px;line-height:1.5}',
      '.fcp-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 0 4px}',
      '.fcp-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}',
      '.fcp-close{width:28px;height:28px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:18px;line-height:1;cursor:pointer}',
      '.fcp-close:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.fcp-close:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary))}',
      '.fcp-hint{padding:0 0 8px;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      '.fcp-note{padding:4px 0;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      '.fcp-error{padding:4px 0;font-size:13px;line-height:1.5;color:var(--dsw-alias-state-error-primary);white-space:pre-wrap}',
      '.fcp-row{display:flex;align-items:center;gap:8px;padding:8px 0;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.fcp-meta{min-width:0;flex:1}',
      '.fcp-name{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.fcp-repo{font-size:12px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.fcp-actions{display:flex;align-items:center;gap:8px;flex:none}',
      '.fcp-action{min-width:64px;min-height:28px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:14px;background:transparent;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:1.2;cursor:pointer;white-space:nowrap}',
      '.fcp-action:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.fcp-action:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary))}',
      '.fcp-action:disabled{opacity:.55;cursor:default}',
      '.fcp-action-primary{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}',
      '.fcp-wrap-foot{display:flex}',
      '.fcp-btn-foot{padding:0 8px}',
      '.fcp-btn-compact{width:28px;padding:0;justify-content:center}',
      '.fcp-team{display:flex;align-items:flex-start;gap:8px;min-height:28px;padding:4px 0 8px;cursor:pointer}',
      '.fcp-team input{flex:none;width:16px;height:16px;margin:4px 0 0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}',
      '.fcp-team input:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));border-radius:4px}',
      '.fcp-team-text{flex:1;min-width:0;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary)}',
      '.fcp-team-sub{display:block;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      '.fcp-team-off{cursor:not-allowed;opacity:.7}',
      '.fcp-team-off input{cursor:not-allowed}',
    ].join('\n')

    /**
     * Composer 工具行里的「聊项目」按钮（2026-12-16 晚 · 用户：「做个按钮很难吗？」）。
     * 不再要求用户记 /fangcun-chat：点按钮 → 列登记项目 → 点「聊项目 / 规划」直接开或续会话，
     * 成功后用宿主 uiWorkspace.openSession 切过去；仍由 DSH 的模型/循环聊天与规划。
     */
    function ProjectChatSeat(props) {
      // 2026-12-17：同一个面板两处挂载 —— 会话里的 composer 工具行（默认），
      // 以及侧栏底部 sidebar.footer.action（根作用域，没有会话/停在首页时也能进）。
      const footer = Boolean(props && props.placement === 'footer')
      const compact = footer && Boolean(props && props.compact)
      const [open, setOpen] = useState(false)
      const [loading, setLoading] = useState(false)
      const [projects, setProjects] = useState([])
      const [error, setError] = useState('')
      const [busyKey, setBusyKey] = useState('')
      const [notice, setNotice] = useState('')
      const wrapRef = useRef(null)
      const btnRef = useRef(null)
      const [anchor, setAnchor] = useState(null)
      const [team, setTeam] = useState(readLS(LS.team) === '1')
      const [teamCap, setTeamCap] = useState(null)

      const load = async () => {
        setLoading(true)
        setError('')
        setTeamCap(null)
        try {
          const r = await getJson(PROJECT_CHAT)
          if (!r || r.ok !== true) throw new Error((r && r.error) || '读不到项目列表')
          setProjects(Array.isArray(r.projects) ? r.projects : [])
          setTeamCap(r && r.agentTeams && typeof r.agentTeams === 'object'
            ? r.agentTeams
            : { available: false, error: '后端没有返回智能体团队协作能力（插件版本旧？）' })
        } catch (e) {
          setError('读不到项目列表：' + String((e && e.message) ? e.message : e))
          setProjects([])
          setTeamCap(null)
        } finally {
          setLoading(false)
        }
      }

      const toggle = (e) => {
        const next = !open
        setOpen(next)
        setNotice('')
        setError('')
        if (next) {
          if (footer) {
            // 侧栏底部可能裁切绝对定位的浮层：改成 fixed，按按钮当前位置开在它上方。
            const el = (e && e.currentTarget) || btnRef.current
            try {
              const r = el && typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
              if (r) {
                const left = Math.max(8, Math.round(r.left))
                const vw = Number(window.innerWidth) > 0 ? Number(window.innerWidth) : 1024
                const vh = Number(window.innerHeight) > 0 ? Number(window.innerHeight) : 768
                setAnchor({
                  left,
                  bottom: Math.max(8, Math.round(vh - r.top + 8)),
                  width: Math.max(240, Math.min(360, Math.round(vw - left - 12))),
                })
              }
            } catch { /* 量不到就退回类样式里的定位 */ }
          }
          void load()
        }
      }

      useEffect(() => {
        if (!open) return undefined
        const onDoc = (e) => {
          const el = wrapRef.current
          if (el && e && e.target && el.contains(e.target)) return
          setOpen(false)
        }
        const onKey = (e) => { if (e && e.key === 'Escape') setOpen(false) }
        document.addEventListener('pointerdown', onDoc)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('pointerdown', onDoc)
          document.removeEventListener('keydown', onKey)
        }
      }, [open])

      const start = async (project, mode, resume) => {
        if (busyKey) return
        const key = project + ':' + mode
        setBusyKey(key)
        setError('')
        setNotice('')
        try {
          const response = await fetch(PROJECT_CHAT, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              project,
              mode,
              resume: !!resume,
              agentTeams: Boolean(team && teamCap && teamCap.available),
            }),
          })
          const body = await response.json().catch(() => null)
          if (!response.ok || !body || body.ok !== true) {
            throw new Error((body && body.error) || ('HTTP ' + response.status))
          }
          let switched = false
          try {
            const ws = currentCtx && typeof currentCtx.get === 'function' ? currentCtx.get('uiWorkspace') : undefined
            if (ws && typeof ws.openSession === 'function' && body.sessionId) {
              ws.openSession(String(body.sessionId))
              switched = true
            }
          } catch { switched = false }
          if (switched) setOpen(false)
          else setNotice('会话已准备好：' + String(body.title || body.sessionId || '') + '（去左侧会话列表打开它）')
        } catch (e) {
          setError('打开会话失败：' + String((e && e.message) ? e.message : e))
        } finally {
          setBusyKey('')
        }
      }

      const panelStyle = footer && anchor
        ? { position: 'fixed', left: anchor.left + 'px', bottom: anchor.bottom + 'px', width: anchor.width + 'px' }
        : undefined
      const teamAvailable = Boolean(teamCap && teamCap.available)
      // 侧栏收成 56px 窄轨（wide=false）时只放一个 16px 气泡图标，靠 title / aria-label 说清是什么。
      const chatIcon = h('svg', {
        width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true',
      }, h('path', {
        d: 'M3 3.5h10a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H7l-2.5 2.2V10.5H3a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1z',
        stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round', strokeLinecap: 'round',
      }))
      return h('div', { className: 'fcp-wrap' + (footer ? ' fcp-wrap-foot' : ''), ref: wrapRef },
        h('style', null, PROJECT_SEAT_CSS),
        h('button', {
          type: 'button',
          className: 'fcp-btn' + (footer ? ' fcp-btn-foot' : '') + (compact ? ' fcp-btn-compact' : ''),
          ref: btnRef,
          'aria-haspopup': 'dialog',
          'aria-expanded': open ? 'true' : 'false',
          'aria-label': compact ? '聊项目' : undefined,
          title: footer ? '方寸项目：打开聊项目 / 规划会话' : '方寸项目：聊项目 / 开始规划',
          onClick: toggle,
        }, ...(compact ? [chatIcon] : ['聊项目', h('span', { className: 'fcp-caret', 'aria-hidden': 'true' }, '▾')])),
        open ? h('div', { className: 'fcp-panel', role: 'dialog', 'aria-label': '方寸项目', style: panelStyle },
          h('div', { className: 'fcp-head' },
            h('span', { className: 'fcp-title' }, '方寸项目 · 选一个'),
            h('button', { type: 'button', className: 'fcp-close', 'aria-label': '关闭', onClick: () => setOpen(false) }, '×'),
          ),
          h('div', { className: 'fcp-hint' }, '聊项目只聊不写卡；规划用方寸本轮走到位的问答任务书，未走通先说明差哪步。'),
          h('label', {
            className: 'fcp-team' + (teamAvailable ? '' : ' fcp-team-off'),
            title: teamAvailable
              ? 'DSH 智能体团队协作：给本会话的子代理树加共享任务板与团队提示词'
              : ((teamCap && teamCap.error) || '正在确认宿主是否支持智能体团队协作…'),
          },
            h('input', {
              type: 'checkbox',
              checked: teamAvailable && team,
              disabled: !teamAvailable || loading || !!busyKey,
              onChange: (e) => {
                const next = !!e.target.checked
                setTeam(next)
                writeLS(LS.team, next ? '1' : '0')
              },
            }),
            h('span', { className: 'fcp-team-text' },
              '开启智能体团队协作（本会话）',
              h('span', { className: 'fcp-team-sub' },
                teamAvailable
                  ? 'Agent Teams：给本会话的子代理树加共享任务板与协作提示词；新开和续开都按这个勾选写入。'
                  : ((teamCap && teamCap.error) || '正在确认宿主是否支持智能体团队协作…')),
            ),
          ),
          notice ? h('div', { className: 'fcp-note' }, notice) : null,
          error ? h('div', { className: 'fcp-error', role: 'alert' }, error) : null,
          loading ? h('div', { className: 'fcp-note' }, '正在读登记项目…') : null,
          !loading && !error && projects.length === 0 ? h('div', { className: 'fcp-note' }, '还没有登记项目：先在方寸登记一个项目，再回来点这里。') : null,
          !loading ? projects.map((p) => h('div', { className: 'fcp-row', key: String(p.id || '') },
            h('div', { className: 'fcp-meta' },
              h('div', { className: 'fcp-name', title: String(p.id || '') }, String(p.name || p.id || '')),
              h('div', { className: 'fcp-repo', title: String(p.repo || '') }, String(p.repo || '未登记仓库')),
            ),
            h('div', { className: 'fcp-actions' },
              h('button', {
                type: 'button',
                className: 'fcp-action',
                disabled: !!busyKey,
                title: p.chat ? '续开这个项目的聊项目会话' : '新开一个聊项目会话',
                onClick: () => { void start(String(p.id || ''), 'chat', !!p.chat) },
              }, busyKey === String(p.id || '') + ':chat' ? '打开中…' : (p.chat ? '续聊' : '聊项目')),
              h('button', {
                type: 'button',
                className: 'fcp-action fcp-action-primary',
                disabled: !!busyKey,
                title: p.plan ? '续开这个项目的规划会话' : '按方寸本轮已走通的问答新开规划会话',
                onClick: () => { void start(String(p.id || ''), 'plan', !!p.plan) },
              }, busyKey === String(p.id || '') + ':plan' ? '打开中…' : (p.plan ? '续规划' : '规划')),
            ),
          )) : null,
        ) : null,
      )
    }

    /** 侧栏底部的入口（根作用域：没有会话、停在首页/设置页也看得到；窄轨时只留图标）。 */
    function ProjectFooterSeat(props) {
      return h(ProjectChatSeat, { placement: 'footer', compact: Boolean(props && props.wide === false) })
    }

    function apply(ctx) {
      currentCtx = ctx
      report('client-apply')
      const slots = ctx.get('slots')
      if (slots === undefined) return
      slots.inject('settings.section', () => {
        const off = slots.register({
          name: 'settings.section',
          id: 'dsh-fangcun',
          order: 170,
          label: () => '方寸',
        }, Section)
        report('client-section')
        return off
      })
      slots.inject('conversation.input.left', () => {
        const off = slots.register({
          name: 'conversation.input.left',
          id: 'fangcun-project-chat',
          order: 30,
          label: '聊项目',
        }, ProjectChatSeat)
        report('client-project-seat')
        return off
      })
      // 2026-12-17：composer 的 conversation.input.left 是 session 作用域 —— 没有会话时
      // 整行不渲染。再挂一个根作用域的侧栏底部入口，首页/任何页面都能进「聊项目」。
      slots.inject('sidebar.footer.action', () => {
        const off = slots.register({
          name: 'sidebar.footer.action',
          id: 'fangcun-project-chat-foot',
          order: 40,
          label: '聊项目',
        }, ProjectFooterSeat)
        report('client-footer-seat')
        return off
      })
    }

    // `presetLabel` / `permissionLabel` 与 `dispatchReasonLabel` 一起导出，纯粹是为了**能被真跑断言**：
    // 它们决定「这一单到底能不能干活 / 权限对不对」这句话怎么给人看，
    // 而之前 `presetResolved` 写进 health 却零渲染，正是"写了没接线"。
    // 导出不影响 `inject/apply` 契约（宿主只读这两个键）。
    return { inject: ['slots'], apply, presetLabel, permissionLabel, dispatchReasonLabel }
  },
})
