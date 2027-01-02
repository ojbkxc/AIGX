# A2A 插件页（/plugins）1:1 对照清单（AIGX）

对照 [Agent2API v3.7.4 的插件页面](https://github.com/aimod-cc/Agent2API/tree/ba2afa31f8b6f81df4b37682f774e7399563aa49/desktop-tauri/ui-islands/src/islands)。此表记录 AIGX 管理界面的行为，运行能力以当前部署的接口、审批结果与运行器状态为准。
AIGX 落点：`frontend/src/pages/plugins/**` + `src/api/admin/plugin_catalog/a2a_extras.rs`。
交互测试覆盖 `PluginsPage.test.tsx`、`panes/CollectorsPane.test.tsx`、`panes/ScheduledPane.test.tsx`、`plugin-center-rail-refresh.spec.ts` 和 `plugin-sweep-ui.spec.ts`。

状态：✅ 已做 · 🟡 降级（前端诚实表达）· ❌ 平台限制

| A2A 能力 | AIGX 现状 | 需要的后端 | 状态 |
|---|---|---|---|
| 已安装、可更新、启动异常、提供商、定时、采集 | 手机端分组换行。未知计数显示横线，启动异常仅在有异常时出现。工作区保留插件、账号、签到中心、路由、定时任务、自动维护六个入口 | — | ✅ |
| 工具栏与更多操作 | 支持方向键、首尾跳转和 Esc 返回。新建任务插件打开脚本编辑器，目录与同步打开采集器面板 | — | ✅ |
| 排序六项（最近更新/默认/已安装优先/下载量/热门度/名称） | `PluginsToolbar.tsx`；无目录元数据时诚实禁用，不伪造排序 | — | 🟡 |
| 卡片/列表视图（localStorage）+ 概览分组聚合 | `PluginsGalleryPane.tsx` + `PluginsCards.tsx`；installed/updatable 按「提供商 / 定时任务 / 用量采集」分组标题显示 | — | ✅ |
| 提供商筛选：生态/分级/仅官方推荐/安装状态 + 管理自定义源 | `PluginsFilterBar.tsx` | — | ✅ |
| 检查和更新、批量启停与卸载 | 单项与批量按可见安装记录处理。更新前确认版本、来源和摘要，重试要重新核验变更，新增权限需人工审批。批量队列区分「已完成 / 已完成，需检查（权限变化未自动批准）/ 结果待确认（回执未确认，暂停整批且不重试）/ 失败 / 冲突」，并展示每个插件受影响账号数与卸载后保留的账号数据 | `/api/plugins/installs`、`/api/plugins/installs/:id/impact`、`/api/plugins/sources` | ✅ |
| 全局插件设置弹窗（7 项左侧栏） | `PluginSettingsDialog.tsx`（运行容量 / Bun 运行环境 / 检查计划 / 更新通道 / 自动更新 / 插件源 / 出网代理）。更新通道真实参与更新评估：`follow` 继承软件更新 `include_prerelease`，`custom` 用 beta 开关，关闭 beta 时目录与 feed 的预发布候选都不作为更新提示；「自动更新插件」开关持久化并驱动定时目录检查 | `GET/PATCH /api/plugins/settings`、`GET/PATCH /api/plugins/sources/*` | ✅ |
| 安装与来源 | 支持本地包、在线目录、A2A 任务签名源和发布者公钥。首次获取目录失败后可按原来源重试 | `/api/plugins/packages/preview`、`/api/plugins/sources/:id` | ✅ |
| 包详情弹窗（设置 / 关于 双 Tab） | `PluginPackSettingsDialog.tsx`（重载运行器、加载诊断、导出 ZIP、权限 diff、子提供商启停、Cline 伪装头、ZCode 验证码令牌池、版本切换/回滚、卸载影响） | `GET /api/plugins/:id/export`、`POST /api/plugins/reload`、`GET/POST /api/plugins/provider(s-state)`、`GET/PUT /api/cline/headers`、`GET/PUT /api/zcode/captcha-pool` | ✅ |
| 权限差分与 32 项 WASM 能力中文标签 | `PermissionDiffView.tsx`（相对已装版本高亮新增权限与域名） | — | ✅ |
| 单插件加载诊断与重载弹窗 | `PluginStartupDialog.tsx` | `GET /api/plugins/startup`、`POST /api/plugins/reload` | ✅ |
| 全局宿主诊断 + Bun 运行时 + 审计日志 | `PluginDiagnosticsDialog.tsx` | `GET /api/plugins/diagnostics`、`GET /api/plugins/audit` | ✅ |
| 更新日志 Markdown 弹窗 | `PluginNotesDialog.tsx`（`react-markdown` + `remark-gfm`） | — | ✅ |
| 缺失/停用插件横幅与恢复弹窗 | `PluginMissingDialog.tsx`（去安装/去启用/确认移除不可用账号） | `GET /api/plugins/missing`、`POST /api/plugins/missing/remove-accounts` | ✅ |
| 定时任务插件 | 目录、已安装任务、草稿和实例独立展示。管理操作核对安装和任务快照。脚本和 ZIP 导出显式区分同名草稿与安装包。编辑器支持未保存草稿的沙箱试跑（`POST /api/task-plugins/preview`：单并发、禁网、禁通知与验证码、存储仅驻内存，不安装不批准不落盘）；任务级 `autoUpdate` 与插件设置共用同一持久化开关；`ctx.notify` 经通知中心已就绪渠道（Telegram / Slack / Webhook / Bark）真实投递；任务网络代理可选代理池已启用节点并在执行时解析，节点缺失或停用则任务失败而非静默直连；`ctx.captcha` 请求进入管理台「待处理人机验证」面板（`GET /api/plugin-captcha/pending`、`POST /api/plugin-captcha/complete`），由管理员提交答案后返回等待中的任务，取消或超时即清理请求 | [导出接口和升级兼容性](PLUGIN-A2A-V374-TASK-PLUGINS.md) | ✅ |
| 用量采集 | 来源筛选、安装、更新日志、目录与同步、预览、增量扫描和确认重扫。运行器与安装版本和修订必须一致。授权目录由宿主声明，网页不直接编辑本地路径，也不把扫描次数当作 Token 用量。顶部「采集范围」分段：远程服务器（网关上运行）可用；「当前电脑」采集需桌面端宿主，选项禁用并说明 AIGX Web 网关无本机采集代理 | `/api/plugins/collectors` | 🟡 |
| `?provider=` / `?entry=` 深链直开详情弹窗 | `PluginsPage.tsx` | — | ✅ |
| 支持作者（赞助链接） | 上游发现包体的 `funding` 字段经白名单校验（GitHub Sponsors / 爱发电 / Ko-fi / Buy Me a Coffee / Open Collective / Patreon / Liberapay / Polar，https、≤3 条）后在详情「关于」Tab 展示「支持作者」区块；feed 未提供时不渲染 | `GET /api/plugins/sources`（`upstream_discovery.packages[].funding`） | ✅ |
| 插件包「运行环境 / 后台维护任务」 | 详情弹窗调用 `GET /api/plugins/tasks`：只对已启用且声明 `tasks.v1` 的 WASM provider 插件调用 `tasks.list`，校验声明（时刻/间隔二选一、时区、上限 32 条、拒绝旧主程序配置）后按「运行环境」（Antigravity 的 `check_cli` / `install_cli`）与「后台维护任务」分组展示；`POST /api/plugins/tasks/run` 同步调用 `tasks.run`（60 秒超时，带已保存 `settings`），`PATCH /api/plugins/tasks` 保存任务设置（≤4 KiB）；按账号或后台执行（`account` / `background=true`）明确拒绝 | `/api/plugins/tasks`、`/api/plugins/tasks/run` | 🟡 |
| 桌面宿主与 Magpie | Magpie 在统一插件列表内提供目录、筛选、条目详情与指定版本的链接。链接核对目录 ID、来源、包名、选择器和版本。上游标记可安装与本机安装能力分开显示，目录分级不能证明安装包通过了校验。设置页「Bun 运行环境」可真实探测系统 PATH 或管理员指定的 Bun 绝对路径（`bun --version`）并保存偏好；AIGX 仍未接入脚本 provider 执行宿主，`supported=false`，无法在浏览器或网关端安装运行这些脚本 | `GET/POST /api/plugins/scripts/runtime`、`POST /api/plugins/scripts/runtime/test` | ❌ |

## 仍未对齐（平台限制或缺少数据源）

| A2A 能力 | AIGX 现状与原因 |
|---|---|
| Bun 脚本 provider 执行宿主（Magpie / OpenCode / Pi 安装与运行） | 已实现 Bun 运行时检测与偏好保存；执行宿主（脚本加载、provider 协议、通道接入）尚未实现，`supported=false` |

## 插件管理接口（`src/api/admin/plugin_catalog/a2a_extras.rs`）

- `GET/PATCH /api/plugins/settings`
- `GET /api/plugins/diagnostics`
- `GET /api/plugins/startup`
- `POST /api/plugins/reload`
- `GET /api/plugins/providers-state`、`POST /api/plugins/provider`
- `GET /api/plugins/sources/meta`、`PATCH /api/plugins/sources/:id`
- `GET /api/plugins/missing`、`POST /api/plugins/missing/remove-accounts`
- `GET /api/plugins/:id/export`
- `GET/PUT /api/cline/headers`
- `GET/PUT /api/zcode/captcha-pool`
- `GET /api/plugin-captcha/pending`、`POST /api/plugin-captcha/complete`（任务插件人机验证作答）

上述接口全部通过 `verify_admin_principal` 鉴权，并已在 `src/app/router.rs` 与 `src/api/admin/openapi.rs` 同步注册（`extract_routes.py` 校验通过）。
