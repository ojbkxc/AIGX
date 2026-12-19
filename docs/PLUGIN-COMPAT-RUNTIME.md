# WASM 插件宿主兼容能力补齐（#25）

本文档记录 Agent2Providers 原包（WorkBuddy 国内/国际、小浣熊 Raccoon、Loomy、CodeArts）
所需的 WASM 宿主能力、策略边界与 CodeArts 兼容策略。

## 1. 能力与策略（`src/plugin_runtime/policy.rs`）

- 新增能力：`credential.codearts-refresh.v1`、`credentials.legacy-import.v1`。
- 依赖校验：
  - `http.timeout.v1 -> http.v1`
  - `resources.fetch-public.v1 -> resources.v1`
  - `settings.schema.v1 -> settings.v1`
  - `catalog.accounts.v1 -> catalog.v1, accounts.cas.v1`
  - `accounts.identity.v1 -> accounts.cas.v1`
  - `request.context.v1 -> chat.stream.v1`
  - `desktop.credentials.v1 -> accounts.cas.v1, login.forms.v1, native.helpers.v1`
  - `http.codearts-session.v1 -> http.v1, http.timeout.v1, accounts.cas.v1, chat.stream.v1`
  - `login.codearts.v1 -> login.forms.v1, sessions.v1`
  - `credential.codearts-refresh.v1 -> accounts.cas.v1, accounts.identity.v1`
  - `credentials.legacy-import.v1 -> accounts.cas.v1, login.forms.v1`
- Provider 限制：
  - `http.codearts-session.v1` / `login.codearts.v1` / `credential.codearts-refresh.v1` 仅允许
    `providers[0].id == "codearts"`。
  - `credentials.legacy-import.v1` 仅允许 raccoon / autoclaw / autoclaw-intl / catpaw /
    workbuddy / workbuddy-intl。
  - `desktop.credentials.v1` 必须声明与 provider 同名的 `desktop.credentials.<provider>.v1`
    helper；`helpers` 仅在声明 `native.helpers.v1` 时允许。
  - `desktop.refresh.raccoon.v1` 仅允许 raccoon 且声明 `desktop.credentials.v1`。
- `PermissionPolicy` 新增 `provider_id`（`pack.json providers[0].id`）与 `helpers`
  （`wasm.json helpers`），用于 provider 作用域状态/设置/锁与 helper 校验。

## 2. 宿主方法（`src/plugin_runtime/host.rs`）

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
  `codearts_login_unavailable`。
- `credential.codearts.refresh`：仅 codearts 且仅允许宿主发起的 `token.refresh` 调用
  （调用上下文 `codearts_refresh=true`），空参数、每调用一次性；直接调用返回 `forbidden`。

## 3. CodeArts 兼容策略（上游 v3.7.2 已退役该能力）

上游 v3.7.2 以“退役能力”为由拒绝 `credential.codearts-refresh.v1`。AIGX 为兼容原包采用
显式兼容策略：

1. 策略层仅对 `provider == "codearts"` 接受 `credential.codearts-refresh.v1`，其他 provider
   仍拒绝；manifest 依赖（`accounts.cas.v1`、`accounts.identity.v1`）照常校验。
2. `credential.codearts.refresh` 宿主方法仅在宿主发起的 `token.refresh` 调用上下文中可达；
   对话/登录/目录等调用直接访问返回 `forbidden`（`CodeArts refresh must come from the
   host-initiated token.refresh call`）。
3. 当前宿主未启用完整 DPoP 刷新交换：方法会消耗本次一次性机会并返回固定错误码
   `codearts_refresh_unavailable`（不修改账号凭据、不重放旧值、不泄漏令牌/签名材料）。
   该失败是可观测的 fail-closed，不会伪装成功；后续启用宿主刷新交换时保持同一入口与一次性
   约束。
4. CodeArts 登录（`login.codearts.v1`）、对话心跳会话（`http.codearts-session.v1`）、
   `account.get`、`lock.*`、`state.*`、`catalog.*`、`models.*`、签到/任务方法均正常工作，
   覆盖原包登录、目录刷新、对话与签到主链路。

## 4. 已知缺口（文档化）

- `credential.codearts.refresh` 的完整 DPoP 刷新交换未在本波启用（见上）。
- Raccoon 外部登录模式所需的 `callbackOrigin` 回环回调端口在 AIGX 尚未提供；调用方应使用
  内嵌/默认登录模式，暂不传 `mode=external`。
- `desktop.credentials` 固定读取器覆盖 workbuddy / workbuddy-intl / raccoon / loomy；
  其他 provider 的原生 helper 调用返回 `forbidden`。
- catalog 快照与 account 作用域插件状态为进程内存储，进程重启后由下一次成功刷新重建。
- 协议转换器实现覆盖常见文本/工具调用/usage/finish 事件；非标准上游扩展字段可能被忽略。
