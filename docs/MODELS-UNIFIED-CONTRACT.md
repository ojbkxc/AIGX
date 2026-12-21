# 公开别名统一 · 账号级目录 · 统一调度与计费口径契约（#33 / #26）

状态：**已实现（后端）**。牵头：组 2（模型管理后端，分支 `feat/a2a-models-unified-backend`）。
联签：routing-agent（#28 并行调度）/ plugins-page（#25 前端消费）。参考：Agent2API `D:/GitHub/Agent2API` @ `ba2afa3`（只读）。

本文是 #33 / #26 的冻结契约：字段名、稳定 ID、状态定义、`reason_code` / 错误码枚举、
操作矩阵、统一调度与计费口径、A2A 对应关系、仍未支持项。实现与文档不一致时以本文为准，改动须先改本文并通知联签方。

---

## 1. 三字段分开（禁止混用）

| 字段 | 含义 | 例 |
|---|---|---|
| `public_model` | **AIGX 对外公开别名**。客户 Key 请求、定价表、分组白名单、Key `allowed_models`、日志 `origin_model`、`/v1/models` 清单、`/api/plugins/account-catalog` 的 `aliases[].public_model` 全部用这个名字。 | `gpt-4o` / `my-claude` |
| `model_id` | **插件账号声明的上游模型 ID**（来自目录 staging）。发往上游插件 `models.list` 同源口径。 | `claude-sonnet-4-5` |
| `provider` / `account_id` | **来源**：`provider` = 插件 ID（`source_lock.id()`，即 `plugin_id`）；`account_id` = pre-enrollment 路由账号 UUID（canonical v4）。`source` 对象另带 `plugin_version`、`target`、`source_id`（插件中心安装来源）、`source_label`。 | `provider=claude-plugin`, `account_id=<uuid>` |

- 普通渠道候选：请求名 / 映射 target；A2A 账号候选：公开别名。二者候选在**同一个公开别名**下合并（见 §7）。
- 日志 `model`（上游实际模型）与 `origin_model`（请求原名）语义不变。

## 2. 稳定 ID

| 键 | 形式 | 规则 |
|---|---|---|
| `account_id` | pre-enrollment UUID | 服务端生成；`canonical_uuid`（v4 且标准格式）才被接受；不接受客户端自定义。 |
| `model_key` | `"<account_id>:<model_id>"` | 账号级目录行的唯一键；同名模型落在两个账号上就是两行。 |
| `alias_key` | `public_model.to_ascii_lowercase()` | 别名聚合键；大小写不敏感去重（`Route` 与 `route` 同一别名）；`public_model` 保留首个来源的写法。 |
| `alias#sources[]` | `(account_id, model_id, alias)` | 同一 `alias_key` 下按 `(!route_available, account_id, model_id, alias)` 排序，可路由的来源排前。 |

## 3. 四个独立状态（不得互相推断）

| 状态 | 字段 | 判定（唯一权威） |
|---|---|---|
| 已审核 | `audited` / `audited_model_ids` / `approved_aliases` | 目录 `review.state == approved` 且该 `model_id` 在 `approved_model_ids` 内。 |
| 已发布 | `published` / `published_models` | `Book::publication_live(account_id).is_some()`（账号未撤销、发布快照的账号修订/来源锁/模型列表/别名列表与当前草稿一致）。 |
| 路由可用 | `route_available`、`reason_code` | `Book::route_eligibility(account_id, model_id, public_model, runtime_ready)`（**与数据面派发、`route_network`、`eligible_bindings`、`published_bindings_for` 同一个函数**）。账号级 `route_available` = 任一模型可用。 |
| 对客户 Key 可用 | `customer_available`、`customer_reason_code` | 路由可用 **且** Key 状态/过期/配额、Key `allowed_models` / `allowed_providers`、分组 `allows_model`、定价 `listed`、`hidden` 全部放行。仅当 `GET /api/plugins/account-catalog` 带 `key_id` 或 `group` 时计算。 |

