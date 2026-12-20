# WASM 插件宿主兼容能力补齐（#25 / #11 / #18）

本文档记录 Agent2Providers 原包（WorkBuddy 国内/国际、小浣熊 Raccoon、Loomy、CodeArts）
所需的 WASM 宿主能力、策略边界、A2A v3.7.4 全插件类型 parity 现状与已知阻塞。
基线：上游 `Agent2API v3.7.4`（tag `ba2afa31`，`desktop-tauri/src-tauri/server/src/server/core/**`）。

## 1. 能力与策略（`src/plugin_runtime/policy.rs`）

- `PROVIDER_CAPABILITIES` 对齐 v3.7.4 `wasm/manifest.rs::CAPABILITIES`（56 项，新增
  `antigravity.acp.v1`）；移除上游不认识的 `runtime.install_root.v1` / `runtime.version.v1` /
  `client_headers.v1`。
- 保留上游 v3.7.4 已退役（`RETIRED_CAPABILITIES`）的 `credential.codearts-refresh.v1` 与
  `credentials.legacy-import.v1`，仅用于让旧原包走 provider 作用域兼容策略（见 §3），
  其他 provider 仍拒绝。
- 未声明的未知顶层 `wasm.json` 字段直接拒绝（对齐上游 `deny_unknown_fields`）；允许字段：
  `abi`、`requires`、`origins`、`account_origin`、`desktop_launch`、`managed_login`、
  `managed_task`、`helpers`、`memory_mib`、`concurrency`、`concurrency_hard_limit`、
  `sanitize_rules`、`verified`。
- 依赖校验表逐项对齐 v3.7.4（含 `http.doubao-turn.v1`、`http.managed-task.v1`、
  `crypto.deepseek-pow.v1`、`crypto.monkeycode-cap.v1`、`http.catpaw-turn.v1`、
  `credential.kiro-external-refresh.v1`、`resources.cookie-file.v1`、
  `login.desktop.chatglm.v1`、`claim.doubao-tasks.v1`、`antigravity.acp.v1` 等）；
  修正旧偏差：`tasks.v1` 不再依赖 `chat.stream.v1`、`login.interaction.v1` 需要 `state.v1`、
  `login.sms.alicom4.v1` 只依赖 `login.sms.v1`、`resources.inbound-images.v1` 需要
  `resources.v1 + chat.stream.v1`、`login.captcha.geetest.v1` / `login.captcha.alicom4.v1`
  需要 `login.interaction.v1`、`login.managed.v1` 需要 `login.forms.v1 + state.v1`、
  `verification.account.v1` 需要 `accounts.cas.v1 + state.v1`。
- Provider 限制（对齐 v3.7.4）：`http.codearts-session.v1` / `login.codearts.v1` /
  `credential.codearts-refresh.v1` → `codearts`；`crypto.deepseek-pow.v1` → `deepseek-web`；
  `crypto.monkeycode-cap.v1` → `monkeycode` / `monkeycode-intl`；
  `credential.kiro-external-refresh.v1` → `kiro`；`antigravity.acp.v1` → `antigravity`；
  `resources.cookie-file.v1` → `kuku`；`login.desktop.chatglm.v1` → `chatglm`；
  `http.doubao-turn.v1` / `claim.doubao-tasks.v1` → `doubaowork`；`http.catpaw-turn.v1` →
  `catpaw`；`credentials.legacy-import.v1` → raccoon / autoclaw / autoclaw-intl / catpaw /
  workbuddy / workbuddy-intl。
- Helper 限制（对齐 v3.7.4）：最多 8 个、每个 ≤80 字节（`[A-Za-z0-9._-]`）、必须声明
  `native.helpers.v1`；`desktop.credentials.<provider>.v1` 必须与 provider 同名且受本机固定
  读取器支持（当前仅 workbuddy / workbuddy-intl / raccoon / loomy，见 §7）；
  `desktop.refresh.raccoon.v1` 与 `desktop.refresh.{kiro,autoclaw,autoclaw-intl,cline-free}.v1`
  仅对应 provider 且需 `desktop.credentials.v1`；`desktop.qoder-umid.v1` → `qoder-intl`；
  `desktop.device.{qwenwork,qwenwork-intl,qoder,qoder-intl}.v1` → 对应 provider；
  `desktop.device.quwork.v1` → `quwork`。
