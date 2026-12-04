# 价格体系第二轮完善审计（PRICING-POLISH-AUDIT）

> 审计日期：2026-12-04 ｜ 代码基线：`HEAD = 36a489e3`（Cargo 1.0.142）
> 上一波定价提交 `93bfbf88`（客户可见性统一 + 官方价三态保留）之后，**定价相关源码零改动**（`git log 93bfbf88..HEAD -- src/pricing src/api/admin/pricing.rs src/api/admin/model_manage.rs src/api/openai/models.rs frontend/src/pages/ModelPricePage.tsx ...` 为空）。
> 审计方式：只读代码走查 + 前端单测实测（`vitest` 118 passed）+ i18n 检查（绿）+ e2e 断言阅读（未执行：共享工作树正在被另一会话重建 `static/`）+ 生产接口未探测（仓库内无生产 URL）。
> 本次未修改任何代码；仅新增本审计文档。未提交、未 bump 版本、未触碰 `static/`。

---

## 0. 一句话结论

上一波把「客户能看到哪些模型」的口径统一了（五出口共用 `customer_visible`，已核实），但**「客户看到的数字是不是他实际要付的钱」还没对齐**：

1. 客户价格页的「实付价 = 基准价 × 组倍率」**漏了模型倍率 `model_ratio`**——管理端三个入口都能设置它，设置后客户看到的价与实扣可差 N 倍（P0）；
2. **count 型模型对按量用户完全不显示真实每次价**（按量用户按 `input_price/次` 扣费，页面显示「—」+ 不适用于他的 `count_price`），e2e 桩本身就能复现（P0）；
3. 上一波修掉的三类写入口缺陷（大小写双价 / 下架绕过 / 官方价清空）在**旧接口 `/api/prices`** 上原样存在，且该接口被 OpenAPI 与 BUSINESS.md 当正式 API 文档化（P0）。

另外，运营侧「官方价」目前**没有任何 UI 可看/可改**（只能 curl），折扣只显示 ≈1 折，价格变更无审计。这三点构成本波最值得投入的管理端改进（P1）。

---

## 1. 已核实为正确、不建议重做的部分

| # | 事实 | 证据 |
|---|---|---|
| 1 | 五个客户出口共用同一可见谓词（有价 + 上架 + 非 hidden + 分组白名单，大小写不敏感） | `src/api/openai/models.rs:242-261`；`src/api/admin/pricing.rs:270-404`；`src/api/admin/channels.rs:523-527`；`src/api/admin/model_manage.rs:109-140`；`src/api/admin/pricing.rs:583-615`（estimate） |
| 2 | `official_*` 三态（缺键保留 / 显式 null 清空 / 有值覆盖）已在两个主写入口落地并有测试 | `src/api/admin/pricing.rs:45-52,430-437`；`src/api/admin/model_manage.rs:408-415,569-581`；测试 `pricing.rs:1683-1755`、`model_manage.rs:1393-1417` |
| 3 | 写入口大小写归一（`canonical_name`）已落地并有测试 | `src/pricing/mod.rs:545-549`；`src/api/admin/pricing.rs:417-419`；`src/api/admin/model_manage.rs:549`；测试 `pricing/mod.rs:1159-1196` |
| 4 | 非管理员 `/api/models/manage` 不再泄漏未定价/下架/hidden 行与价格对象 | `src/api/admin/model_manage.rs:100-141` |
| 5 | 前端客户视图有防御过滤；管理员默认客户视图 + 开关 + 计数 + 三分类空态 | `frontend/src/pages/ModelPricePage.tsx:196-198,808-811,869-896`；测试 `ModelPricePage.test.tsx:1043-1166` |
| 6 | Keys「模型价格」tab 复用同一实现，旧 `ModelPricingPage`/localStorage 官方价已删除 | `frontend/src/pages/Keys.tsx:37-39,1599`；全库无 `officialPricing` 引用 |
| 7 | 免费模型（`price_type=free`，`listed=true`）在所有客户出口可见、置顶、恒 0 计费 | `src/pricing/mod.rs:755-757`；`src/api/admin/pricing.rs:1495-1520`；`ModelPricePage.tsx:843-845` |
| 8 | `count_price` 未配置时**不回退** `input_price` 展示（按次用户口径正确） | `ModelPricePage.tsx:144-149,496-510`；`ModelPriceTable.tsx:82-99` |
| 9 | 定价写入口对负价/NaN/超上限/非法 `price_type` 有校验 | `src/api/admin/pricing.rs:92-140`；`src/api/admin/model_manage.rs:456-534`；`src/pricing/mod.rs:592-600` |
| 10 | e2e **同时跑 desktop 与 mobile 两个 project**（lead 候选 9 的「只跑 desktop」不成立） | `frontend/playwright.config.ts:23-46`；CI `.github/workflows/ci.yml:237`（`npx playwright test`，无 `--project` 过滤） |
| 11 | i18n 检查在当前 HEAD 为绿（另一会话的 `f674fb75` 已补齐） | `npm run i18n:check` → `缺失 0 / 0` |

---

## 2. Lead 候选清单逐项核实

