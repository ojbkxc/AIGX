#18 定时任务前端 1:1 + 后端 parity —— 差距矩阵（对照 A2A v3.7.4 origin/main）

参考（只读）：`desktop-tauri/ui-islands/src/islands/scheduled-jobs-page.tsx`、`ui-shared/task-job-dialogs.tsx`、
`ui-shared/task-plugins-section.tsx`、`ui-islands/src/islands/plugins-scheduled-pane.tsx`、
`server/api/task_jobs.rs`、`server/api/task_plugins.rs`、`core/task_plugins/{types,store,resolve,scheduler}.rs`。

## 前端：scheduled-jobs-page

| A2A 能力 | AIGX 现状（main） | 本波 | 状态 |
|---|---|---|---|
| 双 tab SegmentedControl（定时任务/任务插件 + 计数） | Tabs 组件 | 自绘 seg（jobs/任务插件带计数）+ URL `?tab=` 同步 | 已做 |
| 可更新徽标（点入插件 tab 可更新筛选） | 无 | 有（`updates.length>0`，AIGX 恒 0） | 已做 |
| 任务工具栏：搜索 / 插件筛选 / 新建任务 | 无 | 已做（真实过滤：任务名/插件名/cron） | 已做 |
| 插件工具栏：搜索 / 安装插件 / 编写脚本任务 | 无 | 搜索+安装（→/plugins?rail=scheduled）已做；编写脚本禁用+原因 | 已做（降级） |
| 插件状态分段（全部/已安装/官方商店/可更新） | 无 | 已做；官方商店计数恒 0 + 原因说明 | 已做（降级） |
| 6 列表格（任务与状态/执行计划/网络代理/最近执行/启用/操作） | 卡片式实例编辑 | 已做，固定列宽自绘表格 | 已做 |
| 任务与状态：名称 + 插件名 + 插件未安装/已停用 + 状态摘要 | 部分 | 已做（statusFields 字典映射） | 已做 |
| 执行计划：cron + 下次 | 部分 | 已做（未启用显示「未调度」） | 已做 |
| 网络代理列下拉 | 无 | 后端无任务代理池：禁用下拉 + 「AIGX 无任务网络代理」 | 已做（降级） |
| 最近执行：运行中/成功/失败/用时/时间/错误 | 部分 | 已做（失败徽章 title + 截断错误） | 已做 |
| 启用 Switch | 有（实例编辑内） | 表格内 Switch → PATCH | 已做 |
| 行动作：运行/停止/配置/记录/复制/删除 | 部分 | 5 个动作全接真实接口（stop/duplicate 为新增 API 封装） | 已做 |
| 运行中 2s 轮询 | 无 | 已做（document.hidden 跳过） | 已做 |
| 配置弹窗：双栏（通用与调度 / 脚本参数与调试） | 单栏实例编辑 | 已做（Modal xl + TaskDynamicForm + OutcomePanel） | 已做 |
| Cron 快捷预设 4 项 | 无 | 已做（TASK_CRON_PRESETS） | 已做 |
| Cron 实时预览（260ms 防抖 POST /cron-preview） | 无 | 已做 | 已做 |
| 时区下拉（7 个） | 无 | 已做（非列表值保留展示） | 已做 |
| 超时（秒 1–300） | 有 | 已做 | 已做 |
| 网络代理选择 | 无 | 禁用 + 原因（proxy_supported=false） | 已做（降级） |
| 网络权限域名徽章 | 无 | 已做（未声明显示「不联网」） | 已做 |
| 系统通知开关（notifyAllowed） | 无 | 只读禁用 + 「AIGX 未配置系统通知通道」 | 已做（降级） |
| 插件编辑（onEditPlugin → 编辑器） | 无 | 不提供（AIGX 无脚本编辑器） | 不做（结构性） |
| 动态表单 + inline/footer 动作按钮 + 确认/冷却 + 结果面板（二维码/日志） | TaskDynamicForm（插件页已有） | 已在弹窗复用 | 已做 |
| 运行记录 Sheet（50 条、状态/触发/耗时/错误/输出、清空） | 仅实例编辑内简版 | 独立 Modal 1:1 | 已做 |
| 删除确认（一次清除参数/登录态/日志） | 无 | 已做 | 已做 |
| 空态文案与动作（新建/查看插件/安装/清除筛选） | 无 | 已做 | 已做 |
| 错误 Alert / 加载态 | 有（简单） | 已做（Promise.allSettled，单接口失败也报） | 已做 |
| `?plugin=` 预填建任务（A2A openCreateForPlugin 跨页） | 无 | 已做（`/scheduled-tasks?plugin=<id>`，ScheduledPane 每行「新建任务」链接） | 已做 |