- 结构与声明耦合校验（`src/plugin_runtime/manifest_declarations.rs`，对齐 v3.7.4）：
  - `desktop.launch.v1` ⇔ `desktop_launch` 必须成对出现并校验客户端/身份/资源声明
    （Windows/Linux、`switch_only`、`json_file` / `sqlite` / `keyring` /
    **`presence_file`（v3.7.4 新增，Windows 与 Linux 均支持）**、危险路径与 `.ssh`/`.aws`
    等前缀拒绝）。
  - `login.managed.v1` ⇔ `managed_login` 成对出现；校验 methods/loopback_profiles/
    custom_loopback_profiles/authorization_origins（含内置批准 profile 表、自定义回环 host
    仅 `127.0.0.1`/`localhost`、`require_state=false` 强制 `ports: [0]` 等）；声明了
    loopback profiles 时必须声明 `login.loopback.v1`。
  - `http.account-origin.v1` ⇔ `account_origin` 成对出现；校验 `host_suffix`（≥4 段、拒绝
    宽泛/保留后缀）、`base_path`、方法/路径路由；`origins` 不得与委托后缀重叠。
  - `managed_task` 仅允许 `profiles: [] | [monkeycode.cn.task.v1 | monkeycode.intl.task.v1]`
    且与 provider 地区一致；`http.managed-task.v1` 还要求存在匹配 profile；
    显式 `null` 被拒绝（对齐上游自定义反序列化器）。
  - `sanitize_rules` 校验（≤32 条、id/name/pattern/replacement 上限、literal/regex、
    repeat 仅 regex 删除、roles 枚举、正则编译检查）；运行期应用见 §7。
- 资源上限对齐 v3.7.4：`memory_mib` 8..=256；`concurrency` / `concurrency_hard_limit`
  1..=4096；`origins` 默认 ≤32 条（`kiro` 为 AWS OIDC 34 项 + 8）；`requires` ≤
  `PROVIDER_CAPABILITIES.len()`。
- Collector 策略对齐 v3.7.4：`requires` 必须至少包含 `collector.fs.v1` 或
  `collector.sqlite.v1`；`allowed_roots` 1..=32 条；每条必须有非空 `kind` 与 `label`
  （`rel`/`env`/`fallbackRel` 校验沿用）。
- `PermissionPolicy` 字段 `provider_id`（`pack.json providers[0].id`）与 `helpers`
  （`wasm.json helpers`），用于 provider 作用域状态/设置/锁与 helper 校验。

## 2. 宿主方法（`src/plugin_runtime/host.rs` / `wasm.rs`）

默认拒绝；未声明能力返回 `forbidden`，参数错误返回 `bad_params`，超限返回
`plugin_resource_limit`/`too_large`，账号锁竞争超时返回 `plugin_busy`。

- `clock.now` / `clock.sleep {milliseconds<=60000}`（可取消）。
- `http.open`：`timeout_ms`（需 `http.timeout.v1`，clamp 1s..600s）、`body_resource`、
  `multipart`（需 `resources.v1`，仅已封存资源），公网 DNS 校验、无自动重定向。
- `state.get` / `state.compare_exchange`：`scope = login | conversation | account`；
  `account` 作用域按 provider+account 进程内持久（上限 256KiB/值、8MiB 总量），
  `login` 需要调用上下文绑定 flow（64 条、TTL≤900s），`conversation` 需要会话标识。
- `session.put/get/remove`：TTL 默认 300s（clamp 1s..900s）、64KiB/值、256 条。
- `request.context`：无参数，返回 `{"client_stream": bool}`（来自原始对话调用上下文）。
- `ledger.get/put`：按 provider+account 作用域，kind 1..=80，值 ≤64KiB。
- `settings.get`：provider 作用域，key 1..=128。
- `catalog.get`：声明 `catalog.accounts.v1` 返回账号快照；否则返回 provider 级最近快照；
  空时返回 `null`。`invoke_provider_auth` 在 `models.list`/`models.refresh` 成功且结果携带
  `{models, meta:{remote:true, refreshed_at>=0}}`（`refreshed:true` 时 `count` 必须等于
  `models.len()`）时自动发布快照到 `plugin_runtime::catalog_store`（进程内、有界）。
