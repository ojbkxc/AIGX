# AIGX 插件 GA 独立验收报告（P9）

- 验收日期：2026-12-18（2026-12-18 20:17Z 更新：PostgreSQL 专项证据已在 `main` `803042e35` 重跑成功）
- 被验产品提交：`main` `f7cb56102792e7f6fdf3c7e62a38431d29c38dd4`（`f7cb56102`，`merge(plugin): 合入 RuntimeLoginDriver 登录/续期运行时链路`）；本报告合入 `main` 后为 `803042e352b2300d0e97be0aa1ff5a94454821b0`（`803042e35`，产品代码与 `f7cb56102` 相同，仅新增本文档）
- 验收 worktree / 分支：`D:/tmp/aigx-team-plugin/verifier` @ `feat/plugin-ga-acceptance`（基于 `f7cb56102`，仅改本验收文档，未改产品代码，未 push）
- 口径：只记录本轮实跑/CI 可核对的事实；**合成夹具通过 ≠ 真实原包通过**，预览/预登记/离线证据不当作安装、登录、签到或转发。**本轮未执行 #10 发版/tag/部署生产。**

## 0. 结论（发版门禁）

**2026-12-19 W2 复核**：产品实现阻塞 #2/#3/#4/#5 已解除并通过真实后端 e2e；
#1 的真实 AtomCode 原包 ZIP 已完成「源→校验→批准→启用→停用→重新启用→卸载」并
由真实 Wasm 运行器装配（`workflow_dispatch` run `50436335389` success），但原包
真实账号的登录/续期/签到/模型同步/客户调用仍需真实凭据，未在本轮执行；#6 范围
阻塞（Magpie 无 Bun 宿主、CodeArts 被 A2A 拒绝、AI Status Watch ZIP/Claude Code
缺固定摘要、多实例/PostgreSQL 元数据 503）仍在。**本轮未打新 tag/发布/部署生产。**
阻塞项现状（2026-12-19 复核）：

1. ~~**已批准原包字节不落盘，运行器无法装配**~~（2026-12-19 解除）：`ArtifactStore`
   内容寻址落盘已校验 ZIP/WASM，审批/启用/升级/回滚/卸载与 bootstrap 通过
   `runner_install` 装配 `global_registry`；真实后端 e2e 验证 toy 包与真实 AtomCode
   ZIP 的运行器附加/授权状态与卸载 fail-closed。
2. ~~**插件驱动的模型同步与真实运行器未接线**~~（2026-12-19 解除）：
   `catalog/sync` 仅接受两个修订号，服务端解析预登记映射后经已安装 runner 调用
   `models.list` 并校验模型清单（失败固定码 `account_unavailable`/
   `runner_unavailable` 等）；`account.update` CAS 宿主桥与 `login.interaction`/
   `login.callback`（含 API `callback_url`）已接线；`state.*` 仍为 `unimplemented`。
   前端登录挑战已支持 `awaiting_callback` 粘贴回调 URL 提交 `callback`（含单测），
   但真实后端插件管理页浏览器点击流仍未补。
3. ~~**真实后端 e2e 覆盖缺口**~~（2026-12-19 部分解除）：
   `tests/e2e/plugin-lifecycle.mjs` 已在 `e2e-browser` 真实后端覆盖
   `/api/plugins/sources*`、`/installs*`、`/provider-accounts*`、`/checkins*`、
   预登记映射与 `catalog/sync`、升级/回滚/卸载与 401/403；新插件页面的真实后端
   浏览器点击流仍只有 Playwright API 桩/mock。
4. ~~**风险（非默认行为）**~~（2026-12-19 解除）：`account_registry` 增加按
   `FileStore::cache_id` 隔离的已校验 Book 缓存，热读路径命中缓存，7 个写路径成功
   后失效，并有多 store 隔离与 `get_calls` 计数回归测试。
5. **范围阻塞（仍在）**：Magpie 无固定 Bun 宿主（`blocked`）；CodeArts 被 A2A
   v3.7.2 拒绝；AI Status Watch ZIP 与 Claude Code 采集器无固定原包 ZIP 摘要；
   `AIGX_PLUGIN_ACCOUNT_REGISTRY` 支持插件元数据的后端（SQLite/单实例 PostgreSQL）
   默认开启（`disabled` 可关闭）；共享库多实例一致性未实现，官方任务 custody 仍仅 SQLite。
