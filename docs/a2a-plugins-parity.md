# A2A 插件页（/plugins）1:1 对照清单（AIGX）

参照源码：同机 `/home/antigravity/ojbkxc/Agent2API/desktop-tauri/ui-islands/src/islands/plugins-*`。
AIGX 落点：`frontend/src/pages/plugins/**` + `src/api/admin/plugin_catalog/a2a_extras.rs`。
守卫测试：`frontend/src/pages/plugins/a2a-parity-contract.test.tsx`。

状态：✅ 已做 · 🟡 降级（前端诚实表达）· ❌ 平台限制

| A2A 能力 | AIGX 现状 | 需要的后端 | 状态 |
|---|---|---|---|
| 六类 rail（已安装/可更新/启动异常/提供商/定时/采集）+ 移动横条 | `PluginsRail.tsx`；异常项仅计数>0 出现；计数 null 不渲染 0；加载完成后异常为 0 自动退出 `error` rail | — | ✅ |
| 工具栏 + 上下文菜单 `PluginPageTools` | `PluginsToolbar.tsx` + `PluginPageTools.tsx`（设置 / 诊断 / 缺失插件 / 刷新 / 检查更新 / 安装） | — | ✅ |
| 排序六项（最近更新/默认/已安装优先/下载量/热门度/名称） | `PluginsToolbar.tsx`；无目录元数据时诚实禁用，不伪造排序 | — | 🟡 |
| 卡片/列表视图（localStorage）+ 概览分组聚合 | `PluginsGalleryPane.tsx` + `PluginsCards.tsx`；installed/updatable 按「提供商 / 定时任务 / 用量采集」分组标题显示 | — | ✅ |
| 提供商筛选：生态/分级/仅官方推荐/安装状态 + 管理自定义源 | `PluginsFilterBar.tsx` | — | ✅ |
| 批量管理队列（启用/停用/卸载 + 状态筛选/进度/重试失败项） | `PluginBatchDialog.tsx` + `PluginsPage.tsx` | `POST /api/plugins/installs/:id/:action` | ✅ |
| 全局插件设置弹窗（7 项左侧栏） | `PluginSettingsDialog.tsx`（运行容量 / Bun 运行环境 / 检查计划 / 更新通道 / 自动更新 / 插件源 / 出网代理） | `GET/PATCH /api/plugins/settings`、`GET/PATCH /api/plugins/sources/*` | ✅ |
| 统一安装/导入弹窗（本地多文件拖拽 + 在线目录 URL） | `UnifiedInstallDialog.tsx`（.zip/.js 多选队列 + 在线 catalog.json 注册刷新） | `/api/plugins/packages/preview`、`/api/plugins/sources/:id` | ✅ |
| 包详情弹窗（设置 / 关于 双 Tab） | `PluginPackSettingsDialog.tsx`（重载运行器、加载诊断、导出 ZIP、权限 diff、子提供商启停、Cline 伪装头、ZCode 验证码令牌池、版本切换/回滚、卸载影响） | `GET /api/plugins/:id/export`、`POST /api/plugins/reload`、`GET/POST /api/plugins/provider(s-state)`、`GET/PUT /api/cline/headers`、`GET/PUT /api/zcode/captcha-pool` | ✅ |
| 权限差分与 32 项 WASM 能力中文标签 | `PermissionDiffView.tsx`（相对已装版本高亮新增权限与域名） | — | ✅ |
| 单插件加载诊断与重载弹窗 | `PluginStartupDialog.tsx` | `GET /api/plugins/startup`、`POST /api/plugins/reload` | ✅ |
| 全局宿主诊断 + Bun 运行时 + 审计日志 | `PluginDiagnosticsDialog.tsx` | `GET /api/plugins/diagnostics`、`GET /api/plugins/audit` | ✅ |
| 更新日志 Markdown 弹窗 | `PluginNotesDialog.tsx`（`react-markdown` + `remark-gfm`） | — | ✅ |
| 缺失/停用插件横幅与恢复弹窗 | `PluginMissingDialog.tsx`（去安装/去启用/确认移除不可用账号） | `GET /api/plugins/missing`、`POST /api/plugins/missing/remove-accounts` | ✅ |
| 定时任务 pane（插件 + 草稿 + 导出 .js + 新建任务 + 实例控制） | `panes/ScheduledPane.tsx`；时间缺失显示「—」 | `GET /api/task-plugins`、`POST /api/task-plugins/:id/export` | ✅ |
| 用量采集 pane（筛选可更新 + 启停 + 3 格统计详情弹窗 + 导出 ZIP + 卸载） | `panes/CollectorsPane.tsx` | `GET /api/plugins/collectors`（含 `installed_version`/`requires`/`allowed_roots`）、`GET /api/plugins/:id/export` | ✅ |
| `?provider=` / `?entry=` 深链直开详情弹窗 | `PluginsPage.tsx` | — | ✅ |
| 桌面宿主本机直接安装 / Bun 脚本宿主 | AIGX 为 Web 网关无 Bun/桌面壳，诚实展示状态与禁用原因 | 平台限制 | ❌ |

## 本轮新增后端接口（`src/api/admin/plugin_catalog/a2a_extras.rs`）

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
