# P15 套餐 / 定价独立验收报告

> 类型：独立验收（隔离环境）— 不使用真实客户账户、不扣真实费用、不写生产、不 push、不本地 `cargo`
> 验收分支：`feat/pricing-ga-acceptance`（worktree `D:/tmp/aigx-team-pricing/accept`）
> 验收基线：`main @ be1f4d03c`（含 P12 `45bdfc8b0`、P13 `38cb5732f`、P14b `a816820aa` 及合入提交）；最终验证提交：`main @ 5b4755b31c`（含 UI #15 合入后的验收脚本与两次 CI 修正）
> 发布提交：`main @ 5239e4f90`（`v1.0.234`，2026-12-19 01:37 +08 发布 16 资产，01:38 +08 生产升级完成）；发布后生产 `v1.0.234`、Plus/Pro `block_same_plan_overlap=true`、月卡/日卡保持 `false`（详见 §6）
> 生产只读基线（验收时）：`v1.0.231`，`block_same_plan_overlap=false`，Plus 分组 ratio=1.0，Pro=0.7225（验收本身不修改生产开关）
> 测试入口：`tests/e2e/pricing-ga-acceptance.mjs`（由 `tests/e2e/run-browser-e2e.mjs` 在全新 bootstrap admin 后调用）

## 1. 验收方法与隔离性

- 复用现有 `run-browser-e2e.mjs` 的真实网关 + loopback mock 上游模式：每次 CI 启动独立临时目录、随机端口、一次性 bootstrap 管理员密码、SQLite KV、临时 `AIGX_PLUS_USAGE_PLAN_ID` / `AIGX_PRO_USAGE_PLAN_ID` 注入；进程退出后清理临时目录。
- 验收脚本在创建合成用户前通过管理员 `PUT /api/security/policy` 将一次性隔离网关的登录限流 `rate_limit_per_minute` 提高到 1000（仅该临时进程，配置随临时目录销毁；不恢复是为避免同进程后续模块在 60s 限流计数窗口内再次 429），不涉及生产。
- `pricing-ga-acceptance.mjs` 只通过管理/用户 API 创建合成用户、令牌、分组、模型定价和渠道；渠道只指向 `127.0.0.1` mock 上游；不读取、不修改、不消耗任何生产或真实客户数据。
- `mock-upstream.mjs` 新增仅由消息内容标记触发的测试夹具：
  - `fixture: usage-pack hold`：挂起响应，测试调用 `POST /test/release-usage-pack-holds` 后按标准 usage 返回（用于在途预占/并发预占/满额不算耗尽）；
  - `fixture: usage-pack fail`：仅对专用失败模型/渠道返回 HTTP 500（用于失败释放与失败后重试）；
  - `GET /test/usage-pack-fixture-counts`：只读计数（hold/fail/pending）。
- 线上形状夹具（与生产 `/api/plans` 核对过的字段一致）：Plus/Pro 为精确绑定 ID + `billing_mode=token`、`quota_reset_period=never`、30 天、`allow_balance_pay=true`、`allow_wallet_overflow=false`、`block_same_plan_overlap=true`、`upgrade_group` 非空且分别指向 `e2e-accept-plus` / `e2e-accept-pro`（测试用唯一分组名，避免污染浏览器界面测试；分组 ratio 故意设为 1.7 / 2.3，以证明按包倍率替换用户组倍率而非相乘）；旧按次月卡使用生产同 ID `0be4b15d-7729-451f-ad5d-706a5dfa4ff8` + `billing_mode=count`、`upgrade_group=Plus` 组、`allow_wallet_overflow=true`、`block_same_plan_overlap=false`。
- 测试结束在 `finally` 中释放挂起响应、恢复原 Plus/Pro 计划字段、停用测试计划与测试渠道，避免影响同一隔离进程后续浏览器用例。

## 2. 覆盖矩阵（黑盒隔离验收）