6. **真实原包账号链路（仍在）**：AtomCode 原包安装生命周期已通过，但上游包内嵌
   `pack.json` 签名覆盖其自身内容布局，AIGX 无法在无官方公钥时验证；e2e 用临时
   测试密钥对归档摘要提供 detached catalog 签名并在 source `trusted_keys` 信任后
   验证 `signature_state=verified`。真实原包账号的登录/续期/签到/模型同步/客户
   路由仍需真实凭据在隔离环境执行。

## 1. CI 证据（被测提交 `f7cb56102` / 报告提交 `803042e35`（产品代码相同），实查 GitHub Actions API）

| 工作流 / job | 结果 | 链接 / 说明 |
|---|---|---|
| CI run `50376191766` | 全部 job success | https://github.com/ojbkxc/AIGX/actions/runs/50376191766 |
| ├ `cargo test`（job `155415823985`） | success | 19:54:37Z–20:06:40Z；`cargo test --locked`（默认 `sqlite-kv`）+ release build 步骤成功 |
| ├ `lint (fmt + clippy)`（job `155415823103`） | success | |
| ├ `build frontend`（job `155415823825`） | success | 含 i18n、tsc、eslint、vitest、构建与 static 一致性 |
| ├ `e2e (playwright)`（job `155415823534`） | success | 19:54:22Z–20:10:00Z |
| ├ `route inventory gate`（job `155415824163`） | success | |
| ├ `cargo audit`（job `155415823741`） | success | |
| ├ `check default/sqlite-kv`（`155415823760`） | success | |
| ├ `check no-default-features`（`155415823877`） | success | |
| ├ `check all features`（`155415824363`） | success | |
| ├ `check sea-orm+mysql`（`155415823854`） | success | |
| ├ `check sea-orm+postgres`（`155415824037`） | success | |
| └ `check release/sqlite-kv+postgres`（`155415823652`） | success | |
| e2e-browser run `50376191825`（job `155415650104`） | success | https://github.com/ojbkxc/AIGX/actions/runs/50376191825 。步骤：cargo build、build frontend、`Run browser E2E` success；`Built-in worker protocol and one-time authorization tests` 与 `Verify AIGX → Agent2API cancellation on loopback` 为 **skipped**（非失败） |
| Synthetic Bridge gateway OCI run `50376191791`（job `155415650309`） | success | |
| alerts-lint run `50376191691` | success | |
| Gateway benchmark binary run `50376191901` | skipped | 非失败 |
| **Plugin slot PostgreSQL evidence** | **success（已重跑）** | run `50380014841`，job `155429826762`，head `803042e35`（产品代码同 `f7cb56102`），`workflow_dispatch`，`2026-12-18T20:17:09Z–20:21:11Z`；步骤 `Exercise SQL and Rust dispatch against throwaway PostgreSQL`（含 `--run-rust` PostgreSQL 时段适配器测试）success：https://github.com/ojbkxc/AIGX/actions/runs/50380014841 。历史：run `50357308118`（`ca3b7a2055` 中间合并提交）曾 failure，不构成当前阻塞 |

> `e2e-browser` 运行方式（`tests/e2e/run-browser-e2e.mjs:167-215`）：临时 HOME + 本地 SQLite、`AIGX_PLUGIN_ACCOUNT_REGISTRY=local_metadata_single_instance`（e2e 兼容值；生产默认开启，`disabled` 可关）、`AIGX_PLUGIN_ROUTE_UPSTREAM=<loopback plugin-route-upstream.mjs>`，使用**合成来源锁** `browser-receipt-fixture` 与合成 ZIP；不是原始插件包，也不是生产配置。

## 2. 本地实跑证据（`D:/tmp/aigx-team-plugin/verifier`，Node v22.23.5，未本地编译 Rust）

