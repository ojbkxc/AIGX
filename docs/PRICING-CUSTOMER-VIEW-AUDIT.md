# 客户视角模型/价格可见性审计（PRICING-CUSTOMER-VIEW-AUDIT）

> 审计日期：2026-12-04 ｜ 代码基线：仓库 `1.0.142`（`f9611274`，`Cargo.toml`）
> 审计方式：只读代码走查 + 定向单测/前端测试实测；**未修改任何代码**。
> 需求原话：「用户端角度，在模型价格里应该只能看见有价格的跟免费的模型，没有价格还有已下架的应该不能看见才对，还有很多细节都要考虑的。」

---

## 0. 一句话结论

`GET /api/pricing/public` 的**非管理员**分支判据是正确的（聚合可用模型 → `priced && listed` → 分组白名单 → `hidden` 覆盖 → 免费保留），
但**客户可见的其它出口没有统一到同一判据**：`/api/models/manage` 非管理员分支会泄漏未定价/已下架模型及完整价格对象，
`/api/pricing/estimate` 会为已下架/悬空定价模型报价，`hidden` 只在价格页生效；同时定价写入存在**大小写重复键**（可导致「下架不生效 / 按不同大小写收不同价」）和
**官方价被 UI 保存静默清空**的问题。前端还有第二个客户价格入口（Keys「模型价格」tab）与 `/pricing` 口径分裂。

---

## 1. 判据基线（当前代码事实）

### 1.1 数据面门禁（调用侧）

`resolve::ensure_model_priced`（`src/api/openai/resolve.rs:945-962`）：

- 无定价条目 → 403 `model_not_priced`；
- 有定价但 `listed=false` → 403 `model_not_listed`；
- `price_type="free"` 有定价条目、`listed=true` → 放行，按 0 计费（`src/pricing/mod.rs:742-744`、`:167-169`）。

该门禁被 chat / responses / images / embeddings / completions / audio / rerank / anthropic / image_compat 等数据面入口调用
（`grep ensure_model_priced(`，约 20 处），是「客户能不能用」的最终事实。

### 1.2 客户清单判据（列举侧）

`PricingStore::is_available`（`src/pricing/mod.rs:545-547`）= `get_price(name).is_some_and(|p| p.listed)`；
`retain_available_models`（`src/api/openai/models.rs:235-243`）用它过滤聚合清单。

`collect_available_models`（`src/api/openai/models.rs:50-222`）的聚合口径：

- 跳过停用渠道（`:57-60`）；
- 跳过冷却 / 熔断渠道（`:63-70`）；
- 账号型渠道只取 `status == "enabled"` 的账号（`:72-104`）；
- 按 `(provider, model)` 的模型级关闭规则过滤（`:96`、`:128`）；
- 全局别名只取启用的（`:209-213`），自定义模型登记也纳入（`:214-220`）；
- **输出统一 lowercase**（`:101`、`:115`、`:134`、`:199`；`:47-49` 的「保留首条原大小写」注释已与代码不符）。

### 1.3 公开定价页判据

`handle_public_pricing`（`src/api/admin/pricing.rs:180-212`）+ `build_public_pricing`（`:259-388`）：

- 数据源 = `collect_available_models`（启用渠道/账号聚合）；
- 非管理员：`retain_available_models`（`priced && listed`，`:191-195`），再按 `user_group_store.allows_model` 收窄（`:198-201`，大小写不敏感）；
- `build_public_pricing` 再滤一次 `priced && listed`（`:295-300`）与 `visibility == hidden`（`:282-285`）；
- 管理员：`include_unlisted=true`（`:210`），保留未定价/已下架行并带 `priced` / `listed` 标记（`:304-347`）；
- 免费模型有定价条目 → 保留可见。

**这个出口本身符合需求**；问题在其它出口。

---

## 2. 客户可见出口总表

### 2.1 后端 API 出口

