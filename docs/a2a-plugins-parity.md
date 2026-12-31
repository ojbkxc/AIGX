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
| 检查和更新、批量启停与卸载 | 单项与批量按可见安装记录处理。更新前确认版本、来源和摘要，重试要重新核验变更，新增权限需人工审批 | `/api/plugins/installs`、`/api/plugins/sources` | ✅ |
| 全局插件设置弹窗（7 项左侧栏） | `PluginSettingsDialog.tsx`（运行容量 / Bun 运行环境 / 检查计划 / 更新通道 / 自动更新 / 插件源 / 出网代理） | `GET/PATCH /api/plugins/settings`、`GET/PATCH /api/plugins/sources/*` | ✅ |
| 安装与来源 | 支持本地包、在线目录、A2A 任务签名源和发布者公钥。首次获取目录失败后可按原来源重试 | `/api/plugins/packages/preview`、`/api/plugins/sources/:id` | ✅ |
| 包详情弹窗（设置 / 关于 双 Tab） | `PluginPackSettingsDialog.tsx`（重载运行器、加载诊断、导出 ZIP、权限 diff、子提供商启停、Cline 伪装头、ZCode 验证码令牌池、版本切换/回滚、卸载影响） | `GET /api/plugins/:id/export`、`POST /api/plugins/reload`、`GET/POST /api/plugins/provider(s-state)`、`GET/PUT /api/cline/headers`、`GET/PUT /api/zcode/captcha-pool` | ✅ |
| 权限差分与 32 项 WASM 能力中文标签 | `PermissionDiffView.tsx`（相对已装版本高亮新增权限与域名） | — | ✅ |
| 单插件加载诊断与重载弹窗 | `PluginStartupDialog.tsx` | `GET /api/plugins/startup`、`POST /api/plugins/reload` | ✅ |
| 全局宿主诊断 + Bun 运行时 + 审计日志 | `PluginDiagnosticsDialog.tsx` | `GET /api/plugins/diagnostics`、`GET /api/plugins/audit` | ✅ |
| 更新日志 Markdown 弹窗 | `PluginNotesDialog.tsx`（`react-markdown` + `remark-gfm`） | — | ✅ |
| 缺失/停用插件横幅与恢复弹窗 | `PluginMissingDialog.tsx`（去安装/去启用/确认移除不可用账号） | `GET /api/plugins/missing`、`POST /api/plugins/missing/remove-accounts` | ✅ |
| 定时任务插件 | 目录、已安装任务、草稿和实例独立展示。管理操作核对安装和任务快照。脚本和 ZIP 导出显式区分同名草稿与安装包 | [导出接口和升级兼容性](PLUGIN-A2A-V374-TASK-PLUGINS.md) | ✅ |
| 用量采集 | 来源筛选、安装、更新日志、目录与同步、预览、增量扫描和确认重扫。运行器与安装版本和修订必须一致。授权目录由宿主声明，网页不直接编辑本地路径，也不把扫描次数当作 Token 用量 | `/api/plugins/collectors` | 🟡 |
| `?provider=` / `?entry=` 深链直开详情弹窗 | `PluginsPage.tsx` | — | ✅ |
| 桌面宿主与 Magpie | Magpie 在统一插件列表内提供目录、筛选、条目详情与指定版本的链接。链接核对目录 ID、来源、包名、选择器和版本。上游标记可安装与本机安装能力分开显示，目录分级不能证明安装包通过了校验。当前 Web 网关没有桌面 Bun 脚本宿主，无法在浏览器端直接安装运行这些脚本 | 需要宿主支持 | ❌ |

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

上述接口全部通过 `verify_admin_principal` 鉴权，并已在 `src/app/router.rs` 与 `src/api/admin/openapi.rs` 同步注册（`extract_routes.py` 校验通过）。