布尔含义：
- `audited=true, published=false`：已审核未发布。
- `published=true, route_available=false`：发布快照有效，但路由门禁未过（见 `reason_code`，如 `validation_missing`、`shared_authority_unavailable`、`channel_account_disabled`、`runner_unavailable`）。
- `route_available=true, customer_available=false`：链路可路由，但该客户 Key/分组/定价不可用（见 `customer_reason_code`）。**两者永不互相覆盖**。

### 3.1 路由 `reason_code` 枚举与优先级

= `route_eligibility` 的顺序（先命中先返回）：

1. `eligible`
2. `account_missing` / `account_revoked`
3. `not_staged` / `review_revoked` / `model_not_approved` / `account_binding_mismatch` / `alias_binding_missing`
4. `catalog_stale`（插件同步目录且 `sync_state=stale`，需先刷新/重新审核）
5. `publication_blocked`（未发布，或发布被阻断：`publication_blockers` 给出逐项原因：`validation_missing`、`shared_authority_unavailable`、`runner_unavailable` 等）
6. `publication_stale`（发布后草稿/账号修订/来源锁变化，快照失效）
7. `runner_unavailable`（插件运行时未就绪）
8. `validation_missing`
9. `channel_account_disabled` / `shared_authority_unavailable`

模型行 `reason_code` 的聚合规则：该模型任一已审核别名可路由 → `eligible`；否则优先取 `Catalog.route_preflight` 的原因，回落首个别名的 `route_eligibility` 错误，再回落 `model_not_approved`。

### 3.2 客户 `customer_reason_code` 枚举与优先级

纯函数 `customer_availability(CustomerGateInputs)`（`src/api/admin/plugin_catalog/account_registry.rs`，有穷举单测），先命中先返回：

1. `route_unavailable`
2. `key_disabled` / `key_expired` / `key_quota_exhausted`
3. `key_model_not_allowed`
4. `group_not_allowed`
5. `model_not_priced`（无定价条目）
6. `model_not_listed`（`listed=false`，下架）
7. `hidden`
8. `key_provider_not_allowed`
9. `eligible`

口径注记：
- 免费模型（`price_type=free`）是「有定价条目、按 0 计费」的第三态，`model_not_priced` 不命中；下架/隐藏仍各自判定。
- 别名级 `customer_available = any(source.customer_available)`；别名级 `customer_reason_code` 在可用时为 `eligible`，否则取首个来源的原因（来源已按可路由优先排序）。
- **已知差异**：调用与 `/v1/models` 清单同源的 `user_balance_allows_call`（余额付费能力，非免费且余额不足时清单隐藏、调用 402）**不在**本诊断函数内，`customer_available=true` 不代表余额足够。
- **已知差异**：`/v1/models` 清单还应用 `key.allows_model` 与付费能力过滤；`key.allows_provider` 在详情/调用 `verify_api_key_full` 与候选过滤生效，清单侧未单独过滤（聚合视图按模型名）。

## 4. 端点：复用 / 新增

### 4.1 复用（未改语义）

