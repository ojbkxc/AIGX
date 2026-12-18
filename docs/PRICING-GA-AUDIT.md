# PRICING GA AUDIT — 套餐/定价收尾只读审计与冲突售价清单

> 生成：2026-12-18 23:20 +08（只读审计；**未写生产、未改线上开关、未改业务代码**）
> 代码基线：`main @ ddf6b4426`（含 `981568b2f`、`489674e66`、`d770f47dc`、`2453bee9d`、`ddf6b4426`）
> 生产快照：`D:/tmp/aigx_pricing_catalog.json`、`D:/tmp/aigx_pricing_public.json`（原始响应留存，不入库）

## 1. 线上只读事实

- 线上版本：`v1.0.231`（`https://api.lxseek.com/version.json`；`/api/update/status`：`currentVersion=appliedVersion=staticVersion=1.0.231`，`appliedAt=1797595970` = 2026-12-18 20:12:08 +08，`versionMismatch=false`，`applying=false`，`lastError=null`）。
- 部署差异：`v1.0.231` **不含** `src/plan/usage_pack.rs`；main `ddf6b4426` 上的新定价代码尚未部署。`v1.0.232` tag 已推（指向 `2453bee9d`），GitHub **尚未创建 Release**。
- CI（main `ddf6b4426`）：`cargo test`、`build frontend`、`e2e (playwright)`、`e2e (browser, real backend + mock upstream)`、`lint (fmt + clippy)`、`route inventory gate` 等全部 **success**；`linux` 为 skipped。

### 1.1 套餐与同档开关（`/api/plans`、`/api/subscription/plans`）

| 套餐 | 精确 ID | 价格/总额 | billing_mode | reset | duration | upgrade_group | allow_balance_pay | allow_wallet_overflow | enabled | block_same_plan_overlap |
|---|---|---|---|---|---|---|---|---|---|---|
| Plus · 6,000 额度包 | `dfc49572-2e3b-4d9f-a675-f26d7737739b` | ¥29.9 / 6000 | token | never | 30 day | Plus | true | **false** | true | **false** |
| Pro · 12,000 额度包 | `fc31c292-c7bc-4190-bad6-7cd8aaf17a9d` | ¥50.83 / 12000 | token | never | 30 day | Pro | true | **false** | true | **false** |
| 月卡（旧按次） | `0be4b15d-7729-451f-ad5d-706a5dfa4ff8` | ¥68.8 / 30000 次 | count | never | 30 day | Plus | true | true | true | **false** |

- 线上精确 ID 与 main 默认绑定（`src/plan/usage_pack.rs`）一致。
- `block_same_plan_overlap` 在线上全部套餐均为 `false`（同档续购开关当前关闭）。**验收通过后才对 Plus/Pro 两项启用**；旧按次月卡不改。
- `/api/subscription/plans` 目前 `membership_tier` 输出 null；`usage_pack_ratio` 由 main 新代码的 `plan_json` 下发（线上 v1.0.231 尚未包含）。

### 1.2 分组与 GPT 名单（`/api/groups`）

- Plus：`ratio=1.0`，`allowed_models` 17 项，含 `gpt-6.3-astra`。
- Pro：`ratio=0.7225`，`allowed_models` 17 项，含 `gpt-6.3-astra`。
- default / svip / vip：`ratio=1.0`，16 项，**均不含** `gpt-6.3-astra`。
- 结论：GPT-6.3-Astra 仅 Plus/Pro 可见，沿用现有模型名单（`allowed_models`）运营配置，无需新增专用组或开关。

### 1.3 线上套餐描述（已人工更新，时间 17:54–20:38 +08）

- Pro 描述：购买价 ¥50.83；12,000 额度比两份 Plus 便宜 15%；有效期 30 天；Pro 组用量按基础扣费 72.25% 扣减（0.85 × 0.85）；购买后进入 Pro 组，开通破甲功能与 GPT-6.3-Astra 访问（以分组配置/模型状态为准）；额度用完不会自动扣钱包；不支持钱包自动续费；旧按次套餐请等它到期后再购买。
- Plus 描述：有效期 30 天、6000 额度、按实际用量扣减；购买后进入 Plus 组，开通破甲与 GPT-6.3-Astra（以配置为准）；额度用完不会自动扣钱包；不支持钱包自动续费；旧按次套餐请等它到期后再购买。
- 旧月卡描述：30 天、30,000 次、按次计费；进入 Plus 组；不支持钱包自动续费。
- 说明：线上 v1.0.231 尚未含新倍率代码；新代码部署后 Plus=0.85 / Pro=0.7225 由精确套餐 ID 按包替换用户组倍率（不重复相乘）。