| # | 出口 | 使用方 / 入口 | 数据源（file:line） | 当前过滤判据 | 与需求一致？ | 差距（file:line） | 建议修法 |
|---|---|---|---|---|---|---|---|
| B-1 | `GET /api/pricing/public`（非管理员） | `/pricing` 页 | `src/api/admin/pricing.rs:180-212`、`:259-300` | collect（启用/非冷却）→ `priced && listed` → 分组 `allows_model`（大小写不敏感）→ `hidden` 排除；免费保留 | ✅ 一致 | 无（但分组过滤在 handler 而非 builder，单测覆盖不到，见 §5） | 保持；把分组/hidden 收进可测的纯函数 |
| B-2 | `GET /api/pricing/public`（管理员） | `/pricing` 管理端 | 同上，`include_unlisted=true`（`:210`） | collect 全量（含未定价/下架），带 `priced`/`listed`；仍排除 `hidden`（`:282-285`） | ✅ 管理端设计 | `hidden` 模型对管理员也不可见；悬空定价（有价无渠道）不在 collect 里，看不到 | 见 §4「建议修」S-3 / S-9 |
| B-3 | `GET /api/models/available` | 聊天下拉 `ModelPicker`、Chat、Keys 白名单候选、GlobalSearch、KeysDocsPanel、ModelPriceTable、ChatDebugger | `src/api/admin/channels.rs:512-565` | `retain_available_models`（`:530-533`）→ 分组过滤（`:537`，**大小写敏感 `a == m`**）；无 `hidden` 过滤；管理员同样被过滤 | ⚠️ 基本一致 | 分组大小写不一致（`:537` vs `user_group/mod.rs:58-63`）；`hidden` 不生效；管理员看不到已下架/未定价 | 改用 `allows_model`；套 `hidden`；管理员可选 `include_unlisted` |
| B-4 | `GET /v1/models`（含 `/models` 别名） | 客户端 SDK / 网关发现 | `src/api/openai/models.rs:576-629`；路由 `src/main.rs:3662-3663`、`:3688-3689` | `retain_available_models`（`:593`） | ⚠️ 部分一致 | **不按分组白名单收窄**（handler 未绑定 key/user）；`hidden` 不生效；Key 级模型白名单被有意跳过（`auth.rs:478-514`，标准行为） | 用 `resolve_billing_group`（`resolve.rs:892-904`）+ `allows_model` 过滤；套 `hidden` |
| B-5 | `GET /v1/models/{model}` | 客户端模型详情 | `src/api/openai/models.rs:632-686` | 仅「启用渠道声明 / 启用别名」存在性（`:642-652`） | ❌ 不一致 | 不检查 `priced` / `listed` / `hidden`；已下架/未定价模型详情仍 200（`:652-678`） | 返回前加 `is_available` + `hidden` 判定，未通过按 404（或 403 `model_not_listed`） |
| B-6 | `GET /api/models/manage`（**非管理员分支**） | 注释明确「普通用户只拿模型+价格+能力」（`src/api/admin/model_manage.rs:89-93`） | `src/api/admin/model_manage.rs:94-145`；视图 `src/model/manage.rs:397-706` | 仅 `m.enabled` + 分组过滤（`:112-114`，大小写敏感 `a == &m.id`）；来源/映射清空（`:115-141`） | ❌ **不一致（最严重）** | **未过滤未定价/已下架/隐藏**；每行 `price: Option<ModelPrice>`（`src/model/manage.rs:271`）含 `listed`、`official_*`，客户可直接读到（`:137` 只重算 unpriced 计数） | 非管理员 retain 追加 `pricing_store.is_available(&m.id)` 与 hidden 排除；或非管理员直接复用 B-3 的客户视图 |
| B-7 | `POST /api/pricing/estimate` | 登录用户可调（当前前端未使用） | `src/api/admin/pricing.rs:551-629` | 仅 `get_price`（`:571-579`），无 `listed` / 分组 / 承载渠道校验；响应回显 `pricing.input_price` 等（`:621-626`） | ❌ 不一致 | 已下架模型仍能试算并读到价格；**悬空定价**（配了价但没有启用渠道承载）也能报价；受限分组可探测任意模型价格 | 先 `ensure_model_priced`（403 `model_not_listed`）+ `allows_model` + 承载判定（`model_declared_by_channel` 或 collect 集合） |
| B-8 | `GET /api/pricing`（管理端定价目录） | 无前端入口 | `src/api/admin/pricing.rs:136-163` | 仅 `verify_admin`，返回全部定价条目（含悬空） | ✅ 管理端设计 | 无 UI 使用；悬空条目无法在页面上管理 | 见 S-3 |
| B-9 | `GET /api/pricing/missing-models` | 管理端漏配提醒 | `src/api/admin/pricing.rs:639-687` | `verify_admin`；遍历启用渠道 + 生效别名找无价模型 | ✅ 管理端设计 | 不含账号池模型、不跳冷却渠道（管理面可接受） | 可选补账号池来源 |
| B-10 | 管理端模型管理 / 仪表盘 / 倍率面板 | `/model-manage`、`RatioPanel` 等 | `src/model/manage.rs:397-706`、`src/api/admin/model_manage.rs:144` | 全量视图，**故意不过滤**未定价/下架 | ✅ 管理端设计（源码不变量 `src/api/openai/models.rs:798-815` 钉住） | 无（但 `hidden`/悬空定价见 §3） | 保持 |

> 路由注册证据：`/api/models/available` `src/main.rs:2147-2150`；`/api/pricing/public` `:2215-2216`；`/api/models/manage` `:2219`；`/api/pricing/estimate` `:2193`；`/v1/models` `:3662-3663`。
> `/api/user/models` **不存在**（`grep` 仅命中注释；`src/main.rs:2147` 只是对齐 new-api 的注释）。

### 2.2 前端页面 / 组件出口

