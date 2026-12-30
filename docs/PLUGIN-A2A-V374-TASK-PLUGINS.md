# Agent2API v3.7.4 定时任务插件（scheduled_task）后端 parity 盘点

范围：AIGX 后端定时任务插件实例层（`src/plugin_package/task_plugins/`）、
管理面 API（`src/api/admin/plugin_catalog/task_jobs.rs`）、启动调度
（`src/app/bootstrap.rs`）与 QuickJS 运行器接口（`src/plugin_runtime/`）。
参考基线：A2A v3.7.4
`server/src/server/core/task_plugins/{types,store,scheduler,sandbox,sandbox_bridge,captcha,cron_schedule}.rs`
与 `api/{task_plugins,task_jobs}.rs`（本机抽取 `D:/tmp/a2a-374`）。

## 1. 结论摘要

| 能力 | AIGX 状态 | 证据 / 说明 |
| --- | --- | --- |
| 单文件 `.js` 头部 `@agent2api-task-plugin` 解析/归一化/序列化 | 已实现 | `task_plugins/types.rs`：id/name/version、defaultCron/Timezone/Timeout、permissions（domains 归一去重、notify/captcha）、fields≤64（8 种控件/联动条件/select 选项）、actions≤16、statusFields≤16、256KB 上限 |
| 任务 ZIP 安装与签名审批 | 复用插件中心（未改） | `center` 的 `scheduled_task` / `task-script-v1` 审批与 `ArtifactStore`；运行前 `resolve.rs` 重新校验 center 审批、模块摘要、header 身份与 id/version |
| 单文件 `.js` 导入/编辑（停用草稿） | 已实现（草稿不可运行） | `drafts.rs`：`plugin_task_draft:v1:<id>` 存单文件脚本版本；`POST /api/task-plugins` / `/import` 仅生成停用草稿，`PUT /api/task-plugins/:id` 带 `expectedRevision`（过期 409）；草稿不进 `plugins`、不被 `resolve_enabled_plugin` 解析、不会被调度；安装/审批仍走插件中心 ZIP 制品 |
| 调度模板导入/导出 | 已实现（仅 Cron/时区/超时/插件身份） | `GET /api/task-jobs/:id/template` 不含任务参数、密钥、运行结果或历史；`POST /api/task-jobs/template/validate` 白名单校验并返回停用草稿预填（`enabled:false`）与插件可用性（未安装/已停用/运行器未就绪/版本不一致） |
| `ctx.form` / `ctx.task` | 已实现（driver 注入） | `driver.rs` 传 `form` 与 `task{id,name,pluginId,trigger,action,triggerTime}`；runtime 补默认值 |
| `ctx.http`（domains 白名单/公网 DNS/2MB 响应/逐跳重定向） | 由 plugin-runtime 负责 | `host.rs` 任务 HTTP 白名单/公网 DNS/2MB 上限已存在；3xx 逐跳重验、响应头小写合并与 setCookies parity 在 plugin-runtime `fix/backend-runtime-gaps` 分支实现 |
| `ctx.storage`（每任务 256 键/256KB/加密持久化） | 驱动与存储已实现；依赖 runtime capture_state | `store.rs` 用 `crypto::secret`（AES-256-GCM `enc1:`）保存 `storage_enc`；`driver.rs` 按冻结契约传 `initial_storage` 并消费 `aigx_task_state.storage/storage_dirty`；未返回信封时如实标记 `storageUpdated=false` 且不伪造持久化 |
| `ctx.notify.send` | 权限声明可解析；发送 fail-closed | 未声明 → runtime `forbidden`；已声明 → `{sent:false,reason:"notify_host_not_configured"}`（不伪造已发送）。真实通知通道未接线 |
| `ctx.captcha.solve` | 权限声明可解析；求解 fail-closed | 未声明 → `forbidden`；已声明 → `host_missing`（无交互式租约/真实求解引擎）。不做伪造求解 |
| `ctx.crypto` / `ctx.sleep` / `ctx.log` / `console` | 已有（runtime）+ driver 回收日志 | runtime 任务沙箱已实现；`driver.rs` 消费 `aigx_task_state.logs` 为 `[level] message` 行（≤100k 字符）写入运行记录 |
| 脚本返回值归一化（message≤1000 / level / status≤16 项≤120 字 / qrText≤2048→SVG data URL / imageDataUrl 白名单≤2MB / patchForm≤32） | 已实现（driver） | `driver.rs::apply_script_return` + `render_qr_svg_data_url`；不安全图片 data URL 被丢弃 |
| 5 秒调度 tick | 已实现 | `scheduler.rs::spawn_scheduler` / `worker_tick`，bootstrap 在 checkin worker 后启动 |
| 5 段 Cron + IANA 时区（croner + chrono-tz） | 已实现 | `types.rs::validate_cron/validate_timezone/next_run_ms/preview_next_runs`；`POST /api/task-jobs/cron-preview` 预览最多 5 次 |
| 到期前推进 `next_run_at`、单任务互斥 | 已实现 | `store.rs::claim_due_job` 在 `FileStore::mutate` 内原子校验并推进；`scheduler.rs::acquire_run` 单任务运行表；手动/排程/动作/停止共用 |
| 插件停用/未安装/审批失效跳过 | 已实现 | `worker_tick` 解析失败直接跳过且不推进 `next_run_at`；排程执行前 `resolve_enabled_plugin` fail-closed |
| 手动执行 / 停止 / 自定义按钮动作 | 已实现 | `POST /api/task-jobs/:id/run|stop|action`；动作必须在插件声明内，草稿覆盖值不落库、空 secret 草稿不清除已存 secret；动作运行记录不更新任务 last_run 字段 |
| 运行记录（每任务保留 50 条、输出 100k 字符、错误 16k） | 已实现 | `store.rs::mark_run_started/mark_run_finished/prune_runs/list_runs`；新到旧分页 limit 1..100 |
| 失败语义 / 不确定状态 / 不自动重试 | 已实现 | `driver.rs` 将 `timeout`/`cancelled`/`worker_crashed`/`protocol` 记为 `uncertain`；其余明确失败记 `failed`；调度器不自动重试；启动恢复把残留 `running` 置为 `uncertain` 并写「服务重启，执行已中断（结果不确定，不自动重试）」 |
| 补签 / 错过补跑（catch-up） | 不支持（明确） | 到期任务由 `claim_due_job` 从当前时刻计算下一次，不补跑错过的多个周期；`next_run_at` 落后的任务最多执行一次后前移。与 A2A 调度器行为一致，不做隐式补签 |
| 活动 / 奖励能力声明 | 未扩展（保持只读隔离） | 管理端签到 `activity-capability` 仍为只读参考；任务插件不提供通用奖励领取端点，也不因 `ctx.claims`/`tasks` 声明获得执行授权 |
| 编辑器试跑（`preview_plugin`） | 未实现 | AIGX 只允许执行插件中心审批通过的已安装脚本；不做浏览器提交脚本的试跑入口 |
| 代理绑定（`proxyId`） | 不支持（明确拒绝/省略） | 任务实例 API 不接受 `proxyId`，响应带 `proxy_supported:false`；不把未接线的代理选择伪装成支持 |
| 客户 `/api/checkin` 钱包签到分离 | 保持不变 | 任务插件子系统只写 `plugin_task_job/v1:*`、`plugin_task_run/v1:*` 与管理面 `/api/plugins/task-*`，不触碰 `user::checkin`、钱包额度、兑换码或订单；WorkBuddy 国际 host activity 限制仍由签到契约测试固定 |