| 项 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `npx tsc --noEmit` | exit 0 |
| ESLint | `npm run lint`（`--max-warnings 0`） | exit 0 |
| i18n | `npm run i18n:check` / `i18n:check-todo` | PASS：zh=en=10110、缺失 0/0；zh-Hant 缺失 1798（基线 1801，新增 0）；无 `[TODO en]` |
| 路由闸门 | `python tools/extract_routes.py .` | `ROUTE-GATE OK` |
| e2e 脚本语法 | `node --check tests/e2e/{plugin-route-upstream,run-browser-e2e,run-e2e}.mjs` | OK |
| 插件前端单测 | `npx vitest run <11 个 plugin 测试文件>` | **11 files / 52 tests passed**（pluginCenter、pluginPreview、PluginAccountCheckin、plugin-compatibility、pluginCompatibilityMatrix、pluginStatus、PluginAccountPreEnrollments、PluginCenter、PluginCompatibilityMatrix、PluginOverview、PluginProviderAccounts） |
| 全量前端单测 | `npx vitest run` | 196/198 files、2304/2306 tests passed；2 项并行负载下 5000ms 超时（`chat-attachments` 1/7、`ModelPricePage` 1/120），**单独复跑通过**（7/7、120/120）；与成员此前记录的机器负载抖动一致；CI `build frontend` 同提交 success |
| 插件 Playwright e2e | `npx playwright test e2e/plugin-{account-pre-enrollment,admin-flow,compatibility-matrix,overview,preview,provider-accounts}.spec.ts` | **44 passed**（desktop+mobile），使用 Playwright 自带 Chromium；注意这些 spec 使用 API 桩 / stateful mock，`plugin-admin-flow` 自述“mock 不作为最终验收” |
| 隔离插件上游 | 启动 `tests/e2e/plugin-route-upstream.mjs` 回环冒烟 | `POST /validate` 200；`POST /chat`（非流式）200 `plugin reply acct-1`；流式包含 `heartbeat` 与 `terminated`；`/test/state` 记录 binding 与调用 |
| 原包摘要核对（临时目录 `D:/tmp/verifier-originals`，不入库） | `curl` 下载 + `sha256sum` | AtomCode ZIP `3a507e30…c3ce`、DeepSeek Web ZIP `ebe80068…b3b`、Magpie LiteLLM tgz `2cf8727c…f7`、AI Status Watch `script.js` `a40a225d…5c8`，**均与 `frontend/src/lib/plugin-compatibility.json` 固定摘要一致**；仅证明来源可达/摘要正确，不构成运行验收 |

## 3. 逐项验收矩阵

> 2026-12-19 W2 复核：本表保留 2026-12-18 原始快照；当前实现与 e2e 证据见 §0 与 §7。

状态口径：PASS = 真实/托管实测通过；PARTIAL = 仅合成夹具或单测/桩覆盖，不满足完整验收；BLOCKED = 缺原包字节/运行器/环境；FAIL = 实测失败。