- `lock.acquire/release`：`scope = ""|"account"|"conversation"`，按 provider+account
  （+会话）互斥，10s 超时返回 `plugin_busy`，返回 `"account"`；同一调用禁止嵌套。
- `resource.create/append/seal/read/remove` 与 `resource.fetch_public`：单次调用 16 个资源、
  96MiB、单值/分片/读取上限；公网图片下载仅 HTTPS 443、公网 DNS（混入任一非公网地址即拒绝）、
  最多 3 次跳转、PNG/JPEG/WebP 魔数校验、单图 32MiB/累计 64MiB、30s 超时。
- `protocol.request/open/push/close`：`chat|anthropic|responses`（流式另支持 `gemini`）；
  8 个转换器/调用、64KiB 分片、4MiB 输出、64MiB 流、1MiB 事件；流必须以真实终止事件结束，
  截断流返回固定错误；`chat` 透传并校验 SSE，其他协议转换为 OpenAI chat SSE。
- `native.call` / `desktop.credentials.read`：仅允许已声明且与 provider 匹配的固定 helper；
  不支持任意路径参数。当前固定读取器支持 workbuddy / workbuddy-intl / raccoon / loomy 的
  官方客户端登录态（只读、拒绝符号链接/重解析点、固定错误码
  `desktop_credentials_unavailable`）。
- `credentials.legacy.take`：一次性读取宿主环境变量中的旧凭据（按 provider 固定变量名），
  二次读取/缺失返回 `legacy_credentials_unavailable`。
- `codearts.session.open/close`：仅 codearts，需 `http.codearts-session.v1`；由
  `AccountResolvingHostBridge` 解析账号并发送 HMAC-SHA256 心跳（busy 每 30s、close 时 idle），
  每身份最多 3 路并发；CodeArts 对话 `http.open` 必须携带匹配的 `User-Session-Id`。
- `codearts.login.start/poll/callback/cancel`：仅 codearts，需 `login.codearts.v1`；本机回环
  OAuth（PKCE + DPoP ES256）流程，返回 `{flow,url,...}`，done 返回账号记录；固定错误码
  `codearts_login_unavailable`。`methodIndex` 缺省或为 `1`（新包登录方法表：0=凭据导入，
  1=网页登录）。
- `credential.codearts.refresh`：仅 codearts 且仅允许宿主发起的 `token.refresh` 调用
  （调用上下文 `codearts_refresh=true`），空参数、每调用一次性；直接调用返回 `forbidden`；
  旧能力路径保持 fail-closed（见 §3）。

### 2.1 WebAssembly 错误信封（v3.7.4 `wasm/errors.rs`）

`wasm.rs::decode_reply_envelope` 对齐 v3.7.4 严格校验（`error` 字段未知键拒绝）：

- `error = { message, code?, status?, upstream_code?, reset_at?, credential_scope? }`；
  `message` ≤16KiB 必填、`code` ≤4096、`reset_at` 在 `0..=2^53-1` 且为合法毫秒时间戳、
  `credential_scope` 必须在白名单（`account/provider/local/source/session/subscription/oauth/
  api/credential/refresh/token/model/request/usage/none/unknown`）；违规返回
  `protocol`（`Wasm plugin returned an invalid error envelope`）。
- 带 `status`（400..=599）：`RuntimeFailure.code` 生成
  `provider_http:<{"status":..,"code":..,"upstreamCode":..,"resetAt":..,"credentialScope":..}>`，
  `retryable = 408 | 429 | >=500`；可用 `plugin_runtime::parse_provider_http_metadata` 解析。
  登录驱动据此把插件 400 映射为 `invalid_request`（401→`invalid_credentials`、
  403→`upstream_denied`、408/429/5xx→`upstream_unavailable`）；catalog sync 把 400/401/403/
  404/422 映射为 `forbidden`。
- 不带 `status`：保留 `code`，缺省或空串回落 `host_call`。