## 2. 数据与加密

- 键空间：`plugin_task_job:v1:<job-id>`（`JobRecord`）与
  `plugin_task_run:v1:<job-id>:<run_id:020>`（`TaskJobRun`），存于现有
  `FileStore`，无新表/迁移。
- 任务 id 形如 `job-<unix_ms>-<8hex>`，入口校验字符集与长度，防止任意输入
  成为键前缀边界。
- `secret`/`password` 字段不进入 `values`；保存时加密为 `enc1:` 信封
  （`crypto::secret::seal_secret`，AES-256-GCM，`account.key` 存于 data_dir），
  读取仅返回 `savedSecrets: {key: true}`。`clearSecrets` 可显式清除；更新时
  为空字符串的 secret 保持原值。
- `ctx.storage` 快照使用同一 `enc1:` 信封存于 `storage_enc`；解密严格，损坏
  或密钥不匹配时拒绝执行（记明确 failure `corrupt`），不当作“无存储”继续跑。
- 所有 job 记录读改写使用 `FileStore::mutate`，避免调度推进、手动编辑与运行
  结束互相覆盖 `storage_enc`/`next_run_at`/`status_summary`。
- 副本 `duplicate` 只复制明文 `values` 与调度配置，不复制加密凭据、storage
  快照、状态摘要与历史，默认停用。

## 3. 管理面 API（全部管理员鉴权 + 本地 SQLite FileStore 门禁）