| # | 出口 | 入口 | 数据源（file:line） | 当前过滤判据 | 与需求一致？ | 差距（file:line） | 建议修法 |
|---|---|---|---|---|---|---|---|
| F-1 | `/pricing` 页（非管理员） | 侧边栏「模型价格」（`sidebar-layout.ts:64`）、路由 `App.tsx:231` | `GET /api/pricing/public`（`ModelPricePage.tsx:687-689`） | **完全依赖后端**；前端只做搜索/计价类型/缓存价筛选（`:743-751`） | ⚠️ 后端正确时一致 | 无客户端防御：旧后端或后端回归时 `priced=false` / `listed=false` 行会渲染（只打 tag，`:231-232`）；管理员/非管理员判定用 localStorage（`lib/utils.ts:67-69`）而非服务端角色 | 非管理员前端再滤 `!isUnpriced && !isDelisted`；用服务端角色或对 5 列/3 列做数据驱动 |
| F-2 | `/pricing` 页（管理员） | 同上 | `include_unlisted=true`（`pricing.rs:210`） | 默认渲染全集（未定价/已下架/上架三态），无视图开关（`ModelPricePage.tsx:485`、`:993-1259`） | ⚠️ 团队口径要求「管理端默认客户视图 + 开关」 | 默认就是全集，客户视角不可预览；无计数 | 默认过滤 `priced && listed`，加「显示未定价/已下架」开关与计数（或后端加 `?include_unlisted=1`） |
| F-3 | Keys 页「模型价格」tab（旧组件） | `/keys?tab=pricing`（`Keys.tsx:1590`、`:1596`） | 首选 `GET /api/user/models`（**404**，`ModelPricingPage.tsx:143-157`；路由不存在）→ 回落 `GET /api/models/available`（`:158-163`） | 可见性继承 B-3；页面自身另有一套「未定价」判据（`:108-116`） | ⚠️ 可见性大体正确，**展示/配置口径分裂** | 折扣来自 localStorage 种子而非后端 `official_*`（`officialPricing.ts:30-32`），与 `/pricing` 可能显示不同结果；无免费置顶；count 型用 `input_price` 当每次价（`:79-89`）；token 全 0 被标「未定价（不可用）」（`:108-116`）；官方价编辑只写本机（`:220-234`）；「未定价」筛选项通常为空（后端已过滤；例外是被误判的 token 全 0 行，`:118-119`、`:186-188`、`:287-297`） | tab 直接复用 `ModelPricePage` 或重定向 `/pricing`；删除旧组件/样式/测试 |
| F-4 | Keys「接入文档」模型列表 + 价格表 | `/keys?tab=docs`（`KeysDocsPanel.tsx:124-139`、`:246-248`） | `GET /api/models/available`（`ModelPriceTable.tsx:108-115`） | 可见性继承 B-3 | ⚠️ 可见性大体正确，**价格口径漂移** | count 型 `perCall` 取 `price_input`（=input_price），忽略 `count_price`（`ModelPriceTable.tsx:79-89`；后端已下发 `count_price` `channels.rs:552`）；token 全 0 显示 ¥0（`:94-95`）；缓存 0 显示 ¥0（`:97`，与 /pricing 的「—」不一致）；向客户展示 `owned_by`（`:191`） | 收敛到 /pricing 口径（复用同一展示函数/组件）；不向客户展示供应商名 |
| F-5 | 聊天下拉 / Chat / GlobalSearch / ChatDebugger / Keys 白名单候选 | `/chat`、顶栏搜索、调试视图、建 Key | `api.listModels()` → `/api/models/available`（`ModelPicker.tsx:55`、`Chat.tsx:467`、`GlobalSearch.tsx:54`、`ChatDebugger.tsx:316`、`Keys.tsx:403`） | 继承 B-3（priced && listed + 大小写敏感分组） | ⚠️ 基本一致 | 管理员看不到已下架/未定价模型（`channels.rs:530-533` 无管理员分支）；分组大小写问题同 B-3 | 管理员可选 `include_unlisted`；分组改 `allows_model` |
| F-6 | 管理端模型管理 / 倍率 / 仪表盘 | `/model-manage` 等 | `GET /api/models/manage`（`ModelManage.tsx:663`、`RatioPanel.tsx:271` 等） | 全量视图（含未定价/下架） | ✅ 故意不过滤 | 无 | 保持；官方价编辑入口见 S-5 |

---

## 3. 边界情况逐项核实

### 3.1 免费模型（`price_type=free`, `listed=true`）

- **可见**：有定价条目，`is_available` 为 true，`retain_available_models` 保留（`models.rs:235-243`）；`ensure_model_priced` 放行（`resolve.rs:949-961`）；计费恒 0（`pricing/mod.rs:742-744`）。
- **置顶**：仅 `/pricing` 页默认排序恒把 free 排第一（`ModelPricePage.tsx:767-787`，`:772-774`）。`/api/models/available`、旧 Keys 页、文档价格表不置顶（不违反需求，属展示差异）。
- **折扣**：`/pricing` 对 free 恒不显示折扣（`ModelPricePage.tsx:175-192`，`:178`）。旧 Keys 页用 localStorage 官方价时可能算出「0 折」（`ModelPricingPage.tsx:242-252` + `pricingUnits.ts:101-122`），属旧入口缺陷。
- **结论**：免费模型在所有客户出口都可见；置顶/折扣口径以 `/pricing` 为准，旧入口需收敛。