| # | 验收项 | 状态 | 实测证据与缺口 |
|---|---|---|---|
| 1 | **未改动原包**走真实管理页面/接口全链路（添加源→批准安装→账号授权→签到与同步→审核发布→客户 API/网页调用→撤销/回滚） | **BLOCKED** | 原包下载摘要可核对（§2），但无当前 `main` 可运行后端二进制；仓库/CI 无原包安装运行流程。`run-browser-e2e.mjs` 用合成 `browser-receipt-fixture`；原包 ZIP/WASM 未进入真实后端安装/登录/签到/路由/回滚。需要固定原包字节 + 已批准制品持久化/装配入口 + 隔离环境 e2e。 |
| 2 | 添加源→批准安装→启停/升级/卸载/回滚（真实后端 HTTP） | **PARTIAL** | Rust 单测（cargo test 成功）：`source_configuration_enforces_https_domain_revision_and_persists`、`catalog_snapshot_keeps_exact_releases_and_rejects_ambiguity`、`verification_distinguishes_unsigned_signature_invalid_and_digest_mismatch`、`approval_permission_change_and_lifecycle_rollback_are_revision_protected`、`refreshed_snapshot_invalidates_old_preview_and_uninstall_isolates_plugins`（`src/plugin_package/center/tests.rs`）；前端 PluginCenter vitest + mock e2e。**缺口**：`run-browser-e2e.mjs` 未调用 `/api/plugins/sources*`、`/api/plugins/installs*`，无真实后端 UI 流。 |
| 3 | 账号授权登录/续期/撤销/停用（真实后端） | **PARTIAL** | `e2e-browser`（CI success）：双租户 provider account 创建/列表/匿名 401/非插件渠道 422/响应不含 `enc1:` 或登录上下文；运行器未就绪时 `POST .../login` 返回 409 `blockers:["plugin_login_failed"]`、`plugin_error_code:"not_ready"`；未知会话步骤 404（不泄漏 `runner_unavailable`/`context`）；并发撤销 200+409 仅一次成功；撤销后旧 revision 登录 409。Rust 单测（cargo test 成功）：`injected_runner_login_form_poll_and_encrypted_credentials`、`runner_timeout_failure_and_busy_leave_account_unchanged`、`runner_cancel_and_revoke_fence_late_authorization`、`runner_renewal_success_and_revoke_fence`、`renewal_is_generation_fenced_and_clears_previous_credentials`。**缺口**：真实运行器登录/续期（原包）未验证，当前 fail-closed；`account.update` 未实现；`login.interaction`/`callback` 未接入。 |
| 4 | 两账号隔离（不同租户/账号/会话不串号、凭据不进浏览器/日志/路由快照） | **PASS（合成夹具/单测）**；真实原包 BLOCKED | `e2e-browser`：`tenant-a`/`tenant-b` provider account id/revision/状态隔离；两预登记账号草稿/审核/撤销隔离，跨账号审核 400、错绑定 400；响应无密文/上下文。Rust `two_isolated_accounts_keep_credentials_server_side`、并发/迟到登录围栏、`account_update_cas_*`、`provider_account_book_credential_material_and_resolver_fail_closed`（cargo test 成功）。凭据仅服务端 AES-256-GCM `enc1:` 信封；路由调用断言不含 `credential`/`api_key`（e2e-browser）。**限制**：按 A2A ABI，`account.get` 会把账号记录（含 secret）送入隔离 worker 内存（文档已声明）；真实原包账号未验。 |
| 5 | 草稿零上游调用 | **PASS（合成夹具）**；原包 N/A/BLOCKED | `e2e-browser`：逐模型 route_preflight 读取、已审核未发布模型 `/v1/chat/completions` 403（`model_not_allowed`/`model_not_priced`）、发布 409 `publication_blocked` 时回环上游计数不变；同一 key/模型原生对照使计数 +1（正对照）。Rust `approval_requires_explicit_models_aliases_and_account_binding`、`publication_stays_blocked_until_runner_validation_and_authority_are_ready`、`route_preflight_is_exact_and_blocked_without_fake_publication`。 |
| 6 | 模型同步（按账号同步草稿、失败保留过期、版本绑定、草稿隔离） | **PARTIAL** | `e2e-browser`：sync 失败保留上次模型并标 `stale` + 阻断发布 `catalog_stale`；重新同步恢复 `fresh` 且保留未变模型审核；迟到 revision 409、错 plugin_version 409、错 account_id 400、坏 error_code 400；模型变更回私有草稿。Rust `sync_failure_keeps_last_success_draft_stale_and_blocks_publication`、`account_revocation_clears_staged_catalog_and_rejects_late_sync`。**缺口**：sync 接口不调用运行器 `models.list`（只接受调用方提交 outcome），插件驱动的真实同步未接线/未验收。 |
| 7 | 上游签到与计划任务（手动/计划去重、重启/双实例、查证、状态历史、不支持明确显示） | **PARTIAL** | Rust 单测（cargo test 成功）：`capabilities_never_equate_claims_or_status_queries_with_checkin`、`unsupported_plugin_returns_unsupported_without_dispatch`、`manual_and_scheduled_share_daily_dedup_across_restart`、`indeterminate_stays_spent_and_verification_never_reports_success`、`revocation_fences_start_and_restore_requires_explicit_opt_in`、`two_independent_instances_claim_only_one_occurrence`、`ledger_schema_rejects_unknown_or_corrupt_records_without_overwrite`、`upgrade_and_rollback_preserve_ledger_and_never_replay`、`stale_completion_after_schedule_edit_is_not_recorded`、`timed_out_claim_is_indeterminate_spent_and_cancels_host`；`checkin_runtime` fake-runner 映射/取消/超时单测；前端 `PluginAccountCheckin.test.tsx`。PostgreSQL 共享时段契约 e2e 已在 `803042e35` 重跑成功（run `50380014841`，含 `--run-rust`）。**缺口**：`run-browser-e2e.mjs` 无 `/api/plugins/checkins*` 真实后端段；`RuntimeCheckinHost` 需已安装 pinned provider runner（当前无）→ 真实 run 为 `runtime_unavailable`/不占槽；与客户钱包 `/api/checkin` 代码结构分离（独立键/接口/表 schema）。 |
| 8 | 审核绑定与发布（显式 model_ids/aliases/account_id；未就绪 409；撤销淘汰；客户目录不擅改） | **PASS（合成夹具）** | `e2e-browser`：审核/别名/账号错绑定 400、非管理员 403/匿名 401；缺 `validation_missing` 时 publish 409；验证后发布成功生成路由快照；撤回 `revoked` 后 `review_revoked` 且客户 `/v1/models`、`/api/models/available` 目录不变；并发撤销后旧草稿 409。Rust `published_routes_bind_exact_account_model_plugin_and_route_version`、`route_configuration_is_versioned_and_rejects_false_publication`、`concurrent_review_writers_use_the_same_catalog_revision`。 |
| 9 | 客户 API 与网页真实调用（统一资格、主备/优先级/权重、版本绑定） | **PASS（合成夹具 + 可注入 HTTP 插件上游）** | `e2e-browser`：路由配置/网络/预演、`/v1/models` 与 `/api/models/available`/`/v1/models/:id` 共享发布资格；`/v1/chat/completions` 绑定确切 `account_id/model_id/plugin_id/plugin_version/route_version/channel/role/priority/weight` 且无凭据；主账号停用后预演给出 `channel_account_disabled`，新派发落到备用账号；下架/停用后 503 且零上游；撤销账号显示 `account_revoked`。Rust `transport.rs` `chat_and_stream_bind_exact_identity_context_and_normalize_sse`、`stored_account_context_requires_eligible_matching_source_lock` 等。**缺口**：真实原包/真实运行器 `RuntimePluginTransport` 未端到端；e2e 走 `HttpPluginTransport`（隔离验收路径）；网页端插件模型 UI 未在真实后端驱动（仅 `/api/models/available` API 与前端 stub 测试）。 |
| 10 | 取消 | **PARTIAL** | Rust 单测（cargo test 成功）：`cancelled_failed_and_revoked_logins_cannot_resume`、`runner_cancel_and_revoke_fence_late_authorization`、`disable_and_enable_immediately_gate_dispatch_and_cancel_sessions`、`timed_out_claim_is_indeterminate_spent_and_cancels_host`、`cancellation_bridges_to_runtime_handle_and_is_indeterminate`、`dropping_stream_or_chat_future_cancels_the_runtime_handle`；Playwright `plugin-provider-accounts.spec.ts` 取消会话（mock）。**缺口**：真实后端无可用运行器，真实插件登录/签到/流取消未验收。 |
| 11 | 断流（首字前重试、首字后不重放、心跳隔离、错误上报） | **PASS（合成夹具）**；真实原包 BLOCKED | `e2e-browser`：首字前主账号 503 切备用并成功（2 次调用、第 2 次 role=backup）；SSE `heartbeat` 不混入内容；输出后错误返回 `event: error`、不发 `[DONE]`、仅 1 次调用不换账号重放；全失败返回非 2xx/5xx 且 2 次调用。Rust `heartbeat_is_never_visible_content_and_midstream_error_is_reported`、`runner_failures_map_to_transport_errors_and_never_fake_output`。**缺口**：客户端主动断开插件的计费/取消边界未在 `e2e-browser` 插件段单独覆盖（仅上游断流/错误）；真实运行器未验。 |
| 12 | 计费（成功只扣一次；失败无残余预扣/钱包兜底） | **PASS（合成夹具）** | `e2e-browser`：成功调用后 `used_quota` 增量 = 单条日志 `cost`，来源请求仅 1 条/1 次上游调用；全失败后 `used_quota` 不变、无残余预扣。Rust 计费单测随 cargo test 通过。真实原包同一网关计费路径但未验证。 |
| 13 | 回滚（安装升级/回滚/卸载；预登记/路由回滚；签到账本升级回滚） | **PARTIAL** | Rust 单测（cargo test 成功）：`approval_permission_change_and_lifecycle_rollback_are_revision_protected`（v1→v2 升级、权限变更重批、回滚、卸载、revision 围栏）、`refreshed_snapshot_invalidates_old_preview_and_uninstall_isolates_plugins`；`upgrade_and_rollback_preserve_ledger_and_never_replay`（新 schema 不覆盖旧账本、回滚后已消耗槽位不重放）。真实后端 `e2e-browser` 覆盖 unpublish/停用/撤销的即时阻断，但**未驱动安装升级/回滚接口**；原包回滚 BLOCKED。 |
| 14 | 不同插件族实际操作（不以单一原包代表全部） | **PARTIAL / 多族 BLOCKED** | 见 §4 兼容矩阵：agent_wasm、web_wasm、quickjs_task、local_collector 有运行器实现与合成单测；magpie_provider 无 Bun 宿主 blocked；codearts 上游拒绝；magpie_non_provider 不适用。所有原包族真实运行 BLOCKED；签到/登录/路由仅 Agent/Web Wasm provider 路径有契约与 fake-runner 测试。 |
| 15 | 插件关闭时原生路由无新增运行器调用或同步查库 | **PASS（关闭时）/ 风险（默认开启）** | 代码核对：`plugin_account_registry_local` 在支持插件元数据的后端（SQLite/单实例 PostgreSQL）且未设 `AIGX_PLUGIN_ACCOUNT_REGISTRY=disabled` 时为 true（`src/app/bootstrap.rs`）；设为 `disabled` 时 `resolve.rs::plugin_registry` 立即返回 `None`，`resolve_scoped_bridges`/`models` 不触达 store、不调用 `plugin_transport.ready()`，原生渠道 `formal_route_exclusion` 只对 `plugin-route:` 渠道进入插件重校验（`resolve.rs:1389-1397,1730,2444-2450`）→ **无运行器调用、无额外查库**。开启时：`published_bindings_for`/`eligible_bindings` 经按 store 实例隔离的 Book 缓存（写路径成功后失效）；缓存未命中时同步 `store.get(kv)` 并 `book.validate()`（见 §0.6）；无实测计数测试。 |
| 16 | 前端/后端/数据库/浏览器 e2e 对应提交全绿 | **PASS（专项证据已补齐）** | 产品代码 `f7cb56102` / 报告提交 `803042e35`：`CI`（cargo test、6 组 check、lint、build frontend、e2e playwright、route gate、cargo audit）、`e2e-browser`、`Plugin slot PostgreSQL evidence`（run `50380014841`，job `155429826762`，head `803042e35`，`workflow_dispatch`，success）、synthetic gateway、alerts-lint 均成功（§1）；`e2e-browser` 中 2 个可选步骤与 gateway benchmark 为 skipped（非失败）。覆盖缺口见 #1/#2/#4/#13 等项，不因本行 PASS 而消失。 |
| 17 | 数据库迁移/升级/回滚 | **PARTIAL** | 未改动 SeaORM migration（`git diff 074403d5c..HEAD -- src/db/` 为空）；存储层新增事务内替换/写入辅助（`src/storage/sqlite.rs`、`postgres.rs`，已随 6 组 check + cargo test 通过）。插件状态在 KV `schema` 字段：`center Book`、`provider_accounts Book`、`account_registry Book` 均 `schema==1` 校验拒绝未知/损坏；签到账本 `LEDGER_SCHEMA=1` 对未来 schema 拒绝且不覆盖（单测 `ledger_schema_rejects_unknown_or_corrupt_records_without_overwrite`）。PostgreSQL 时段 SQL 使用 `CREATE SCHEMA/TABLE IF NOT EXISTS`、`ALTER TABLE ... ADD COLUMN IF NOT EXISTS`、`DROP FUNCTION IF EXISTS` + `CREATE OR REPLACE FUNCTION` 幂等向前升级并保留 `slots` 历史（`checkin_slot.sql`），并已在 `803042e35` 重跑通过（run `50380014841`，含 `--run-rust`）；无 down migration（回滚依赖旧二进制/恢复备份；旧二进制遇新 schema 会拒绝）。**剩余**：完整升级/回滚流程仅在单元测试与 SQL 契约级核对，未以真实旧版数据库快照演练。 |
| 18 | 权限与边界 | **PASS（已测范围）** | 管理端点管理员校验（匿名 401、普通用户 403，e2e 断言）；`challenge` 纯文本渲染不执行插件 HTML/JS（`PluginProviderAccounts.tsx`/vitest/Playwright）；凭据输入字段拒绝（400）；响应/路由 binding 无凭据；运行器默认拒绝策略/资源上限/子进程隔离由 cargo test 与 `plugin_runtime_worker_process` 覆盖（CI success）。限制：`account.update`/`state.*` 返回 `unimplemented`（fail-closed）。 |
| 19 | 兼容矩阵四态（原包/喜鹊） | **PASS（如实展示，0 通过）** | `frontend/src/lib/plugin-compatibility.json` + `pluginCompatibilityMatrix.ts`：**通过 0 / 不适用 1 / 未验证 4 / 阻塞 3**。不适用：Magpie Session Title（有上游来源依据）；未验证：AtomCode、DeepSeek Web、AI Status Watch(JS)、Magpie LiteLLM（仅离线/源码证据，生命周期未逐项实测）；阻塞：CodeArts（上游 v3.7.2 拒绝）、AI Status Watch ZIP（无固定 ZIP 摘要）、Claude Code 采集器（无固定 ZIP 摘要）。合成样本/预览不提升为通过。前端单测 4 文件 + Playwright `plugin-compatibility-matrix`/`plugin-overview` 通过。 |

