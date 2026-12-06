# 多凭证场景盘点与渠道多 Key 实现摘要

> 目的：盘点 AIGX 现有「同一实体挂多份凭证」的场景，判定哪些已支持、哪些可扩展、
> 哪些明确不做；并记录「渠道多 API Key」的实现口径与边界。
>
> 证据约定：**行号会随代码变动漂移**，引用前优先按「文件 + 符号（结构体/函数名）」
> 检索复核；§① 的行号基线为 2026-12-05 提交 `5eab35a0`，§② 起只写符号锚点。

## ① 现状矩阵

| 场景 | 凭证形态 | 已支持多凭证？ | 关键符号 | 备注 |
| --- | --- | --- | --- | --- |
| **渠道转发 API Key（本次需求）** | `Channel.api_keys: Vec<ChannelKey>`（每项 `secret` 落盘 `enc1:`）+ legacy `Channel.api_key` | 是（2026-12-05 一期） | `channel::Channel::api_keys`、`channel::ChannelKey`；`api::openai::resolve::select_data_plane_key` / `is_key_auth_failure` / `persist_key_failure`；`api::admin::channels::apply_api_keys` / `mask_channel` | 数据面 chat 已做 Key 级认证失败切换；test / 模型拉取 / 余额 / 探活等管理面逐 Key 或取首把可用 Key；逐 Key 余额为 P1。 |
| 搜索提供商多 Key | 有序 `keys: Vec<ProviderKeyConfig>`，每项带稳定 id、`key_hint`、分作用域限额 | 是 | `tool_services::provider_keys`：`ProviderKeyConfig` / `next_key` / `record_failure` / `KeyLimit` | 最贴近的成熟范式，本次设计对齐它。 |
| 账号池多账号 | 每账号一条 `AccountSession` + `Credential`，账号级冷却/重试预算/租约 | 是 | `account_session::model::AccountSession` / `credential` / `cooldowns`；`account_session::rotate::RotationPolicy` / `cooldown_secs`；`account_session::store` | 多「账号」而非同账号多 Key，但冷却/失效切换语义可借鉴。 |
| 代理池多出口 | 多个 `ProxyEntry`，`rotate` / `rotate:<ids>` 游标轮询 | 是 | `proxy_pool::ProxyEntry` / `take_cursor` / `resolve_proxy` | 出口池轮换，非凭证轮换，但游标实现可参考。 |
| Cloudflare 账号池 | 多个 `CfAccount`，可选活跃账号/随机取用 | 是 | `account::CfAccount` / `AccountPool::active_accounts` / `acquire` / `acquire_random` | 账号池形态。 |
| 渠道余额查询多具名凭证 | 同一渠道经 `quirks.headers` 携带多个**具名**凭证字段 | 部分（多具名字段，非同型多 Key） | `channel::balance::credential_field` / 方案读取分支 | 本质是不同供应商各要一个专用头，不是同一 Key 的 N 份。 |
| OAuth 应用 | 单套 `client_id` + `client_secret` | 否 | `oauth::google::GoogleOauthConfig` | 单实例配置。 |
| 支付商户 | 单套 Epay / Stripe 密钥 | 否 | `payment::EpayConfig.epay_key`、`payment::stripe::StripeConfig` | 单商户配置。 |
| 通知渠道 | 每种通知单套 token/webhook | 否 | `notify::NotifyConfig` | 单实例配置。 |
| 云同步目标 | 单套 WebDAV / S3 凭证 | 否 | `sync::config::WebDavConfig` / `S3Config` / `SyncConfig` | 单目标配置。 |
| 插件 provider 设置 | provider 级设置表单（可含 string/secret 字段） | 否（单份设置） | `plugin_host::provider_settings::RegisteredSchema` / 字段取值 | 单份 provider 设置。 |
| 任务插件 Job 凭证 | 每个 Job 一份加密 `secrets` 表单 | 否（单份 secrets） | `task_plugins::scheduler` 的 `secrets` / `decrypt_job_secrets` | Job 级单份表单。 |
| Vision / 工具安装 | 安装时写入一份 `api_key` | 否 | `tool_services::install` 写入 `api_key` / MCP env 注入 | 安装级单 Key。 |
| 用户网关令牌 | 多枚用户 `ApiKey`，按用户/权限区分 | 不适用（不是同实体轮换池） | `api::auth::ApiKey` / `ApiKeyStore` | 面向不同调用方的令牌集合。 |
| 插件账号 opaque 凭证 | `pluginSecret` 不透明凭据 | 不适用 | `account_session::import` 的 `pluginSecret` | 由插件自解释，AIGX 不拆分。 |
| 签到 / 图片生成 / 自定义 provider | 由账号池多账号承载 | 是（间接） | 见「账号池多账号」行；`account_session::custom_providers` | 复用账号池，无需单独多凭证机制。 |