### 3.2 token 型但 input/output 全 0（无缓存价）

- `priced=true`（有条目）→ **可见**（`pricing.rs:295-300` 只看条目存在，不看数值）。
- 语义：它确实是「有价格」的零价按量模型，调用可用且按 0 计费；可见本身**符合需求**。
- 展示问题：`/pricing` 与文档价格表显示 `¥0`（`ModelPricePage.tsx:358-383`、`ModelPriceTable.tsx:94-95`），客户容易误解；旧 Keys 页更把它标成「未定价（不可用）」（`ModelPricingPage.tsx:108-116`），与「可调用」矛盾。
- **建议**：显示层把「token 型且 input=output=0、cache 空、count_price 空」渲染为「免费」；或管理端写入时提示/归一为 `free`。不建议在可见性上把它当未定价剔除（数据面确实放行）。

### 3.3 count 型但未配 `count_price`

- **可见**：有定价条目、`listed=true` 即保留；`/pricing` 按量价列「—」、按次价列「按固定额度」（`ModelPricePage.tsx:427-480`，`:452-458`）；`effective_count_price` 为 null（`pricing.rs:314`）。
- 计费事实分套餐：
  - **按次套餐**：`count_price` 有值 → 按次价；无值 → 回退全局 `billing_flat_quota`（`src/api/openai/billing.rs:72-100`，`:92-95`）。
  - **按量套餐**：`price_type=count` 时按 `input_price`/次计费（`src/pricing/mod.rs:745-747`；`billing.rs:124-142` 走同一 `calculate_cost_*`）。
- **差距**：页面把 `count_price` 展示在「按次价」列，但按量套餐用户实际按 `input_price`/次扣费；若两值不同（e2e 桩 `per-call-model`: input 0.5 vs count 0.25），按量用户看到的不是自己将支付的价格；顶部横幅「按次价不参与你的扣费」（`ModelPricePage.tsx:871-873`）对 count 型模型不成立。
- **建议**：按 `user_billing_mode` 选展示口径（token → `input_price`/次；count → `count_price`/按固定额度），或产品上要求 count 型必须配置 `count_price`。

### 3.4 `visibility = hidden` 覆盖

- **只在** `/api/pricing/public` 生效（`pricing.rs:282-285`，且对管理员也生效）。
- **不生效**：`/v1/models`（`models.rs:576-629` 无判断）、`/api/models/available`（`channels.rs:530-537` 无判断）、`/api/models/manage` 非管理员（`model_manage.rs:112-114` 无判断，且行上直接暴露 `visibility` 字段，`model/manage.rs:269`）、`/v1/models/{model}`（`models.rs:642-652`）、`/api/pricing/estimate`。
- 后果：管理员把模型设为 hidden 只能让它从价格页消失，客户端仍能从 `/v1/models` / 下拉 / manage 看到甚至调用。
- **建议**：抽统一客户可见谓词（见 §6），所有客户出口共用。

### 3.5 分组白名单（`user_group_store.allows_model`）口径

| 出口 | 判据 | 大小写 |
|---|---|---|
| `/api/pricing/public` | `allows_model(&user.group, m)`（`pricing.rs:198-201`） | 不敏感（`user_group/mod.rs:58-63`、`:161-166`） |
| `/api/models/available` | `allow_set.iter().any(|a| a == m)`（`channels.rs:537`） | **敏感**；`m` 是 lowercase、allow 列表保留管理员原始输入（`Groups.tsx:198-201` 不 lowercase） |
| `/api/models/manage` 非管理员 | `allow_set.iter().any(|a| a == &m.id)`（`model_manage.rs:114`） | **敏感**；`m.id` 保留原始大小写 |
| `/v1/models` | **无分组过滤**（`models.rs:576-629`） | — |
| `/api/pricing/estimate` | **无分组过滤**（`pricing.rs:551-629`） | — |

- 后果：管理员在白名单里写 `GLM-4`（原始大小写）时，价格页可见、数据面可调，但下拉/manage 视图可能看不到；写 lowercase 时 manage 视图对原始大小写模型 id 又看不到。受限分组的 `/v1/models` 会列出自己调不通的模型（403 `model_not_allowed`）。
- **建议**：所有出口统一走 `allows_model`；`/v1/models` 用 `resolve_billing_group(state, &key)`（`resolve.rs:892-904`）后再过滤。

### 3.6 模型名大小写（清单 lowercase vs 定价键原始大小写）