## 4. 兼容矩阵四态与插件族实际支持（不得以单一原包代表全部）

| 原包 | 族 | 版本/固定产物 | 矩阵结果 | 当前支持/证据 |
|---|---|---|---|---|
| AtomCode `agent2api-wasm-atomcode` | agent_wasm | `0.1.0-beta.2` ZIP `3a507e30…` / WASM `69079d0b…` | 未验证（仅离线证据） | 运行器 agent/provider ABI、合成测试；原包 install/configure/run/upgrade/disable/uninstall/rollback 未验收 |
| CodeArts `agent2api-wasm-codearts` | agent_wasm | `0.1.0-beta.1` ZIP `ba0df16b…` | 阻塞（上游拒绝 `credential.codearts-refresh.v1`） | 不作为可安装目标 |
| DeepSeek Web `agent2api-wasm-deepseek-web` | web_wasm | `0.1.0-beta.1` ZIP `ebe80068…` / WASM `52790e34…` | 未验证 | web runner 沙箱/取消/流合成测试；原包全生命周期未验 |
| AI Status Watch `script.js` | quickjs_script | `1.0.0` `script.js` `a40a225d…` | 未验证 | QuickJS 沙箱与任务宿主合成测试；原脚本不执行/不调度验收 |
| AI Status Watch ZIP | quickjs_zip | 仅 `pack.json`，无固定 ZIP 摘要 | 阻塞 | 缺固定原包字节 |
| Claude Code `agent2api-collector-claude-code` | local_collector | 仅 `pack.json`，无固定 ZIP 摘要 | 阻塞 | 合成样本静态预览；缺原包 ZIP，无采集运行验收 |
| Magpie LiteLLM `magpie-provider-litellm` | magpie_provider | `0.1.5` tgz `2cf8727c…` | 未验证 | **无 Bun 脚本宿主**（runner `blocked`）；仅离线配置/单 hook 证据 |
| Magpie Session Title | magpie_non_provider | `0.2.1` 仅清单 | 不适用 | 上游 A2A script host 要求 provider，不进首版 |