| 端点 | 用途 |
|---|---|
| `GET/POST /api/plugins/accounts/pre-enrollments` | 列出/登记（绑定已安装插件与来源锁）预登记路由账号。 |
| `GET /api/plugins/accounts/pre-enrollments/:id/catalog` | 读本地草稿（staged 模型/审核/同步状态/预检/阻断项）。 |
| `PUT .../catalog` | 手工 staging（`expected_catalog_revision`）。 |
| `POST .../catalog/change` | 审核动作 `approve`（显式 `model_ids` + `aliases` + `account_id` 绑定）/ `publish` / `unpublish` / `revoke`；`expected_account_revision` + `expected_catalog_revision` CAS，冲突 409。 |
| `POST .../catalog/inspect` | **读插件声明**（`models.list`，不发远端刷新，不落目录；返回 `inspection.remote_refresh_verified=false`、`catalog_changed=false`）。 |
| `POST .../catalog/refresh` | **远端刷新**（A2A v3.7.3 语义）并写回草稿。 |
| `POST .../catalog/sync` | 旧版 sync（保留旧 dialect）。 |
| `POST .../catalog/validate` | 经插件运行时做隔离验收并记录（`validation_missing` 的前置）。 |
| `POST .../revoke` | 撤销预登记账号。 |
| `GET /api/plugins/route-network`、`GET /api/plugins/route-preview`、`PUT /api/plugins/route-channels/:id`（+ `preview`/`history`/`rollback`） | 路由渠道/成员与预检；与统一目录使用同一 `route_eligibility`。`POST /api/plugins/route-channels/:id/preview` 已返回 `changed_models[]`（受影响公开别名、`before_eligible_count`/`after_eligible_count`、`lost_last_eligible_plugin_route` 是否断供、剩余 `candidates`）与 `impact_token`，供「移除来源前显示受影响别名/剩余线路/是否断供」使用。 |
| `POST /api/models/test` | **扩展**：新增可选 `account_id`、`model_id`、`public_model`（见 §5）。 |

**`inspect` 与 `refresh` 是两件事**：`inspect` 只读声明供人核对；`refresh` 会取远端并写草稿（`origin=plugin_sync`）。
**同步只更新草稿（staging + sync 状态），不自动建别名、不覆盖已发布快照、不自动发布**；草稿变化使既有发布快照变 `publication_stale`，需重新 approve + validate + publish。
（既有语义：同账号重新 staging/refresh 模型列表会把 review 重置为 Draft，因而 `published` 保留旧快照但 `route_eligibility` 返回 `publication_stale`，不会用草稿生成客户可见模型。）

### 4.2 新增

#### `GET /api/plugins/account-catalog`（管理员，只读）

Query：`key_id`（API Key 内部 id，可选）→ 404 `"API key not found"`；`group`（可选）—— 客户分组取 `group` 优先、回落 Key 的 `group`、再回落 `"default"`；`key_id` 与 `group` 都未给时不算客户态（不出现 `customer_*` 字段）。

响应 `{success:true,data:{route_version,runner_ready,accounts[],aliases[]}}`：

`accounts[]`：
`account_id, instance_id, provider, provider_label?, plugin_version, target, source_lock, account_revision, account_status("pre_enrolled"|"revoked"), provider_account_id?, provider_account_status?, account_label?, tenant_id?, dispatch_eligible?, catalog_revision, catalog_state("not_staged"|"draft"|"approved"|"revoked"), origin("manual_staging"|"plugin_sync"), sync_state("manual"|"fresh"|"stale"), sync_error?, staged_models[], audited_model_ids[], approved_aliases[], published, published_snapshot?{account_revision,catalog_revision,route_version,model_ids[],aliases[]}, published_models[], publication_blockers[], route_available, models[], source{kind:"plugin_account",account_id,provider,plugin_version,target,source_id?,source_label?}`
- `published_snapshot` = 当前**生效的发布快照版本**（`publication_live` 命中的快照；派发绑定即以此为准确认），无生效发布时不出现。

`models[]`：
`model_key, account_id, provider, model_id, catalog_revision, origin, audited, aliases[], published, published_aliases[], route_available, reason_code, publication_blockers[], source{...}`

`aliases[]`：
`alias_key, public_model, route_available, conflict, sources[{account_id, provider, model_id, alias, audited, published, route_available, reason_code, customer_available?, customer_reason_code?}], customer_available?, customer_reason_code?`
- `conflict = sources.len() > 1`（**同名公开别名有多个来源**；不是错误，统一调度下多来源同为候选）。
- 带 `key_id`/`group` 时每个 source 与 alias 才出现 `customer_*` 字段。

数据来源：`account_registry::Registry::unified_catalog_view()`（同一 `route_eligibility`）；叠加插件中心 `list_installs/catalog_names`（`provider_label`/`source_id`/`source_label`）与 `ProviderAccounts::list`（按 `pre_enroll_account_id` 映射的 `provider_account_id/status/label/tenant_id/dispatch_eligible`）。只读诊断，不产生任何权限或路由副作用。