鉴权先于 body 解析；非本地 SQLite 或启用外部数据库时返回 503；响应带
`Cache-Control: no-store`。外层包装与插件中心/签到一致：
`{"success":true,"data":...}` / `{"success":false,"error":...}`。字段采用
A2A camelCase 命名。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/task-plugins` | 列出已启用且审批有效的 `scheduled_task` 插件元数据（从已批准脚本头部解析）；含 `archiveSha256/moduleSha256/runtimeReady/notifyChannel/captchaChannel`，并附 `drafts`（停用草稿列表，永不可运行）与 `installs`（插件中心 scheduled_task 安装状态，区分未安装/已停用/运行器未就绪） |
| `POST /api/task-plugins` ≡ `POST /api/task-plugins/import` | `{rawScript}` 导入单文件脚本为停用草稿（只接受 `rawScript`，拒绝 `values`/`secrets`/`zipBase64` 等其它字段）；不安装、不审批、不执行 |
| `PUT /api/task-plugins/:id` | 编辑停用草稿 `{rawScript, expectedRevision?}`；rawScript 头部 id 必须一致；`expectedRevision` 过期返回 409；已审批启用插件不可直接编辑（409） |
| `DELETE /api/task-plugins/:id` | 删除整个停用草稿；已启用任务插件返回 409（请走插件中心停用/卸载） |
| `GET /api/task-plugins/:id/draft` | 读取停用草稿详情（含当前活动版本 `rawScript` 与版本列表；不含任务参数/密钥） |
| `GET /api/task-plugins/:id/export` | 导出单文件脚本。仅包含头部声明与脚本体，排除任务参数、密钥与运行结果 |
| `GET /api/task-plugins/:id/export-zip` | 导出可重新导入的任务插件包，包含 `pack.json`、`script.js` 和可选图标 |
| `POST /api/task-plugins/:id/versions/:version/activate` | 切换草稿当前版本（草稿仍不可运行） |
| `DELETE /api/task-plugins/:id/versions/:version` | 删除草稿指定版本；最后一个版本返回 409（需删除整个草稿） |
| `POST /api/task-plugins/parse` | `{rawScript}` 只读解析/归一化单文件脚本，返回 `plugin` 与归一化 `rawScript`；不安装、不执行 |
| `GET /api/task-jobs` | 列出任务实例（运行中的任务 `lastStatus` 呈现为 `running`） |
| `POST /api/task-jobs` | 新建任务 `{pluginId,name,cronExpression,timezone?,timeoutSeconds?,enabled?,values?,clearSecrets?}` |
| `PUT /api/task-jobs/:id` | 整体更新；只含 `enabled` 时按内联启停处理；不能更换所属插件 |
| `PATCH /api/task-jobs/:id` | `{enabled}` 内联启停并重算 `nextRunAt`（`POST` 同义别名，兼容 A2A 客户端） |
| `DELETE /api/task-jobs/:id` | 先尝试停止，再删除任务与运行记录 |
| `POST /api/task-jobs/:id/run` | 立即执行（与排程共用互斥/去重/记录） |
| `POST /api/task-jobs/:id/stop` | 取消运行中任务（结果记 `uncertain`） |
| `POST /api/task-jobs/:id/action` | `{actionId,values?}` 触发插件声明动作 |
| `POST /api/task-jobs/:id/duplicate` | 复制为停用副本（无凭据/存储/历史） |
| `GET /api/task-jobs/:id/runs?limit=` | 运行记录新到旧（默认 30，最大 100） |
| `DELETE /api/task-jobs/:id/runs` | 清空运行记录 |
| `POST /api/task-jobs/validate-cron` | `{cronExpression,timezone?}` 校验并返回后续 3 次执行时间（无效时 400） |
| `POST /api/task-jobs/cron-preview` | `{cronExpression,timezone?,count?}` 校验并预览最多 5 次执行时间；无效时 200 `{valid:false,error}`（与 A2A 一致） |
| `GET /api/task-jobs/:id/template` | 导出调度模板（仅 `schema/kind/pluginId/pluginVersion/cronExpression/timezone/timeoutSeconds`；不含任务名、参数、密钥、运行结果或历史） |
| `POST /api/task-jobs/template/validate` | 白名单校验调度模板（拒绝 `values`/`secrets`/结果等其它字段），返回停用草稿预填（`enabled:false`）与插件可用性（`ready`/`runner_not_ready`/`disabled`/`not_installed`）及 `versionMismatch` |

两个导出接口都接受可选的 `version` 和 `draft` 查询参数。省略版本时使用活动版本。
`draft=true` 只查草稿，`draft=false` 只查已安装插件。指定来源下找不到目标时返回 404。
旧链接未指定来源时仍优先查找同 ID 草稿。两种响应都包含实际的 `draft` 与 `version`。
前后端分离升级时请先更新服务端。旧版 ZIP 响应缺少来源标记，新页面会拒绝该下载，以免导出同名草稿。

路径与 A2A v3.7.4 对齐：`/api/task-plugins*`、`/api/task-jobs*`。A2A 中
商店安装（`/install-store`）、编辑器试跑（`/preview`）、验证码租约（`/captcha/*`）
与 `/{id}/permissions` 在本实现中不提供：安装/审批仍由 AIGX 插件中心统一负责，
未声明能力保持 fail-closed（见第 6 节）。

### 任务插件草稿与调度模板（组 5a）

- **导入/编辑只生成停用草稿**：`POST /api/task-plugins`（或 `/import`）与
  `PUT /api/task-plugins/:id` 复用 `TaskPluginView::parse_script` 头部校验，
  把规范化单文件脚本写入 `plugin_task_draft:v1:<id>`；每次读取重新解析校验，
  坏草稿 fail-closed。草稿**不是**插件中心 install，不出现在 `plugins` 数组中，
  `resolve_enabled_plugin` / 调度器永远不会解析到它。
- **密钥不泄露**：草稿只存脚本头部与脚本体；任务参数、加密密钥、`ctx.storage`
  快照与运行历史仍在 `TaskStore`，导入/编辑/导出/模板接口都不读取它们。
  导出只返回 `{filename,content,sha256,version,draft,approvalRequired,runnable}`。
- **版本管理**：同一草稿可保存多个 `version`，`expectedRevision` 做乐观锁
  （过期 409）；切换/删除版本只改草稿；删除最后一个版本返回 409。已审批启用
  的插件不可直接编辑（409），需在插件中心按来源审批更新。
- **调度模板**：只包含 `schema/kind/pluginId/pluginVersion/cronExpression/
  timezone/timeoutSeconds`；导入校验后只预填**停用**任务草稿（`enabled:false`），
  不执行脚本；插件不可用时明确区分未安装/已停用/运行器未就绪，且草稿不能保存/运行
  （能存停用草稿不等于能运行）。
- **状态区分**：任务与运行记录区分 `失败`（failed/error）、`结果未知`
  （uncertain 且非 cancelled，例如进程中断）、`已停止`（uncertain +
  failureCode=cancelled）、`执行中`（running）；结果未知不自动重跑。
- **与 5b 的边界**：维护页的原生目录检查 / 喜鹊清单刷新 / 已安装脚本版本检查
  归 5b；5a 只负责任务插件草稿、调度模板与对应后端路由。

OpenAPI 自描述与路由门禁：`src/api/admin/openapi.rs` 的
`paths_settings_ops()` / `real_admin_routes()` 已同步登记全部新路径；
`tools/extract_routes.py` 报告 ROUTE-GATE OK（505 真实路由 / 475 文档 / 34 豁免，A–G 均为 0）。

## 4. 运行器接口冻结契约（与 plugin-runtime）

`driver.rs` 通过 `PinnedLease::invoke` 调用 `onSchedule`/`onAction`：

请求 `params`：

```json
{
  "action": "<id 仅 onAction>",
  "form": { "...": "merged defaults + plain values + decrypted secrets + draft overrides" },
  "task": { "id": "<job>", "name": "...", "pluginId": "...", "trigger": "schedule|manual|action", "action": null, "triggerTime": "<RFC3339>" },
  "initial_storage": { "k": "v" },
  "capture_state": true
}
```

`capture_state=true` 时 runtime 返回：

```json
{
  "aigx_task_state": {
    "storage": { "k": "v" },
    "storage_dirty": true,
    "logs": [{ "level": "log|info|warn|error", "message": "..." }]
  },
  "result": "<脚本返回值>"
}
```

- 发送前校验 lease：`PluginFamily::QuickJsTask`、版本等于审批活动版本、
  `package_digest` 等于审批归档 `archive_sha256`；不匹配直接 fail-closed。
- `InvocationRequest.timeout` 取任务 `timeoutSeconds`（1..=300）；外层再加 5s
  兜底超时并调用 `CancelHandle::cancel`。
- `capture_state` 信封缺省/旧 runtime 返回裸值时，driver 仍按 A2A 规则归一化
  脚本返回值，但 `storageUpdated=false`，不写入 storage（不伪造持久化）。
- 真实落地依赖 plugin-runtime 分支 `fix/backend-runtime-gaps`
  （commit `534113743`，字段与本文冻结契约一致，无偏差）：initial_storage 注入、
  capture_state 信封、ctx.task 默认值/补齐、request.timeout 透传与
  `timeout_ms`、task HTTP 3xx 逐跳重验/响应头合并；IPC `RunPayload::Task`
  与进程内 QuickJS 两条路径均通过 `TaskStateOverlayBridge` 输出同一信封。
  本分支的 `driver.rs` 已按冻结字段实现，未重复修改 `src/plugin_runtime/*`。

## 5. 测试

Rust 单测（`#[cfg(all(test, feature = "sqlite-kv"))]`，`types`/`driver`
纯函数单测为 `#[cfg(test)]`）：

- `types.rs`：头部解析/归一化/域名去重/非法声明拒绝/单文件往返；
  5 段 Cron 与 IANA 时区校验、UTC 与 Asia/Shanghai 下次执行计算、预览序列。
- `driver.rs`：capture_state 信封拆分 logs/storage/result、裸值不声明存储更新、
  不安全 image data URL 丢弃与 status 截断、缺失 runner fail-closed
  （`not_ready` 且非 uncertain）。
- `store.rs`：secret 加密不落明文、空 secret 更新保留与 clearSecrets 清除、
  到期原子 claim 仅一次、单任务 50 条运行记录裁剪、action 不覆盖 last_run、
  启动恢复 running→uncertain 与 next_run 重算、duplicate/delete、损坏密文 fail-closed。
- `scheduler.rs`：手动执行持久化状态/存储/日志与 form 合并、超时 uncertain 不自动
  重试、动作草稿覆盖（空 secret 不清除）且不改 last_run、未声明动作拒绝且不写运行
  记录、单任务互斥与停止取消、插件未启用时调度跳过且不推进 next_run。
- `resolve.rs`：未安装插件 fail-closed（Conflict）与空列表。

真后端 e2e（`tests/e2e/task-plugins.mjs`，由 `run-browser-e2e.mjs` 在
`verifyLocalQuickJsZip` 之后调用，需 `target/debug/aigx` 与 Python 打包工具）：

- 本地签名 `task-script-v1` ZIP → 插件中心审批/启用 → `GET task-plugins`
  元数据与 `runtimeReady`；`parse-script` 只读解析；`cron-preview` 校验/拒绝；
- 创建含 password 字段的任务（secret 不出现在任何响应/记录），启用后连续
  两次手动执行验证 `ctx.form`、`ctx.task.trigger`、加密 `ctx.storage` 跨次持久化
  （count 1→2）、captured log 进入运行记录与 `statusSummary` 合并；
- 声明动作 `echo` 使用草稿覆盖且不改任务 last_run 字段；
- 慢任务手动执行触发 409 并发保护、停止后 outcome/run/job 均为 `uncertain`
  （`failureCode=cancelled`）；复制不带 secret；清空/删除与卸载清理。

本分支本地已验证（按约定不做本地 cargo 编译）：
`cargo fmt --all -- --check` 通过；route gate `ROUTE-GATE OK`；
`node --check tests/e2e/task-plugins.mjs` 与 `node --check tests/e2e/run-browser-e2e.mjs` 通过。
Rust 编译/单测与真后端 e2e 由 CI / 独立验收在合入 plugin-runtime 分支后执行。

## 6. 明确未支持与其原因

1. **真实通知/验证码通道**：`ctx.notify`/`ctx.captcha` 需要管理员配置的
   外部通道或交互式租约 UI；当前仅解析声明并保持 fail-closed，不伪造成功。
2. **代理选择**：AIGX 任务宿主的 HTTP 桥未接入任务的出口代理绑定；API 不暴露
   `proxyId`，避免半死字段。
3. **编辑器试跑**：只允许执行插件中心审批通过的已安装脚本；不提供浏览器提交
   脚本直接执行的试跑入口。
4. **补签/补跑**：A2A 调度器本身不做错过周期的补跑；AIGX 同样只从当前时间
   推进 `next_run_at`，`uncertain` 结果留给管理员显式重试（不会自动重跑）。
5. **活动/奖励领取**：保持只读 `activity-capability` 参考证据，不新增通用
   奖励或 `claims/tasks` 执行路径；客户 `/api/checkin` 钱包签到完全独立。
6. **原包实测**：仓库不含 A2A 原任务插件包字节；e2e 使用合成 inert 脚本，
   不把合成结果当作原包运行证据。
7. **ZIP 任务插件包导入**：草稿导入只接受单文件 `rawScript`；提交 `zipBase64`
   返回 400。ZIP 安装仍走插件中心来源审批。
8. **在线编辑已审批启用插件**：已审批启用的插件不能直接编辑（409）；草稿与审批
   链路分离，草稿必须经插件中心来源校验与审批后才会成为可运行插件。