## 2. 16 条冲突售价（原始记录）

来源：`GET /api/pricing?include_relationships=true`（均 `sales_status=conflict`），按前端 `pricingNameKey`（trim + ASCII 小写）分组；16 组均各 2 条同名不同大小写记录。

- **6 组可见计价字段一致**（`input_price/output_price/cache_price/count_price/price_type/listed` 全同，仅 `model_name` 大小写不同）。
- **10 组确有差异**（`input_price/output_price/cache_price` 至少一项不同）。
- 单位口径（存储原值，未换算）：`input_price`/`output_price`/`cache_price`/`official_*` 为 **CNY / 百万 token**；`price_type=count` 时 `input_price` 为 **CNY / 次**（`output_price`/`cache_price` 不参与计费），`count_price` 为 **CNY / 次**。`official_*` 仅展示对照、不参与扣费。
- 仅作为原始证据记录观察（**不得作为选价依据**）：10 组有差异中，小写名称记录额外带 `official_*` 且其销售价数值一致地等于 `official_* × 0.1`；大写名称记录无 `official_*`、多组共用 `10/20`、`500/1000`、`1/0` 等值。更新时间/采购价/模型名/命名大小写均**不得**用于推断哪条为正确销售价。
- **可信销售价来源核查结论**：当前管理端原始记录与公开定价快照中，没有独立于上述两条候选的“可信销售价来源”字段/凭证可直接判定；即使 6 组字段一致，也还需确认保留哪一条（保留大小写会影响对外键名/别名）。因此**清理前必须由运营/负责人逐组确认保留哪条**，本审计不自动选择、不清理、不改线上。

以下为 16 组全部原始字段（`None` 表示 null；时间列为原始 epoch 秒）：

### deepseek-v4-flash — different（2 条）

| model_name | input_price | output_price | cache_price | count_price | price_type | listed | official_in/out/cache | created_at | updated_at |
|---|---:|---:|---:|---:|---|---|---|---:|---:|
| `DeepSeek-V4-Flash` | 500.0 | 1000.0 | None | None | token | True | None/None/None | 1789226014 | 1789226014 |
| `deepseek-v4-flash` | 0.1 | 0.4 | 0.002 | None | token | True | 1.0/4.0/0.02 | 1789226014 | 1796263154 |

差异字段：`input_price`, `output_price`, `cache_price`

### deepseek-v4-pro — different（2 条）

| model_name | input_price | output_price | cache_price | count_price | price_type | listed | official_in/out/cache | created_at | updated_at |
|---|---:|---:|---:|---:|---|---|---|---:|---:|
| `DeepSeek-V4-Pro` | 1000.0 | 4000.0 | None | None | token | True | None/None/None | 1789226014 | 1789226014 |
| `deepseek-v4-pro` | 0.45 | 1.35 | 0.015 | None | token | True | 4.5/13.5/0.15 | 1789226014 | 1796356204 |

差异字段：`input_price`, `output_price`, `cache_price`

### deepseek-v4.1-flash — different（2 条）

| model_name | input_price | output_price | cache_price | count_price | price_type | listed | official_in/out/cache | created_at | updated_at |
|---|---:|---:|---:|---:|---|---|---|---:|---:|
| `DeepSeek-V4.1-Flash` | 0.3 | 0.6 | 0.0025 | None | token | True | None/None/None | 1795768614 | 1795768614 |
| `deepseek-v4.1-flash` | 0.1 | 0.4 | 0.002 | None | token | True | 1.0/4.0/0.02 | 1795843560 | 1796263179 |

差异字段：`input_price`, `output_price`, `cache_price`

### glm-5-turbo — different（2 条）

| model_name | input_price | output_price | cache_price | count_price | price_type | listed | official_in/out/cache | created_at | updated_at |
|---|---:|---:|---:|---:|---|---|---|---:|---:|
| `GLM-5-Turbo` | 10.0 | 20.0 | None | None | token | True | None/None/None | 1789226014 | 1789226014 |
| `glm-5-turbo` | 0.5 | 2.2 | 0.12 | None | token | True | 5.0/22.0/1.2 | 1789226014 | 1796263217 |