#### `POST /api/models/test`（扩展）

新增请求字段（均可选）：
- `account_id`：给出即走**插件账号链路**（钉住该账号，不重试、不换号）；`protocol` 非 `chat_completions` → 400。
- `model_id`：上游模型 ID；缺省用 `model`。`model` 与 `model_id` 均空 → 400。
- `public_model`：用于路由/展示的公开别名；缺省取该账号已审核别名，再回落 `model_id`。
- `provider`：可省；若给出且与账号 `source_lock.id()` 不一致 → `provider_mismatch`（400）。

响应仍为 200 `{success:true,data:{...}}`；结论在字段：
`ok, http_status, status, error, error_code, aborted, account_id, provider, model_id, public_model, route_available, reason_code, duration_ms, ttfb_ms, reply, reasoning, upstream_model, prompt_tokens, completion_tokens, total_tokens, stream, protocol, source{kind:"plugin_account",account_id,provider,plugin_version,target,model_id,public_model}`。
- 账号路径**允许在未发布/草稿/不可路由时测试**：`route_available`/`reason_code` 如实返回（缺省回落 `route_preflight`；模型可路由但请求的 `public_model` 不是已审核别名 → `alias_binding_missing`）。
- 账号路径错误码（均在 200 内 `data.error_code` + `http_status`）：`account_not_found`(404)、`invalid_account_id`(400)、`provider_mismatch`(400)、`account_revoked`(409)、`model_not_found`(404，未 staging)、`alias_binding_missing`、`runner_unavailable`(503)、`plugin_timeout`(504)、`upstream_http_error`(上游状态码)、`upstream_model_not_found`(404)、`plugin_account_unavailable`(503)、`plugin_decode_error`(502)、`plugin_config_error`(502)、`plugin_transport_error`(502)、`plugin_unavailable`(503)、`plugin_auth_error`(502)、`plugin_rate_limited`(429)、`plugin_busy`(503)、`plugin_all_failed`(502)、`plugin_aborted`(499, `aborted=true`)、`plugin_unsupported`(501)、`internal_error`(500)。

#### `POST /api/models/test/batch`（新增，管理员）

请求：`{items:[{account_id, model_id?, model?, public_model?, provider?}], prompt?, system_prompt?, stream?, timeout_secs?}`；`items` 1..=64（越界 400）。
并发 4、逐项独立执行（`buffer_unordered(4)`），单项失败**不影响**其他项、**不自动禁用模型**、不重试换号。
响应 200 `{success:true,data:{ok, total, ok_count, failed_count, results:[{index, ...同单测字段...}]}}`，`results` 按 `index` 排序。
无效项（空 `account_id`/`model_id`）：`ok=false, error_code="invalid_request", http_status=400, aborted=false`。
仅支持插件账号路径；普通渠道批量测试仍由前端并发调用 `POST /api/models/test`。

### 4.3 写接口错误码（既有口径）

`400` Input（含非法 UUID/字段/协议不匹配）、`401` 未登录、`403` 非管理员、`404` `"Plugin account metadata not found"`（账号不存在）或 `"API key not found"`、`409` 冲突（revision CAS 变化）或 `409` 带 `publication_blockers`（`PublicationBlocked`；**不**写入任何发布，保留未提交草稿供人比较）、`422` EvidenceMissing、`503` 本地账号注册表不可用。
**任何写操作失败都不产生半提交**；`409` 后草稿仍停在原 revision，前端可重读 `GET .../catalog` 比较后再提交。

## 5. 统一调度口径（一个公开别名一套 AIGX 调度）