- **读侧已兼容**：`get_price` / `is_available` 精确优先 + 大小写不敏感兜底（`pricing/mod.rs:527-547`）；公开定价的元信息覆盖也对齐（`pricing.rs:390-405`）。
- **写侧未归一（缺陷）**：
  - `/api/models/price` 用 `body.model.trim()` 原样作键（`model_manage.rs:450`、`:554-567`）；`/api/pricing` POST 同样（`pricing.rs:417-429`）；`upsert_price` 按 `model_name` 精确插入（`pricing/mod.rs:578-599`）。
  - `/pricing` 页的模型名来自 `collect_available_models`，**恒为 lowercase**；管理员在该页改价/下架时 POST 的是 lowercase 名。
  - 若定价键原本是原始大小写（如 `GLM-5.3-Flash`，由模型管理页写入），上述操作会**新建一条 lowercase 副本**，原条目保留。
- **可复现后果**：
  1. 管理端「下架」只把 lowercase 副本置 `listed=false`；客户用 `GLM-5.3-Flash` 调用时 `get_price` 精确命中旧条目（`listed=true`）→ 仍可调用、仍按旧价扣费；用 lowercase 调用才 403。下架被大小写绕过。
  2. 同一模型两条定价（`/api/pricing` 管理端目录可见两条），模型管理页与 `/pricing` 页可能显示不同价格。
  3. 删除（`pricing.rs:464-469`、`model_manage.rs:605-610`）只归一到一个键，另一个变体残留。
  - 现有单测 `pricing/mod.rs:1213-1236` 明确承认「两个大小写变体并存时精确匹配胜出」，但没有覆盖「写入口应归一到已有键」。
- **建议**：写入口先 `get_price(model)`，命中则用 `existing.model_name` 作为 canonical；或统一 lowercase 存储并迁移旧键（二选一，需产品确认是否允许仅大小写不同的两个模型）。

### 3.7 悬空定价（配了价但没有任何启用渠道承载）

- **客户出口**：
  - `/pricing`、`/api/models/available`、`/v1/models`：数据源是 collect（渠道/账号聚合），悬空定价不进清单 → **不泄漏**（`pricing.rs:1017-1020` 的单测也钉住「只列聚合模型」）。
  - `/api/pricing/estimate`：直接用 `get_price` → **会泄漏**（见 B-7）。
  - `/api/models/manage` 非管理员：build_view 基于渠道/账号 → 不包含悬空定价 → 不泄漏。
- **管理员管理**：
  - `GET /api/pricing`（admin）能列出全部定价条目（含悬空），但**前端没有任何入口**使用它（`grep listPricing` 无命中）。
  - `/pricing` 管理端基于 collect，看不到悬空条目；模型管理页也看不到（没有渠道承载的行）。
  - 结论：悬空定价目前**只能通过 API 管理，UI 不可见**。
- **建议**：管理端价格页合并「定价目录中存在但无渠道承载」的行（带「无渠道承载」标记，可删除/改价），或提供独立清理入口。

### 3.8 停用渠道 / 停用账号 / 冷却渠道

- `collect_available_models` 全部跳过：停用渠道（`models.rs:57-60`）、冷却/熔断（`:63-70`）、停用账号（`:72-104`）。→ `/pricing`、`/api/models/available`、`/v1/models` 不展示这些承载的模型。
- `/v1/models/{model}` 只检查「启用渠道声明/启用别名」（`models.rs:642-652`）：不看冷却/熔断，也不看账号池模型（账号型渠道的模型在 `AccountSession.models`，渠道级 `effective_models` 可能为空）→ 冷却渠道上的模型仍可能 200；只在账号里声明的模型可能 404。属既有行为，建议顺手统一。
- `/api/models/manage` 的 build_view 只跳过停用渠道（`model/manage.rs:422-425`），**包含冷却渠道**；非管理员分支会看到这些模型（若按 B-6 修好价格过滤，冷却渠道的已定价模型仍会出现在客户 manage 视图）。建议非管理员分支也按 collect 口径或至少排除冷却渠道。

### 3.9 管理员聊天下拉被 1.0.140 过滤掉已下架模型

- `handle_available_models` 对管理员同样调用 `retain_available_models`（`channels.rs:530-533`），所以 `/chat` 的 `ModelPicker`、Keys 白名单候选都选不到已下架/未定价模型。
- 可接受性：管理员仍有替代路径——模型管理页的「模型测试」使用 `build_view`（含未定价/下架行）并支持钉住 provider+model 走真实链路（`ModelManage`/`ModelDrawer`），所以调试不被完全堵死。
- **建议**：低成本改进——管理员请求 `/api/models/available?include_unlisted=1` 时返回全集并带 `listed` 标记；或前端管理员下拉合并 `listManageModels` 的行。

### 3.10 官方价被 UI 保存静默清空（额外发现，影响管理端配置）