差异字段：`input_price`, `output_price`, `cache_price`

### glm-5.3-flash — different（2 条）

| model_name | input_price | output_price | cache_price | count_price | price_type | listed | official_in/out/cache | created_at | updated_at |
|---|---:|---:|---:|---:|---|---|---|---:|---:|
| `GLM-5.3-Flash` | 10.0 | 20.0 | None | None | token | True | None/None/None | 1789226014 | 1789226014 |
| `glm-5.3-flash` | 0.08 | 0.28 | 0.023 | None | token | True | 0.8/2.8/0.23 | 1789226014 | 1796263231 |

差异字段：`input_price`, `output_price`, `cache_price`

### glm-5v-turbo — different（2 条）

| model_name | input_price | output_price | cache_price | count_price | price_type | listed | official_in/out/cache | created_at | updated_at |
|---|---:|---:|---:|---:|---|---|---|---:|---:|
| `GLM-5v-Turbo` | 10.0 | 20.0 | None | None | token | True | None/None/None | 1789226014 | 1789226014 |
| `glm-5v-turbo` | 0.5 | 2.2 | 0.12 | None | token | True | 5.0/22.0/1.2 | 1789226014 | 1796263235 |

差异字段：`input_price`, `output_price`, `cache_price`

### mimo-v2-flash — same（2 条）

| model_name | input_price | output_price | cache_price | count_price | price_type | listed | official_in/out/cache | created_at | updated_at |
|---|---:|---:|---:|---:|---|---|---|---:|---:|
| `MiMo-V2-Flash` | 1.0 | 0.0 | None | None | count | True | None/None/None | 1789226014 | 1789226014 |
| `mimo-v2-flash` | 1.0 | 0.0 | None | None | count | True | None/None/None | 1789226014 | 1789226014 |

### mimo-v2-omni — same（2 条）

| model_name | input_price | output_price | cache_price | count_price | price_type | listed | official_in/out/cache | created_at | updated_at |
|---|---:|---:|---:|---:|---|---|---|---:|---:|
| `MiMo-V2-Omni` | 1.0 | 0.0 | None | None | count | True | None/None/None | 1789226014 | 1789226014 |
| `mimo-v2-omni` | 1.0 | 0.0 | None | None | count | True | None/None/None | 1789226014 | 1789226014 |

### mimo-v2.5 — different（2 条）

| model_name | input_price | output_price | cache_price | count_price | price_type | listed | official_in/out/cache | created_at | updated_at |
|---|---:|---:|---:|---:|---|---|---|---:|---:|
| `MiMo-V2.5` | 1.0 | 0.0 | None | None | count | True | None/None/None | 1789226014 | 1789226014 |
| `mimo-v2.5` | 0.1 | 0.2 | 0.002 | None | count | True | 1.0/2.0/0.02 | 1789226014 | 1796356214 |

差异字段：`input_price`, `output_price`, `cache_price`

### mimo-v2.5-asr — same（2 条）

| model_name | input_price | output_price | cache_price | count_price | price_type | listed | official_in/out/cache | created_at | updated_at |
|---|---:|---:|---:|---:|---|---|---|---:|---:|
| `MiMo-V2.5-ASR` | 1.0 | 0.0 | None | None | count | True | None/None/None | 1789226014 | 1789226014 |
| `mimo-v2.5-asr` | 1.0 | 0.0 | None | None | count | True | None/None/None | 1789226014 | 1789226014 |

### mimo-v2.5-pro — different（2 条）

| model_name | input_price | output_price | cache_price | count_price | price_type | listed | official_in/out/cache | created_at | updated_at |
|---|---:|---:|---:|---:|---|---|---|---:|---:|
| `MiMo-V2.5-Pro` | 1.0 | 0.0 | None | None | count | True | None/None/None | 1789226014 | 1789226014 |
| `mimo-v2.5-pro` | 0.3 | 0.6 | 0.0025 | None | count | True | 3.0/6.0/0.025 | 1789226014 | 1796356214 |

差异字段：`input_price`, `output_price`, `cache_price`

### mimo-v2.5-tts — same（2 条）