| # | 验收点（lead 清单 / 业务规则） | 黑盒断言（`pricing-ga-acceptance.mjs`） | 当前状态 |
|---|---|---|---|
| 1 | 同档续购：有余额拒绝；跨档不受限；满额预占不算耗尽；实际用尽/取消后可再购；重复 operation_id 幂等；并发购包一笔成功 | 购买 Pro 后同档再买返回 400「同一套餐仍有未到期且可用的额度」且钱包/订阅不变；重放原 operation_id 返回原订阅 ID 且只扣一次；1.1s 后跨档买 Plus 成功（各自 30 天、不合并/不延长）；5 个并发同档购买仅 1 个成功、钱包一次扣款；整包满额预占（3700/3700）时同档再买返回 400「待结算」且不扣款，释放后只结算实际 289；取消后原组恢复并可新购；drain 模型 5 笔真实请求耗尽 5 额度后可直接再购新包（30 天） | **PASS（CI 50336623028）** |
| 2 | 多笔同日/不同日购买：独立 30 天 end_time；最早到期先扣；同到期按 start_time + 稳定 ID | Pro 先购、1.1s 后 Plus 后购：start_time/end_time 均严格后移且各自 `end_time-start_time=30d`，首笔扣最早到期 Pro（289）；同一秒内管理员绑定 Plus+Pro（start/end 相同）后按 `(end_time, start_time, 订阅实例 ID)` 字节序取稳定较小订阅，首笔只扣该包包倍率（Plus 340 或 Pro 289），另一包为 0 | **PASS（CI 50336623028）** |
| 3 | 单包不拆分：两包单独不够但合计够时不跨包拆扣；overflow=false 时 402 不扣包/钱包 | Pro 剩余 3511 < 3700、Plus 剩余 4260 < 4352、合计 7771 ≥ 估算；下一笔请求返回 402 `insufficient_quota`，订阅、钱包流水、Key 用量、成功日志均不变 | **PASS（CI 50336623028）** |
| 4 | 旧按次月卡并存：count 用户级优先；Plus/Pro 包不被扣；月卡额度/到期不变 | 月卡 + Plus 同用户：请求按旧按次路径扣月卡 `billing_flat_quota=200`，Plus `amount_used=0`、两包 `amount_total/end_time` 不变、钱包不变、日志 cost=200；取消月卡后因 Plus 仍有效保持 Plus 组，再取消 Plus 恢复 default；`membership_tier` 全程由可用包推导（plus→default） | **PASS（CI 50336623028）** |
| 5 | 失败/重试/并发请求预占不残留、成功只扣一次；钱包流水与 Key 用量/请求账单一致 | 专用失败模型上游 500 后订阅无 used/reserved 残留、Key 用量 0、钱包与流水不变；失败后客户端重试成功仅扣 340 一次；两笔并发在途预占（2×4352）占满剩余容量，第三笔并发返回 402 且不改已有预占，释放后两笔各扣 340、`amount_reserved=0`；最终 `/api/users/:id/quota-ledger` 可用/账面额度等于购买后余额、无 `wallet_usage` 流水，`/api/logs/requests` 3 笔成功 cost 合计 1020 = Key `used_quota` | **PASS（CI 50336623028）** |
| 6 | 分组：购包进入 Plus/Pro 组；重叠 Plus+Pro 取消/到期后按仍有效包恢复；管理员手动改组后取消/到期不得覆盖；legacy 无 `pack_group_revision` 订阅按旧规则 | 购 Plus→Plus 组、再购 Pro→Pro 组；取消 Pro→Plus 组、取消 Plus→default；管理员手动改为 `e2e-accept-manual` 后取消包→保持手动组不被覆盖。**到期**（非取消）与 legacy 无 revision 订阅：由 Rust 单测覆盖（见 §3），未做黑盒时钟跳变 | **黑盒取消/回退 PASS（CI 50336623028）；到期/legacy = Rust 单测证据 PASS（非黑盒）** |
| 7 | 钱包自动续费：报价/开通/换目标需确认/换档不自动转移/每人一条授权（API 断言） | GET 报价仅含已付费 Plus 包、金额 200 额度/1 元、含 `terms_revision`；PUT 开通后 `data.enabled=true`、单人单对象；再买 Pro 后授权仍绑定 Plus（不自动转移）；切到 Pro 不带 `replaces` → 409，旧 revision → 409，带正确 `replaces` → 成功且 revision 自增；关闭后 `enabled=false`；全程钱包只扣两次购买 200。真实到期调度由 Rust 单测 + 既有 `wallet-renewal-expiry.mjs` 证据 | **API 黑盒 PASS（CI 50336623028）；真实到期调度 = Rust 单测 + 既有证据** |
| 8 | 金额/倍率：Plus 0.85、Pro 0.7225 替换用户组倍率（不重复相乘）、旧月卡不改 | 用户组 ratio 设为 1.7（Plus 组）/2.3（Pro 组）：Pro 组用户请求先扣 Pro 包 289（0.7225 替换 2.3），Pro 包不足时改扣 Plus 包 340（0.85 替换 2.3/0.7225）；drain 模型每笔 1 额度验证同倍率（Pro 组）；月卡按次仍 200 不变；`/api/subscription/plans` 返回 Plus `usage_pack_ratio=0.85` / Pro `0.7225`、`duration_unit=day`、`duration_value=30`、`block_same_plan_overlap=true`、`allow_wallet_overflow=false`、`membership_tier=null` | **PASS（CI 50336623028）** |
| 9 | 脚本/CI：本地 `node --check` 语法检查；真实后端由 CI `e2e (browser...)` 执行 | 本地已通过 `node --check`（mock-upstream / pricing-ga-acceptance / run-browser-e2e）；真实执行结果见 §4 | **本地语法 PASS；CI `e2e-browser` 50336623028 PASS** |
| 10 | 冲突售价 API（GET/resolve/rollback） | 黑盒：普通用户/匿名访问 GET `/api/pricing/conflicts`、POST `resolve`、POST `rollback` 均 401/403；管理员 GET 返回 `conflicts` 数组。真实重复数据解析与回退由 Rust 单测覆盖（公开价格写入口按规范身份唯一，无法经 API 造出大小写重复行），见 §3 | **管理员边界黑盒 PASS（CI 50336623028）；解析/回退 = Rust 单测证据 PASS（非黑盒）** |