- `PriceBody` 的 `official_input_price` / `official_output_price` / `official_cache_price` 是普通 `Option<f64>`（`model_manage.rs:405-413`），handler 直接写入 `ModelPrice`（`:554-567`）——**缺省 = 写 null**，不是「保留旧值」。
- 前端所有价格保存/上下架请求都不带 `official_*`：
  - `/pricing` 行内保存（`ModelPricePage.tsx:598-607`）、上架/下架（`:669-677`）、设为免费（`:622-628`）；
  - 模型管理抽屉保存（`ModelDrawer.tsx:469-477`）。
- 后果：管理员通过 API 写入的官方价（`docs/PRICE-OFFICIAL-BASELINE.md` 的基准；`price_sync` 会保留本地 `official_*`，见 `src/pricing/price_sync.rs:146-148`）会在任意一次 UI 改价或上下架后被清空，`/pricing` 的「官方价 1 折」徽标随之消失。
- **建议**：后端把 `official_*` 改三态（缺省 = 保留旧值，显式 null = 清空），或前端每次保存携带当前 `official_*`；并补官方价编辑入口（S-5）。

### 3.11 `cache_price = 0` 的展示

- 后端区分 `null`（未配置）与 `0`（缓存读免费）（`channels.rs:548-550`）。
- `/pricing` 把 `0` 视为「未配置」，缓存行显示「—」并提示「未配置缓存价」（`ModelPricePage.tsx:111-114`、`:361-365`）；文档价格表显示 `¥0`（`ModelPriceTable.tsx:97`）。
- 不影响可见性/计费，属展示口径分歧；建议统一（0 显示「免费缓存」或「¥0」并统一筛选语义）。

---

## 4. 差距分档

### 4.1 必须修（违反需求 / 资金或数据正确性）

**后端**

1. **`GET /api/models/manage` 非管理员泄漏未定价/已下架/隐藏模型及完整价格对象**
   - 证据：`src/api/admin/model_manage.rs:112-114`（仅 `enabled` + 大小写敏感分组过滤）、`:137`、`src/model/manage.rs:271`（`price` 字段原样序列化）。
   - 修法：非管理员分支追加 `pricing_store.is_available(&m.id)` 与 hidden 排除；或直接复用 `/api/models/available` 的客户视图组装。
2. **`POST /api/pricing/estimate` 为已下架/悬空定价模型报价**
   - 证据：`src/api/admin/pricing.rs:571-579`、`:621-626`。
   - 修法：`ensure_model_priced` + `allows_model` + 承载判定（collect 集合或 `model_declared_by_channel`）。
3. **定价写入大小写不归一 → 重复键 / 下架可绕过 / 双价并存**
   - 证据：`src/api/admin/model_manage.rs:450`、`:543-568`；`src/api/admin/pricing.rs:417-429`；`src/pricing/mod.rs:527-536`、`:578-599`；`src/pricing/mod.rs:1213-1236`（现有测试承认双键）。
   - 修法：写入口用 `get_price` 命中的 `existing.model_name` 作为 canonical 键（保留原大小写），或统一 lowercase 并迁移。
4. **UI 价格保存/上下架清空官方价（`official_*`）**
   - 证据：`src/api/admin/model_manage.rs:405-413`、`:554-567`；`frontend/src/pages/ModelPricePage.tsx:598-607`、`:669-677`；`frontend/src/components/ModelDrawer.tsx:469-477`。
   - 修法：后端 `official_*` 三态保留，或前端携带当前值。
5. **`visibility=hidden` 只在 `/pricing` 生效**
   - 证据：`src/api/admin/pricing.rs:282-285` vs `src/api/openai/models.rs:593`、`src/api/admin/channels.rs:530-537`、`src/api/admin/model_manage.rs:112-114`、`src/api/openai/models.rs:642-652`。
   - 修法：抽统一客户可见谓词并接入全部客户出口。
6. **分组白名单口径不一致（大小写敏感 + `/v1/models` 完全不过滤）**
   - 证据：`src/api/admin/channels.rs:537`、`src/api/admin/model_manage.rs:114`、`src/user_group/mod.rs:58-63`、`src/api/openai/models.rs:576-629`。
   - 修法：统一 `allows_model`；`/v1/models` 解析 key 的计费分组后过滤。

**前端**

1. **Keys「模型价格」tab 与 `/pricing` 双入口口径分裂**
   - 证据：`frontend/src/pages/Keys.tsx:1590`、`:1596`；`frontend/src/components/ModelPricingPage.tsx:6-20`（依赖不存在的 `/api/user/models`）、`:143-170`、`:108-116`、`:79-89`、`:220-234`；`src/main.rs:2147-2150`（无 `/api/user/models` 路由）。
   - 修法：tab 复用 `ModelPricePage`（或重定向 `/pricing`），删除旧组件及其 localStorage 官方价逻辑。
2. **`/pricing` 非管理员无防御过滤**
   - 证据：`frontend/src/pages/ModelPricePage.tsx:693`、`:743-751`（仅搜索/类型/缓存价筛选）；`:231-232` 只打「未定价/已下架」tag。
   - 修法：非管理员再滤 `!isUnpriced(row) && !isDelisted(row)`，兼容旧后端字段缺失。