| model_name | input_price | output_price | cache_price | count_price | price_type | listed | official_in/out/cache | created_at | updated_at |
|---|---:|---:|---:|---:|---|---|---|---:|---:|
| `MiMo-V2.5-TTS` | 1.0 | 0.0 | None | None | count | True | None/None/None | 1789226014 | 1789226014 |
| `mimo-v2.5-tts` | 1.0 | 0.0 | None | None | count | True | None/None/None | 1789226014 | 1789226014 |

### mimo-v2.5-tts-voiceclone — same（2 条）

| model_name | input_price | output_price | cache_price | count_price | price_type | listed | official_in/out/cache | created_at | updated_at |
|---|---:|---:|---:|---:|---|---|---|---:|---:|
| `MiMo-V2.5-TTS-VoiceClone` | 1.0 | 0.0 | None | None | count | True | None/None/None | 1789226014 | 1789226014 |
| `mimo-v2.5-tts-voiceclone` | 1.0 | 0.0 | None | None | count | True | None/None/None | 1789226014 | 1789226014 |

### mimo-v2.5-tts-voicedesign — same（2 条）

| model_name | input_price | output_price | cache_price | count_price | price_type | listed | official_in/out/cache | created_at | updated_at |
|---|---:|---:|---:|---:|---|---|---|---:|---:|
| `MiMo-V2.5-TTS-VoiceDesign` | 1.0 | 0.0 | None | None | count | True | None/None/None | 1789226014 | 1789226014 |
| `mimo-v2.5-tts-voicedesign` | 1.0 | 0.0 | None | None | count | True | None/None/None | 1789226014 | 1789226014 |

### qwen3.7-max — different（2 条）

| model_name | input_price | output_price | cache_price | count_price | price_type | listed | official_in/out/cache | created_at | updated_at |
|---|---:|---:|---:|---:|---|---|---|---:|---:|
| `Qwen3.7-Max` | 10.0 | 20.0 | None | None | token | True | None/None/None | 1789226014 | 1789226014 |
| `qwen3.7-max` | 1.2 | 3.6 | 0.24 | None | token | True | 12.0/36.0/2.4 | 1789226014 | 1796356207 |

差异字段：`input_price`, `output_price`, `cache_price`

### qwen3.8-flash — different（2 条）

| model_name | input_price | output_price | cache_price | count_price | price_type | listed | official_in/out/cache | created_at | updated_at |
|---|---:|---:|---:|---:|---|---|---|---:|---:|
| `Qwen3.8-Flash` | 0.3 | 0.6 | 0.0025 | None | token | True | None/None/None | 1795768623 | 1795768623 |
| `qwen3.8-flash` | 0.08 | 0.27 | 0.01 | None | token | True | 0.8/2.7/0.1 | 1795843561 | 1796263262 |

差异字段：`input_price`, `output_price`, `cache_price`

## 3. 清理、保存前后差异与回退依据

- 前端冲突行已保留原始记录展开与“已暂停显示价格和编辑，请刷新后核对”；不展示未确认的生效价，不自动选价。
- 新增后端解析/回退 API（task #18，分支 `feat/pricing-ga-conflict`）：
  - `GET /api/pricing/conflicts`：返回每组 `classification`（same/different）、`diff_fields`、`snapshot_sha256` 与全部候选原始行；仅用于展示与 CAS，不猜价。
  - `POST /api/pricing/conflicts/resolve`：必须显式指定 `keep_model_name`（无默认值、不按时间/价格/名称推断）+ `expected_snapshot_sha256`（CAS）；写锁内仅精确删除其余同名物理记录；返回 `before`/`after`/`removed`/`audit_id`/`snapshot_sha256_after`；审计 `price.conflict.resolve` 记录 `before=原始候选`、`after={kept_model_name,kept,removed}`；审计失败不删除（fail closed）。
  - `POST /api/pricing/conflicts/rollback`：用 `audit_id` + 当前 `expected_snapshot_sha256`，核验当前状态等于该次 `after` 后恢复被删记录原物理 key 与全部原始字段，写审计 `price.conflict.rollback`；不匹配返回 409 且不写。
- 回退依据：原始快照文件（`D:/tmp/aigx_pricing_catalog.json`）+ 审计日志中完整 before/after + 每次解析的 `snapshot_sha256` 链。**任何线上清理必须等负责人逐组确认保留项后执行**；本次审计未调用任何写接口。

## 4. 代码与验收待办