## 3. 无法黑盒加速/造数的场景与已合入 Rust 单测证据

本机无 MSVC 不编译 Rust；以下场景在 P15 模块中不做伪造通过，引用 `main @ be1f4d03c` 已合入并有 CI `cargo test` 执行的单测：

- 到期 cron 分组恢复/换档顺序：`overlapping_pack_groups_follow_expiry_in_either_order_and_at_the_same_time`、`pack_group_cancellation_survives_reload_and_preserves_manual_changes`、`pack_group_replay_with_an_old_revision_and_expiry_without_ownership_do_not_write`（`src/plan/subscription.rs`）。
- legacy 无 `pack_group_revision` 额度包与旧月卡双向顺序/手动组保护：`legacy_pack_without_revision_uses_stored_downgrade_without_ownership`、`legacy_pack_respects_other_active_upgrades_and_manual_groups`、`legacy_monthly_card_and_new_pack_groups_restore_in_both_orders`、`pack_claims_ownership_when_the_group_already_matches`、`exhausted_pack_keeps_group_and_admits_only_same_plan_after_real_use`、`cross_tier_pack_purchase_leaves_the_existing_pack_unchanged`、`membership_derives_usage_pack_tier_only_while_usable`。
- 跨到期/晚结算/实际>预占/缓存命中/工具附加费：`locked_pack_cache_hit_uses_frozen_terms_and_original_hold_only`、`pack_multiplier_applies_to_frozen_tool_surcharge`、`concurrent_pack_holds_skip_an_exhausted_pack_to_the_next_whole_pack`、`settlement_distinguishes_failed_writes_capped_pool_and_wallet_debt`、`unreserved_usage_keeps_frozen_token_and_fixed_tariffs`、`image_quotes_only_use_explicit_fixed_terms`、`pack_selection_skips_insufficient_packs_and_count_mode_priority`、`pack_rates_replace_the_group_before_rounding_and_never_combine_balances`（`src/api/openai/billing.rs`）。
- 30 天独立快照与 plan ID 绑定：`usage_pack_snapshots_are_independent_thirty_day_terms_and_count_card_is_unchanged`（`src/api/admin/subscriptions.rs`）、`grouped_renewal_only_for_explicit_usage_plans_with_independent_thirty_day_terms`（`src/plan/mod.rs`）、`incomplete_or_ambiguous_bindings_are_refused`、`only_token_usage_packs_match_exact_ids_and_modes`（`src/plan/usage_pack.rs`）。
- 自动续费 consent/revision/换目标/重启：`replacement_confirmation_required_only_when_changing_enabled_target`（`src/api/admin/subscriptions/auto_renew.rs`）、`renewal_consent_is_single_snapshot_and_target_switch_requires_revision`、`wallet_renewal_requires_tracked_usage_pack_and_keeps_its_revision`、`wallet_renewal_honors_spendable_balance_and_disable_across_restart`、`releasing_owned_group_prefers_fallback_and_never_moves_manual_group`（`src/user/mod.rs`）；真实到期调度与重启幂等另由既有 `tests/e2e/wallet-renewal-expiry.mjs` 覆盖。
- 冲突解析/回退 API（`src/pricing/conflicts.rs`）：`lists_case_conflict_groups_with_classification_diff_and_snapshot`、`resolve_requires_cas_exact_keep_and_only_deletes_its_group`、`resolve_is_fail_closed_when_audit_write_fails`、`rollback_restores_exact_rows_only_with_matching_cas_and_audit`、`rollback_is_fail_closed_when_audit_write_fails`、`parse_resolve_audit_rejects_wrong_action_target_and_cross_group_rows`。