- 客户请求名 `origin` 经 `model_mapper` 解析出 `targets`（`selection_targets`：链尾、大小写不敏感去重）+ `routing_model`。普通渠道按 target 选候选（`select_target_candidates`），**A2A 账号候选**追加在同一 `result` 之后（`build_plugin_candidates`）：
  - 插件候选匹配名字集合 = `plugin_route_names_for(model, targets)`：**请求名本身 + 全部 targets**（大小写不敏感去重）。
  - 每个名字通过 `Registry::published_bindings_for(name)` 取已发布且 `route_eligibility` 通过的绑定；按 `(account_id, model_id)` 去重，同一账号同一模型即使经多个名字可达也只尝试一次。
  - `plugin_route_eligible_model(state, model)` 使用同一名字集合（详情/清单判定与派发一致）。
  - `provider` 前缀请求（`provider:model`）直连、不走别名与插件候选。
- 公开别名存在多个来源（普通渠道 + A2A 账号，或两个 A2A 账号，或一个 A2A 账号两个模型）时，它们**同为该别名的候选**，由同一路由策略/优先级/权重/健康与冷却状态参与排序与失败转移；`/api/plugins/account-catalog` 的 `aliases[].conflict=true` 只是可视化提示。
- 并行调度（#28 routing-agent）：以 `Registry::route_dispatch_plan(Some(public_model))` / `route_dispatch_plan(None)` / `eligible_bindings()` 为唯一输入；`published_bindings_for`、`recheck_binding`（`route_version_changed`）、`route_version` 随账号/目录/路由渠道变更单调递增。
- 插件候选的绑定携带精确 `(account_id, model_id, plugin_id, plugin_version, target, catalog_revision, route_version, channel_id, channel_name, mode, role, priority, weight)`；客户端不可伪造。

## 6. 计费与客户可见口径

- **计价主键 = `public_model`**（别名）：定价表、分组白名单、Key `allowed_models`、`hidden`、`listed`、日志 `origin_model`、客户清单名称全部用公开别名。同一别名多来源共享**一套**价格与权限；切换来源不改价。
- 客户调用与清单共用谓词：`customer_visible(state, group, model)`（`pricing_store.is_available` ∧ `!is_hidden` ∧ `user_group_store.allows_model`），`/v1/models` 额外 `key.allows_model(name)` 与付费能力过滤；调用侧 `verify_api_key_full` + 定价 403 + 分组 403 + Key `allowed_providers` 过滤。
- 管理面 `/api/plugins/account-catalog` 不应用客户门禁筛选（未定价/下架模型必须留在管理视图以便配置），仅以 `customer_available`/`customer_reason_code` 诊断字段呈现。

## 7. 验收场景 ↔ 证据

| 场景 | 期望 | 证据 |
|---|---|---|
| 同名模型两账号 | 两行 `model_key` 不同（`<accA>:m`、`<accB>:m`），各自 `audited/published/route_available` | `account_registry/tests.rs::unified_catalog_view_separates_audit_publication_and_route_state` |
| 别名冲突（同一 `public_model` 多来源） | 一个 alias 条目、`conflict=true`、`sources` 多行、可路由来源排前；`route_network` 候选各自 `eligible` | 同上；`published_routes_bind_exact_account_model_plugin_and_route_version` |
| 草稿未发布 | `audited=true, published=false, route_available=false, reason_code=publication_blocked`；未审核为 `model_not_approved` | 同上 |
| 发布但无路由（渠道成员禁用/运行时未就绪/验收缺失） | `published=true, route_available=false`，`reason_code` 与 `route_network`/`reason_code` 逐字一致 | 同上（`channel_account_disabled`） |
| 下架（unpublish） | `published=false`、`published_models` 清空、`reason_code=publication_blocked` | 同上；`published_routes_...` |
| 撤销账号 | `account_status=revoked`、`catalog_state=not_staged`、草稿/发布快照清空、不再贡献别名来源；`route_network` 渠道成员 `reason=account_revoked`（判定枚举保留 `account_revoked`） | 同上；`published_routes_...` |
| 403（非管理员/非授权） | 既有 `authorized`/`verify_admin` 拒绝，不改状态 | 既有管理面鉴权测试 |
| 409（revision 冲突/发布被阻断） | `409 Conflict` 或 `409` + `publication_blockers`，草稿不半提交 | 既有 `account_registry` 并发/冲突测试 |
| 客户 Key/分组/定价门禁 | 独立 `customer_available/customer_reason_code`，不改变路由态 | `account_registry.rs` handler 测试 `customer_availability_keeps_route_and_customer_gates_separate` |
| 插件候选名字统一 | 请求名 + targets 任一命中；同 `(account_id, model_id)` 去重 | `openai/resolve.rs::plugin_route_names_include_request_and_mapping_targets_once` / `select_plugin_bindings_matches_any_name_and_dedups_account_model` |
| 真实链路单测/批测 | 按选中账号走插件 `PluginBridge`，逐项 `http_status/error_code/aborted`，失败不禁用 | 路由登记 + `model_test.rs` 结构化错误映射（见 §4.2） |