- `#13`（P12 按额度包实扣）：基于 main `ddf6b4426` 核对所有收费入口/试算与隔离单测。
- `#14`（P13 同档续购/换档/钱包自动续费/分组恢复）：基于 main 核对补齐与隔离单测。
- `#15`（P14 界面说明/钱包逐包/冲突售价界面）：使用 `usage_pack_ratio`（缺失不宣传）、逐包展示与过期不入余额、冲突分类与解析/回退 UI。
- `#18`（P14b 冲突解析/回退后端 API）：`feat/pricing-ga-conflict`。
- `#16`（P15 独立验收，隔离环境；不使用真实客户账户扣费）：验收后才将 Plus/Pro `block_same_plan_overlap` 置 true（线上当前 false），并发布部署、桌面/手机核验。
- 线上状态（只读复核时间 2026-12-18 23:10 +08）：`v1.0.231`；`v1.0.232` 未发布；线上开关保持 false；无生产写入。

## 5. P11 追加核对（2026-12-18，只读）

### 5.1 可信销售价来源补充（`docs/PRICE-OFFICIAL-BASELINE.md`，「定稿 v2」，2026-12-03，生产配置唯一依据）

- 10 组有差异中 **8 组**在基准文档有明确已核实 sale（= official × 0.1），且与线上小写记录完全一致：
  - `deepseek-v4-flash` 0.1/0.4/0.002（official 1/4/0.02，#1/#2）；
  - `deepseek-v4-pro` 0.45/1.35/0.015（official 4.5/13.5/0.15，#6）；
  - `deepseek-v4.1-flash` 0.1/0.4/0.002（official 1/4/0.02，#8；§六明确旧「0.3/0.6 反推官方 3.0/6.0/0.025」有误）；
  - `glm-5-turbo` 0.5/2.2/0.12（official 5/22/1.2，#16）；
  - `glm-5.3-flash` 0.08/0.28/0.023（official 0.8/2.8/0.23，#19）；
  - `glm-5v-turbo` 0.5/2.2/0.12（official 5/22/1.2，#20）；
  - `qwen3.7-max` 1.2/3.6/0.24（official 12/36/2.4，#29）；
  - `qwen3.8-flash` 0.08/0.27/0.01（official 0.8/2.7/0.1，#31）。
- `mimo-v2.5` / `mimo-v2.5-pro`：基准 #25/#26 的 `sale_*` 均为 **null**，状态「已下线转 v2.6-flash / v2.6-pro，sale 待定（需确认）」；§三建议值（0.1/0.2/0.002 与 0.3/0.6/0.0025）属建议、非定稿；且线上两行均为 `price_type=count`，与基准 token 口径不一致，**不得直接采用**。
- 6 条一致 MiMo count 组（Flash/Omni/ASR/TTS/VoiceClone/VoiceDesign）：**不在** 41 项基准清单内，无基准可引用；两行数值一致（`input_price=1.0`、count 口径 CNY/次）仅说明差异风险低，仍需确认保留哪条显示拼法。
- 基准映射不等于自动清理授权：以上仅用于人工核对时的证据引用；清理/回退仍按 §3 的显式 `keep_model_name` + CAS + 审计流程，不凭更新时间/采购价/模型名选价。

### 5.2 销售关联目录与不可售状态（`/api/pricing?include_relationships=true`）

- `sales_catalog` 中冲突条目的字段名为 `price_status="conflict"`（非 `sales_status`）：16 组各 1 行（`sales_model` 为对应大写显示拼法），`eligible_channel_count=0`，`channel_count` 1–4，`upstream_model_count` 1–2；全部关系（共 1–4 条/组）`state="blocked"`（渠道或模型规则停用）。即当前 16 组都无可用候选渠道；两行价格本身仍 `listed=true` 且 `price_type` 均为 count/token 之一。
- 其余 454 个身份为单行；线上价格共 486 行（listed 483 / unlisted 3；token 396 / count 81 / free 9），`sales_catalog` 630 行。

### 5.3 线上配置补充（`system_info` / `settings` / `pricing` 只读快照）