已知未覆盖/限制：
- 多实例并发与跨库故障（业务规则已声明为独立验收范围，不在本隔离单进程验收内）。
- 流式响应/SDK 工具/网关缓存命中路径未在黑盒模块重复构造（Rust 单测覆盖；既有 `protected-retry.mjs` 覆盖流式与重试）。
- 30 天到期由系统时钟推进，黑盒不直接改写 SQLite 时间（避免在 API 验收模块引入数据库时间旅行；取消路径为黑盒真实操作）。

## 4. 真实 CI 运行记录与最终结论

运行日期：2026-12-18。以下均为 `ojbkxc/AIGX` GitHub Actions 实跑结果（本机未执行 `cargo`）：

| 提交 | Workflow run | 结果 |
|---|---|---|
| `03a20dab2`（首次合入 main，含 P15 脚本） | [e2e-browser run 50333971071](https://github.com/ojbkxc/AIGX/actions/runs/50333971071) | FAIL：同到期平局断言按套餐 ID 推预期（`find_active` 实际按订阅实例 ID 打破平局）；修复 `448334602` |
| `448334602`（平局修正） | [e2e-browser run 50335013855](https://github.com/ojbkxc/AIGX/actions/runs/50335013855) | FAIL：第 1–5 节 PASS；第 6 节创建合成用户登录 HTTP 429（隔离网关登录限流默认 10 次/60s，bootstrap/改密重登/usage-packs/本验收合成用户共用计数）；修复 `5b4755b31`（仅对一次性隔离网关经 `PUT /api/security/policy` 提高限流至 1000） |
| **`5b4755b31`（最终验证）** | [e2e-browser run 50336623028](https://github.com/ojbkxc/AIGX/actions/runs/50336623028)（job 155278005033） | **success**：日志中 `[runner] PASS` 含 `usage-packs` 1 条 + P15 验收 10 条（同档拒购/跨档独立包/operation 幂等/并发一笔、最早到期单包与倍率替换/不跨包拆扣与 402、同到期按订阅实例 ID 平局、满额预占 Unsettled 与取消后再购、真实用尽后再购、旧按次月卡并存与分组恢复、失败/重试/并发预占与钱包/Key/日志对账、分组换档/手动组保护、自动续费报价/开通/换目标确认/不自动转移/关闭、套餐 API 形状与冲突 API 管理员边界） |
| **`5b4755b31`（最终验证）** | [CI run 50336623866](https://github.com/ojbkxc/AIGX/actions/runs/50336623866) | **success**：`cargo test`、`e2e (playwright)`、`build frontend`、`lint (fmt + clippy)`、`cargo audit`、6 组 `cargo check`、`route inventory gate` 全 success |
| `5b4755b31` | [alerts-lint run 50336623063](https://github.com/ojbkxc/AIGX/actions/runs/50336623063) | **success** |
| `5b4755b31` | [Gateway benchmark binary run 50336623048](https://github.com/ojbkxc/AIGX/actions/runs/50336623048) | skipped（分发/标签触发条件不满足，非失败） |

最终结论：**PASS（黑盒覆盖项 PASS + 单测证据项 PASS（非黑盒））**。

- 矩阵 #1–#10 的黑盒覆盖部分全部由 `e2e (browser, real backend + mock upstream)` run 50336623028 实际执行通过；对应 PASS 行位于该 job 日志 977–987 行（含 `usage-packs.mjs` 1 条与 `pricing-ga-acceptance.mjs` 10 条）。
- 无法黑盒加速/造数的到期分组、legacy 无 revision、跨到期/晚结算、冲突解析与回退等以 §3 列出的已合入 Rust 单测为证据；这些单测随 `cargo test` run 50336623866 编译执行成功，口径如实标注为“非黑盒单测证据”。
- 本次未修改生产、未发布 `v1.0.232+`，线上 `v1.0.231`、`block_same_plan_overlap=false` 与 Plus/Pro 分组倍率保持不变。

## 5. 阻塞与依赖

- 无本地 Rust 编译能力（环境约定）：本机只做 `node --check` 与文档/脚本改动；真实后端与 Rust 单测均由 CI 执行，最终验证见 §4（全部 success）。
- UI #15 已合入 main `7474b8ca6`；本模块断言 `/api/subscription/plans` 后端字段与 API 行为，未重复做页面级 UI 交互断言；如发布前 UI 再有改动，建议补页面级验证。
- 验收已通过；后续由发布任务按发布门禁将线上 Plus/Pro `block_same_plan_overlap` 置 true 并发布 `v1.0.232+`。本次验收脚本执行阶段未改生产开关或生产数据（发布与线上生效记录见 §6）。

## 6. 发布与线上生效记录（2026-12-19，发布任务执行）

- **发布提交与版本**：`main @ 5239e4f90`（`chore(release): v1.0.234`，六处版本一致 + Node22 重建 static）；附注 tag `v1.0.234`；Release `v1.0.234` 已公开发布，**16 资产**（含 `AIGX-1.0.234-server-linux-amd64.upd` 与 `CHANGELOG-1.0.234.md`）。`Multi-platform Build` run `50345433423` 全部 success（5 平台构建 + Create Release + publish 闸门）。
- **发布前 CI**：`5239e4f90` 的 CI 全绿（cargo test、6 组 check、lint/clippy、build frontend、route inventory gate、e2e browser、e2e playwright、cargo audit、alerts-lint）；e2e browser 含 `usage-packs` 与 P15 `pricing-ga-acceptance` 全部 10 条 PASS。
- **生产升级**：`POST /api/update/check` → `apply {}` 后 `/api/update/status`：`currentVersion=staticVersion=appliedVersion=1.0.234`、`versionMismatch=false`、`applying=false`、`pendingRestart=false`、`lastError=null`；`version.json=1.0.234`；`/health=200`。
- **线上配置（写入后复核）**：
  - `/api/plans`：Plus `dfc49572-2e3b-4d9f-a675-f26d7737739b` 与 Pro `fc31c292-c7bc-4190-bad6-7cd8aaf17a9d` 均 `block_same_plan_overlap=true`，描述已更新为实际口径（Plus ×0.85、Pro 72.25%=0.85×0.85、独立 30 天、旧包保留不合并/清空/延长、同档用完或到期才可续购、跨档不受限、钱包自动续费需主动开通且换目标需再确认）；价格/额度/分组/`allow_wallet_overflow=false` 未变；月卡/日卡/周卡 `block_same_plan_overlap` 保持 false、字段与描述未变。
  - `/api/subscription/plans`（启用项）：Plus `usage_pack_ratio=0.85`、Pro `0.7225`、`duration_unit=day`/`duration_value=30`；月卡/日卡无 `usage_pack_ratio`。
  - `/api/groups`：Plus ratio=1.0 / Pro=0.7225，仅 Plus/Pro 的 17 项 `allowed_models` 含 `gpt-6.3-astra`；default/svip/vip 16 项不含。
  - `/api/pricing/conflicts`（新 API）：线上返回 16 组（6 `same` / 10 `different`，各 2 条原始候选）；**未执行任何冲突清理/解析/回退**，待负责人逐组确认保留项。
- **桌面/手机界面验收**：Playwright 生产只读巡检（管理员登录、不改数据）桌面 1440×900 与手机 390×844 均 PASS：套餐管理显示「同套餐续购限制/额度实际用完或到期后才可续购」、Plus ×0.85/Pro 72.25% 描述与自动续费文案；计费设置→用户组编辑弹窗模型下拉搜索 `gpt-6.3-astra` 正常、连续勾选两项下拉保持展开不关闭（随后取消不保存）；钱包页显示「当前套餐额度包」及过期不入当前额度说明；无页面 console/page 错误。截图：`D:/tmp/ui_{desktop,mobile}_{plans,groups_multiselect,wallet}.png`。
- **未解决/待确认**：16 组冲突售价清理需运营/负责人逐组确认保留哪条（`docs/PRICING-GA-AUDIT.md` §2 与线上 `GET /api/pricing/conflicts` 可核对；不自动猜价）；本周期未使用真实客户账户做扣费测试。