| 候选 | 核实结果 | 关键证据 | 归入 |
|---|---|---|---|
| 1. 官方价无 UI 编辑入口 | ✅ 属实，且**连只读展示都没有**（三个 UI 都只回传 `official_*`） | `ModelPricePage.tsx:229-239,1249-1379`；`ModelDrawer.tsx:43-48,474-488,522-579`；`ModelManage.tsx` 无 official | PP-04 |
| 2. 折扣只支持 ≈1 折 | ✅ 属实（ratio 0.095–0.105 之外一律不显示） | `ModelPricePage.tsx:165-222`；`pricingUnits.ts:101-122` | PP-05 |
| 3. 官方价客户侧不展示数值 | ✅ 属实（徽标只有文案；展开详情只有上下文/能力/计价类型） | `ModelPricePage.tsx:252-281,1435-1470` | PP-06 |
| 4. USD 视图汇率依赖（生产 CNY=1.0） | ✅ 代码路径成立：fx=1 时 USD 视图与 CNY 同值；前端只在 ≤0 时兜底 7.3，无警告 | `ModelPricePage.tsx:783-789`；`src/api/admin/pricing.rs:367-390`；`Settings.tsx:310-321` | PP-10 |
| 5. 悬空定价无管理入口 | ✅ 属实（`GET /api/pricing` 全量目录无前端消费） | `src/api/admin/pricing.rs:144-171`；全库 grep `listPricing` 无命中 | PP-11 |
| 6. 批量操作缺失 | ⚠️ 部分属实：ModelManage 已有批量启停/设思考等级/删定价/删自定义；**缺**批量设价、批量官方价、批量上下架、批量免费 | `ModelManage.tsx:381,3305-3320` | PP-20 |
| 7. count 型按量套餐实付口径 | ✅ 属实且比原描述更严重（反向也缺：按次用户对 token 型的固定额度显示「—」） | `src/pricing/mod.rs:758-759`；`ModelPricePage.tsx:398-403,499-510` | **PP-02（P0）** |
| 7b. 客户侧 owned_by 暴露 | ✅ 仍存在（Keys 文档价格表 / 全局搜索） | `ModelPriceTable.tsx:146,197,215`；`KeysDocsPanel.tsx:227`；`GlobalSearch.tsx:114` | PP-19b |
| 7c. 非管理员 manage 含冷却渠道行 | ✅ 属实（`build_view` 只跳停用渠道） | `src/model/manage.rs:422-425` vs `src/api/openai/models.rs:63-70` | PP-24 |
| 8. hidden 是否应拦数据面 | ✅ 事实：hidden 只挡展示（5 出口 + estimate），数据面 `ensure_model_priced` 不查 hidden | `src/api/openai/resolve.rs:945-962`；`src/model/metadata.rs:710-727` | PP-30（产品决策） |
| 9. 行为级测试缺口 | ✅ 属实；但 e2e 双 project 事实需纠正（见 §1 #10） | `src/api/openai/models.rs:832-886`（include_str 断言）；`pricing.rs:1700-1755` | PP-12 |
| 10. 文案/空态/a11y/i18n/精度/排序/搜索/未定价引导 | 多数已达标；仍有折扣文案、英文「折」、token 全 0、精度等小项 | 见 PP-13/14/35/36/37 | P2 |
| 11. 价格变更留痕 / 刷新一致性 | ✅ 无审计；刷新一致性有 60s stale 窗口 | 见 PP-08/19 | P1/P2 |

---

## 3. 详细发现

> 标记：**事实** = 当前代码可验证；**建议** = 产品/实现建议。

### P0（必须修：客户看到的钱与实扣不一致 / 数据正确性）

#### PP-01 模型倍率 `model_ratio` 没有进入客户价格展示，实付价可差 N 倍

- **现状（事实）**
  - 公开定价只下发**当前用户组**的 `user_group_ratio`，每行没有 `model_ratio`（`src/api/admin/pricing.rs:320-342,392-403`）。
  - 前端「实付价」只乘组倍率：`applyGroupRatio(base, groupRatio)`（`frontend/src/pages/ModelPricePage.tsx:160-163`），页面文案明确写「实付价 = 基准价 × 本组倍率」（`:452-461,979-992`）。
  - 实际计费 = `base × model_ratio × group_ratio`：`src/pricing/mod.rs:751-753`（token）、`src/api/openai/billing.rs:96-99`（count）、`:445,486`（预留快照）。
  - `model_ratio` 可在三个管理入口设置：价格页编辑表单「模型倍率」（`ModelPricePage.tsx:1333-1349`）、模型抽屉（`ModelDrawer.tsx:561-564`）、模型管理「定价倍率」面板（`RatioPanel.tsx`）；模型管理列表还会显示 `×N`（`ModelManage.tsx:1706`）。
- **问题（事实）**：管理员把某模型倍率设为 2 后，客户页仍显示基准价并标「实付价」，实际扣 2 倍；设为 0.5 则反向。价格页自己的编辑表单就能制造这个状态。
- **影响**：客户（价格误导、账单与页面不符）；正确性（报价契约破裂）；管理（运营以为改了价、客户看到的没变）。
- **建议修法**：`build_public_pricing` 每行增加 `model_ratio`（缺省 1.0）；前端实付价 = 基准 × `model_ratio` × `group_ratio`，组倍率说明改为「基准价 × 模型倍率 × 本组倍率」；折扣徽标也用实付价（PP-15 一并解决）；价格页编辑表单预填并显示当前倍率。补单测（ratio=2）与 e2e。
- **优先级：P0**（生产是否已配置 `model_ratio` 需核实 `/api/ratios`；即便当前全为 1.0，管理端随时可触发）。