3. **管理端 `/pricing` 默认全集、无「客户视图」开关**
   - 证据：`frontend/src/pages/ModelPricePage.tsx:485`、`:993-1259`；后端 `include_unlisted` 仅按角色（`src/api/admin/pricing.rs:210`）。
   - 修法：默认客户视图（`priced && listed`）+「显示未定价/已下架」开关 + 计数；后端可加显式 `?include_unlisted=1`。
4. **次要客户价格面（Keys 文档价格表）价格口径错误**
   - 证据：`frontend/src/components/dashboard/ModelPriceTable.tsx:79-89`（count 用 `price_input` 而非 `count_price`）、`:94-95`（token 全 0 显示 ¥0）；`frontend/src/components/KeysDocsPanel.tsx:246-248`（第二套价格表）。
   - 修法：复用 `/pricing` 的展示函数/组件，统一 count / 零价 / 免费 / 缓存口径。

### 4.2 建议修

- **S-1 `/v1/models/{model}` 存在性泄漏**：`src/api/openai/models.rs:642-652` 未校验 `priced/listed/hidden`，已下架/未定价模型详情仍 200。加 `is_available` + hidden 判定。
- **S-2 count 型按量套餐实付展示**：`src/pricing/mod.rs:745-747`、`src/api/openai/billing.rs:124-142`；`ModelPricePage.tsx:427-480`、`:871-873`。按 `user_billing_mode` 选展示口径，或要求 count 型必配 `count_price`。
- **S-3 悬空定价管理入口**：`GET /api/pricing` 有数据（`src/api/admin/pricing.rs:136-163`）但无前端；`/pricing` 管理端基于 collect 看不到（`:190-195`、`:259-269`）。管理端价格页合并「有价无渠道」行或提供清理。
- **S-4 管理员下拉包含已下架/未定价**：`src/api/admin/channels.rs:530-533` 无管理员分支；建议 `include_unlisted` 参数（替代路径：模型管理页模型测试）。
- **S-5 官方价无编辑 UI**：`ModelPricePage.tsx:1123-1253` 编辑表单无 `official_*`；建议补字段（与必须修 #4 一起做）。
- **S-6 `owned_by` 对客户暴露**：`src/api/admin/channels.rs:542`、`KeysDocsPanel.tsx:227`、`ModelPriceTable.tsx:191`、`GlobalSearch.tsx:114`。与公开定价「不暴露上游供应商名」口径不一致，建议客户侧隐藏。
- **S-7 token 全 0 语义展示**：建议显示「免费」或写入时归一为 `free`；`cache_price=0` 与「未配置」统一展示语义（`ModelPricePage.tsx:111-114`、`:361-365`）。
- **S-8 测试缺口**：非管理员 manage 过滤、estimate 门禁、分组大小写、`/v1/models` 分组、upsert 大小写归一、官方价保留、`get_model` 门禁、客户可见性 e2e（见 §5）。
- **S-9 管理员 `/pricing` 排除 hidden**：`src/api/admin/pricing.rs:282-285` 对管理员也排除 hidden；模型管理页仍可管理，可接受，若要统一可给管理员保留 hidden 行。

### 4.3 可不修

- `/v1/models` 忽略 Key 级模型白名单（`src/api/auth.rs:478-514`）：列举请求无具体 model，属标准行为。
- `/v1/models` 输出 `owned_by`：OpenAI 标准字段且是厂商归属而非渠道名。
- 免费模型在次要价格面不置顶：`/pricing` 已置顶，需求未要求所有出口一致。
- 管理员分组白名单在 `/api/pricing/public` 同样生效：默认 `default` 组不限。

---

## 5. 测试现状与本次实测

### 5.1 本次运行（只读）

Rust（`cargo test --bin aigx`，target `D:/tmp/aigx-audit`）：

| 过滤 | 结果 |
|---|---|
| `public_pricing` | **11 passed / 0 failed**（含 `public_pricing_filters_hidden_and_unpriced_models`、`public_pricing_filters_unlisted_for_non_admin_only`、`public_pricing_unpriced_visible_to_admin_only`、`public_pricing_only_lists_aggregated_models`） |
| `pricing::tests::` | **45 passed / 0 failed**（含 `is_available_joins_priced_and_listed`、`price_lookup_falls_back_to_case_insensitive`、`free_price_type_costs_zero`、`official_and_listed_defaults_backward_compatible`） |
| `shared_catalog_tests` | **7 passed / 0 failed**（含 `client_lists_apply_pricing_gate_but_manage_view_does_not`、`available_models_uses_shared_collector`） |

前端（`npx vitest run`，`frontend/`）：