## ② 渠道多 Key 实现摘要（2026-12-06）

### 2.1 数据模型

`Channel` 上新增 `api_keys: Vec<ChannelKey>`，每项：

- `id`：稳定标识（新增时 `key-<uuid>`，编辑按 id 定位）；
- `secret`：加密后的密钥，落盘前经 `account_session::secret::seal_or_keep`（`enc1:` AES-256-GCM；已带 `enc:` / `enc1:` 前缀的值原样保留，避免二次加密）；
- `key_hint`：由**明文**经 `mask_secret` 生成（首 8 + 末 4，短 Key → `****`），只用于列表/编辑界面；
- `note`：可选备注（trim，最多 100 字符），用于区分主号/备用/项目；
- `status`：`enabled` / `disabled`；
- `cooldown_until` / `last_error` / `last_used_at` / `added_at`：Key 级运行态。

权威性约定：`api_keys` 非空时它是唯一权威，legacy `Channel.api_key` 退化为旧数据/旧前端兜底；管理面写入多 Key 时清空 legacy。旧数据 `serde(default)` 兼容，无需迁移脚本。

已知简化：`apply_api_keys` 目前只做 trim 与空值过滤，**不做重复 Key 去重、不做逐项格式校验**（同 Key 重复加入无害但不整洁）。

### 2.2 管理面三态与出口

`ChannelRequest.api_keys: Option<Vec<ChannelKeyInput>>`，项为 `{ id?, key?, enabled?, delete, note? }`：

- **缺省 / `null`**：不涉及密钥列表——更新时保持原值、新增时为空；
- **显式 `[]`**：清空全部 Key（同时清空 legacy `api_key`）；
- **非空数组**：整表替换。带 `id` 视为保留旧密文、仅更新元数据（`key` 留空 = 保持，填写 = 替换并清冷却）；不带 `id` + 有明文 = 新增；`delete: true` = 删除；`note` 三态（缺省保持 / 空串清除 / 有值设置）。

旧 Key 迁移：`id = "__legacy__"` 为哨兵，`prev.api_key` 非空时把 legacy 密文与 hint 复制成新 `ChannelKey`（该行填了新明文则按替换处理）；前端删除该行 = 不提交 = 显式清掉旧 Key。

响应侧 `mask_channel` 的 `api_keys` 项只含 `id / key_hint / note / status / cooldown_until / mask_error_text(last_error)`，另带 `key_count`，**绝不回 secret**。

查看完整 Key：`POST /api/channels/:id/keys/:key_id/reveal`（`key_id` 为真实 id 或字面量 `legacy`），admin 鉴权，返回 `{ success: true, data: { id, key } }`；审计动作 `reveal_channel_key`（不写明文），POST + `Cache-Control: no-store`。这是全仓**唯一**的渠道密钥明文出口，列表/详情响应仍不含明文。

### 2.3 运行时 Key 选择与认证失败切换

- **选择**：`select_data_plane_key` 在 `active_keys()`（enabled 且不在冷却期）中按进程级游标轮询取一把明文；`build_channel_bridge_at` 用它构造 bridge；无可用 Key 回落 legacy `decode_api_key`。
- **chat Key 级切换**：`chat_key_cursor` / `select_chat_key_bridge` / `next_key_bridge`；流式与非流式两条 failover 循环都按 Key 重试，失败精确归因到刚失败的 Key（`key_tried` 记录）。
- **失败分类**：`is_key_auth_failure` 只认 401/402/403 与上游显式「额度不足」类 code；**5xx / 429 / 超时 / 流中断不换 Key**（避免对已受理请求重复计费），交渠道级 failover。
- **失败落盘**：`ChannelStore::record_key_failure` 在 `channels.write()` 锁内原地改 `last_error` + 60s 冷却，写入前经 `sanitize_error_message` 脱敏，`persist_async` 落盘；避免 `get → update` 整条替换覆盖并发管理编辑。
- **边界（一期）**：仅 chat 有 Key 级认证切换；completions / embeddings / images 等仍为渠道级 failover（P2）。

### 2.4 管理面联动

