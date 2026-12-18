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