#### PP-02 count 型模型：按量用户看不到真实每次价；按次用户对 token 型的固定额度显示「—」

- **现状（事实）**
  - 计费与套餐无关：`price_type=count` 恒按 `input_price/次` 扣（`src/pricing/mod.rs:758-759`；`src/api/openai/billing.rs:135-142`）。
  - 页面：count 型在「按量价」列显示「—（该模型按次计费，无按量价）」（`ModelPricePage.tsx:398-403`）；「按次价」列显示 `count_price`（`countPriceOf` `:144-149`；`:474-527`）。
  - 顶部横幅对 token 用户写「按次价不参与你的扣费」（`:965-977`）——于是 token 用户对 count 型模型**一个可用数字都看不到**。
  - 反向缺口：按次用户调用**未配 `count_price` 的 token 型模型**会回退全局固定额度（`billing.rs:92-95`），页面却显示「—（未配置按次价）」（`:499-510`），只有 `price_type=count` 才显示「按固定额度」。
  - **e2e 桩自证**：`per-call-model`（`input_price: 0.5`、`count_price: 0.25`，`frontend/e2e/static-server.mjs:242`）+ `user_billing_mode: 'token'`（`:268`），e2e 断言页面显示 `¥0.25` 且「—」（`frontend/e2e/models.spec.ts:654-660`）——该用户实际按 `input_price=0.5` 扣费。
- **问题（事实）**：页面把「按次套餐的价」展示给按量用户，而按量用户真正支付的 `input_price` 完全不可见；反之按次用户的固定额度回退在 token 型上不显示。
- **影响**：客户（买不明白、可能按错误价格决策）；正确性（报价与实扣不一致）。
- **建议修法**：展示按 `user_billing_mode` 分支：
  - token 用户 + `price_type=count` → 按量价列显示「每次 ¥input_price（按量套餐）」；
  - count 用户 + 任意非免费模型 + 未配 `count_price` → 按次价列显示「按固定额度」；
  - 两列表头或单元格标注「你的套餐适用」；横幅文案同步（count 型按每次价扣，而非 token 用量）。
  - 次要面 `ModelPriceTable` 同步（需 `/api/models/available` 下发 `user_billing_mode` 或改用公开定价接口）。
- **优先级：P0**。

#### PP-03 旧定价写接口 `/api/prices` 绕过上一波全部防护

- **现状（事实）**
  - 路由仍注册：`src/main.rs:2963-2971`（`GET/POST /api/prices`、`PUT/DELETE /api/prices/:model`）。
  - handler 直接 `body.to_model_price()` + `upsert_price`（`src/api/admin/legacy.rs:1840-1871`）：
    - 无 `canonical_name` → 可造大小写副本（下架只下架副本）；
    - 无 `validate()` → 可写入负数 / NaN / 超上限（`PriceRequest::validate` 未被调用）；
    - `official_*` 缺键即清空（`to_model_price` 的 `flatten()`，`src/api/admin/pricing.rs:77-79`）；
    - `listed` 缺省 `true`（`pricing.rs:81`）→ **静默把已下架模型重新上架**；
    - `created_at` 每次重置为 now。
  - DELETE 精确删除、不归一（`legacy.rs:1874-1887`）。
  - 该接口被 OpenAPI（`src/api/admin/openapi.rs:383-387`）与 `docs/BUSINESS.md:121-122` 当正式 API 文档化。
  - 上一波的源码级不变量只检查 `admin/pricing.rs` 与 `admin/model_manage.rs`（`src/api/admin/pricing.rs:1721-1734`），漏掉 `legacy.rs`。
- **问题（事实）**：上一波 declared must-fix 的四类缺陷（大小写双价 / 下架绕过 / 官方价清空 / 非法价格）在这条 API 上全部可复现。
- **影响**：管理/正确性（数据损坏、下架失效、资金口径）；客户（被重新上架的模型可调用）。
- **建议修法**：抽一个 `apply_price_request(existing, body) -> ModelPrice` 纯函数（canonical + validate + official tri-state + listed/created 保留），三个主入口与 legacy 三入口共用；或删除 legacy 路由并在 OpenAPI 标 deprecated。补源码级不变量：所有 `to_model_price` 调用点必须经过合并函数。
- **优先级：P0**（API-only；若生产脚本仍在使用 `/api/prices` 则必须本波修）。

---

### P1（值得做：客户体验 / 运营效率 / 可维护性）

#### PP-04 官方价没有任何编辑或查看入口

- **现状（事实）**：价格页编辑表单只有计价方式/输入/输出/缓存/按次价/模型倍率（`ModelPricePage.tsx:1249-1379`）；模型抽屉 PricingTab 同样没有 official 字段（`ModelDrawer.tsx:522-579`）；两者都只在保存时原样回传 `official_*`（`ModelPricePage.tsx:229-239,663,687,740`；`ModelDrawer.tsx:474-488`）。模型管理/倍率面板也不显示。旧 Keys 页曾有的「修改官方价」只是 localStorage（已随 `ModelPricingPage` 删除），对应 i18n 键已孤儿（`zh.json:988,1979,2135`）。
- **问题（事实）**：`docs/PRICE-OFFICIAL-BASELINE.md` 的 27 条官方价生产配置只能通过 curl/API 维护；管理员在 UI 上看不到某模型当前官方价，也无法核对折扣徽标是否正确。
- **影响**：管理（运营效率、易错）；客户（官方价维护滞后 → 折扣徽标缺失）。
- **建议修法**：价格页编辑表单 + 抽屉补三个官方价输入（预填 `row.official_*`，空 = 显式 null）；表格/详情与抽屉显示当前官方价与折扣；仅对 token 型展示（官方价单位是每百万 token，count 型量纲不同，见 PP-16）。
- **优先级：P1**（若本波目标包含「运营可自助维护官方价」，可升 P0）。

