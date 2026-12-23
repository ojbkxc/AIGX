# A2A 账号页 1:1 对照清单（AIGX）

参照实现：`D:\tmp\a2a-beta4\desktop-tauri\ui-islands\src\islands\`（75 个 accounts*/add-account* 模块，18,094 行）
AIGX 现状：`frontend/src/pages/accounts/`（23 个模块，3,972 行），线上 `c1c550578`。

## 1. 账号表列（`accounts-columns.ts` vs `AccountTable.tsx`）

| # | A2A 列 | AIGX 现状 | 需要的后端 | 状态 |
|---|--------|-----------|------------|------|
| 1 | pick 选择 | 有 | — | ✅ |
| 2 | order 顺序 | 有 | `POST /api/plugins/provider-accounts/reorder` | ✅ |
| 3 | account 账号 | 有 | — | ✅ |
| 4 | proxy 代理 | **缺**（`AccountSettingsDialog` 只给“管理代理池”链接） | 账号级代理字段 + 保存接口 | ❌ |
| 5 | connections 连接数 | **缺** | 账号级活跃连接数接口 | ❌ |
| 6 | status 状态 | 有 | — | ✅ |
| 7 | limits 限流 | 部分（`AccountRpmPolicy` 只在设置弹窗） | 表格列渲染 + 批量清除 | 🟡 |
| 8 | expiry 有效期 | 有 | — | ✅ |
| 9 | usage 用量/余额 | 部分（弹窗/选中查询，非列） | 账号级用量列 | 🟡 |
| 10 | actions 操作 | 有（登录/续期/设置/撤销） | — | ✅ |

## 2. 工具栏与批量条

A2A：提供商下拉（Combobox，带计数）· 搜索 · 状态分段 · 刷新 · 添加账号 · 查询全部余额 · 批量条（全选/批量启用/停用/撤销/逐个续期/导出/折叠分组/清空筛选）。
AIGX：上述均有，但导出为「导出已选账号信息（不含凭据）」（A2A 为 `GET /api/accounts/export` + `/export-files`）。

## 3. 添加账号向导（`add-account-*`，3,300+ 行）

A2A：两步（选提供商 → 填表）。第一步：全部/Agent/Web/API 模板/已建 API 分段 + 搜索 + 卡片（版本、账号数、赞助位）。
第二步按插件声明渲染表单字段（`add-account-configs.ts` 1,268 行：BDUSS/STOKEN、JWT、Cookie、refresh token、UA、代理、短信等）。
AIGX：第一步选择已安装 provider 插件（分段/搜索/卡片）；第二步只有「原包来源 + 预登记 + 租户」三个下拉，**没有插件声明字段的渲染**。

## 4. 账号设置弹窗（`accounts-settings-dialog.tsx` 724 行）

A2A 标签页：备注/分组、代理、限流、用量窗口、凭据、身份、导出。
AIGX：备注名、自定义分组、RPM 策略、代理链接、身份、模型目录。缺：代理表单、用量窗口、凭据导出、分组设置对话框（`accounts-group-settings.tsx` 376 行）。

## 5. 代理与连接

A2A：`accounts-proxy-form.tsx` 520 行 + `accounts-dialog-limiter.tsx` + 代理池引用（`/api/proxies*`）。
AIGX：无账号级代理写入路径。

## 6. 隐藏账号（`accounts-hidden-notice.tsx`）

A2A：插件未就绪（加载中/未安装/已停用）的账号不进列表，抽屉里按原因分段展示，可就地刷新插件状态。
AIGX：`AccountPluginAvailability.tsx` 已有 `hiddenReason` 判定与过滤，但**没有「未显示账号」入口与抽屉**。

## 7. 余额/用量（`accounts-usage*.ts*`）

A2A：全量、选中、单账号、分组四种查询；持久任务（start/cancel/status）；窗口与读数（`accounts-usage-windows.tsx` 329 行）。
AIGX：`SelectedUsageQuery`、`DurableUsageJob`、`AccountUsageDetail`、`AccountUsageSchedule` 已有雏形，缺分组维度与窗口读数。

## 8. 后端对照

A2A `/api/accounts` 子路径：query · selection · sorting(GET/PUT) · export · export-files · import · current · batch · reorder · refresh · refresh-expiring · usage/start · usage/cancel · usage(GET) · usage/snapshot · connections · checkin · `/:id/move` · `/:id/rate-limits/clear` · `/:id/zcode-claim*` · `/:id/codearts-welfare*` · `DELETE /:id`。

AIGX `/api/plugins/provider-accounts`：list · create · create-options · get/patch · reorder · batch · login/login-methods/sessions · import · renew · revoke/disable/enable · usage(全量/单账号) · usage-jobs · usage-schedule · rpm-policy · catalog/link。

已补（待 CI Rust 验证）：`DELETE /:id`（物理删除 + tombstone + 审计 + 前端删除入口）。
仍缺：`connections`、`usage/snapshot`、分组 CRUD。

## 9. 本轮已完成

- 线上清空：2 条账号已全部 revoked（其中 1 条由 pending_login 撤销，另 1 条原为 revoked）。AIGX 无删除接口，故按撤销口径执行。

## 9.1 已完成（前端 5 块，`feat/a2a-accounts-1to1`）

- `9b4f7d06b` 账号表 11 列（A2A 10 列语义 + AIGX 自有 catalog），proxy/connections/limits/usage 四格缺后端数据时显示「—」+ 原因，不显示假 0。
- `c5591d296` 「未显示账号」入口 + 抽屉（未安装/已停用/原包不一致 三档 + 计数 + 就地刷新）。
- `f1c782aa0` 设置弹窗 8 个标签页（概览/凭据/查询/提供商/代理/限流/用量窗口/导出），后四页为只读说明或只读读数。
- `b2eb9d417` 添加账号第二步只读预览插件声明的登录字段（复用 LoginPanel 同一套解析器）。
- `57ae9f884` 分组设置弹窗：组顺序 + 组内顺位草稿 → 一次 `reorderAccounts` 整队提交，保留隐藏账号槽位。

- `DELETE /api/plugins/provider-accounts/:id` 已补齐后端 + 前端删除入口（待远端 CI 编译验证）。

后端仍缺：账号级代理字段、活跃连接数、限流快照、`usage/snapshot`、分组 CRUD（见 `docs/a2a-accounts-backend.md`）。

## 10. 下一步

1. 后端：`connections`、`usage/snapshot`、分组 CRUD（`DELETE /api/plugins/provider-accounts/:id` 已提交待 CI 验证）。
2. 前端接后端真实数据：四列读数、代理/限流保存、用量窗口分窗、分组 CRUD。
3. 插件菜单其余项（插件、签到、路由、定时任务、自动维护）逐项对照 A2A。