| 套件 | 结果 |
|---|---|
| `src/pages/ModelPricePage.test.tsx` | 58 passed |
| `src/components/ModelPricingPage.test.tsx` | 5 passed |
| `src/components/dashboard/ModelPriceTable.test.tsx` | 10 passed |
| 合计 | **73 passed / 0 failed** |

### 5.2 已有覆盖

- 公开定价：hidden / unpriced / unlisted 三态、管理员可见性、count_price、official_*、聚合数据源、分组倍率单值（`src/api/admin/pricing.rs:947-1436`）。
- `is_available` 三态与大小写兜底（`src/pricing/mod.rs:1123-1144`）。
- 客户端清单必须过定价门禁、管理视图不得过滤（源码级不变量，`src/api/openai/models.rs:798-815`）。
- e2e：管理员价格页（`frontend/e2e/models.spec.ts:561-680`）与普通用户**布局**（`:682-717`）。

### 5.3 缺口（建议补）

1. `/api/models/manage` 非管理员分支的价格/上下架/hidden 过滤（当前无测试）。
2. `/api/pricing/estimate` 对 `listed=false` / 悬空定价 / 分组受限的拒绝。
3. 分组白名单大小写：`/api/models/available`、`/api/models/manage`、`/v1/models` 三处同口径测试。
4. 定价 upsert 的大小写归一（现有测试只证明「双键可并存、精确优先」，未防写入口制造双键）。
5. 官方价在 UI 价格保存/上下架后保留。
6. `/v1/models/{model}` 对已下架/未定价模型的拒绝。
7. e2e 客户可见性：static-server 的 `PUBLIC_PRICING`（`frontend/e2e/static-server.mjs:220-244`）目前只有 4 条已定价模型、且没有 `priced/listed` 字段，无法覆盖「未定价/已下架不出现」；普通用户 e2e（`:682-717`）只验布局。建议桩里加入 `priced:false`、`listed:false`、`hidden` 行，并断言客户视图不出现、管理端开关能出现。

---

## 6. 建议的统一修法（供 backend / fe 任务落地）

### 6.1 后端：一个客户可见谓词，所有出口共用

建议在 `AppState` / `pricing` 侧提供（示意）：

```rust
// 语义：有定价 && listed && 非 hidden && 分组允许（None/空 = 不限）
fn is_customer_visible(state: &AppState, group: &str, model: &str) -> bool
```

接入点：

- `/v1/models`（`models.rs:576-629`）：`retain_available_models` 内追加 hidden；handler 用 `resolve_billing_group` 过滤 group。
- `/api/models/available`（`channels.rs:512-565`）：分组改 `allows_model`；追加 hidden。
- `/api/models/manage` 非管理员（`model_manage.rs:112-114`）：追加 `is_available` + hidden；分组改 `allows_model`。
- `/v1/models/{model}`（`models.rs:642-652`）：未通过谓词 → 404/403。
- `/api/pricing/estimate`（`pricing.rs:551-629`）：`ensure_model_priced` + `allows_model` + 承载判定。
- `/api/pricing/public`：保持，但把 group/hidden 过滤下沉到可单测的纯函数。

### 6.2 后端：定价写入归一

- `handle_upsert_model_price` / `handle_add_pricing`：写入前 `get_price(model)`，命中则把 `model_name` 改成 `existing.model_name`（保留首次大小写），再 `upsert_price`。
- 或统一 `upsert_price` 内部做大小写归一（需评估「仅大小写不同的两个模型」是否合法；按 `collect` 的 lowercase 去重口径，应视为同一模型）。
- `official_*` 三态化（缺省保留）。

### 6.3 前端：一个客户价格组件

- `Keys` 的「模型价格」tab 复用 `ModelPricePage` 或重定向 `/pricing`；删除 `ModelPricingPage`（含 localStorage 官方价）。
- `KeysDocsPanel` 的价格表复用 `/pricing` 的展示函数（或直接嵌入同一组件），不再维护第二套 `priceRowOf`。
- `/pricing`：
  - 非管理员防御过滤 + 计数 + 空态；
  - 管理员默认客户视图 + 开关；
  - 价格编辑保存时携带 `official_*`；
  - count 型按 `user_billing_mode` 展示实付口径。

---

## 7. 附：本次审计证据与约束

- 代码基线：`Cargo.toml` version `1.0.142`；`git log -1` = `f9611274 chore(release): 版本升至 1.0.142…`。
- **部署版本待核实**：任务背景称生产仍为 `1.0.139`（未在本次审计中验证）。本审计基于仓库 `1.0.142`；若生产未升级，`listed` 过滤、`ensure_model_priced` 的 `model_not_listed`、`retain_available_models` 等行为可能不存在，需先确认线上版本再判断线上泄漏面。
- 本次未修改任何代码；仅新增本审计文档。
- 共享工作树约束：未执行 git reset/checkout/restore/stash/clean，未 commit/push，未触碰 `static/`。
- 关键源码位置已在各表/各节以 `file:line` 标注；测试命令与结果见 §5.1。