## 5. 已知限制（如实声明）

- 本地不编译 Rust（环境无 MSVC + 项目约定），后端编译/测试/浏览器真实后端 e2e 全部引用 CI；本机无 `aigx` 可执行文件，故未能本地复跑 `run-browser-e2e.mjs` 或对原包发起真实后端请求。
- 原包可用性：AtomCode/DeepSeek Web/Magpie LiteLLM/AI Status Watch 源码可从公开 URL 下载且摘要与矩阵一致；**但“字节可达”不等于“原包运行验收通过”**，当前仍无原包真实后端验收证据，且 `f7cb56102` 的兼容矩阵正确显示 0 通过。
- 已批准原包字节不落盘：插件中心 `install_approved` 只保存审批元数据；`assembly.rs::install_approved_runner` 需要包字节/受控路径，bootstrap 未装配任何 runner（`global_registry` 空）。因此 login/checkin/route 的 fail-closed 结果属预期，不是伪造成功。
- 凭据 ABI 取舍：宿主 `account.get` 按 A2A ABI 会把含 `secret` 的账号记录送入隔离 worker 内存；若要求明文凭据永不进 worker，需改为宿主侧 HTTP 凭据注入（超出通用 ABI）。
- 多实例/PostgreSQL：插件账号/签到 HTTP 元数据支持 SQLite 与单实例 PostgreSQL 元数据后端（默认开启，`disabled` 可关闭）；官方任务 custody/私有安装仍仅本地 SQLite（PostgreSQL 返回 503）；PostgreSQL 另实现签到时段共享契约；共享库多实例插件元数据模式未实现。
- 插件注册表在 SQLite 与单实例 PostgreSQL 上默认开启（`AIGX_PLUGIN_ACCOUNT_REGISTRY=disabled` 可关）；开启后原生路由存在每请求同步元数据查询（§0.6），多实例一致性未实现。
- 全量 vitest 在并行负载下 2 个非插件测试超时（单独复跑通过）；CI 同提交通过。