#### PP-05 折扣只显示 ≈1 折，其他折扣力度完全不可见

- **现状（事实）**：`officialDealOf` 只在 `|ratio − 0.1| ≤ 0.005` 时返回徽标（`ModelPricePage.tsx:165-222`）；8 折、5 折等一律不显示。`formatDiscount` 本身支持任意比率（`pricingUnits.ts:119-122`）。
- **问题（事实）**：官方价已配置但售价不是 1 折的模型，客户看不到任何折扣信息；运营也无法用「折扣」作为卖点。
- **影响**：客户（决策信息缺失）；业务（折扣运营手段受限）。
- **建议修法**：官方价存在且 `ratio < 1` 时显示「约 N 折」（1 折保留醒目样式，其余用普通徽标）；`ratio ≥ 1` 不显示；免费模型仍不显示。容差可保留用于「1 折」文案的精确匹配，但不再作为唯一显示条件。
- **优先级：P1**。

#### PP-06 官方价数值不在客户侧展示

- **现状（事实）**：客户/管理员都只能看到徽标文案（`ModelPricePage.tsx:252-281`）；展开详情只有上下文长度/能力/计价类型（`:1435-1470`），没有「官方 ¥X / 本站 ¥Y」对照。
- **问题（事实）**：客户无法判断「1 折」到底便宜多少；管理员也无法在价格页核对官方价。
- **影响**：客户（价值感知弱）；管理（核对困难）。
- **建议修法**：展开详情增加一行「官方价：输入 ¥X / 输出 ¥Y / 缓存 ¥Z（约 N 折）」，按当前货币换算、不乘组倍率（官方价是参考价）；与 PP-04/PP-05 一起做。
- **优先级：P1**。

#### PP-07 管理员默认客户视图下没有任何编辑入口

- **现状（事实）**：`showAll` 默认 false（`ModelPricePage.tsx:539-541`）；编辑/上下架按钮只在 `admin && showAll` 分支渲染（`:1119,1189-1219`）；开关文案是「显示未定价 / 已下架」（`:998-1008`），不暗示「管理模式」。
- **问题（事实）**：管理员要改一个**在售**模型的价格，必须先把一个名字看起来只跟「未定价/已下架」有关的开关打开。首次使用很难发现。
- **影响**：管理（改价路径反直觉、效率低）。
- **建议修法（二选一）**：① 客户视图对管理员保留行内「编辑」入口（编辑表单不依赖 showAll）；② 开关改名为「管理模式（含未定价 / 已下架）」并加一行说明。推荐 ①。
- **优先级：P1**。

#### PP-08 价格 / 倍率 / 上下架变更没有审计日志

- **现状（事实）**：`handle_upsert_model_price` / `handle_remove_price`（`src/api/admin/model_manage.rs:446-648`）、`handle_add_pricing` / `handle_delete_pricing`（`src/api/admin/pricing.rs:407-485`）、legacy 三入口、`handle_update_ratios` 均不调用 `record_audit`；同期渠道/用户/兑换码等写接口都写（如 `src/api/admin/channels.rs:584`）。`LogStore.audits` 已有 UI 可看。
- **问题（事实）**：改价是资金敏感配置，谁在什么时候把哪个模型从多少改成多少，系统没有留痕；事故无法复盘。
- **影响**：管理（合规/追责）；正确性（误改无法定位）。
- **建议修法**：上述写入口记录 `action=price.upsert/price.remove/price.listed/ratio.update`、`target=model`、`before/after`（JSON 快照）。成本很低。
- **优先级：P1**。

#### PP-09 批量删除定价的文案是错的，且方向危险

- **现状（事实）**：模型管理批量操作弹窗写「未定价的模型会被跳过；**删除后按 0 计费**。」（`frontend/src/pages/ModelManage.tsx:3328`）。B09 之后删价 = 未定价，数据面 `ensure_model_priced` 直接 403 `model_not_priced`（`src/api/openai/resolve.rs:949-954`）。
- **问题（事实）**：管理员可能以为删价=免费，实际把模型对客户彻底关死（调用被拒）。
- **影响**：管理（误操作导致客户中断）；客户（模型突然不可用）。
- **建议修法**：文案改为「删除后模型变为未定价，客户调用会被拒绝（403）；如需免费请设为免费计价」。顺带确认批量删除是否需要二次确认（当前有执行按钮，无 confirm）。
- **优先级：P1**。

#### PP-10 USD 视图在汇率 1:1 时无提示；Settings 把 7.3 兜底当成「已配置」；文案过时

