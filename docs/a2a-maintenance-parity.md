# 自动维护 parity — 差距矩阵（对照 A2A v3.7.6）

参考（只读源码已核实）：`D:/tmp/a2a-latest`（tag v3.7.6 = `da471ecf86ad15583514fb209b19762161e138e3`）下的
`ui-shared/maintenance-panel.tsx`、`maintenance-settings.tsx`、`server/core/maintenance/mod.rs`、
`server/api/maintenance.rs`、`server/core/account_warmup/`、`server/core/usage_query.rs` 与 `server/core/usage_query/schedule.rs`。
（历史版本第 4 行曾写「未找到 A2A 源码目录」，导致矩阵与契约测试漏检 `accountWarmup`；本轮已按真实源码重写该口径。）

## 前端

| A2A 能力 | AIGX 现状 | 状态 |
|---|---|---|
| 页头说明 + 刷新记录 / 维护设置 | MaintenancePage 同形 | 已做 |
| 左右分栏：维护项目清单（点选联动筛选）+ 执行记录 | MaintenanceSummary / MaintenanceRecords | 已做 |
| 记录筛选：维护项 / 触发方式 / 结果 / 关键词（300ms 防抖）/ 重置 | 已做，翻页越界回退 | 已做 |
| 明细弹窗（逐项结果、原因、重试失败项 / 单项重试） | MaintenanceDetailDialog | 预热明细写入账号、模型、结果和耗时，重发需另行确认 |
| 维护设置弹窗（间隔校验、跟随软件计划、冷却；`autoUpdate` 只读未启用） | MaintenanceSettingsDialog（不给 `autoUpdate` 开关，只显示「未启用（当前版本仅检查并报告可更新）」） | 已做（autoUpdate 为诚实降级） |
| 20s 静默轮询 + 可见性刷新；执行中 2s 快轮询 | 已做（document.hidden 跳过） | 已做 |
| 刷新失败保留旧数据并标历史时间 | 已做，不冒充最新 | 已做 |
| 保留期/最大条数说明；不展示密钥令牌 | 来自后端 retentionDays/maxRecords | 已做 |
| 账号预热（`accountWarmup`） | `GET/PUT /api/maintenance/warmup/config`、`POST /api/maintenance/warmup/manual` | 账号页单项及批量预热，维护页手动运行、四种排期、筛选与明细。通用任务运行和一键重试未实现（明确非目标 / 架构差异），避免绕过账号与额度确认 |
| 维护页「额度查询调度」与网关设置 | 有本地账号调度器时共用全局策略编辑器。未启用或能力未知时只显示说明 | 仅已授权的账号跟随全局，禁用账号始终跳过 |
| AIGX 自有：插件目录快照 + 离线文件检查 | `<details className="maintenance-advanced" open>`，默认展开（e2e-browser 依赖） | 保留 |

## 维护任务集合对照（`ALL_TASKS`）

- **A2A v3.7.6 `core/maintenance/mod.rs:25`**（6 项）：
  `[credentialMaintenance, accountWarmup, modelRefresh, updateCheck, pluginCatalogCheck, magpiePluginCheck]`
- **AIGX `src/maintenance/mod.rs` `ALL_TASKS`**（6 项）：
  `[credentialMaintenance, modelRefresh, updateCheck, pluginCatalogCheck, magpiePluginCheck, installedScriptCheck]`

| A2A 任务 | AIGX 对应 | 诚实结论 |
|---|---|---|
| `credentialMaintenance` | `credentialMaintenance`（`CREDENTIAL`） | 已做（5 个刷新未确认错误码防重放标 invalid） |
| `accountWarmup` | `provider_accounts/warmup.rs` 及 `warmup/schedule.rs` | 独立于通用间隔任务。概览返回 `warmup`，复用维护记录、筛选及最新结果。仅支持本地运行器、已发布模型和已授权账号。 |
| `modelRefresh` | `modelRefresh`（`MODEL`） | 已做 |
| `updateCheck` | `updateCheck`（`UPDATE_CHECK`） | 已做 |
| `pluginCatalogCheck` | `pluginCatalogCheck`（`PLUGIN_CATALOG_CHECK`） | 已做（仅检查与报告可更新，不自动升级） |
| `magpiePluginCheck` | `magpiePluginCheck`（`MAGPIE_PLUGIN_CHECK`） | 已做（仅同步清单快照，不安装脚本） |
| （A2A 无此维护任务） | `installedScriptCheck`（`INSTALLED_SCRIPT_CHECK`） | **AIGX 自有真实任务**（检查已安装脚本插件更新，读插件中心真实安装清单）。它是 AIGX 的结构性多出项，**不是 `accountWarmup` 的替身**；`ALL_TASKS` 长度同为 6 纯属巧合，不代表任务集 1:1。 |

## 后端与诚实性闸门

1. 预热走专用入口。`src/maintenance/mod.rs` 单测 `account_warmup_requires_its_own_confirmed_entrypoint` 验证
   `!ALL_TASKS.contains(&"accountWarmup")` 与 `!is_maintenance_task("accountWarmup")`（后者同时是 `maintenance::execute` / `launch_async` 的入口闸门，`claim_and_record` 对非维护任务直接报错）。