## 3. CodeArts 兼容策略与新版刷新路径

上游 v3.7.4 仍将 `credential.codearts-refresh.v1` 列为退役能力并拒绝。AIGX 保留旧原包兼容：

1. 策略层仅对 `provider == "codearts"` 接受 `credential.codearts-refresh.v1`，其他 provider
   仍拒绝；manifest 依赖（`accounts.cas.v1`、`accounts.identity.v1`）照常校验。
2. `credential.codearts.refresh` 宿主方法仅在宿主发起的 `token.refresh` 调用上下文中可达；
   对话/登录/目录等调用直接访问返回 `forbidden`。当前宿主未启用完整 DPoP 刷新交换：
   方法会消耗本次一次性机会并返回固定错误码 `codearts_refresh_unavailable`（fail-closed，
   不修改账号凭据、不重放旧值、不泄漏令牌/签名材料）。
3. **新版 Agent2Providers main（CodeArts 0.1.3，pack 清单已在 policy 测试固化为
   `newer_agent2providers_manifests_validate`）**：不再声明已退役能力，改为
   `http.v1 + http.timeout.v1` 直连 `https://sts.cn-north-4.myhuaweicloud.com`（DPoP 签名）
   并在成功后调用 `account.update {expect, secret, public}`。AIGX 已走通该路径：
   `invoke_provider_auth(token.refresh)` → `AccountResolvingHostBridge` 拦截
   `account.get/account.update` → `SealedAccountResolver` → `ProviderAccountBook`
   （`update_credential_cas` 校验 `expect == current_secret` 并推进 generation/revision）→
   `renew_flow` 识别代际推进并返回新账号视图；字符串结果经 `renewal_result_material`
   规范化。`credential_expiry_ms` 支持 `expiresAt/expires_at/expiration` RFC3339。
   旧 `credential.codearts.refresh` 路径与其测试
   `provider_host_codearts_refresh_and_login_boundaries` 保持不变。
4. CodeArts 登录（`login.codearts.v1`）、对话心跳会话（`http.codearts-session.v1`）、
   `account.get`、`lock.*`、`state.*`、`catalog.*`、`models.*`、签到/任务方法均正常工作。

## 4. Raccoon `mode=external` 回环回调（`src/plugin_package/login_loopback.rs`）

- 新版 raccoon `login.start` 在 `payload.mode == "external"` 时要求
  `payload.callbackOrigin` 为 `http://127.0.0.1:<port>`（或 localhost/[::1]，非 0 端口、
  根路径、无 query/fragment/userinfo）；`redirect` 带着 `state=<flow>` 回到
  `{origin}/api/session/login/remote-callback`，`login.callback` 校验 base 必须等于该回调
  地址且 `state == flow`。旧原包 0.1.0-beta.1 不支持 external（直接 400），因此**仅当
  调用方显式传入 `mode=external` 且 `provider == "raccoon"` 时注入 `callbackOrigin`**；
  默认/embedded/choice 模式不受影响。
- `login_loopback` 为进程内懒启动的 `127.0.0.1:0` HTTP 监听器：最多 64 个待处理 flow、
  TTL 10 分钟、请求头 ≤16KiB、单请求 5s I/O 超时、最多 8 个并发连接；仅接受
  `GET /api/session/login/remote-callback`，校验唯一 `state`（匹配已注册 flow）、单个
  `code`/`authorization_code`（非空 ≤8192）、拒绝 `error` 回调、重复参数、未知路径与超限
  请求；响应为固定文本，不回显输入。
- 驱动侧：`start_login` 注册 flow 并注入 `payload.callbackOrigin`；`step_login` 的
  `LoginAction::Poll` 若取到已捕获回调（`take_callback` 一次性消费），自动改调
  `login.callback {flow, code, url}`；手动 `LoginAction::Callback`、取消、超时、终态与
  交互式登录分支都会释放 flow 状态。
- 测试说明：单元测试用 `LoginTestRunner` 的 `echo_start_flow` 让桩回显宿主注入的 `flow`；
  若真实 Raccoon 原包使用不同的 flow/state 约定，listener 的 state 匹配需以真实原包再验一次
  （当前版本按新版 raccoon `login.start` 回显 `flow` 且 `login.callback` 要求 `state == flow` 实现）。