- **现状（事实）**
  - lead 报生产 `currencies.CNY = 1.0`（未独立验证；仓库无生产 URL）。代码路径：`build_public_pricing` 直接使用配置汇率（`src/api/admin/pricing.rs:367-390`）；前端只在 `fx ≤ 0 / 非有限` 时兜底 7.3（`ModelPricePage.tsx:783-789`）。fx=1 时 USD 视图数值与 CNY 相同、只换 `$` 符号。
  - `GET /api/pricing/exchange-rates` 未配置时 CNY 返回 **7.3 兜底**（`src/api/admin/legacy.rs:3183-3189`），而 Settings 用 `rates.CNY > 0` 判断「已配置」（`Settings.tsx:310-321`）→ 新部署会显示「当前生效：1 USD ≈ ¥7.3」，其实什么都没存。
  - Settings 文案「模型价格与账单按美元计价，这里配置 1 美元折算多少人民币，用于人民币口径的展示与结算。」（`Settings.tsx:610-612`）已过时：价格是 CNY 基准，汇率**只用于展示**（`src/pricing/mod.rs:6-14,56-66`）。
  - 孤儿 i18n：「尚未配置汇率，人民币口径会按 0 处理。」（`zh.json:2355`）与实际 7.3 兜底不符。
- **问题（事实）**：USD 视图可能把 ¥30 显示成 $30；管理员无法从 Settings 区分「真 1:1」与「未配置」。
- **影响**：客户（USD 视图误导）；管理（汇率状态误判）。
- **建议修法**：① USD 视图下 `fx ≈ 1` 时显示警示条（「当前汇率为 1:1，USD 数值与 CNY 相同；请联系管理员配置汇率」）；② Settings 保存 1.0 时二次确认；③ 后端区分「已持久化」与「兜底」下发（如 `currencies_configured`）或前端按原始配置判断；④ 修正 Settings 文案与孤儿键。
- **优先级：P1**。

#### PP-11 悬空定价（有价无渠道）没有管理入口

- **现状（事实）**：`GET /api/pricing` 返回定价目录全量（含无渠道承载的条目，`src/api/admin/pricing.rs:144-171`），但前端无任何调用；价格页数据源是聚合模型（`ModelPricePage.tsx:751-753`），模型管理视图也基于渠道/账号（`src/model/manage.rs:397-706`）。因此「配了价但渠道后来被禁用/删除」的条目在 UI 上不可见、不可改、不可删。
- **问题（事实）**：只能 curl 清理；同一模型如果重新接入，旧价会突然生效。
- **影响**：管理（脏数据积累、隐患）。
- **建议修法**：管理端价格页合并 `/api/pricing` 与聚合清单的差集，标「无渠道承载」，提供改价/删除；或独立清理区块。
- **优先级：P1**。

#### PP-12 客户可见判据 / estimate / manage 过滤只有源码级断言，没有行为级测试

- **现状（事实）**：`client_lists_apply_pricing_gate_but_manage_view_does_not`、`cost_estimate_applies_customer_gates`、`pricing_write_entrances_use_canonical_name` 都是 `include_str!` 文本断言（`src/api/openai/models.rs:832-886`；`src/api/admin/pricing.rs:1700-1755`），删掉实现只要留下字符串仍可能通过（文件头已承认并做了 `concat!` 缓解）。没有构造 `AppState` 的行为测试覆盖：非管理员 manage 过滤、estimate 的 404/403、`/v1/models/{model}` 的 hidden/下架拒绝。
- **问题（事实）**：上一波 10 项 must-fix 中至少 4 项的行为正确性没有回归网；本波要改的展示口径（PP-01/PP-02）也没有测试先例。
- **影响**：正确性（回归风险）；维护（改判据无红灯）。
- **建议修法**：至少把 `customer_visible` 抽成不依赖 `AppState` 的纯谓词（入参 `is_available/hidden/allow` 三个 bool）并单测；estimate 的拒绝分支抽 `check_estimate_gates(...)` 纯函数；新增「ratio=2 实付价」「count 型 token 用户价」「官方价 8 折」「fx=1 警告」用例。e2e 双 project 已覆盖布局，补数据口径断言即可。
- **优先级：P1**。

---

### P2（可延后：展示细节 / 一致性问题 / 产品待定）

