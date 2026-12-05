# 多凭证场景盘点与渠道多 Key 设计摘要

> 目的：盘点 AIGX 现有「同一实体挂多份凭证」的场景，判定哪些已支持、哪些可扩展、
> 哪些明确不做；并为本次「渠道多 API Key」需求给出设计摘要与优先级。
>
> 所有结论均附 `文件:行号` 证据（以 2026-12-05 的工作树为准）。行号会随代码变动漂移，
> 引用前请先按锚点复核。

## ① 现状矩阵

| 场景 | 凭证形态 | 已支持多凭证？ | 关键文件:行号 | 备注 |
| --- | --- | --- | --- | --- |
| **渠道转发 API Key（本次需求）** | 单个 `Channel.api_key`（`enc:` 密文串） | 否 | `src/channel/mod.rs:264`（`struct Channel`）、`src/channel/mod.rs:286-288`（`api_key`） | 单凭证；调度/熔断/冷却均以 `channel_id` 为失败单元（`src/channel/mod.rs:2159-2261`）。 |
| 搜索提供商多 Key | 有序 `keys: Vec<ProviderKeyConfig>`，每项带稳定 id、`key_hint`、分作用域限额 | 是 | `src/tool_services/provider_keys.rs:45-51`（结构）、`:62-84`（旧单 Key 迁移为列表）、`:304-373`（`next_key` 选首个未冷却 Key）、`:376-423`（`record_failure` 落限额/冷却）、`:34-40`（`KeyLimit`） | 可直接复用的最贴近范式。 |
| 账号池多账号 | 每账号一条 `AccountSession` + `Credential`，账号级冷却/重试预算/租约 | 是 | `src/account_session/model.rs:465-495`（`AccountSession`/`credential`）、`:551`（`cooldowns`）；`src/account_session/rotate.rs:34-66`（`RotationPolicy`）、`:78-92`（`cooldown_secs`，`AuthFailed` 用独立冷却）；`src/account_session/store.rs:921-926`（策略读写） | 多「账号」而非同账号多 Key，但冷却/失效切换语义可借鉴。 |
| 代理池多出口 | 多个 `ProxyEntry`，`rotate` / `rotate:<ids>` 游标轮询 | 是 | `src/proxy_pool/mod.rs:25-37`（轮询档语义）、`:99`（`ProxyEntry`）、`:663-676`（`take_cursor`）、`:733-764`（`resolve_proxy`） | 出口池轮换，非凭证轮换，但游标实现可参考。 |
| Cloudflare 账号池 | 多个 `CfAccount`，可选活跃账号/随机取用 | 是 | `src/account/mod.rs:12`（`CfAccount`）、`:43`（`AccountPool`）、`:133`（`active_accounts`）、`:144`/`:160`（`acquire`/`acquire_random`） | 账号池形态。 |
| 渠道余额查询多具名凭证 | 同一渠道经 `quirks.headers` 携带多个**具名**凭证字段 | 部分（多具名字段，非同型多 Key） | `src/channel/balance.rs:63-70`（`credential_field`：`x-balance-access-token` / `x-balance-token` / `x-balance-username`）、`:165-195`（按方案读取） | 本质是不同供应商各要一个专用头，不是同一 Key 的 N 份。 |
| OAuth 应用 | 单套 `client_id` + `client_secret` | 否 | `src/oauth/google.rs:16-20`（`GoogleOauthConfig`） | 单实例配置，见 §③。 |
| 支付商户 | 单套 Epay / Stripe 密钥 | 否 | `src/payment/mod.rs:29-43`（`EpayConfig.epay_key`）、`src/payment/stripe.rs:11-17`（`StripeConfig.secret_key`/`webhook_secret`） | 单商户配置。 |
| 通知渠道 | 每种通知单套 token/webhook | 否 | `src/notify/mod.rs:44-79`（`NotifyConfig` 各字段） | 单实例配置。 |
| 云同步目标 | 单套 WebDAV / S3 凭证 | 否 | `src/sync/config.rs:58`（`WebDavConfig`）、`:70-80`（`S3Config`）、`:120`（`SyncConfig`） | 单目标配置。 |
| 插件 provider 设置 | provider 级设置表单（可含 string/secret 字段） | 否（单份设置） | `src/plugin_host/provider_settings/mod.rs:67`（`RegisteredSchema`）、`:164-194`（字段取值） | 单份 provider 设置。 |
| 任务插件 Job 凭证 | 每个 Job 一份加密 `secrets` 表单 | 否（单份 secrets） | `src/task_plugins/scheduler.rs:92`（`secrets` 参数）、`:143`（`decrypt_job_secrets`）、`:104-113`（按 `secret`/`password` 标记加密） | Job 级单份表单。 |
| Vision / 工具安装 | 安装时写入一份 `api_key` | 否 | `src/tool_services/install.rs:149`/`:168`（写入 `api_key`）、`:358-371`（MCP env 注入） | 安装级单 Key。 |
| 用户网关令牌 | 多枚用户 `ApiKey`，按用户/权限区分 | 不适用（不是同实体轮换池） | `src/api/auth.rs:27`（`ApiKey`）、`:192`（`ApiKeyStore`） | 面向不同调用方的令牌集合，非同一上游的多凭证。 |
| 插件账号 opaque 凭证 | `pluginSecret` 不透明凭据 | 不适用 | `src/account_session/import.rs:599-604`、`:672`（`pluginSecret`） | 由插件自解释，AIGX 不拆分。 |
| 签到 / 图片生成 / 自定义 provider | 由账号池多账号承载 | 是（间接） | 见「账号池多账号」行；`src/account_session/custom_providers.rs` | 复用账号池，无需单独多凭证机制。 |