2. **全局额度查询调度（`GET/PUT /api/usage-schedule`）无假保存**：
   - A2A 真实语义：`core/usage_query.rs` 心跳 sweep 过滤候选账号后调用 `schedule::select_due`（`core/usage_query/schedule.rs:199-200` 读 `usage_schedule_settings()`），按全局 `activeRecheckEnabled`（调用后补查）、`idleThrottleEnabled`（空闲降频）、`disabledMode`（已禁用账号策略）、`sharedEgressStaggerEnabled`（同出口错峰）决定到期账号并启动查询（账号 `scheduleMode=fixed` 可跳过全局策略）。
   - AIGX 在本地 SQLite 账号计划内应用策略，默认关闭。活跃期按本机对话尝试时间推算，空闲间隔按普通或共用出口区分，补查受滚动 24 小时预算限制。固定间隔账号不跟随。详见 [查询计划](PLUGIN-ACCOUNT-USAGE-JOBS-API.md)。
   - 维护总览返回 `usageScheduleAvailable`，进入编辑器时重新读取 `workerAvailable`。未启用时拒绝非空补丁，已启用时校验可执行字段并与账号任务同库保存。禁用账号仅支持跳过，不能修改为降频或跟随。
3. **`autoUpdate: true` → 400 诚实降级**：
   - `src/scheduled_tasks/mod.rs` `configure`：`patch.auto_update == Some(true)` 直接 `Err("…不支持自动升级：当前版本仅检查并报告可更新…")`。
   - `src/api/admin/scheduled_tasks.rs` `configure_handler`：`configure` 的 `Err` 映射 `error_response(&message, StatusCode::BAD_REQUEST)`；非布尔 `autoUpdate` 也返回 400。
   - UI：`MaintenanceSettingsDialog.tsx` 不渲染 `autoUpdate` Switch，只读显示「未启用（当前版本仅检查并报告可更新）」。
   - 既有实测：`tests/e2e/plugin-lifecycle.mjs:1466-1467` 断言 `PATCH /api/scheduled-tasks/pluginCatalogCheck {autoUpdate:true}` 返回 400 且错误含「不支持自动升级」。

## 守卫测试

- `frontend/src/pages/maintenance/a2a-parity-contract.test.tsx`：A2A 可见区块与数据流语义、无伪造数据、`maintenance-advanced` 默认 `open`；本轮新增 3 项诚实性契约断言：
  1) `MaintenancePage` 不含 `UsageScheduleDialog` 可保存入口且含诚实说明，后端 `usage_schedule.rs` 拒绝非空补丁（400）；
  2) `accountWarmup` 通过专用配置和执行接口接入，通用运行入口仍拒绝预热，`installedScriptCheck` 保持独立。
  3) `autoUpdate:true` 的 Rust 拒绝分支 + handler `BAD_REQUEST` 映射 + UI 无开启开关 + E2E 400 断言锁死。
- `frontend/src/pages/maintenance/maintenanceWave4.test.tsx` 检查无调度器时不显示可保存入口，有调度器时按需读取。`BalanceQuerySchedulePanel.test.tsx` 覆盖共用出口间隔、输入校验、仅保存差异与未确认时保留草稿。
  注：`UsageScheduleDialog.tsx` 文件本体未在任务允许修改清单内，现已无任何页面引用（orphan），可由 lead 在统一提交时决定删除。
- `src/maintenance/mod.rs` 单测：`task_constants_match_scheduled_tasks`（精确核对 AIGX 6 项数组）+ `account_warmup_requires_its_own_confirmed_entrypoint`。
- `src/api/admin/usage_schedule.rs` 单测：`non_empty_patch_is_rejected_without_consumer`（合法非空补丁全拒绝，空补丁幂等放行）。
- 其他既有守卫：`frontend/src/pages/scheduled/a2a-parity-contract.test.tsx`。
- i18n：新增 1 条页面常驻说明文案，已同步写入 `zh.json` / `en.json` / `zh-Hant.json`。

## 调度预设与账号入口

账号页工具栏、账号设置中的「查询」、自动维护和网关设置共用调度表单。选择预设只修改草稿，支持撤销，保存时只提交有变化的参数并核对回执。关闭弹窗再打开会重新读取。

| 预设 | 活跃窗口 | 补查间隔 | 落账缓冲 | 空闲间隔 | 共用出口空闲间隔 | 错峰 |
|---|---|---|---|---|---|---|
| 智能调度 | 10 分钟 | 60 秒 | 10 秒 | 10 分钟 | 15 分钟 | 10 秒 |
| 防风控优先 | 10 分钟 | 120 秒 | 10 秒 | 20 分钟 | 30 分钟 | 20 秒 |
| 固定间隔 | 关闭动态调整，保留原参数 | 关闭 | — | 关闭 | 关闭 | 关闭 |

账号单独选择固定间隔时使用已授权计划，不随全局预设改变。自动查询关闭时仍可停止旧计划。修改账号配置导致绑定版本变化时需重新核对，不自动迁移授权。

## 预热运行边界

- 仅支持管理员显式确认的具体账号和模型。候选来自已发布别名，核对租户、账号版本、凭据代次、来源摘要、路由及模型版本。排期不自动纳入新账号。账号或路由变化后需要重新确认。
- 每批至多 64 个账号与模型组合，串行运行。每次发送一条短对话，最多请求 16 个输出 token，可能消耗上游额度。执行记录不包含请求提示词、回复、令牌或原始用量响应。排期配置需要保存提示词，请勿填写敏感信息。
- 默认关闭。按周、按天使用服务器本地时间，按小时使用经过的小时数。满额触发依赖最近一小时的用量快照，再读取最新用量复核分组和周期，发送前持久化冷却状态。未配置用量查询且没有近期读数时不会自动唤醒账号。
- 自动执行先原子领取时段，过期超过两分钟的周期任务不会追发。停用后待发送项在发送前复核，已发出的请求无法撤回。手动请求的重复提交保护限于当前实例最近 1024 个请求标识。收到非空对话回复与确认额度回查是两个独立结果。