| ID | 现状（file:line） | 问题 | 建议 |
|---|---|---|---|
| PP-13 | `ModelPricePage.tsx:405-430` token 全 0 渲染 ¥0；`ModelPriceTable.tsx:109-115` 与 `ModelManage.tsx:285-290` 显示「免费」 | 同一模型三个客户/管理面口径不一致 | 统一：token 型 input=output=0 且无缓存/按次价 → 显示「免费」；或管理端写入时归一为 `free` |
| PP-14 | `pricingUnits.ts:119-122` 硬编码「折」；`ModelPricePage.tsx:275`；`en.json:1884` | 英文界面显示「Official price 1 折」 | `formatDiscount` 接受 locale 或返回结构化 `{value, unit}`，英文用 "10% of list" |
| PP-15 | `ModelPricePage.tsx:252` `officialDealOf(row)` 用基准价 | 组倍率/模型倍率 ≠1 时徽标折扣不准 | 用实付价计算折扣（与 PP-01 一起） |
| PP-16 | `ModelPricePage.tsx:208` 只跳过 free，不跳过 count | count 型「每次价」与 official「每百万」相除得到无意义折扣 | 徽标仅对 token 型生效；官方价编辑同样仅 token |
| PP-17 | `ModelManage.tsx:1717-1730`、`ModelDrawer.tsx:524-530` 峰谷 chip；`src/pricing/peak.rs:25-29` 明确不参与计费 | chip 标题「工作日高峰 ×2」暗示我方计费翻倍，实际不乘 | 文案改为「上游官网峰谷价（我方售价未应用峰谷）」或移除 |
| PP-18 | `src/pricing/mod.rs:64-66,845-849` 每请求向上取整最低 1 额度；`billing_flat_quota` 默认 2 额度 | 页面不披露最低扣费（默认 ¥0.005/次）与「按固定额度」金额 | 公开定价增加 `quota_per_yuan` / `billing_flat_quota`，页面标注「最低按 1 额度计费」 |
| PP-19 | `ModelPriceTable.tsx:132-139` staleTime 60s；`ModelPricePage.tsx:713` 只失效 `['pricing','public']` | 改价后文档价格表最多 60s 旧值 | 改价后同时失效 `['models','available','price-table']` 或降低 staleTime |
| PP-19b | `ModelPriceTable.tsx:146,197,215`、`KeysDocsPanel.tsx:227`、`GlobalSearch.tsx:114` | 公开定价刻意移除 `owned_by`，这些客户面仍显示供应商名 | 文档表去「供应商」列或映射为通用标签；搜索副标题不显示 |
| PP-20 | `ModelManage.tsx:381` 批量仅 enable/disable/remove-price/set-reasoning/remove-custom | 110 行模型缺批量设价/官方价/上下架/免费 | 价格页加多选 + 复用现有 upsert（前端循环即可，后端无需新端点） |
| PP-21 | `ModelPricePage.tsx:1149-1382` 无分页 | 生产 ~110 行全渲染 | 数据量再增长前可接受；可加虚拟滚动/分页 |
| PP-22 | `src/api/admin/pricing.rs:202-205,393` 用**管理员自己**的 group 计算倍率 | 管理员「客户视图」看到的是自己组的价格，不是普通客户 | 管理员预览时注明「按你的分组显示」或提供组选择 |
| PP-23 | `src/api/admin/channels.rs:523-527` 无管理员分支 | 管理员聊天下拉/Keys 白名单选不到下架/未定价模型（S-4） | `include_unlisted` 参数或前端管理员合并 manage 行 |
| PP-24 | `src/model/manage.rs:422-425` 只跳停用渠道；`src/api/openai/models.rs:63-70` 还跳冷却/熔断 | 非管理员 manage 可能列出冷却渠道模型，与 public/available 不一致 | 非管理员分支按 collect 口径过滤 |
| PP-25 | `src/api/admin/pricing.rs:295-297` hidden 无条件排除 | 管理员在价格页看不到 hidden 行（模型管理仍可管） | 可接受；如需统一给管理员保留并标 hidden |
| PP-26 | `src/api/openai/models.rs:214-220` collect 含自定义登记；`resolve.rs:1010` 承载判定只查渠道；`models.rs:663-672` 详情只查渠道/别名 | 自定义登记且定价的模型：列表可见，但 `/v1/models/{model}` 与 estimate 404 | 承载判定纳入 custom_models |
| PP-27 | `frontend/src/types/index.ts:716-722` `ManagedModelPrice` 缺 `count_price/official_*`；`ModelDrawer.tsx:43-48` 局部收窄 | 类型债，`isFreePrice` 因此看不到 count_price（PP-38） | 补齐共享类型，删除局部断言 |
| PP-28 | `ModelPricePage.tsx:609-610` free 清 count_price；`ModelDrawer.tsx:457-458,483` free 保留 | 两个管理面 free 语义不一致（对计费无影响） | 统一为「free 时显式清空」 |
| PP-29 | `ModelPricePage.tsx:645-653` ratio 解析不按 `editType` 门控；`:582` 每次编辑重置 ratio；`:1333-1349` ratio 仅 token 型可编辑 | 先填倍率再切 free/count 仍会提交；无法重置为 1.0（空=不动）；count 型无法设倍率（抽屉可以） | 按 editType 门控提交；空串显式提示「不修改」；允许 count 型设倍率 |
| PP-30 | `src/api/openai/resolve.rs:945-962` 不查 hidden；`models.rs:242-246` 只挡展示 | hidden 模型：清单/详情/estimate 不可见，但知道名字仍可调用并计费 | 产品定稿：隐身形可调用则写入文档；要彻底关死则数据面加 403（新增开关，避免误伤） |
| PP-31 | 无官方价导入工具；`docs/PRICE-OFFICIAL-BASELINE.md` 第五节有机器可读 JSON | 27 条官方价只能逐条 curl | 价格页加「批量导入官方价（JSON）」；或 tools/ 脚本 |
| PP-32 | `src/api/admin/model_manage.rs:604` 每次改价返回完整 manage view；`ModelPricePage.tsx:712` 忽略响应 | 110 行 × 来源的视图构建/传输成本 | 写接口加 `?view=0` 轻量响应，或价格页专用端点 |
| PP-33 | `src/api/admin/pricing.rs:686-734` missing-models 无前端消费 | 漏配提醒只能 curl | 价格页管理视图顶部显示「N 个可用模型未定价」并跳转 |
| PP-34 | `src/api/admin/pricing.rs:666` `cost_usd` 字段实际是 CNY | 字段名误导 API 消费者 | 改名 `cost_cny`（保留旧键一版过渡） |
| PP-35 | `src/main.rs:553` 注释「未配置 = 1.0」；实际默认 7.3（`src/pricing/exchange_rate.rs:43-48`） | 注释误导 | 改注释 |
| PP-36 | `ModelPricePage.tsx:1450-1457` 能力标签直接渲染后端键（tools/vision） | 中文界面出现英文键 | 映射到本地化标签（与 ModelDrawer 同源） |
| PP-37 | `ModelPricePage.tsx:552` 默认按 input 基准价排序；`priceTypeOf(null)='token'` 使未定价行落入「按量」筛选；无「最近更新」 | 细节体验 | 排序可用实付价；「未定价」独立筛选档；如需可下发 updated_at |
| PP-38 | `ModelManage.tsx:285-290` `isFreePrice` 忽略 count_price | count 型 input=0 但 count_price>0 显示「免费」，按次客户实际付费 | 与 ModelPriceTable 同口径（count_price>0 不算免费） |
| PP-39 | `src/api/admin/legacy.rs:3125-3150` 手动价格同步可覆盖 input/output/cache/count（保留 official/listed） | 无 diff 预览，一次点击可能把 1 折售价覆盖成远端价 | 同步前返回 diff 供确认；或默认只读预览 |