## 插件 rail（/plugins?rail=scheduled，A2A plugins-scheduled-pane + TaskPluginsSection）

| A2A 能力 | 本波 | 状态 |
|---|---|---|
| 插件行：运行器就绪、关联任务数、适用域 | 已有 | 已做 |
| 每插件「建任务」（openCreateForPlugin） | 新增链接带 ?plugin= | 已做 |
| 官方商店/更新（store/updates） | 后端返回空数组；AIGX 无远端商店 | 降级（诚实空） |
| 在线编写/导入脚本 | 无（无脚本宿主） | 不做（结构性） |

## 后端 parity（/api/task-plugins、/api/task-jobs*）

| A2A 契约 | AIGX 现状（main） | 本波 | 状态 |
|---|---|---|---|
| Job 视图含 `proxyId` | 无 | 增加 `proxyId`（恒空串）随所有视图返回 | 已做 |
| POST/PUT `proxyId` | 无 | 接受，仅空串；非空 400「不支持任务网络代理」 | 已做 |
| PATCH `{enabled}` | 有 | 保留；`{proxyId:""}` 也接受（A2A 兼容），两者皆无 → 400「没有需要更新的字段」 | 已做 |
| Action `proxyId` | 无 | 接受空串；非空 400 | 已做 |
| GET /api/task-jobs → `proxies` + `proxy_supported` | 无 | 返回 `proxies: []`, `proxy_supported:false` | 已做 |
| GET /api/task-plugins → `store`/`updates`/`enabled`/`notifyAllowed`/`captchaAllowed` | 无 | 已加（store/updates 空，notify/captcha false） | 已做 |
| cron-preview（valid/nextRunAt/nextRuns/error） | 有 | 不变（前端已接） | 已有 |
| run/stop/duplicate/action/runs/clear-runs | 有 | 不变（前端接上 stop/duplicate） | 已有 |
| 任务代理池（proxy_pool 同步） | 无 | **不做**：AIGX 无任务网络代理池；以显式不支持口径处理 | 不做（结构性） |
| 系统通知通道 | 无（notifyChannel=not_configured） | 不做：只读展示原因 | 不做（结构性） |
| 远端任务插件商店 / 官方任务更新 / ZIP 导入 / 在线脚本编辑 | 无 | 不做：插件经插件中心审批安装（项目约定） | 不做（结构性） |

## 测试与门禁

- Rust：`cargo fmt --all --check` 通过；新增单测 `proxy_id_is_accepted_only_empty`、`inline_patch_accepts_enabled_or_empty_proxy_without_unknown_fields`（`#[cfg(all(test, feature="sqlite-kv"))]`，编译/运行走 CI）。
- 前端：`tsc --noEmit` 0 错；eslint（新文件 + App.tsx）0 warning；`vitest` 新测 scheduledUtils(11)、ScheduledTasksPage(8)、taskPlugins.parity(4)、ScheduledPane(4) 全绿；相关回归 36 files / 237 tests 全绿。
- i18n：已用 `scripts/i18n-fill-missing.ts` 补齐 zh/en 23 个新 key（zh=中文原文，en 人工翻译，无 `[TODO en]`），并用 `--write-hant-baseline` 刷新 zh-Hant 缺失基线；`--check`、`--check-todo`、`i18n-interpolation-check.ts` 均 PASS。