## 8. 与 Agent2API（`ba2afa3`）对应

| A2A 行为 | AIGX 对应 |
|---|---|
| `api/model_test.rs` 的 `account_id` 钉账号测试 + 批测语义 | `POST /api/models/test`（带 `account_id`）与 `POST /api/models/test/batch`（新增）。 |
| 模型管理统一视图（目录/审核/发布/路由状态） | `GET /api/plugins/account-catalog`（新增）+ 既有 `pre-enrollments/:id/catalog` 只读面。 |
| `core/model_rules` 启停/别名映射 | `model_mapper` + `selection_targets`（普通渠道）；插件候选按 `plugin_route_names_for` 同名别名加入。 |
| 预登记/验收/发布/路由网络 | 原样复用 `account_registry` 既有接口（`inspect`/`refresh`/`sync`/`validate`/`change`/`route-network`/`route-preview`/`route-channels`）。 |

**仍未支持 / 有意不做**：
- 不新增独立的「模型管理专用写接口」；写操作仍走 `account_registry` 既有端点（避免双写源）。
- 不在 `account-catalog` 内返回余额付费能力（`user_balance_allows_call`）诊断（见 §3.2 已知差异）。
- `POST /api/models/test/batch` 仅插件账号路径；普通渠道批量由既有单测接口并行完成。
- 「移除来源」（`change action=unpublish`）没有独立 dry-run 预览端点：渠道成员禁用/移除可用 `route-channels/:id/preview` 预演；下架后的影响以 `GET /api/plugins/account-catalog` 的真实 `route_available`/`reason_code` 与 `sources` 为准。
- 同名来源的协议/能力兼容性不在候选层静默过滤：插件绑定当前只声明模型 ID，`PluginBridge` 仅支持 chat_completions，非 chat 请求到插件桥会以 `Unsupported` 跳过（不静默成功）；`POST /api/models/test` 账号路径对其他协议直接 400。计价按公开别名唯一一行，不存在多来源串价。
- 已有客户调用名的兼容迁移/「不能普通编辑覆盖」不在本波范围（未新增迁移工具）。
- **并行竞速/粘滞与插件来源（合并 #242 后）**：#239 的 `build_plugin_candidates` 为每个插件绑定构造**合成 Channel**（`channel_id = plugin:<route_version>:<account_id>`，`channel_type=plugin`，`failure_policy`: Ordinary→`inherit` / SingleKey→`request_only` / UpstreamManaged→`upstream_managed`，空 api_keys，`model_mapping public_model→model_id`），并作为 `(bridge, Some(channel_id), Some(channel), Some(model_id))` 追加。Ordinary 插件候选满足 `Inherit`+单 Key+非 `request_only` → **会进入 #242 并发竞速**（#242 commit `48fa4f85b` 已在竞速 dispatch 前加 `formal_route_exclusion` guard：插件候选走 `plugin_route_exclusion → recheck_route_channel` 复核 `route_version`；去重/跳过键改为 `(channel_id, hit_target)`，同账号不同 `model_id` 共享 `channel_id` 不互吞）。**仍未完成（合并后接入项，任务 #37）**：① 粘滞候选/强制改绑仍只遍历 `channel_store` 快照，插件合成渠道不在其中（候选列表不列、不能作改绑目标、sticky 列表无渠道名）——不得声称统一调度/粘滞完成；② 两来源（普通渠道 + A2A 账号）同别名竞速/切换计费/取消回归无测试，待补。
- 并行入口（#242）**未直接**调用 `route_dispatch_plan`/`eligible_bindings`，而是消费 `resolve_scoped_bridges_with_affinity → build_attempt_plan` 的输出；插件来源进竞速的 `route_version` 复核由 `recheck_route_channel`/`formal_route_exclusion` guard 承担（粘滞路径尚未含插件来源）。
- `websocket` 协议不在此扩展内（`chat_completions` 之外仅保留既有普通渠道协议）。
- 未修改前端；消费方（plugins-page #25）按本文字段读取。
- 未在本地编译 Rust（按本波纪律由 GitHub CI 跑 fmt/clippy/test）；本机已跑 `cargo fmt --all` 与 `python tools/extract_routes.py .`（ROUTE-GATE OK）。