---

## 4. 分档总表

| 优先级 | ID | 一句话 |
|---|---|---|
| **P0** | PP-01 | 客户「实付价」漏乘 `model_ratio`，与实扣可差 N 倍 |
| **P0** | PP-02 | count 型模型对按量用户隐藏真实每次价；按次用户对 token 型固定额度显示「—」 |
| **P0** | PP-03 | 旧写接口 `/api/prices` 绕过 canonical/validate/官方价三态/listed 保护 |
| **P1** | PP-04 | 官方价无编辑/查看 UI（只能 curl） |
| **P1** | PP-05 | 折扣只显示 ≈1 折 |
| **P1** | PP-06 | 官方价数值不在客户侧展示 |
| **P1** | PP-07 | 管理员客户视图无编辑入口（开关文案不达意） |
| **P1** | PP-08 | 价格/倍率/上下架变更无审计 |
| **P1** | PP-09 | 批量删价文案「删除后按 0 计费」错误且危险 |
| **P1** | PP-10 | USD 视图 fx=1 无提示；Settings 汇率状态/文案错误 |
| **P1** | PP-11 | 悬空定价无管理入口 |
| **P1** | PP-12 | 行为级测试缺口（可见判据/estimate/manage/详情） |
| P2 | PP-13~39 | 见上表（展示细节、一致性、产品待定、工具） |

---

## 5. 本波建议实施清单

> 原则：P0 全做；P1 按「客户可见 → 运营效率 → 可维护性」顺序做；P2 不排入本波（除非顺手）。

### 后端（backend）

1. **PP-01**：`build_public_pricing` 每行下发 `model_ratio`（`pricing.get_ratios().model_ratio(name)`，缺省 1.0）。验收：单测断言 ratio=2 行携带 `model_ratio:2`；契约测试更新。
2. **PP-03**：抽 `apply_price_request(existing, PriceRequest) -> Result<ModelPrice>`（canonical + validate + official tri-state + listed/created 保留），`admin/pricing.rs::handle_add_pricing`、`admin/model_manage.rs::handle_upsert_model_price`、`legacy.rs` 三 handler 共用；或删除 legacy 路由并在 OpenAPI 标 deprecated。验收：源码级不变量「所有 `to_model_price` 调用点必须经过 `apply_price_request`」+ 行为测试（legacy 下架不再被 relist）。
3. **PP-08**：定价/倍率/上下架/删除写 `record_audit`（before/after JSON）。验收：审计列表可见 `price.upsert` 等 action。
4. **PP-10 配套**：汇率接口区分「已持久化 / 兜底」；或公开定价增加 `currencies_configured`。
5. **PP-02 配套（可选）**：公开定价增加 `quota_per_yuan`、`billing_flat_quota`，供前端把「按固定额度」显示成金额（P2 顺手）。
6. **PP-12**：把 `customer_visible` 抽纯谓词并补行为测试；estimate 门禁抽纯函数；新增 ratio/count 展示的数据用例（可与前端共用桩数据）。

### 前端（fe）

1. **PP-01**：实付价 = 基准 × `model_ratio` × `group_ratio`；说明文案与 hover 公式同步；编辑表单预填当前倍率；折扣徽标用实付价。
2. **PP-02**：按 `user_billing_mode` 选展示口径（token 用户看 count 型 `input_price/次`；count 用户对未配 `count_price` 的非免费模型看「按固定额度」）；横幅文案同步；`ModelPriceTable` 同步（需后端下发模式）。
3. **PP-04 + PP-06**：编辑表单/抽屉补三个官方价输入（预填、空=null、仅 token 型）；详情行显示「官方 ¥X / 本站 ¥Y（约 N 折）」。
4. **PP-05**：`officialDealOf` 泛化为 `ratio < 1` 即显示「约 N 折」，1 折保留醒目样式。
5. **PP-07**：客户视图保留管理员行内「编辑」入口（推荐），或开关改名「管理模式」。
6. **PP-09**：修正批量删价文案。
7. **PP-10**：USD 视图 `fx≈1` 警示条；Settings 保存 1.0 二次确认 + 文案修正。
8. **PP-11**（可与后端并行）：管理端价格页合并 `GET /api/pricing` 差集行（无渠道承载），提供改价/删除。

### 验收口径（建议）

