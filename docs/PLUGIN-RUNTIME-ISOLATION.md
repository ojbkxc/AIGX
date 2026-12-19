# 插件隔离运行器与 A2A v3.7.2 兼容面（P3）

状态：运行器实现已落在 `src/plugin_runtime/` + 隐藏 worker 模式
`--internal-aigx-plugin-worker-v1`；**尚未接入客户路由**，也不代表任何原始
插件包已通过兼容验收。基线对齐 [Agent2API v3.7.2]
(https://github.com/aimod-cc/Agent2API/tree/d11b649bac0042cc5afbe8e0b36de5fedfd6f8db)
(`d11b649bac0042cc5afbe8e0b36de5fedfd6f8db`) 与
`agent2api-provider-protocol` v3.4.0。设计与兼容面还需 CI 与真实原包验收。

## 1. 实际支持的插件形态与证据等级

`src/plugin_runtime/compat.rs` 的 `compatibility_matrix()` / `snapshot()` 是
唯一的兼容台账，明确 `runtimeAuthorized=false`，区分运行器实现与原始包证据：

| family | 运行器实现 | 原始包证据 | 结论/阻塞 |
| --- | --- | --- | --- |
| `agent_wasm` | wasmtime ABI v1 宿主：仅允许 `agent2api::call/read` 导入、导出校验、`a2a_message_limit`、fuel/memory/table/timeout/cancel、mediation | 原包 ZIP/WASM 字节不在仓库/本机；仅离线 CI 摘要证据 | `runner_implemented_original_blocked`；真实账号登录/模型/路由未验收 |
| `web_wasm` | 同上 + Web 家族策略、session/origin 控制 | 同上，仅离线只读预览证据 | `runner_implemented_original_blocked`；原包取消/流关闭未验收 |
| `quickjs_task` | QuickJS-NG 沙箱：32 MiB 内存、512 KiB 栈、中断超时、域名/通知/验证码声明、桥接 `ctx.*` | 仅有 3881fba `script.js` 源码预览，未固定任务 ZIP 摘要 | `runner_implemented_original_blocked`；调度/存储/租约由 P5 集成 |
| `local_collector` | 零网络 Wasm 宿主、四类只读能力、`PathGuard` 根目录、只读 SQLite（`sqlite-kv` feature） | 仅 `pack.json` 清单证据，原 ZIP 摘要未固定 | `runner_implemented_original_blocked`；原采集器扫描待 CI 准备合成日志目录 |
| `magpie_provider_script` | **无运行器**：AIGX 没有固定 Bun 可执行文件/脚本宿主，进程内执行被禁止 | 仅离线 npm 摘要与配置元数据 | `blocked` |

`unsupported_samples()` 明确列出 A2A v3.7.2 已拒绝的 CodeArts
`agent2api-wasm-codearts`（已退役 `credential.codearts-refresh.v1`）与
Magpie 中间件/页面扩展 `@magpie-community/middleware-session-title`。
合成测试模块只验证宿主行为，**从不**计为原始包证据。

## 2. 按需隔离与权限边界

- **独立进程**：`ProcessRunner` 每次调用启动当前可执行文件的隐藏 worker 模式，
  `env_clear()`、stdin/stdout 管道、`stderr=null`、Unix `current_dir("/")` /
  Windows 临时目录、`kill_on_drop(true)`；worker 不接触网关状态、数据库或环境凭据。
- **默认拒绝权限**：`PermissionPolicy` 从 `pack.json` + `wasm.json` / 任务头
  `permissions` 构建；未声明能力/来源/根目录一律拒绝。Provider 宿主只实现
  `clock`、`runtime.*`、`random`、`http.*`(仅 https + 声明 origins + 公网 DNS
  检查、不跟随重定向)、`stream.*`(需事件 sink + `chat.stream.v1`)、只读注入
  `account.get`；声明 `accounts.cas.v1` 且携带 InvocationContext 时
  `account.update` 走服务端账号库 CAS（`SealedProviderAccountBook::update_credential_material`），
  `state.*` 仍返回 `unimplemented`，文件/环境/凭据访问在结构上不存在。Task 宿主限制 `domains<=32`（禁止私有/回环/本机名）、
  storage 256 键/256 KiB、HTTP 2 MiB、notify/captcha 必须声明且未配置宿主时
  永不伪报成功。Collector 宿主离线、`PathGuard` 拒绝 `..`、相对路径、符号链接
  逃逸与字符串前缀伪兄弟目录，SQL 仅 SELECT/WITH、无注释/分号/写关键字，必要时
  复制 WAL/SHM 到临时快照只读查询。
- **资源配额与清理**：`ResourceLimits` 按家族给出内存/表/栈/fuel/超时/消息/
  宿主调用/输出/并发上限；Wasm 使用 `ResourceLimiter` + `StoreLimits` +
  `fuel_async_yield_interval`；worker 超时/取消/协议错误时父进程杀掉并回收子进程；
  in-process Wasm drop future 取消执行，QuickJS 通过 interrupt handler 与 watchdog
  中断并终止任务线程。原生网关请求路径完全不经过此模块。
- **主库/环境隔离**：运行器不写主库，不修改进程环境；collector 临时快照用完即删；
  日志为有界内存环（64 KiB）。

## 3. 主机 IPC、握手、心跳与状态机

`src/plugin_runtime/ipc.rs`：`u32 BE 长度 || JSON 对象`；控制帧 64 KiB、数据帧
按消息上限缩放并硬封顶 256 MiB；`deny_unknown_fields`；协议版本 1。

- 父→子 `hello{protocol,nonce}` → 子→父 `hello_ack{protocol,nonce}`（5 s 握手超时）。
- `run` 携带完整 `RunJob`（policy/limits/payload）；worker 经 `host_call` 发起宿主
  调用，父进程按策略授权后回 `host_reply`（只允许一个 result/error）；stream 经
  `stream`/`output`/`terminated` 或 `failed` 结束；`heartbeat` 每秒一次，父进程
  10 s 静默即超时。
- `ExecutionTracker` 禁止重复/零 call id、超上限宿主调用、output 后 host_call/
  stream、未完成宿主调用即 terminated、terminal 之后再发任何帧、worker 发送
  parent-only `host_reply`。取消/超时/崩溃均终止并回收 worker。
- IPC 单元测试覆盖编解码、截断/超长、坏 nonce、坏 ack、静默、顺序与宿主调用限制；
  `tests/plugin_runtime_worker_process.rs` 启动真实 `aigx` 二进制验证握手、QuickJS
  任务往返与坏协议拒绝。

## 4. 版本固定、健康与失败隔离

`RunnerRegistry`（`src/plugin_runtime/registry.rs`）：

- `global_registry()` 提供进程级 `OnceLock<RunnerRegistry>` 单例；bootstrap 在
  安装/激活 pinned runner 后调用方即可 `acquire`，未安装插件返回 `not_ready`，
  不会自动加载任何包；
- `install(plugin_id, version, generation, runner)` + `activate(...)`；`acquire()`
  返回 `PinnedLease`，绑定 plugin id/version/generation/pinned runner；
- 升级只影响新 `acquire()`；旧 lease 继续旧版本，最后一条旧 lease drop 后回收；
- `disable` 立即阻止新 acquire，已开始 lease/流可排空；`enable` 恢复；
- 连续基础设施失败（`worker_crashed`/`timeout`/`protocol`/trap/fuel/memory/stack/
  host_call）达到阈值进入 `Failed` 冷却，拒绝新 lease 但不阻塞其他插件/原生请求；
  冷却后可半开探测，成功清零；
- `PluginRunner::package_digest()` 暴露 pinned 包 SHA-256：`ProcessRunner::new_wasm/new_task`
  默认是 wasm 模块或脚本字节摘要；集成层用 `ProcessRunner::with_package_digest(archive_sha256)`
  绑定到 P2 已批准版本的原始 ZIP `archive_sha256`（source lock），供鉴权/签到绑定核对。

## 5. P4 登录/续期与 P7 路由接口

统一入口：`plugin_runtime::registry::{RunnerRegistry, PinnedLease}` 与
`plugin_runtime::auth`（`ProviderAuthBinding`, `ProviderAuthCall`,
`invoke_provider_auth`, `parse_login_start`, `parse_login_poll`,
`renewal_token_from_result`）。

- 调用绑定：`ProviderAuthBinding{tenant_id, account_id, account_generation,
  plugin_id, plugin_version, package_sha256?, source_lock?}`（`tenant_id` 可为空：
  单租户签到调用只依赖 lease/generation/digest 围栏）；`invoke_provider_auth`
  校验 lease 的 plugin id/version/家族、可选 `package_sha256` 与 pinned digest 一致、
  方法白名单和登录参数 `flow`，并透传 `CancelHandle`/超时。结果携带 binding；
  `commit_allowed(current_generation, revoked)` 阻止迟到结果覆盖撤销/代次变化。
- 凭据只在服务端：worker 环境无凭据；父进程注入 `HostBridge`（如 P4 的
  server-side account store/AES-GCM 引用）处理 `account.get` 等宿主调用；返回值
  可能含凭据材料，调用方必须仅服务端持久化/脱敏，不得写日志或回传前端。
- 按次账号绑定：`InvocationRequest::with_context(InvocationContext{tenant_id,
  account_id, account_generation, source_lock})` 由 auth/checkin 适配器自动从
  `ProviderAuthBinding` 填充；`HostCallRequest.context` 把该上下文传到每个宿主
  调用（含 worker 进程经父进程监督转发的调用）。动态 `HostBridge` 可按
  `context.account_id` 从服务端账号库解析凭据记录并组合 `ProviderHost` 处理
  `http.*`/`stream.*` 等方法，无需为每个账号重建 runner。`checkin.claim` 等
  参数按 A2A 契约为 `{account: "<account_id>"}`，插件内部 `account.get` 由宿主
  按当前 invocation context 返回账号记录；凭据不进入 worker 环境变量/文件。
  lease 获取建议：`registry.acquire(plugin_id)` 后校验 `lease.version()` 与
  `package_digest()` 等于 `HostContext` 的版本/摘要，调用期间保持 lease，记账前
  `binding.commit_allowed(current_generation, revoked)`；取消句柄按调用创建
  `CancelHandle::new()` 并在请求中断/worker 关闭时 `cancel()`，超时/取消/worker
  错误映射为 Indeterminate（verify 映射 Unknown），不自动补签。
- A2A v3.7.2 方法契约（`agent2api-provider-protocol` v3.4.0）：
  - `login.start`：params `{provider, flow, account, method, payload, interaction,
    proxy, proxy_override}`；返回 `ProviderLoginStart{flow,url,instructions,
    poll_interval_ms,external_browser,allowed_hosts}`；
  - `login.poll` params `{flow}`；`login.callback` params `{flow,code,url?}`；
    `login.submit` params `{flow,interaction,inputs,captcha}`；返回
    `ProviderLoginPoll`（`{state:"pending",hint?}` / `{state:"done",account}` /
    `{state:"failed",message}`）；`login.cancel` params `{flow}` 返回 null；
  - `token.ensure` / `token.refresh` params `{account}`；返回 JSON 字符串 token 或
    `{token}`（`renewal_token_from_result` 兼容两形）；`token.expiring` 返回 bool；
  - `models.list` params `{account}` / `models.refresh` params `{account,force}`；
  - `account.normalize` params `NormalizeInput` → `{secret,public,identity,...}`；
    `account.view` / `account.identity` params `{secret}`。
- 账号目录管理接口（每次显式 POST 均绑定账号、原包证据及预期账号/草稿修订号）：
  - `.../catalog/inspect` 仅调 `models.list`，可查看静态数组或列表信封中的模型 ID，不写草稿、不证明远端已刷新。
  - `.../catalog/refresh` 调 A2A v3.7.3 的 `models.refresh`（`force: true`）。同一响应必须声明 `refreshed: true`、有等于实际条数的整数 `count`、`meta.remote: true` 及非负整数 `meta.refreshed_at`。仅此时更新私有草稿。未刷新、认证失败、静态结果等均不转而调用列表。
  - `.../catalog/sync` 保留旧 AIGX v1 调用约定：只调 `models.list` 并沿用既有远端快照证据校验。不会猜测插件方言，不会在两个方法间自动回退。三个端点均不授予路由或自动发布模型。
  - **CodeArts 0.1.3 尚不兼容**：[发布方的版本清单](https://github.com/ProvidersPlugin/Agent2Providers/blob/19df4babfbb6dde1ddc4dec74ce5cbbbbfa6286f/wasm/codearts/pack.json)与[权限清单](https://github.com/ProvidersPlugin/Agent2Providers/blob/19df4babfbb6dde1ddc4dec74ce5cbbbbfa6286f/wasm/codearts/wasm.json)声明 `http.codearts-session.v1`、`login.codearts.v1`、`sessions.v1` 与 `catalog.accounts.v1`；它不是上文的退役 Beta。AIGX 能识别声明并不表示宿主已实现专属会话能力，也不表示此版本的原始发布包已完成验证。
  - [A2A v3.7.3](https://github.com/aimod-cc/Agent2API/blob/f1f77a082ddfc76733e9c6980f1136a9388bad84/desktop-tauri/src-tauri/server/src/server/core/plugin_host/rpc.rs#L344-L358) 会在 `models.refresh` 前对选中的同一账号调用 `token.ensure`，失败即停止。AIGX 已有的显式 `token.refresh` 与通用目录刷新不是这个预检的替代品。接入仍需服务商授权的托管续期契约及受控宿主，不能回退到旧凭证桥、其他账号或静态目录。
  - 合成测试覆盖续期写入令凭证代际变化时，旧代际即使返回有效远端回执也不得产出新目录；显式重发才绑定同一账号的当前代际。它不执行 CodeArts 原包、不访问上游，不能作为登录、续期、签到或路由验收。
  - 参照：[A2A v3.7.3 提供商协议](https://github.com/aimod-cc/Agent2API/blob/v3.7.3/docs/provider-plugins.md) 和[同版本刷新收据消费实现](https://github.com/aimod-cc/Agent2API/blob/v3.7.3/desktop-tauri/src-tauri/server/src/server/core/plugin_host/rpc.rs)。
- P7 路由：`lease.invoke_stream(InvocationRequest{method:"conversation", params,
  timeout, cancel}, events)`；事件为 `Head/Chunk/Usage/Output/Terminated`，失败为
  `RuntimeFailure{code,message,retryable}`；`models.list` 用 `invoke`。请求绑定
  account/model/plugin version/route version 与凭据引用由路由层在 params/bridge 中
  传入；运行器不重试，取消/超时穿透至 worker。
- P5 签到：`invoke_provider_checkin` 允许 `checkin.claim`/`claim`/`claim.status`/
  `usage.query`（要求 binding `account_id` 非空），返回 `ProviderCheckinReport`
  经 `parse_checkin_report` 校验；`claim_decision()` 给出
  `Confirmed/Rejected/Indeterminate` 语义（`done` 视为已确认、`captcha` 永不自动解、
  `failed` 可重试但由 P5 账本决定）；`invoke_provider_checkin_readonly` 仅允许
  `claim.status`/`usage.query`，验证路径绝不发 `checkin.claim`。超时/取消/worker
  崩溃返回 `RuntimeFailure`，调用方必须映射为 Indeterminate 且不得自动重放副作用。

## 6. P3b 装配层、排空/卸载与账号解析适配器

`src/plugin_runtime/assembly.rs` 公开装配入口（不自动加载任何包）：

- `ApprovedRunnerInstall { plugin_id, version, generation, family, archive_sha256,
  module_sha256, policy, archive, module, bridge }` 与
  `install_approved_runner(&registry, install, activate)` /
  `install_approved_runner_global(install, activate)`：
  - 先校验 id/version/generation、`policy.family == family`；Magpie 无固定 Bun
    宿主，直接返回 `blocked`；
  - `archive_sha256`/`module_sha256` 归一化为小写 64 位 hex；读取包/制品字节
    （`ArtifactSource::Bytes` 或 `ArtifactSource::Path`，按家族封顶 24/16/2 MiB，
    拒绝符号链接、空文件、超限，读取采用有界 `take(limit+1)`）并重新计算
    SHA-256，与批准元数据不符返回 `blocked`，不修改 registry；无原包字节/路径
    同样 `blocked`，绝不激活或伪造包；
  - Wasm Provider 用 `ResourceLimits::provider(policy.memory_mib)`，Collector 用
    `ResourceLimits::collector(policy.memory_mib)`；QuickJS 任务校验 `TaskSpec`
    header 的 id/version/permissions 与批准元数据一致后使用
    `ResourceLimits::quickjs_task(default_timeout)`；
  - 通过后 `ProcessRunner::new_wasm/new_task(...).with_package_digest(archive_sha256)`
    绑定 P2 批准的 `archive_sha256`，再执行
    `RunnerRegistry::install_and_activate`（原子；失败不留半注册状态）或
    `install`（保持未激活，`acquire` 返回 `not_ready`）；返回
    `InstalledRunner{plugin_id,version,generation,family,package_digest,
    module_digest,isolated_process,activated}`。
  - QuickJS/Wasm 的所有 digest、header、policy 校验均在读取后、注册前完成；任何
    失败都不创建/激活 runner。
- 注册表生命周期入口（`RunnerRegistry` + 装配层包装
  `activate_runner/drain_runner/remove_runner/uninstall_runner`）：
  - `install_and_activate`：单锁内安装并激活；
  - `activate`：激活已安装版本并清除显式排空状态；旧当前版本有 lease 时标记
    Draining，空闲后回收；
  - `drain`：拒绝所有新 `acquire`，现有 lease 继续固定旧版本；返回
    `DrainOutcome::{Drained,Draining{active_leases}}`；显式排空在最后 lease 释放
    后**保留**已安装槽位，供 `activate` 恢复；`enable` 在排空期间恢复为
    Draining 状态；
  - `remove`：仍有活跃 lease 时返回 `conflict`（retryable），空闲时立即删除
    条目，不存在返回 `false`；
  - `uninstall`：阻止新租约/重装/重激活/重启用，全部版本标记 Draining；空闲时
    立即删除，否则返回 `UninstallOutcome{removed:false,active_leases}`，最后一条
    lease drop 时自动删除整个插件条目，随后可重新安装。`is_installed` 可查询。
- 服务端账号解析适配器：
  - `RuntimeAccountResolver::resolve_account(&InvocationContext) -> Option<Value>`；
  - `SealedProviderAccountBook` 约定：`eligible_provider(tenant_id, account_id,
    account_generation, source_lock)` 对应 P4 `bound_dispatch`（active +
    generation + 过期/来源资格）返回 provider；`sealed_credential_material(...)`
    对应 P4 `reveal_credential` 解封后的规范化账号 JSON（secret + public +
    identity）；任一失败/错误都 fail closed（返回 `None`），错误文本不得含凭据；
  - `SealedAccountResolver<B>` / `sealed_account_resolver`：要求 tenant_id、
    account_id 非空且 generation>=1；`build_runtime_account_record` 要求
    `secret` 非空、`id`/`provider`（若存在）与验证后的调用上下文/资格一致，生成
    `{id,provider,identity,secret,public[,desktop]}`；非 JSON 原始 token、缺失
    secret、不匹配 id/provider、非对象 public、超 32 KiB 等一律拒绝，错误信息
    不包含凭据材料；
  - `AccountResolvingHostBridge` / `provider_host_bridge(policy, accounts)`：
    只对声明 `accounts.cas.v1` 的 provider 家族、且携带 InvocationContext 的
    `account.get` 调用 resolver；缺失上下文/未声明能力/解析失败返回 `forbidden`；
    `account.update` 仅在声明 `accounts.cas.v1` 且携带匹配 InvocationContext 时
    调用 `SealedProviderAccountBook::update_credential_material`（expect/secret/public
    校验与大小上限，返回 `{"updated": bool}`，错误固定不泄漏），`state.get`、
    `state.compare_exchange` 仍固定返回 `unimplemented`（不绕过 P4 账号库
    CAS/generation 围栏）；其余 `clock.*`、`http.*`、`stream.*`、`log.write`
    等委托 `ProviderHost`。
- 凭据边界（如实说明）：凭据不会进入 invocation params、worker 环境变量、日志
  或浏览器响应；P4 sealed store 与解封密钥只存在于父进程。由于 A2A provider ABI
  规定 `account.get` 必须向插件返回账号记录（含 `secret`）才能让原始插件构造
  上游鉴权头/刷新令牌，该宿主回包（仅限已声明 `accounts.cas.v1`、账号 active、
  tenant/account/generation 匹配）会把记录送入隔离 worker。若要求明文凭据连
  worker 内存也绝不出现，只能按插件做宿主侧 HTTP 凭据注入，通用 A2A ABI 不
  支持，作为后续阻塞项单列。

## 7. 本地验证与需要 CI 验证的项

本地已执行（禁止本地 cargo 编译，按约定）：

- `cargo fmt --all -- --check` 等价：`rustfmt --edition 2021 --check` 覆盖
  `src/plugin_runtime/*.rs`、`src/main.rs`、`tests/plugin_runtime_worker_process.rs`。
- `git diff --check`。
- 前端基线测试见 PR/分支提交说明（无前端改动时仅做环境核对）。

需要 CI 执行/验收：

- `cargo test`（默认 features 与 `--no-default-features`/sea-orm 组合）：
  `src/plugin_runtime/*` 单测（wasmtime 合成模块、QuickJS 沙箱、collector
  `PathGuard`/SQLite、IPC 状态机、registry 版本固定/故障隔离/排空/卸载、
  assembly 批准制品摘要校验与 resolver 适配器、auth 绑定）与
  `tests/plugin_runtime_worker_process.rs` 真实子进程测试；
- `cargo clippy --workspace --all-targets -- -D warnings`；首轮可能需处理 lint；
- 浏览器 e2e 不在本 P3 改动范围（未改前端）；现有 `tests/e2e/plugin-*.mjs`
  与 e2e-browser 仍由 CI 覆盖；
- **真实原包验收**：固定 Agent2Providers/Agent2WebProviders/Agent2TaskPlugins/
  Agent2LocalCollectors 与 Magpie 包 ZIP 摘要后，再补真实登录/续期/模型/路由/
  取消/回滚验收；Magpie 需另行确定固定 Bun 进程宿主。

## 8. 已知阻塞

1. A2A v3.7.2 原始包字节不在本仓库/本机（仅离线证据/源码预览），无法声明原包兼容。
2. 真实账号登录/续期/模型同步/路由与取消验收尚未对原包执行。
3. 喜鹊提供商脚本缺少固定 Bun 脚本宿主，保持 `blocked`。
4. 本地无 Rust 编译环境，全部 Rust 验证依赖 CI；`tests/plugin_runtime_worker_process.rs`
   依赖 CI 的 `CARGO_BIN_EXE_aigx`。
5. **【已接线】装配与制品持久化**：`ArtifactStore` 将已校验 ZIP/WASM 按内容寻址
   落盘到 `data_dir/plugin-artifacts/{archives,modules}`（原子写、拒绝 symlink/
   穿越、读取重算摘要）；审批/启用/升级/回滚/卸载通过 `runner_install` 同步
   `global_registry`，bootstrap 也会在本地 SQLite 下装配已启用安装。无字节或
   摘要不符时仍 fail-closed。
6. **【已接线】P4 适配器与 account.update**：`provider_accounts` 已实现
   `SealedProviderAccountBook`（active/generation/过期/来源锁 + 解密规范化账号记录 +
   `update_credential_material_at` CAS 回写）并注入 `provider_host_bridge`；
   `login.interaction`/`login.callback` 解析与 `login.callback` 调用已接入登录
   driver（`state.*` 仍为 `unimplemented`）。
7. **P5 统一**：`checkin_runtime.rs` 目前有私有的 `CheckinAccountRecords`/
   `AccountResolvingHostBridge`/`provider_host_bridge` 实现；合并后应改为复用
   `plugin_runtime::assembly` 的 `RuntimeAccountResolver` 与
   `provider_host_bridge`（带 `accounts.cas.v1` 能力检查），避免两套解析语义。
8. **凭据送 worker 的 ABI 取舍**：见第 6 节末尾；如需“明文凭据绝不进入 worker
   内存”则必须改为宿主侧按插件注入上游凭据，超出通用 A2A 插件 ABI。
9. **【已接线】批准 runner 安装入口**：插件中心审批落盘 ZIP/WASM 字节并通过
   `runner_install` 装配 `global_registry`（`provider_wasm` 用
   `install_approved_provider_runner(_global)` + `ProviderAccountBook`，其他族用
   Task/Collector 宿主）；bootstrap 同步已启用安装。未安装或已卸载时仍如实返回
   `runner_unavailable`/`not_ready`。

## 9. P7 运行时路由传输与 bootstrap 选择

`src/plugin_runtime/transport.rs` 实现 `PinnedLease` → `PluginTransport`：

- `ready()` 仅当 `RunnerRegistry::ready_wasm_provider_with_digest()` 为真（当前活动
  版本是 `Ready` 的 Agent/Web Wasm provider 且 `package_digest()` 是可校验的 64 位
  hex）时为真；不激活/不伪造 runner。
- `chat` / `chat_stream` 先按 `PluginRouteBinding.account_id` 经
  `RouteAccountResolver` 解析服务端 route account context（租户、provider account
  id、generation、`archive_sha256`、source lock），再获取 pinned lease 并校验
  plugin 家族/版本/包摘要；随后以 A2A `conversation` 方法调用
  `lease.invoke_stream`（params 含 `provider/account/body/headers/stream/session/
  wire_model/client_stream/proxy`，body 恒 `stream:true`），`InvocationContext`
  绑定 tenant/account/generation/source_lock；工人环境无凭据。
- 流式原始字节按 OpenAI SSE 解析为现有 `PluginStreamEvent`（Head/Delta/Usage/
  Finish/Terminated/Error），非流式聚合成 `PluginChatResult`（content/reasoning/
  按 index 合并 tool_calls/usage/finish_reason）；也可规范化直接 `Output` JSON 结果。
  RuntimeFailure 映射为 `PluginTransportError`（timeout/worker 失败 retryable，
  cancel `aborted=true`，非 2xx head 透传 HTTP status，缺输出/协议错误不伪造成功）。
  调用 future 或返回流被丢弃时取消 `CancelHandle`。
- 生产路由账号解析器 `StoredRouteAccounts`（`sqlite-kv`）：从本地
  `account_registry` 取 pre-enrollment 账号/来源锁，通过
  `ProviderAccounts::find_by_pre_enrollment` 取映射 provider account，要求 dispatch
  eligible、非撤销/过期且两处 `source_lock` 完整相等（id/version/target/
  catalog_sha256/archive_sha256/archive_bytes）；缺失/损坏一律 fail closed。
  provider account 必须设置 `pre_enroll_account_id` 才能被路由解析。传给
  `InvocationContext.source_lock` 的是规范证据串（紧凑 JSON 数组
  `[id,version,target,catalog_sha256,archive_sha256,archive_bytes]`），与
  provider-accounts 分支 `provider_accounts::source_lock_evidence` /
  `ProviderAccountBook::eligible_provider` 的校验格式一致（该分支合并后应把
  `transport.rs` 内的同名 helper 替换为 `provider_accounts::source_lock_evidence`，
  避免两份实现）。`StoredRouteAccounts` 只做 route id → provider account 元数据
  映射，不解析/解密凭据；凭据解密仅由 `ProviderAccountBook`
  （`SealedProviderAccountBook`）在宿主 `account.get` 时完成，二者互补、无重复
  登录/凭据解析逻辑。接线建议：bootstrap 用
  `install_approved_provider_runner_global(install, Arc::new(ProviderAccountBook::new(store, data_dir)), true)`
  安装 runner，路由传输继续用 `StoredRouteAccounts`。
- bootstrap：`AIGX_PLUGIN_ROUTE_UPSTREAM` 非空仍走原 `HttpPluginTransport`（隔离验收
  路径不变）；未设置时若 `global_registry()` 已有 Wasm provider runner 安装记录，
  使用 `RuntimePluginTransport` + `StoredRouteAccounts`，否则保持
  `UnavailablePluginTransport`。runner 安装/boot 装配在构造 `AppState` 之前由
  bootstrap 同步已启用安装（见第 8 节）。
- 账号解析 HostBridge 接线 helper（依赖 `SealedProviderAccountBook` trait）：
  `install_approved_provider_runner(&registry, ApprovedRunnerInstall, Arc<B>, activate)`
  / `install_approved_provider_runner_global(...)` 会用
  `provider_host_bridge(Arc::new(policy.clone()), sealed_account_resolver(book))`
  替换 `install.bridge`，仅接受 Agent/Web Wasm provider；provider-accounts 实现
  `SealedProviderAccountBook` 后即可直接接入。