## 6. 放行 #10 前必须完成（建议顺序）

1. **接入已批准原包字节存储/装配入口**：在 bootstrap 前持久化已审批 ZIP/WASM（摘要与 P2 `archive_sha256`/`module_sha256` 绑定），调用 `install_approved_runner(_global)` / `install_approved_provider_runner_global`，并让 `StoredRouteAccounts`/`ProviderAccountBook`/checkin/登录 resolver 使用同一账号映射。
2. **真实原包端到端验收**：至少选一个可固定摘要的 Agent Web Wasm 原包（优先 AtomCode `0.1.0-beta.2`，ZIP `3a507e30…`）+ 一个其它族（如 AI Status Watch `script.js` `a40a225d…`，或补偿 Claude Code/AI Status Watch ZIP 固定摘要）在隔离环境真实后端完成：添加源→批准→启用→登录/续期（含取消）→签到→`models.list` 同步→审核发布→客户 `/v1/models` + 网页/API 对话（流式/断流/计费）→撤销/停用/回滚；新增 `run-browser-e2e` 对应断言（真实页面 + 接口，不只用合成来源锁/HTTP mock 插件上游）。
3. **补齐插件驱动同步**：将 `models.list` 通过已安装 runner 接入 `catalog/sync`（或明确首版仅管理员录入并在 UI/文档标注）；实现或明确阻塞 `account.update` CAS 回写；接线 `login.interaction`/`login.callback`（若原包需要）。
4. **【已完成】重跑并使用对应最终提交的数据库 e2e**：`Plugin slot PostgreSQL evidence`（含 `--run-rust` PostgreSQL 时段测试）已在 `main` `803042e35`（产品代码 = `f7cb56102`）通过 `workflow_dispatch` 重跑 success：run `50380014841`，job `155429826762`，`2026-12-18T20:17:09Z–20:21:11Z`（https://github.com/ojbkxc/AIGX/actions/runs/50380014841 ）。
5. **补真实后端 e2e**：插件中心 `/api/plugins/sources*`、`/installs*`（approve/enable/disable/upgrade/rollback/uninstall）、`/api/plugins/checkins*`（手动/计划/verify/history/去重）、以及新管理页面真实后端浏览器点击流；对 rollback 与真实取消/客户端断流补 e2e。
6. **处理原生路由同步查询风险**：为 `resolve`/`models` 插件资格加只读快照缓存或“无已发布插件绑定”快速路径，并补“插件关闭/无发布绑定零查库、零运行器调用”计数测试。