## ② 本次渠道多 Key 设计摘要

### 2.1 数据模型

- 在 `Channel` 上新增 `api_keys: Vec<ChannelKey>`，每项至少含：
  - `id`：稳定标识（新 Key 由密文派生，策略对齐 `provider_keys.rs:86-89` 的 `stored_id`）；
  - `encrypted_key`：`enc:` 密文，加密沿用 `account_session::secret`；
  - `key_hint`：掩码提示（对齐 `provider_keys.rs:48`、`channels/mod.rs:321` 的 `mask_secret`「首 8 + 末 4」）；
  - 可选的状态/冷却字段（见 2.3）。
- 保留旧 `Channel.api_key`（`src/channel/mod.rs:286-288`）作为兼容字段：
  - 读取时若 `api_keys` 为空且旧 `api_key` 非空，归一为单元素列表；
  - 写回成功后清空旧字段，避免双源（同 `provider_keys.rs:62-73` 的 legacy 迁移写法）。

### 2.2 请求三态（管理面）

`ChannelRequest` 已有 `api_key` 三态语义（`src/api/admin/channels/mod.rs:104-107`，写入分支
`:735-738`）。`api_keys` 沿用同一口径：

- **字段缺省 / `null`**：不涉及密钥列表——更新时保持原值、新增时为空；
- **显式 `[]`**：清空全部 Key；
- **非空数组**：整表替换。数组项带 `id` 视为「保留旧密文、仅更新元数据」，
  不带 `id`/带新明文视为新增；服务端逐项加密、生成 id、去重，并在保存前校验。

响应侧 `mask_channel`（`src/api/admin/channels/mod.rs:366-384`）需扩展为输出
`api_keys` 的 `id` + `key_hint` 列表，绝不回传明文。

### 2.3 运行时 Key 选择与认证失败切换

- **选择**：进程级轮询游标（参考 `proxy_pool/mod.rs:663-676` 的 `take_cursor`），
  在「未在冷却期且未禁用」的 Key 中取下一个；无可用 Key 时按额度/限流/失效
  聚合出可读错误（对齐 `provider_keys.rs:343-373`）。
- **失败分类**：
  - 认证类失败（`AuthFailed` / 401 / 403）→ 给**该 Key** 记冷却并换下一个 Key；
    冷却时长参考 `rotate.rs:78-92`（`auth_cooldown_secs`）。
  - 5xx、429、超时、流中断 → **不换 Key**（避免对已受理请求重复计费），
    仍按渠道级失败处理（`src/channel/mod.rs:2221-2261`）。
- **失败单元**：现有逻辑以 `channel_id` 为键记录成功/失败/冷却/熔断
  （`src/channel/mod.rs:2159-2261`、`:642` 渠道冷却表）。新设计中
  「认证类」下沉到 key 级，「其余」维持 channel 级，避免一个坏 Key 拖垮整条渠道。

### 2.4 前端

- 渠道新增/编辑弹窗改为多 Key 列表：可增删、逐条显示掩码、逐条「测试」；
- 提交沿用 2.2 三态，未改动的 Key 只回传 `id`（不回传明文）；
- 逐条测试复用现有渠道测试/余额探测路径。

## ③ 未来扩展优先级

| 优先级 | 场景 | 理由 |
| --- | --- | --- |
| **P0** | 渠道转发 API Key（本次） | 直接决定上游可用性：单 Key 限流/封禁即整条渠道不可用，收益最高；且已有 `provider_keys` / 账号池 / 代理池三套轮换范式可复用。 |
| **P1** | 渠道余额查询 per-key（二期） | 目前余额查询收敛到单 `decode_api_key()`（`src/channel/balance.rs:141`、`:212`）。多 Key 落地后需要按 Key 分别查余额，才能反映真实可用额度。 |
| **P2** | OAuth 应用 / 支付商户 / 通知渠道 | 多为单实例、低频配置；多套并存有真实需求（如多商户收款），但配错不产生并发压力，可后置。 |
| **P3** | 云同步目标 / 插件 provider 设置 / 任务 Job 凭证 / Vision 工具安装 | 单目标运维配置，几乎没有轮换诉求；优先级最低。 |

## ④ 已知边界

- **Vertex 多服务账号 JSON**：Vertex 的 `api_key` 本身是一段服务账号 JSON
  （`src/bridge/vertex_auth.rs:51-59` 解析 `client_email`/`private_key`）。多 Key 时
  列表中每一项都是独立 JSON，现有校验（`src/api/admin/channels/mod.rs:284-291`）
  需逐项执行；不能把多个账号塞进单个 JSON。
- **per-key 余额为二期**：一期 `balance` 仍读取单一凭据
  （`src/channel/balance.rs:141`、`:212`），多 Key 渠道的余额展示暂不代表逐 Key 状态。
- **旧 `api_key` 兼容与降级**：旧客户端/脚本只提交 `api_key` 时按 legacy 迁移处理
  （同 `provider_keys.rs:62-84`）；`api_keys` 缺省时**不得**因空数组语义误清空旧 Key。
  降级回滚时，若存在多个 Key，需明确保留第一个或拒绝回滚，避免静默丢 Key。
- **冷却并存**：key 级冷却与既有 channel 级冷却/熔断（`src/channel/mod.rs:642`）会同时存在，
  需明确「key 冷却只影响认证类、channel 冷却由非认证类触发」的边界，避免双重惩罚。
- **密文与掩码**：任何出口都只允许返回 `id` + `key_hint`，复用 `mask_secret`
  （`src/api/admin/channels/mod.rs:321`）口径，禁止回传密文或明文。