- 新增单测：`model_ratio` 实付价、count 型 token 用户价、count 用户 token 型固定额度、官方价 8 折、fx=1 警告、legacy 写入口保护。
- e2e：把 `PUBLIC_PRICING` 桩补 `model_ratio`、8 折官方价、fx=1 场景；断言客户视图数字。
- 反向验证：临时移除 `model_ratio` 乘数 / 移除 legacy 合并 → 对应用例必须红。

---

## 6. 不建议做（附理由）

| 不做 | 理由 |
|---|---|
| 让 `hidden` 直接拦数据面调用 | A2A 语义是「官方客户端是否列出」；AIGX 当前把它扩成「客户清单隐藏」。隐身形模型给特定客户按名字调用是有效用法。若产品要彻底关死，应新增独立开关而不是改 hidden 语义（PP-30） |
| 客户侧恢复 `owned_by` / 供应商列 | 上一波已定「公开定价不暴露上游供应商名」；应反向收敛 Keys 文档表与全局搜索（PP-19b） |
| 官方价自动同步成售价 | 官方价仅参考，售价由运营定（baseline 文档明确 sale = official×0.1 是人工策略） |
| 恢复 1K 单位切换 | 每百万是行业与后端统一口径，已移除（`ModelPricePage.tsx:350-369`）；1K 视图只会制造 ÷1000 误解 |
| `count_price` 缺失时回退展示 `input_price` | 对按次用户口径错误；正确做法是按套餐分支显示（PP-02） |
| 价格版本表 / 回滚 UI | 本阶段审计日志 before/after 足够（PP-08）；版本表成本高、收益低 |
| 前端 localStorage 官方价 | 旧实现已删；官方价必须单一事实源在服务端 |
| 服务端缓存 `/api/pricing/public` | 数据量小（~110 行），价格实时性优先；缓存会引入改价延迟 |
| 把 `/api/pricing/estimate` 接进前端 | 当前无消费；等 Playground 真正需要预估时再接，避免维护死代码 |

---

## 7. 测试与实测记录

| 项 | 命令/方式 | 结果 |
|---|---|---|
| 前端单测 | `npx vitest run src/pages/ModelPricePage.test.tsx src/components/dashboard/ModelPriceTable.test.tsx src/components/ModelDrawer.official.test.tsx src/lib/pricingUnits.test.ts` | **118 passed / 0 failed**（65 + 15 + 2 + 36） |
| i18n | `npm run i18n:check` | 绿（zh/en 各 7768 key，缺失 0） |
| e2e | 阅读 `frontend/e2e/models.spec.ts:561-780`、`static-server.mjs:216-270` | 未执行：共享工作树正在重建 `static/`（另一会话 bump 1.0.143）；断言已核对，含 PP-02 反例 |
| Rust 单测 | 未运行 | 本机无可用链接器（`gcc` 不在 PATH，GNU toolchain 无自带 linker；MSVC `cl.exe` 不在 PATH）。按项目约定 Rust 交给 CI；上一波提交记录 pricing 85 / admin::pricing 26 / openai::models 19 全过 |
| 生产接口 | 未探测 | 仓库内无生产 URL；lead 报 `currencies.CNY=1.0`，本审计按代码路径分析（结论不依赖该值） |

---

## 8. 附：关键代码位置索引

**后端**
- 公开定价构建：`src/api/admin/pricing.rs:190-217`（handler）、`:270-404`（`build_public_pricing`，行字段 `:320-342`、顶层 `:392-403`）
- 定价写入口：`src/api/admin/pricing.rs:407-461`（POST /api/pricing）、`src/api/admin/model_manage.rs:446-605`（POST /api/models/price）
- 旧写入口：`src/main.rs:2963-2971`、`src/api/admin/legacy.rs:1840-1887`
- 客户可见谓词：`src/api/openai/models.rs:242-261`；数据面门禁 `src/api/openai/resolve.rs:945-962`
- 计费倍率：`src/pricing/mod.rs:739-783`；count 套餐 `src/api/openai/billing.rs:64-100`；预留快照 `:435-488`
- 可见性元数据：`src/model/metadata.rs:710-727`
- 峰谷（仅展示）：`src/pricing/peak.rs:25-29`
- 汇率：`src/pricing/exchange_rate.rs:43-48`；接口 `src/api/admin/legacy.rs:3154-3232`

**前端**
- 客户价格页：`frontend/src/pages/ModelPricePage.tsx`（可见性 `:196-198,808-811`；实付价 `:160-163,452-461`；count 展示 `:398-403,474-527`；横幅 `:965-977`；官方徽标 `:165-222,252-281`；编辑表单 `:1249-1379`；上下架 `:727-749`）
- 模型抽屉：`frontend/src/components/ModelDrawer.tsx:416-626`
- 文档价格表：`frontend/src/components/dashboard/ModelPriceTable.tsx`
- 倍率面板：`frontend/src/components/RatioPanel.tsx`
- 模型管理：`frontend/src/pages/ModelManage.tsx`（`isFreePrice` `:285-290`；批量 `:381,3305-3320`；批量删价文案 `:3328`）
- 设置汇率：`frontend/src/pages/Settings.tsx:284-351,605-661`
- 类型：`frontend/src/types/index.ts:716-722`（`ManagedModelPrice`）
- 单测：`frontend/src/pages/ModelPricePage.test.tsx`、`ModelDrawer.official.test.tsx`、`ModelPriceTable.test.tsx`、`src/lib/pricingUnits.test.ts`
- e2e：`frontend/e2e/models.spec.ts:561-780`、`frontend/e2e/static-server.mjs:216-286`