## 9. 联签

- 组 2（牵头，模型管理后端）：已签（`feat/a2a-models-unified-backend`）。
- routing-agent（#28 并行调度）：**已联签（2026-12-22，无分歧）**。确认：唯一可用性判据 `route_eligibility`（`route_network`/`route_dispatch_plan`/`eligible_bindings`/`published_bindings_for`/`account-catalog` 同源）；客户侧继续 `customer_visible` + `ApiKey::allows_model/allows_provider`；公开别名统一方案与「不写普通渠道白名单」；并行入口消费 `resolve_scoped_bridges_with_affinity → build_attempt_plan`，插件候选加入后自动同列。备注（不阻塞契约、合并后接入项）：① 粘滞候选目前为渠道维度（`channel_id`），不列插件账号来源，合并后按本投影补；② 合并后 **Ordinary 插件候选（合成 Channel，`failure_policy=inherit`、单 Key、非 `request_only`）会进入 #242 并发竞速**（routing-agent 已在 #242 commit `48fa4f85b` 补竞速 dispatch 前 `formal_route_exclusion → recheck_route_channel` 复核 `route_version` guard 与 `(channel_id, hit_target)` 去重）；**粘滞候选/强制改绑仍只遍历 `channel_store` 快照 → 不列插件来源、不能作改绑目标（未完成，任务 #37，合并后接入项）；两来源同别名竞速/切换计费/取消回归待补（#37）**；③ **routing-agent 的 #242 未改 `resolve.rs`**（其改动文件：`channel/affinity.rs`、`api/openai/{chat,anthropic,responses,parallel_exec,mod}.rs`、`api/admin/routing*.rs`、`app/router.rs`、`api/admin/openapi.rs`、`agent/registry/w_logs.rs`）；**#239 自身改了 `resolve.rs`**：`build_plugin_candidates(state, model, targets: &[String], allowed_providers)` 新签名 + `plugin_route_names_for` + `select_plugin_bindings` + `plugin_route_eligible_model` 按请求名+targets 判定。合并 #242 与 #239 时 `resolve.rs` 无重叠，但 `app/router.rs`、`api/admin/openapi.rs`、`api/admin/mod.rs`、agent registry 文件两边都新增了路由登记，需手工合并并重跑 `python tools/extract_routes.py .`。
- plugins-page（#25 前端）：**已确认消费（2026-12-22，无字段改名）**。按 `account_id`/`model_key`/`public_model`/`alias_key`/`source` 读取 `account-catalog`，只读、可选 `key_id`/`group`，503 显示「未启用」，404 区分 `"API key not found"` 与接口未部署；四状态独立渲染（`customer_*` 仅带 `key_id`/`group` 时显示），`reason_code`/`customer_reason_code`/`publication_blockers` 与 §3 枚举一致；写操作复用既有 `pre-enrollments catalog*` 与 `route-network`；`/api/models/test` 的 `account_id` 扩展与 `/api/models/test/batch` 本波未接测试按钮（界面不标成可用），注意界面完成 ≠ 完整兼容。