- `Channel::key_candidates` / `primary_key`：active Key 优先、其次其余 Key、`api_keys` 为空回落 legacy；`api::openai::first_usable_key` 委托 `primary_key`，全仓口径一致。
- **测试连通性**：`ChannelStore::test` 是只读探测（诊断批量测活使用，不写库）；`test_recording` 是管理面单渠道测试（同一逐 Key 探测逻辑 + 认证失败记 Key 冷却）。两者都是任一 Key 成功即健康、全部失败返回 Key 级汇总。`handle_test_channel` 对多 Key 渠道失败只记录 `last_error`（`ChannelStore::record_test_failure`），**不自动置 disabled**——避免「测试一次就永久禁用、prober 又不探 disabled 渠道」的无自愈死锁；legacy / 无 Key 渠道保持历史行为。
- **获取模型**：`handle_fetch_channel_models` 在未显式提供 Key 时按 `key_candidates` 顺序最多试 5 把；认证失败换下一把，全部失败返回最后错误；账号池渠道仍走账号目录链。
- 余额 / 探活 / 模型测试 / Playground / 定时任务等取首把可用 Key（`first_usable_key`）。
- 逐 Key 余额为 P1：多 Key 渠道的余额展示暂不代表每把 Key 的真实额度。

### 2.5 前端

- 供应商新增/编辑弹窗：多 Key 列表（增删、启停、逐行掩码、冷却/最近失败、备注）；已有行留空 = 保持、填写 = 替换。
- 旧单 Key 渠道在编辑器中显示「旧版单 Key」行（掩码 hint），保存时自动纳入多 Key；显式删除才清掉旧 Key。
- 每把已保存 Key 可「查看完整 Key」（调 reveal 接口，明文只存当前弹窗内存、只读展示 + 复制，关闭即清，绝不写入表单输入）。
- 模型管理「获取模型」弹窗显示 `Key ×N · 可用 M`，M = enabled 且未冷却的数量；全部不可用时警示。
- i18n 三语言（zh / en / zh-Hant）同步；`static/` 由 `npm run sync:static` 回填。

## ③ 未来扩展优先级

| 优先级 | 场景 | 理由 |
| --- | --- | --- |
| **P0** | 渠道转发 API Key（已完成一期） | 直接决定上游可用性：单 Key 限流/封禁即整条渠道不可用，收益最高。 |
| **P1** | 渠道余额查询 per-key（二期） | 目前余额查询取首把可用 Key，多 Key 渠道的余额展示不代表逐 Key 真实额度。 |
| **P2** | 非 chat 数据面（completions / embeddings / images）Key 级认证切换 | chat 已实现；其余路径仍整渠道切走，可复用同一套游标/失败分类。 |
| **P2** | OAuth 应用 / 支付商户 / 通知渠道 | 多为单实例、低频配置；多套并存有真实需求（如多商户收款），但配错不产生并发压力，可后置。 |
| **P3** | 云同步目标 / 插件 provider 设置 / 任务 Job 凭证 / Vision 工具安装 | 单目标运维配置，几乎没有轮换诉求；优先级最低。 |

## ④ 已知边界

- **Vertex 多服务账号 JSON**：Vertex 的 `api_key` 本身是一段服务账号 JSON（`bridge::vertex_auth::parse_service_account` 解析 `client_email` / `private_key`）。多 Key 时列表中每一项都应是独立 JSON，现有校验需逐项执行；不能把多个账号塞进单个 JSON。当前前端对 Vertex 不显示多 Key 编辑器。
- **明文出口唯一性**：除 `reveal` 接口外，任何渠道响应都不含 secret；reveal 为 admin 显式操作并留审计，明文不落日志/审计。
- **重复 Key**：`apply_api_keys` 不去重、不校验格式；需要时由管理面后续补。
- **冷却并存**：Key 级冷却只影响认证/额度类失败；渠道级冷却/熔断由非认证类失败触发，两者可同时存在。
- **旧 `api_key` 兼容与降级**：旧客户端/脚本只提交 `api_key` 时按 legacy 迁移处理；`api_keys` 缺省时不得因空数组语义误清空旧 Key。降级回滚时若存在多个 Key，需明确保留第一个或拒绝回滚，避免静默丢 Key。
- **迁移 UX**：旧单 Key 渠道在编辑器中以「旧版单 Key」行展示，保存即纳入多 Key；这是既定迁移路径。
- **密文与掩码**：任何出口都只允许返回 `id` + `key_hint` + `note` + 状态，复用 `mask_secret` 口径，禁止回传密文或明文。