## 5. 定时任务 QuickJS 宿主 parity（`task.rs` / `host.rs` / `ipc.rs` / `supervisor.rs`）

- `InvocationRequest::params` 新增可选：
  - `initial_storage`：string→string 对象，≤256 键、键 1..=128 无控制字符、key+value 总字节
    ≤256KiB；违规返回 `invalid_request`。
  - `capture_state`：bool（默认 false）。为 true 时返回信封
    `{"aigx_task_state":{"storage":{...},"storage_dirty":bool,"logs":[{"level":"log|info|warn|error","message":"..."}]},"result":<脚本返回值>}`；
    `initial_storage` 作为种子不置 dirty；失败/超时/取消不返回信封。
  - `capture_state=true` 或 `initial_storage` 非空时，该次执行在父侧独立 `TaskHost` 上读写
    存储/日志（`TaskStateOverlayBridge` 只拦截 `task.storage_*`/`task.log`，其余透传），
    不与并发执行或父宿主持久存储相互污染；两者均为默认/空时保持原行为（走调用方传入的
    `TaskHost`）。
- `request.timeout`（1..=300s）作为单次任务总时限：supervisor deadline 与 worker 内 QuickJS
  截止时间（`RunPayload::Task.timeout_ms`）都跟随；`job.limits.timeout` 仅在未提供时兜底。
- `ctx.task` 补齐上游默认字段：缺失时填入 `pluginId`（任务插件 id）、`trigger`
  （`action` / `schedule`）、`action`（onAction 的 action id）、`triggerTime`（RFC3339 UTC）；
  调用方已给字段原样保留。
- `task.http` 对齐 v3.7.4：最多跟随 5 跳 301/302/303/307/308 重定向（`303` 转 `GET` 去 body），
  每一跳重新做域名白名单与会话公网 DNS 校验（`task_redirect_target` 单测覆盖）；跨源
  （scheme/host/port 任一变化）重定向时剥离 `Authorization` 与 `Cookie` 头；响应头键小写、
  同名合并为 `", "`、独立保留 `setCookies` 数组；`GET/HEAD` 不携带 body；
  非字符串 header/body 值按上游 `to_string` 处理。
- `task.log` 现在保留结构化 `(level, message)` 条目（`CtxLog::entries`），同时 `snapshot()`
  继续输出 `[level] message` 文本。
- 结果字段归一化（`message/level/status/qrText/imageDataUrl/patchForm`、qr SVG）由
  任务实例层 driver 负责，runtime 返回脚本原始 `result`（避免双重归一化）。
- `notify` 仍 fail-closed（声明后返回 `{sent:false,reason:"notify_host_not_configured"}`），
  `captcha` 返回 `host_missing`（未声明则 `forbidden`）。

## 6. 本机采集插件 parity（`collector.rs`）

- `sqlite.query` 支持 `maxRows`：缺省/非整数回退 50000，数值钳制到 `1..=50000`（上游
  `clamp(1, 50000)`）；数据库文件不存在先返回 `not_found`；SQLite 查询失败返回
  `code = "sqlite"`（附 rusqlite 错误文本）。
- `fs.stat/list_dir/read_file` 与时序/指纹形状保持与上游一致；`collector.fs.v1` 或
  `collector.sqlite.v1` 至少一项、`allowed_roots` ≤32 且需 `kind`/`label`（见 §1）。
- 未实现（性能优化、非契约）：上游单次调用内复用只读 SQLite 连接/快照缓存；AIGX 每次调用
  直接只读打开，不行则复制 WAL/SHM 快照后查询。

## 7. 已知缺口与审计（#11.3 / #18 如实记录）

### 7.1 半死/不可达能力审计

- `credential.codearts.refresh`（`host.rs`）：仅 codearts + 宿主发起 `token.refresh` 可达，
  当前恒 fail-closed `codearts_refresh_unavailable`（有意保留，见 §3）。