- 线上 `v1.0.231`，`dbBackend=postgres`，`channels=43`（enabled 7），`apiKeys=51`，`modelAliases=1`，数据目录 `/root/.aigx`；`settings.mappings` 两条：`deepseek-v4.1-flash → deepseek-v4.1-flash-1017`、`gemini-3.8-flash → gemini-flash-latest`（映射只影响路由，不改变销售计价名称）。
- `/api/plans` 共 5 项（含禁用周卡 `874acd19-51e8-4a78-b329-b127563f1695` 29.9/5000 次/7 天/upgrade_group 空/enabled=false；日卡 `3ad70f91-3f37-4cbb-be30-eef7e617a187` 2.9/1000 次/1 天/upgrade_group 空/enabled=true）；`/api/subscription/plans` 仅返回启用 4 项，全部 `block_same_plan_overlap=false`、`membership_tier=null`。
- `/api/groups` 5 组：Plus ratio=1.0 / Pro ratio=0.7225，均 17 项 allowed_models 且含 `gpt-6.3-astra`；default/svip/vip ratio=1.0、16 项、不含 `gpt-6.3-astra`（除 `gpt-6.3-astra` 外 Plus/Pro 名单与 default 相同）。
- 线上描述核对补充：Pro 描述含「0.85×0.85 = 72.25%」；**Plus 描述未写 0.85 倍率**；Plus/Pro/月卡均写「本套餐不支持钱包自动续费」（与 main 新代码允许额度包自动续费冲突，见 5.4 G3）。

### 5.4 main `ddf6b4426` 对 §4 待办的补充缺口（供 P13/P14/P15）

- **G1 旧 v1.0.231 已购 Plus/Pro 订阅迁移缺口**：线上存量订阅无 `pack_group_revision` 且用户无 `usage_pack_group` 标记。`usage_pack_tier()` 仍为 Some，到期扫描跳过旧降级循环；`downgrade_user_group` → `sync_usage_pack_group(None)` 因无 ownership 直接返回空 → **到期/取消不会回退用户组**；`paid_cycle` 因 `pack_group_revision` 为空不提供自动续费报价。另旧订阅仍会按新包倍率计费。需 P13 明确迁移/回填策略并在 P15 记录（若线上存在活跃 Plus/Pro 订阅，发布后即受影响）。
- **G2 `membership_tier` 展示链路**：线上套餐 `membership_tier=null`，`effective_membership` 只读 `sub.membership_tier` → `/api/subscription/self` 对 Plus/Pro 持包人返回 `default`，`ProfilePlanStatus` 徽标显示「普通用户」；`plans.rs::validate` 仍拒绝 `membership_tier` 与 `upgrade_group` 非空/`allow_wallet_overflow=false` 组合，无法给线上形状计划设档。P14 需决定由 `usage_pack_ratio`/ID 派生展示或以文案修正。
- **G3 自动续费文案冲突**：`d770f47dc` 后 `terms()` 对额度包放行非空 `upgrade_group`（修订哈希纳入 `usage_pack_ratio/usage_pack_days`），`paid_cycle` 接受「额度包 + `pack_group_revision`」的已付费周期，`/:id/auto-renew` 报价会包含 Plus/Pro；线上描述「不支持钱包自动续费」需随发布更新（管理员写操作，本次未改）。
- **G4 界面/字段**：`plan_json` 已输出 `usage_pack_ratio`，但前端 `types/index.ts`/`subscriptions.ts` 未声明、`Wallet.tsx` 未渲染，仅靠描述文本；Plus 描述缺 0.85；购买确认弹窗未列出现有包余额与到期（页面下方「当前套餐额度包」表有逐包剩余/到期/预占，弹窗仅列新包价格/额度/时长/溢出策略/预计扣款/同档规则）。
- **G5 旧月卡并存与用户级按次优先**：`is_count_billing` 为用户级（任一活跃 count 订阅）→ 月卡与 Plus/Pro 并存时全部请求走按次快照，`pack_candidates` 对 count 快照返回空且回退池排除用量包；与 v1.0.231 行为一致（旧月卡路径保持原样），但需 P15 按规则表「Plus/Pro/旧按次月卡并存」确认验收口径。月卡 `upgrade_group=Plus` 与新包分组 ownership 的到期/取消交互由 P13 补修。
- **G6 晚结算差额**：`locked_pack` 时 `finish_hold_with` 把 `amount_used` 截断到 `amount_total`，实际 > 预占/余额部分记入 `SettlementEvidence.unpaid` 并告警，不扣新包/钱包；P15 需对照日志 `cost`、包 `applied_quota`、钱包流水与告警。
- **G7 分组恢复触发条件（P13 问询答复）**：`docs/BUSINESS-RULE-REGISTER.md` §3 只规定「按绝对到期时刻、同刻购买时刻+稳定 ID」用于选包/扣费；未规定额度耗尽但未到期时必须切组。现 `sync_usage_pack_group` 仅按有效期内最高档（tier, start_time, created_at, id）选组，不看 `has_available_pool`，且仅在购买/发放/取消/到期扫描时同步。若 P13 决定「耗尽也视为失效」，须先排除在途预占（`amount_used` 包含 holds，规则「仅暂时预占满额不算耗尽」同理），并在购买锁内触发；否则按现行为验收并在 P15 记录。
- **G8 E2E 覆盖**：`tests/e2e/usage-packs.mjs` 的 fixture 计划无 `upgrade_group`/`membership_tier` 且 `allow_wallet_overflow=true`（线上 Plus/Pro 为 false）；未覆盖分组进入/回退、自动续费、旧月卡/旧订阅、缓存命中/工具/流式、实际 > 预占、并发与已提交重试。P15 需在隔离环境按线上形状补齐。
- **CI 复核补充**：`ddf6b4426` 的 `CI` run `50320411890`（全部 job success：6 组 check、lint、build frontend、route inventory gate、cargo test、cargo audit、e2e playwright）、`e2e-browser` run `50320411909` success、`alerts-lint` run `50320411715` success；`Gateway benchmark binary` run `50320411641` skipped。`d770f47dc`/`2453bee9d` 的 `e2e-browser` 失败（run `50318405688`/`50317956642`）由 `ddf6b4426` 修复后通过；`d770f47dc` 的 `Synthetic Bridge gateway OCI acceptance` success。
- **发布注意**：`usage_pack::initialize()` 在 `run_gateway` 入口执行，默认绑定即线上 Plus/Pro ID；`AIGX_PLUS_USAGE_PLAN_ID`/`AIGX_PRO_USAGE_PLAN_ID` 必须成对覆盖。新代码生效前不得把线上 Plus 分组 ratio 手工改为 0.85（会连带影响同组旧月卡用户）；新代码按包替换倍率后 Plus 分组 ratio 可保持 1.0，Pro 分组 0.7225 与新包倍率数值相同。