### 满足门禁后的发版清单（本轮不执行）

- 版本号六处一致：`VERSION`、`Cargo.toml`、`Cargo.lock`（aigx 包）、`frontend/package.json`、`frontend/package-lock.json`（根及 `packages[""]`）、`static/version.json`；由 `.github/workflows/verify-version.py` 校验（当前 `1.0.234` 已发布，需按仓库规则递增新版本，不覆盖旧 tag/Release）。
- 在已验证 `main` 提交打新 tag `v<VER>`，触发 `build.yml`（15 个资产：linux-amd64/arm64、macos-x86_64/arm64 二进制+tar.gz、windows-amd64 exe/zip、server-linux-static.tar.gz、server-linux-{amd64,arm64}.upd + `.sha256`）与 `Release & Deploy` 发布闸门（changelog 自动生成、资产/校验和核对后取消草稿）。
- 容器镜像：tag 推送触发 `Docker Publish`，构建推送 `docker.io/ojbkxc/aigx`（`linux/amd64` + `linux/arm64`，tag/latest/sha），核对 Docker Hub 凭据为仓库 Secrets，不硬编码。
- 回滚步骤：按 `DEPLOYMENT.md`「回滚到旧版本」——应用内 `POST /api/update/rollback`（`aigx.bak`/`static.bak` 仅保留一代），手动回滚用备份；Docker 部署回退旧镜像 tag；不触碰生产渠道/凭据/部署。
- 本验收文档与上述阻塞未解除前，**不得打 tag、不得公开 Release、不得部署生产**。


## 7. 2026-12-19 W2 实现与复核证据

- 产品提交：`main` `1d525662f`（含 W2-a~e 实现、clippy/测试修复、真实后端 e2e 与原包夹具修复）。
- CI（push）：run `50436318442`（`1d525662f`）全部 job success：lint（fmt+clippy）、
  cargo test（含 `Verify release build`）、6 组 `cargo check`、build frontend、e2e
  playwright、route inventory gate、cargo audit。
- e2e-browser（push）：run `50436318386` success（job `155621711109`），真实后端
  执行 `plugin-lifecycle.mjs` 合成 provider 全链路与原有浏览器/API 段。
- e2e-browser（workflow_dispatch，`plugin_original_e2e=true`）：run `50436335389`
  success（job `155621773242`，`2026-12-19T03:13:59Z–03:22:06Z`）；日志含
  `PASS — 真实 AtomCode 原包（固定 SHA-256）经源/校验/批准/启用/停用/卸载真实运行器装配`。
- 原包证据口径：AtomCode ZIP `3a507e30…c3ce` 字节与固定摘要一致；因官方公钥未发布，
  e2e 以临时 ed25519 测试密钥签发 detached catalog 签名（覆盖 ZIP 摘要），在源配置
  `trusted_keys` 信任该密钥后 `signature_state=verified`；不宣称官方签名已验证，也不
  宣称真实账号登录/签到/路由已通过。
- 本轮 e2e 覆盖：自定义源 PUT/refresh（含 stale 409）、verify（toy 1.0.0/1.0.1 与
  AtomCode）、approve（无确认 409 `unsigned_acknowledgement_required`）、enable/
  disable/re-enable/upgrade/rollback/uninstall、source-locks 上传、provider account
  login 轮询/续期/无泄漏、预登记映射 `models.list` 同步与无映射/卸载后固定失败码、
  checkin 能力/计划/手动去重/历史/verify 404、401/403 管理边界。