- `desktop.refresh.raccoon.v1`（raccoon manifest 声明）：`native_call` 仅支持
  `desktop.credentials.<provider>.v1` 的 read，调用 `status/refresh` 会返回 `forbidden`；
  新版 raccoon 的 desktop-linked 账号在 `token.expiring/ensure/refresh` 触发该 helper 时
  会 fail-closed。完整实现依赖 Windows 凭据/官方文件写回与独立授权，未在本波实现。
- `ProviderHost::account.update` 恒 `unimplemented`：生产由 `AccountResolvingHostBridge`
  拦截；若绕过 `install_approved_provider_runner` 直接 `install_approved_runner`，插件
  `account.update` 不可用（预期行为，已有文档约定）。
- `desktop.credentials.read` 与 `native.call` helper `read` 指向同一固定读取器；仅覆盖
  workbuddy / workbuddy-intl / raccoon / loomy（上游另有 autoclaw / catpaw / doubaowork /
  codar / commandcode / dumate / quwork / orcaterm / astudio / kiro / cline-free / kuku 等
  读取器，以及 kiro/autoclaw/autoclaw-intl/cline-free 续期、qoder-umid、client-device、
  quwork-device helper）。
- `catalog_runtime.rs` 审计：`refresh_method_unsupported`、`has_account_scoped_union`、
  `CatalogRead::{Inspect,LegacySync,Refresh}`、`RuntimeCatalogModels::into_fenced_models`
  均有真实调用方（`account_registry.rs` / `api/admin/plugin_catalog/account_registry.rs`），
  未发现半死分支；本次仅补充 `provider_http` 4xx 映射为 `forbidden`。
- `codearts_host.rs` 与上游 `codearts_login.rs/codearts_session.rs` 契约一致（start/poll/
  callback/cancel 与 session open/close），未发现仅声明未消费的能力。
- 基线常量口径：`mod.rs::A2A_COMPAT_BASELINE` 仍为 `Agent2API v3.7.2 d11b649…`（对外
  `compat::compatibility_ledger` 与旧矩阵/夹具引用）；策略与清单校验基线为 v3.7.4
  `ba2afa31…`，两者差异已在常量注释与本文件头说明。
- 预览/安装口径差：`plugin_package::inspect` 只做包结构与摘要预览，未复用 install 的
  wasm 未知顶层字段拒绝（现有 receipts/gateway 测试 fixture 仍带 `extra`/`ignored` 字段）；
  以 install/about 阶段的策略校验为准。

### 7.2 v3.7.4 已校验声明、但宿主执行面尚未实现的模块（阻塞）

下列能力现在能在清单层通过 v3.7.4 校验，但对应宿主方法尚未实现，调用时返回 `forbidden`
或 `host_missing`（fail-closed，不伪造成功）：

- `desktop.launch.check/prepare` 全量执行（含 v3.7.4 的 `presence_file` 标记文件与
  `keyring` 传 `null` 清空 Windows 凭据槽；声明校验已实现，文件锁/CAS/加密备份/回滚未接）。
- `managed_login` / `login.loopback.*` / `login.context` / `login.input.take` /
  `login.step.publish` 宿主侧托管登录与通用回环回调 profile。
- `http.account-origin.v1` 的账号来源委托网络路由（`account_origin` 声明与重叠校验已实现）。
- `http.managed-task.v1` 的 MonkeyCode 固定任务 profile 执行器。
- `verification.account.v1` / `verification.claim.v1` 人机验证令牌池与签到委托。
- `websocket.v1` 长连接、`resources.inbound-images.v1` 入站图片通道、
  `antigravity.acp.v1` 官方 ACP 宿主。
- 插件级 `sanitize_rules` 运行期应用（AIGX 现有全局关键词替换模块尚未按插件规则集/设置 UI
  接入；声明合法性校验已实现）。
- `desktop.credentials` 其余 provider 读取器与续期/设备编号 helper（见 §7.1）。
- `credential.codearts.refresh` 的完整 DPoP 刷新交换（新包已改走 §3.3 的 http+account.update）。
- catalog 快照与 account 作用域插件状态为进程内存储，进程重启后由下一次成功刷新重建。
- 协议转换器实现覆盖常见文本/工具调用/usage/finish 事件；非标准上游扩展字段可能被忽略。