### 5.5 生产存量订阅复核（只读，2026-12-18 23:22 +08）

- 通过管理员只读接口遍历线上 70 个用户（`GET /api/users?size=100` + `GET /api/subscription/admin/users/:id/subscriptions`）：线上全部订阅记录仅 **5 条**——1 条已过期日卡（`3ad70f91…`，user `a912f92e…`）、4 条已取消旧订阅（`c85957a0…`/`dddab88a…`）；**当前无任何 active Plus/Pro 额度包订阅、无 active 旧月卡**。
- 因此 G1 迁移缺口当前生产无存量影响；发布后新购/新续用户走新 ownership 逻辑即可。仍建议 P13 对「无 `pack_group_revision` 的旧额度包订阅」在到期/取消时保留旧 downgrade 规则（不猜旧数据、不覆盖手动分组），并在 P15 记录。
- G7 口径确认：额度实际用尽但未到期不切换用户组（仅影响同档再购资格；同档再购需实际 `amount_used` 达 `amount_total` 或已到期，预占不算用完）；分组恢复只在到期/取消等失效时按有效包最高档与 ownership 规则执行。

### 5.6 P12/P13 落地与网页聊天固定额度确认（2026-12-18 23:32 +08）

- P12（`45bdfc8b0`，已合入 main）：`playground.rs` 与计费核心统一单包倍率/不拆包/不误扣钱包；`chat_quota.rs` 网页聊天为**固定 2 额度/次的准入额度，不是模型 token 计价**，保持固定 2、不按包倍率折算；按到期顺序选最早可整额覆盖的包（Plus/Pro 均扣 2），不足整包跳过不拆包，活跃 count 订阅时包保持不动、沿用 count 优先。
- P13（`38cb5732f`，已合入 main）：`effective_membership` 由可用 `usage_pack_tier()` 派生；legacy 无 `pack_group_revision`/ownership 的额度包到期/取消按旧降级规则（不猜旧数据、不覆盖管理员手动组）；新包 ownership 恢复；同档续购仅实际用尽/到期可购、跨档不受限；钱包自动续费需显式授权、换目标需再次确认、保留原 `pack_group_revision`。

