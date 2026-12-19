# DSH“聊项目”面板：智能体团队协作复选框（离线预览）

> 2026-12-19 · 卡 `dsh聊项目面板智能体团队协作可选开启a-ecd2fc72` · 问卷 `1219-dsh-agent-team` S1 改答

这三张图**不是 DSH 真机截图**：本轮按用户 2026-12-18 口径没有重载 / 重启 DSH，运行中的宿主导入的还是旧 `client.js`。图是离线预览：

- 真实 React 18（`react.production.min.js` + `react-dom.production.min.js`）渲染**当前插件 `client.js` 的 `ProjectChatSeat`**；
- `fetch('/fangcun/api/project-chat')` 由预览页面用假数据替代（两个登记项目 + `agentTeams` 能力）；
- DSH 主题变量用近似浅色值写死在预览页里；组件自己的样式表（`.fcp-*`，来自 `client.js`）原样注入；
- 视口 640×720，同数据同视口；“改前”用 `git show HEAD:client.js` 的版本。

## 图

| 文件 | 状态 |
|---|---|
| [before.png](before.png) | 改前：面板只有项目和动作，没有团队协作选项 |
| [after.png](after.png) | 改后：面板多出“开启智能体团队协作（本会话）”复选框（宿主能力可用，默认不勾） |
| [after-unavailable.png](after-unavailable.png) | 改后：宿主没有 `agentTeams` 服务时复选框禁用并写明原因 |

> 注：本机运行中的 DSH 0.3.0-rc.4 已有 `agentTeams` 服务（原生模型菜单里有“开启智能体团队协作”），正常应显示为可用；`after-unavailable.png` 只是旧宿主 / 裁掉 `agent-team` 包时的降级态演示，不是对当前这台机器的判断。

## 自检结论（按界面基线）

- 间距：行 `gap:8`、`padding:4px 0 8px`、`min-height:28px`，均为 4 的倍数；字号沿用面板已有的 13 / 12 两档。
- 空态 / 缺数据：`teamCap=null` 时说“正在确认宿主是否支持智能体团队协作…”，服务缺失时说“宿主没有 agentTeams 服务（这版 DSH 没带智能体团队协作）”；不报假可用。
- 可点面积：`label` 整行 ≥28px 高；`input:focus-visible` 有可见焦点环。
- 未解决：真机 DSH 宿主内验证要等下次插件加载（不重载 DSH）；本轮 `npm test` 272 / 0，离线图已用 `read_image` 目检。
