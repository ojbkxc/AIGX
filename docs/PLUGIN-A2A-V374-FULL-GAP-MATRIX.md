# A2A v3.7.4 全插件系统兼容缺口矩阵（Full Parity）

> 口径：只记录**代码、测试与文档可核对的事实**；**源码已实现 ≠ 真实验收通过**。
> 本表不把单测、合成夹具、目录声明或 `frontend/e2e` API 桩写成真实账号/真实上游可用。
> 未本地编译 Rust；未 push；未改动生产。更新日期 2026-12-20。
>
> 2026-12-23 插件中心 wave（分支 `feat/a2a-clone-plugins`，基线 `c1c550578`）：新增
> `GET /api/plugins/update`（只读更新汇总）、`POST /api/plugins/sources/refresh`（逐源刷新）、
> `GET /api/plugins/scripts/runtime`（脚本宿主状态，AIGX 恒 `supported=false`/`no_bun_host`）；
> 前端 rail 分组（管理/插件类型）、「检查更新」改为真实刷新+评估（不再假装已检查）、详情版本切换区分
> 升级/回滚语义（已启用态回滚须走升级入口）、更多操作面板显示脚本宿主状态并禁用 Bun 配置。
> 仍**不含** Bun 运行/下载/探针/脚本 settings；官方 provider 内嵌签名（D9）、GitHub 仓库直装（D7）
> 与跨源防顶替（D10）未在本次实现。
> 2026-12-21 wave5 更新：`fix/plugin-pg-storage` 已支持单实例 PostgreSQL 插件元数据
> （多实例一致性仍未实现）；`feat/plugin-default-a2a-sources` 已在生产源列表幂等播种
> `a2a-official`/`a2a-community` 默认源，原生目录条目可经逐版本校验→审批→启用安装
> （feed 包为未签名候选，需管理员显式 `acknowledge_unsigned`；官方 task 保管仍仅 SQLite）。

## 0. 基线与状态口径

### 0.1 固定基线

| 项 | 固定值 | 证据 |
|---|---|---|
| 上游 A2A | **v3.7.4**，提交 `ba2afa31f8b6f81df4b37682f774e7399563aa49`（published 2026-12-19T19:10:23Z） | `docs/PLUGIN-A2A-V374-CATALOG-BASELINE.md:5` |
| 上游 `wasm/manifest.rs` | SHA-256 `b9acbebd967934d3edba7c1e88472b581567a41a5a8e5d86398a7d512c103700`（三版相同） | `PLUGIN-A2A-V374-CATALOG-BASELINE.md:29`；raw 核对一致 |
| 上游 `script/host/loader.mjs` | SHA-256 `4bd15f0a4f215d09b849d078b362f44c9928448cec2a4d53b5e28dbed8c77d36`（三版相同） | 同上 `:30`；raw 核对一致 |
| 上游文档 | `docs/plugin-development.md`、`docs/provider-plugins.md`、`docs/task-plugins.md`、`docs/collector-plugins.md`（均取 `ba2afa31` raw） | 本地临时只读副本 `D:/tmp/a2a-374/docs/` |
| 上游目录快照 | 官方 51 行（rev 2996）+ 社区原生 17 行（v1/v2 同 17）+ Magpie 642 行 | `docs/fixtures/a2a-v3.7.4-catalog-inventory.json`；`PLUGIN-A2A-V374-CATALOG-BASELINE.md` §1–§5 |
| AIGX 复核基线 | `origin/main` `7dcc04858e3652cb9feb73e519a6f0d162ab50b8`，VERSION `1.0.237` | worktree 分支 `docs/backend-gap-refresh` |
| 待合入 PR（open，未进 `7dcc04858`） | #195 `feat/plugin-source-removal`（`ca9b8479e`，+232/−4，7 文件：DELETE 源、revision CAS、有安装引用 409、删快照/预览留审计）；#197 `fix/backend-checkin-policy`（`07cf1349b`，移除 `checkin_policy.rs` 89 行）；#199 `fix/backend-route-guard`（`d320f6fa3`，移除 `route_dispatch_guard.rs` 133 行）；#200 `fix/backend-accounts-gaps`（`28b4df60e`，+288/−4，撤销后迟到 callback/过期 renewal 测试与 e2e） | GitHub API `pulls/195,197,199,200`（2026-12-20 查询，均 open/merged=false） |

> AIGX 冻结的兼容账本仍是旧基线：`src/plugin_runtime/compat.rs:14`（`A2A_COMMIT = d11b649…` v3.7.2）、
> `src/plugin_runtime/mod.rs:99`（`A2A_COMPAT_BASELINE = "Agent2API v3.7.2 …"`）、
> `frontend/src/lib/plugin-compatibility.json:9-10`、`tests/fixtures/plugin-compat-inventory.json:15-19`。
> 本矩阵以 **v3.7.4 契约为对照**，两类基线差异列入 §2/K。

### 0.2 状态图例（四态 + 验收护栏）

| 标记 | 含义 |
|---|---|
| ✅ | 代码/清单/宿主方法已实现，仓库内有对应单测/集成测；**不代表真实账号/真实上游验收通过** |
| ◐ | 部分实现：能力名可被接受或只覆盖部分方法/部分家族/部分链路，存在明确缺口（见备注） |
| ✗ | A2A v3.7.4 有该契约，AIGX 未实现（或仅测试桩/死模块/无生产调用方） |
| ⛔ | 上游明确拒绝/退役，或 AIGX 明确本机阻塞（如 Magpie 无 Bun 宿主） |

**全局验收护栏**：所有 ✅/◐ 行目前都**没有**真实账号 + 真实上游的端到端验收记录。
`tests/e2e/run-browser-e2e.mjs:2,192,221,229,234` 明确使用合成夹具 + loopback 上游；
原包 e2e（`tests/e2e/plugin-lifecycle.mjs:1325-1470`）只到安装生命周期与卸载后登录 fail-closed；
`e2e-browser` run `50551131915`（`7dcc04858`）是「real backend + mock upstream」。
因此任何「全 A2A 兼容」结论都必须另行完成 §5 验收清单，不能由本表 ✅ 推导。

---

## 1. 覆盖统计（193 条契约项）

| 域 | 条目 | ✅ 已实现+测试 | ◐ 部分实现 | ✗ 未实现 | ⛔ 上游拒绝/本机阻塞 |
|---|---:|---:|---:|---:|---:|
| A 插件类型与运行宿主 | 8 | 2 | 4 | 0 | 2 |
| B 清单/加载契约 | 15 | 5 | 5 | 5 | 0 |
| C 宿主能力清单（A2A 56 + 退役 2 + 采集 2） | 60 | 22 | 10 | 26 | 2 |
| D 来源/目录/签名与信任分发 | 20 | 7 | 10 | 3 | 0 |
| E 生命周期/审批/配置/升级回滚/卸载/审计 | 12 | 10 | 1 | 0 | 1 |
| F 账号登录/续期/撤销/凭据保管 | 23 | 12 | 3 | 6 | 2 |
| G 模型目录/别名/路由/主备/权重/热更新 | 21 | 14 | 4 | 2 | 1 |
| H 签到/任务/活动/奖励/日历 | 17 | 12 | 1 | 4 | 0 |
| I 隔离/取消/超时/崩溃/计费 | 10 | 8 | 2 | 0 | 0 |
| J 管理台/前端展示 | 7 | 4 | 3 | 0 | 0 |
| **合计** | **193** | **96** | **43** | **46** | **8** |

**最影响「整个 A2A 插件系统」宣称的 P0 缺口**：
1. **脚本 provider 宿主整体缺失**（Magpie/OpenCode/Pi）：无 Bun 宿主，642 行 Magpie 目录未解析，仅只读 manifest/身份合同 → A6、D6、C（无脚本宿主）、K。
2. **官方/社区目录不可安装**（2026-12-21 wave5 已部分解除：默认源 `a2a-official`/`a2a-community` 的 feed 候选可逐版本校验安装，未签名需显式确认；官方 task 包仍仅 SQLite 保管）：原表述为官方 51 行与社区原生 17 行只进入 `upstream_discovery`（不可装），自定义源才可装；官方 provider 内嵌签名被拒绝；无防串源/静默自动更新 → D4、D5、D9、D10。
3. **大量 A2A v3.7.4 宿主能力仅「策略接受」无实现**：26 项 ✗，含 websocket、managed login/loopback、captcha/verification、desktop.launch（含新 `presence_file`/`keyring: null`）、account-origin、inbound-images、images、tasks、settings schema、sanitize_rules、crypto.* 等 → B7–B11、C。
4. **任务/采集只有沙箱无生产调用方**：QuickJS task 无调度/注册执行链路；local_collector 无扫描/报表链路；`tasks.v1`/rewards 未执行；`checkin_policy.rs` 死模块 → A3–A5、H11–H13、H15。
5. **多实例/PostgreSQL 插件元数据**（2026-12-21 wave5：单实例 PostgreSQL 已支持，多实例一致性仍未实现；官方 task custody 仅 SQLite）；路由生产 guard/发布边界未接线、book/catalog 状态进程内 → E11、G13、G14、G17–G18、I10。
6. **真实账号/真实上游与全量目录验收为 0**：192 项中没有任何一行经真实账号闭环验收；5 个原包组合无 CI 记录 → §5。

---

## 2. 契约与缺口逐项矩阵

> 上游依据统一为 `Agent2API@ba2afa31` 的 `docs/plugin-development.md` / `docs/provider-plugins.md` /
> `docs/task-plugins.md` / `docs/collector-plugins.md` 与 `wasm/manifest.rs`（下面简写为「上游 doc §x」/「manifest.rs:行」）。

### A. 插件类型与运行宿主（8）

| ID | 上游契约 | AIGX 现状（file:line） | 状态 | 缺口/备注 |
|---|---|---|---|---|
| A1 | Agent 提供商 WASM（provider_category=agent） | `policy.rs:345-430`；`wasm.rs:103-220`；`transport.rs:63-90`；`runner_install.rs:173` | ✅ | 单测/合成 e2e；真实账号/上游未验收 |
| A2 | Web 提供商 WASM（provider_category=web） | `policy.rs:356-360`；`wasm.rs`；wildcard origin 测试 | ✅ | 同上；无真实网页会话站验收 |
| A3 | 定时任务 QuickJS 单文件 `.js`（`@agent2api-task-plugin`） | `plugin_runtime/task.rs:1-25`；`plugin_runtime/task.rs:118-140`；`plugin_package/scheduled_task.rs:1-40`；`assembly.rs:230-250` | ◐ | 沙箱/解析/runner 装配/元数据预览有；**无生产调度器调用 task 插件**（全仓无 `TaskRunInput`/`onSchedule` 生产调用方） |
| A4 | 定时任务 ZIP `*-task-script.zip` | `center.rs:164-208`（Category::ScheduledTask）；`artifacts.rs:1-7`；`runner_install.rs:173,230` | ◐ | 可校验/落盘/装配；同样无调度执行链路；原包 AI Status Watch ZIP 未固定摘要（矩阵阻塞） |
| A5 | 本机用量采集 WASM（local_collector） | `plugin_runtime/collector.rs:1-10,26-60`；`policy.rs:433-490`；`runner_install.rs:114-135`；`local_collector.rs:1-154` | ◐ | 只读宿主/PathGuard/SQLite 查询有单测；仅元数据预览与 runner 装配，**无生产 `collector.scan` 调用/报表入库 API** |
| A6 | 脚本 provider（Magpie / OpenCode v1/v2 / Pi） | `compat.rs:162-172,295-299`；`assembly.rs:187-189,262-263`；`registry.rs:262`；`magpie_identity_contract.rs:1-6`；`magpie_session.rs:1-8` | ⛔ | 明确无 Bun 宿主、注册器拒绝激活；仅有离线 manifest 入口候选预览（`api/admin/plugin_catalog/script_manifest.rs`）与只读启动报告，无 install/run/route |
| A7 | Magpie 非 provider 扩展（middleware/page/hooks/tools/agents） | `compat.rs:208-220`；`frontend/src/lib/plugin-compatibility.json` rows 13-17 | ⛔ | 上游 A2A script host 只注册 provider；AIGX 标不适用（非本机阻塞） |
| A8 | 家族分类与兼容账本 | `plugin_runtime/mod.rs:100-125`；`compat.rs:14,285-320`；`center.rs:164-208` | ◐ | 四类 Category + 兼容账本固定 **v3.7.2** 样本（AtomCode/DeepSeek/ASW/Claude/Magpie）；不覆盖 v3.7.4 新版本/官方 51/社区 17/642 行 |

### B. 清单/加载契约（15）

| ID | 上游契约 | AIGX 现状（file:line） | 状态 | 缺口/备注 |
|---|---|---|---|---|
| B1 | `pack.json`: `protocol=1`、单 provider、仅 `wasm32-unknown-unknown` 单入口、禁 `ui`/`ui/`、id/version 约束 | `policy.rs:351-430`；`plugin_package.rs:143-160`；`center.rs:2315-2330` | ✅ | 预览/装配/安全包校验一致；测试覆盖 |
| B2 | `wasm.json`: `abi=1`、≤32 KiB | `policy.rs:382-385`；`plugin_package.rs:70,520`；`runner_install.rs:95-118` | ✅ | 32 KiB 上限在 inspection 路径（`plugin_package.rs:520`） |
| B3 | `requires` 能力白名单 + 依赖校验（manifest.rs:10-25,123-165） | `policy.rs:37-98`（列表）；`policy.rs:860-945`（依赖子集） | ◐ | 依赖表不完整：缺 `http.managed-task.v1`、`http.doubao-turn.v1`、`crypto.*`、`claim.doubao-tasks.v1`、`credential.kiro-external-refresh.v1`、`login.desktop.chatglm.v1`、`login.captcha.geetest.v1` 等依赖项；另接受 manifest.rs 没有的 `runtime.install_root.v1`/`runtime.version.v1`/`client_headers.v1`（policy.rs:71-77） |
| B4 | `origins` 精确 HTTPS + 受控单级通配 `https://*.域名`；拒绝内网/保留/公共后缀/多租户云后缀；禁重定向 | `policy.rs:126-280`（Suffix 列表 `:107-123`）；`host.rs:1966-1984`；测试 `policy.rs:1204-1260` | ✅ | 仍禁自动重定向；运行期 DNS 校验见 I7 |
| B5 | `memory_mib` 8–256；`concurrency` 1–4096；`concurrency_hard_limit`（manifest.rs:49-53,256-258） | `policy.rs:402-414`；`limits.rs:46-85,229-250` | ◐ | AIGX concurrency 仅接受 1–1024；未解析/执行 `concurrency_hard_limit`；运行期并发上限未按 manifest 落实 |
| B6 | `helpers`：≤8、id ≤80 字符；须 `native.helpers.v1`；provider 固定 helper 作用域（manifest.rs:175-204,260-264） | `policy.rs:395-396,946-1005` | ◐ | AIGX 允许 ≤16、长度 ≤128；仅校验 `desktop.credentials.*` 与 `desktop.refresh.raccoon.v1`，未校验 kiro/autoclaw/cline-free/qoder/qwenwork/quwork 等 helper 归属 |
| B7 | `sanitize_rules`：≤32 条、literal/regex、roles、用户可覆盖持久化（provider-plugins.md §2.2/§6） | 全仓 `grep sanitize` 无实现命中；`policy.rs` 忽略未知字段（flatten）；`plugin_package.rs:170-176` 预览仅记 additional 字段名 | ✗ | 声明不会生效也不会被拒绝（静默忽略），A2A 会校验并执行关键词替换 |
| B8 | `desktop_launch` 完整声明 + v3.7.4 `presence_file` storage / `keyring: null`（provider-plugins.md §6；PLUGIN-A2A-V374-CATALOG-BASELINE.md:27-34,150） | 无 decl 解析；`policy.rs:63` 仅接受能力名；`host.rs` 无 `desktop.launch.*` 方法 | ✗ | v3.7.4 新包（如 antigravity 0.1.8）清单校验/运行必失败 |
| B9 | `managed_login`（`authorization_origins`、`custom_loopback_profiles` ≤8、callback_method/require_state/allow_poll_completion 等） | 无；`policy.rs:58-59` 仅接受能力名 | ✗ | 只做能力 token 接受，无声明解析/端口/策略 |
| B10 | `account_origin` 受控账号来源声明（`http.account-origin.v1`） | 无；`policy.rs:39` 仅接受能力名 | ✗ | 无声明解析/URL 重叠校验/宿主方法 |
| B11 | `managed_task` 声明（`http.managed-task.v1` 固定 profile） | 无；`policy.rs:88` 仅接受能力名 | ✗ | 无 parse/validate/执行 |
| B12 | 任务头 `@agent2api-task-plugin`：id/name/version/defaultCron/defaultTimezone/defaultTimeout/permissions/fields(≤64)/actions(≤16)/statusFields(≤16)（task-plugins.md §2） | `plugin_runtime/task.rs:52-140`（解析 id/name/version/timeout/permissions，校验 fields/actions/statusFields 计数）；`scheduled_task.rs:17-110`（预览/审阅 findings） | ◐ | 运行期 TaskSpec 不含 fields/actions/statusFields/默认 cron/tz 持久化；无表单/动作/状态卡片运行 API |
| B13 | 采集器 `allowed_roots`（≥1、≤64、base 5 类、wsl/auxiliary）+ 仅 4 项离线能力 + 零 origins | `policy.rs:433-490`；`local_collector.rs:80-154`；`collector.rs:26-60` | ✅ | 运行时无 scan 生产调用方（A5） |
| B14 | ABI 导出 `memory/a2a_abi_version/a2a_alloc/a2a_call`、`a2a_message_limit`（旧 SDK 16 MiB / 新 128 MiB）；资源池 128 MiB（v3.7.4 自 96 提升）；内存保底 128/256 MiB、封顶 1 GiB；fuel 64e9 上限（provider-plugins.md §6） | `wasm.rs:296,624-640`；`limits.rs:11-23,46-85`；`host.rs:34-36,815` | ◐ | 消息/内存/fuel 基本对齐（旧 16 MiB→128 MiB 已支持），但**单次调用资源池仍为 96 MiB（`host.rs:34`）** 且资源数上限 16（A2A 文档未给资源数但 pool 128）；`a2a_message_limit` 实现见 wasm.rs:635-640 |
| B15 | 包体/文件上限：provider 24 MiB、wasm 16 MiB、collector 16 MiB、task ZIP 2 MiB、脚本 256 KiB、≤128 文件、清单 ≤32 KiB | `center.rs:179-195`；`assembly.rs:46-50`；`limits.rs:22-23`；`plugin_package.rs:70-72,344,462` | ✅ | 与上游一致；命名规范 `{id}-{version}-...zip` 未在中心强制校验（以 source 资产为准） |

### C. 宿主能力清单（60 = A2A v3.7.4 56 + 退役 2 + 采集 2）

> 「AIGX 策略接受」不等于「宿主实现」：`host.rs:454-484` 的 capability→method 映射与
> `wasm.rs:103-220` 的 host method 白名单是实际实现边界。策略列表 `policy.rs:37-98` 含大量未实现能力。

| ID | 能力名（A2A v3.7.4 / 退役 / 采集） | AIGX 证据（file:line） | 状态 | 缺口/备注 |
|---|---|---|---|---|
| C1 | `http.v1` | `host.rs:459,1966-1984`；`policy.rs:545`；测试 | ✅ | 白名单/DNS/无重定向 |
| C2 | `http.timeout.v1` | `host.rs:453-484`（timeout clamp）；测试 | ✅ | — |
| C3 | `websocket.v1` | 仅 `policy.rs:40,878` 接受；`host.rs` 无 websocket 方法；`wasm.rs:103-220` 无 | ✗ | 无 WS 宿主/驱动/测试 |
| C4 | `accounts.cas.v1` | `host.rs:461,1995-2011`；`assembly.rs:716-780,896-929`；测试 `assembly.rs:1533+` | ✅ | 裸 `ProviderHost.account.update` 仍 `unimplemented`（`host.rs:2005-2007`），生产由 `AccountResolvingHostBridge` 做 CAS；按 A2A ABI `account.get` 会把 secret 送入 worker 内存（已声明限制） |
| C5 | `settings.v1` | `host.rs:339,466,1604-1625,2017`；无 `settings.set`/写入方 | ◐ | 仅只读 `settings.get`（map 从未被写入→总返回 null）；无插件设置 API/持久化/UI |
| C6 | `sessions.v1` | `host.rs:464,2012`；TTL/条数限制 | ✅ | — |
| C7 | `clock.v1` | `host.rs:1928-1945` | ✅ | 可取消 sleep ≤60s |
| C8 | `random.v1` | `host.rs:1948` | ✅ | — |
| C9 | `locks.v1` | `host.rs:2019-2023`；provider+account 互斥 | ✅ | — |
| C10 | `catalog.v1` | `host.rs:467,1626-1633`；`catalog_store.rs:1-4`；`catalog_runtime.rs` | ✅ | 快照为进程内（重启丢，I10）；真实上游未验 |
| C11 | `chat.stream.v1` | `host.rs:460,1985`；`transport.rs:63-90,390-430`；测试 | ✅ | 会话 `conversation` 强制带该能力（`wasm.rs:489-495`） |
| C12 | `login.forms.v1` | `auth.rs:30-60`；`login_runtime.rs:676-810`；测试 | ✅ | 真实上游未验 |
| C13 | `checkin.rolling.v1` | `checkin.rs:667`（token 识别）；`checkin_runtime.rs:154-245`；`checkin.rs:683-760` | ◐ | 仅识别为签到能力并调用 `checkin.claim`/`claim.status`；无滚动窗口/奖励语义；真实上游未验 |
| C14 | `errors.v1` | `policy.rs:80`；`wasm.rs:186-202`（允许 `classify/is_error_response/error.policy/retry.decision/retry_advice/cooldown_models` 顶层方法） | ◐ | 全仓无生产调用方调用这些插件方法（grep 仅常量/白名单；models-routing 审计同结论）；AIGX 走自有错误映射 |
| C15 | `accounts.identity.v1` | `policy.rs:46,886`；`auth.rs:48,1225`（方法在 allowlist） | ◐ | 无生产调用方调用 `account.identity`；身份由服务端预登记映射提供 |
| C16 | `catalog.accounts.v1` | `host.rs:1626-1631`（声明时按 account 作用域） | ✅ | 进程内；测试覆盖 |
| C17 | `state.v1` | `host.rs:462,2008`；测试 `host.rs:2986+` | ✅ | `assembly.rs:911-913` 注释过时（仍写 `state.*` unimplemented） |
| C18 | `resources.v1` | `host.rs:468-470,2024-2032`；限额 16 资源/96 MiB | ✅ | 96 MiB 与 v3.7.4 128 MiB 差异见 B14 |
| C19 | `images.v1` | `wasm.rs:496-501` 仅方法门；全仓无 `images.generate/edit` 生产调用/路由 | ✗ | 无 `/v1/images/*` 插件路由转发与测试 |
| C20 | `tasks.v1` | `wasm.rs:503-509`（tasks.run 门）；`checkin.rs:676-677,691-692`（仅分类）；无生产 `tasks.run` 调用方 | ◐ | 仅能力门/分类；无插件私有周期任务注册/调度/执行 |
| C21 | `login.interaction.v1` | `auth.rs:36,1211-1213`；`login_runtime.rs:676-810,2963+`；`provider_accounts.rs:330-390` | ◐ | 有 challenge 解析与 submit/poll；QR 三形态/多阶段链式/真实交互未验证 |
| C22 | `login.callback.v1` | 管理回调提交 `provider_accounts.rs:56,330-390`；`login_runtime.rs:725,763` | ◐ | 仅管理员粘贴 callback_url/输入；**无网关路径绑定路由 `GET /api/session/login/wasm-callback/{flow}` 与 `callback_origin` 注入**（grep 无） |
| C23 | `login.captcha.geetest.v1` | 仅 `policy.rs:56,152` | ✗ | 无宿主/验证弹窗/轮询实现 |
| C24 | `login.captcha.alicom4.v1` | 仅 `policy.rs:57,153` | ✗ | 同上 |
| C25 | `native.helpers.v1` | `host.rs:475,1635-1665`；`desktop_credentials.rs:26-33` | ◐ | `native.call` 只支持 4 家固定 desktop credential `read`（workbuddy/intl/raccoon/loomy）；其余 helper 操作返回 forbidden |
| C26 | `settings.schema.v1` | 仅 `policy.rs:65,880` | ✗ | 无 schema 表单/校验/保存/UI |
| C27 | `login.sms.v1` | 步骤 `sms_send`/`sms_verify`（`provider_accounts.rs:62-67,343-345`）；`wasm.rs:516-524`；`login_runtime.rs` | ✅ | 代码+单测；真实短信上游未验 |
| C28 | `login.sms.alicom4.v1` | 仅 `policy.rs:54,891` | ✗ | 无 Alicom4 验证通道 |
| C29 | `login.device.v1` | 仅 `policy.rs:52,890` | ✗ | 无设备码登录流程/方法 |
| C30 | `resources.fetch-public.v1` | `host.rs:39-40,471,2029-2032`；公网 HTTPS/魔数/限额/测试 | ✅ | — |
| C31 | `protocol.convert.v1` | `host.rs:472-474,1730-1763`；`host_protocol.rs:407-820,912-940`；测试 | ◐ | chat/anthropic/responses（流式含 gemini）转换有测试；**`protocol.open` 校验后丢弃 `session`**（`host_protocol.rs:919-924` 仅校验不入 converter），且 `provider`/`account`/`invocation` 未进入 converter 状态（`:933` `let _ = …`）；非标准上游扩展字段可能忽略 |
| C32 | `http.account-origin.v1` | 仅 `policy.rs:39,875` | ✗ | 无 `account_origin` 解析/宿主实现 |
| C33 | `runtime.platform.v1` | `host.rs:456,1946` | ✅ | — |
| C34 | `verification.account.v1` | 仅 `policy.rs:61,895` | ✗ | 无验证令牌池/接口 |
| C35 | `verification.claim.v1` | 仅 `policy.rs:60,895` | ✗ | 无签到交互人机验证通道（`verify` 仅 `claim.status` 只读） |
| C36 | `runtime.architecture.v1` | `host.rs:457,1947` | ✅ | — |
| C37 | `runtime.client-fingerprint.v1` | 仅 `policy.rs:75` | ✗ | 无宿主/请求头注入 |
| C38 | `request.context.v1` | `host.rs:465,1590-1603,2013`；`transport.rs:255-269` | ✅ | 返回 `{client_stream}`；测试 |
| C39 | `login.managed.v1` | 仅 `policy.rs:58` | ✗ | 无 managed_login/回环端口；CodeArts 走独立 `login.codearts.v1` |
| C40 | `login.loopback.v1` | 仅 `policy.rs:59,894` | ✗ | 无 `login.loopback.open`/自定义回调；Raccoon `callbackOrigin` 缺失 |
| C41 | `login.captcha.aliyun.v1` | 仅 `policy.rs:55,928` | ✗ | 无阿里云 V2/V3 验证 |
| C42 | `resources.inbound-images.v1` | 仅 `policy.rs:43,879` | ✗ | 无入站图片资源注入（grep inbound 仅 policy/limits） |
| C43 | `login.desktop.chatglm.v1` | 仅 `policy.rs:85` | ✗ | 无桌面凭据导入 |
| C44 | `http.catpaw-turn.v1` | 仅 `policy.rs:86` | ✗ | 无 CatPaw 固定轮次宿主 |
| C45 | `claim.doubao-tasks.v1` | 仅 `policy.rs:87` | ✗ | 无豆包任务领奖 |
| C46 | `http.managed-task.v1` | 仅 `policy.rs:88` | ✗ | 无 MonkeyCode 受控任务 profile |
| C47 | `http.codearts-session.v1` | `codearts_host.rs`；`host.rs:478,2040-2081`；测试 | ✅ | 心跳 busy 30s/close idle、每身份≤3 路；真实账号未验 |
| C48 | `login.codearts.v1` | `codearts_host.rs`；`host.rs:479-482,2082-2090`；测试 | ✅ | 本机回环 OAuth PKCE+DPoP；真实上游未验 |
| C49 | `desktop.credentials.v1` | `desktop_credentials.rs:1-40`；`host.rs:476,1667-1690` | ◐ | 固定读取器仅 workbuddy / workbuddy-intl / raccoon / loomy；其余 provider forbidden |
| C50 | `http.doubao-turn.v1` | 仅 `policy.rs:94` | ✗ | 无实现 |
| C51 | `crypto.deepseek-pow.v1` | 仅 `policy.rs:95`（compat 仅提到 deepseek 名称） | ✗ | 无 PoW 计算宿主 |
| C52 | `crypto.monkeycode-cap.v1` | 仅 `policy.rs:96` | ✗ | 无能力 |
| C53 | `desktop.launch.v1` | 仅 `policy.rs:63,897`；无 `desktop_launch` 字段解析；无 `presence_file`/`keyring` | ✗ | 含 v3.7.4 新特性的整块能力缺失 |
| C54 | `resources.cookie-file.v1` | 仅 `policy.rs:97` | ✗ | 无 Cookie DB 读取 |
| C55 | `credential.kiro-external-refresh.v1` | 仅 `policy.rs:98`（未在 B6 限制其 helper 归属） | ✗ | 无 Kiro 外部续期 |
| C56 | `antigravity.acp.v1` | **不在** `policy.rs:37-98` 列表内 | ✗ | 声明即判 unknown capability；AIGX 无官方 ACP 宿主 |
| C57 | `credentials.legacy-import.v1`（A2A v3.7.4 已退役） | `policy.rs:91,981-990`（provider 作用域白名单）；`host.rs:477,2039`、`host.rs:2537-2570` | ⛔ | 上游拒绝；AIGX 本地兼容实现 `credentials.legacy.take`（一次性读环境变量固定变量名，6 provider 白名单） |
| C58 | `credential.codearts-refresh.v1`（A2A v3.7.4 已退役） | `policy.rs:92,971-980`；`host.rs:483,2091-2134` | ⛔ | 上游拒绝；AIGX 仅 codearts + 宿主发起 `token.refresh` 一次性入口，实际返回固定 `codearts_refresh_unavailable`（fail-closed，`host.rs:2129`） |
| C59 | `collector.fs.v1`（采集） | `policy.rs:102`；`collector.rs:26-200`（PathGuard/stat/list_dir/read） | ✅ | 无生产 scan 调用方（A5） |
| C60 | `collector.sqlite.v1`（采集） | `policy.rs:103`；`collector.rs`（只读 SQLite SELECT 校验/50k 行） | ✅ | 同上；测试覆盖 |

> 另见上游文档清单含 `runtime.install_root.v1`、`runtime.version.v1`、`client_headers.v1`
> 但 `manifest.rs:10-25` 白名单未列；AIGX `policy.rs:71-77` 接受这三个名字。需与上游核对后再统一。

### D. 来源/目录/签名与信任分发（20）

| ID | 上游契约 | AIGX 现状（file:line） | 状态 | 缺口/备注 |
|---|---|---|---|---|
| D1 | 自定义 HTTPS 源 `schemaVersion` 1/2，混合四类插件（plugin-development.md §3 方式2） | `center.rs:1959-2030`；`UPSTREAM-FEED-DISCOVERY.md`；测试 `center/tests.rs` | ✅ | 仅 HTTPS、内网/重定向校验；条目 schema 未知拒绝 |
| D2 | 源 revision CAS、并发刷新赢家、相同字节不推进、旧快照失效 | `center.rs:1033-1090`；`center/tests.rs` | ✅ | 单进程 SQLite 事务保护 |
| D3 | 源 URL 更换淘汰旧快照/预览 | `center.rs:855-905,1007-1090` | ✅ | 测试覆盖 |
| D4 | 官方 CDN `plugins/catalog.json`（51 行）作为**可安装**来源 | `upstream_catalog.rs:1-2,68-86,166-...`；`center.rs:1987-1995`；`UPSTREAM-FEED-DISCOVERY.md` | ◐ | 只写 `upstream_discovery`，`entries` 为空、不可安装；官方 provider 包无法经中心直接安装；官方任务有专用 custody 路径（D12） |
| D5 | 社区原生 `community-plugins.json` v2 / `community-wasm.json` v1（17 行）可安装 | `upstream_catalog.rs:83-86`；`UPSTREAM-FEED-DISCOVERY.md` | ◐ | 两源分别解析、releases 去重；同样 discovery-only 不可装 |
| D6 | Magpie `community/catalog.json`（642 行）发现/安装 | `upstream_catalog.rs:83-86,477-479`（显式返回 None） | ✗ | 无 Magpie 目录解析/来源前缀/selector/publisher 处理 |
| D7 | GitHub Topic `#agent2api-plugin` 自动收录、`owner/repo` 仓库直装 | 无源码/路由 | ✗ | admin 只能手填源 URL 或上传 inspect；无 GitHub 仓库直装 |
| D8 | 本地文件导入（zip/js）预览后安装 | `api/admin/plugin_catalog.rs:186-220,903-925`；`plugin_package.rs` inspect | ◐ | 仅离线 inspection/receipt（`runtime_compatibility=not_checked`、`authorization=not_granted`），**无安装入口**；中心安装走源校验流程 |
| D9 | 三态签名：官方内嵌 Ed25519；第三方未签需确认；篡改拒绝 | `center.rs:51-62,115-160,2270-2300,2524-2580`；`center/a2a_task_signature.rs:1-100` | ◐ | 支持 detached zip sha256（`DetachedZipSha256`，源 `trusted_keys`）与任务 `task-script-v1` 内嵌签名（`a2a_task_v1`）；未签需 `acknowledge_unsigned`（center.rs:1322-1324）；篡改/坏签名拒绝。**官方 provider 包内嵌 `pack.json` 签名被直接判 `SignatureInvalid`**（`package_signature_requires_catalog_detached_signature`，center.rs:2540-2550），无官方嵌入签名验证路径 |
| D10 | 防串源劫持（官方不得被非官方覆盖；第三方源互不顶替同 ID）；静默自动更新仅官方签名包 | `center.rs:1370-1410`（只按 plugin_id 汇总版本，无 source_id 归属比较）；全仓无自动更新循环 | ✗ | 每版本记录 `source_id`（center.rs:1426），但无跨源覆盖/顶替拒绝，无 auto-update 策略与执行 |
| D11 | 权限变更重新审批/确认 | `center.rs:1380-1395,1460-1478`；测试 | ✅ | `confirm_permission_change` 校验 |
| D12 | 官方定时任务只读验签/暂存管理员审批/撤销/私有安装 | `center/official_task.rs:1-17`；`center/official_task/staging.rs`；`api/admin/plugin_catalog/center.rs:659-948`；路由 `router.rs:870-900` | ◐ | 仅 `scheduled_task` 官方任务、直连官方固定 host、本地 SQLite；私有安装需 `AIGX_EXPERIMENTAL_PRIVATE_TASK_INSTALL=enabled`（`api/.../center.rs:31-35,870`），不是通用官方包安装 |
| D13 | 来源移除（revision fenced、有 install 引用拒绝、保留审计） | `router.rs:860-862` 仅 PUT；**PR #195** 新增 DELETE（未合入 `7dcc04858`） | ◐ | 仅 open PR；合入后需补文档/验收 |
| D14 | 原包离线 custody 导入（固定摘要、无发布者认证/执行） | `source_match/offline_import.rs:1-10`（Linux-only CLI，`/var/lib/aigx-plugin-custody`） | ◐ | 独立离线库；未接入插件中心 install/enable |
| D15 | 解释产物 pin（release tag/asset sha/size）供校验 | `upstream_catalog.rs:34-65`；`center/official_task.rs` | ◐ | discovery artifact pin 不作为可下载安装条目；仅官方任务 custody 用它 |
| D16 | 目录刷新 revision/竞态/保留旧快照 | `center.rs:1033-1090`；`center.official_task.rs:15-17`；测试 | ✅ | — |
| D17 | 目录 schema/enabled/字段校验、未知 schema 拒绝 | `center.rs:1961-2040`；`upstream_catalog.rs:87-175`；测试 | ✅ | 计数/去重/拒绝路径有测试 |
| D18 | 社区原生行 `requires`/`verified`/`origins`/`providers` 保留与展示 | `upstream_catalog.rs:22-65`（只保留 id/name/family/enabled/require_signed/releases/artifact） | ◐ | 丢弃 requires/verified/origins/providers；无法据目录展示能力/验证星标 |
| D19 | 不把任意自定义格式/同名路径当官方 feed；来源身份仅由配置 URL 决定 | `upstream_catalog.rs:68-86`；`center.rs:565-590` | ✅ | 测试 `upstream_catalog.rs:471-479` |
| D20 | 管理台来源/目录/校验/安装/审计展示与状态分类 | `frontend/src/pages/PluginCenter.tsx`、`PluginInstallations.tsx`、`PluginSourceMatch.tsx`、`components/plugins/*`；8 个 vitest、11 个 Playwright（API 桩） | ◐ | 页面存在，但真实后端浏览器点击流未补；PR #195 UI 未合入 |

### E. 生命周期/审批/配置/升级回滚/卸载/审计（12）

| ID | 契约 | AIGX 现状 | 状态 | 缺口/备注 |
|---|---|---|---|---|
| E1 | verify 精确 release（URL/大小/包 SHA-256/模块 SHA-256/布局/身份） | `center.rs:1110-1250,2200-2300`；`artifacts.rs:1-7`；测试 14 项 | ✅ | 真实下载/上游源未验收（e2e 合成） |
| E2 | approve（revision fence、未签确认、证据冲突拒绝、权限变更确认） | `center.rs:1250-1495`；`center/tests.rs` | ✅ | — |
| E3 | enable/disable（runner 装配、版本/摘要绑定、revision fence） | `center.rs:1500-1700`；`runner_install.rs:150-290`；`bootstrap.rs:645` | ✅ | 合成 e2e；真实原包仅 AtomCode 安装生命周期 |
| E4 | upgrade / rollback（版本保留、生成器/摘要重装） | `center.rs:1596-1690`；`runner_install.rs`；`plugin-lifecycle.mjs:1154-1261` | ✅ | 仅合成包 1.0.0→1.0.1 覆盖；5 原包只有 `0.1.0-beta.1` 单版本 → 原包升级/回滚 SKIP（`plugin-lifecycle.mjs:1470`、`original-plugins.json:6`） |
| E5 | uninstall（移除 runner/版本，late login fail-closed） | `center.rs:1761-1810`；`runner_install.rs`；e2e `:1460-1470` | ✅ | 真实 AtomCode 卸载后 login fail-closed 已测 |
| E6 | 审计（有界、actor、source/plugin/version/revision） | `center.rs:35-36,2662+`；`router.rs:903`；测试 | ✅ | 256 条上限 |
| E7 | 启动恢复已启用安装（bootstrap 装配） | `bootstrap.rs:645`；`runner_install.rs:340-395`；8 测试 | ✅ | — |
| E8 | 插件设置读写（settings.v1/schema、用户配置持久化） | `host.rs:339,1604-1625`（只读且无写入方） | ◐ | 无 settings.set/管理 API/持久化/表单 |
| E9 | 权限展示与审批摘要（permissions_digest、未签/扩权确认） | `center.rs:1380-1478`；`runner_install.rs:180-200`；UI | ✅ | — |
| E10 | 预览/审批对并发源/快照变更的 revision 围栏 | `center.rs:1168-1210,1280-1310`；测试 | ✅ | — |
| E11 | 多实例/PostgreSQL 插件中心元数据 | `api/admin/plugin_catalog/center.rs:48-70`；`bootstrap.rs:149-156` | ⛔ | 仅 `!db.is_enabled() && local sqlite && AIGX_PLUGIN_ACCOUNT_REGISTRY=local_metadata_single_instance`；DB 启用返回 503 |
| E12 | 管理员鉴权 + actor 审计 | `api/admin/plugin_catalog/center.rs` authorized；e2e 401/403 | ✅ | — |

### F. 账号登录/续期/撤销/凭据保管（23）

| ID | 契约 | AIGX 现状 | 状态 | 缺口/备注 |
|---|---|---|---|---|
| F1 | 预登记账号 + provider account 创建/查询 | `router.rs:676-741`；`account_registry.rs`；`provider_accounts.rs`；测试 | ✅ | — |
| F2 | `login.start` / `step`（submit/poll/callback/sms_send/sms_verify） | `provider_accounts.rs:62-67,261-390`；`login_runtime.rs:676-810`；测试 | ✅ | 合成 e2e `plugin-lifecycle.mjs:743-778` |
| F3 | `login-methods`（admin.action auth.methods 安全投影） | `provider_accounts.rs:443-490`；`login_runtime.rs:931,1001,1095`；测试 | ✅ | 不泄漏非安全字段 |
| F4 | 凭据导入 manual / desktop（`account.normalize`） | `provider_accounts.rs:491-576`；`login_runtime.rs:892,1669-1680`；测试 | ✅ | desktop 导入走插件 `account.normalize`（固定桌面凭据读取另见 F17） |
| F5 | 续期（token.refresh）与 revision/generation fence | `provider_accounts.rs:389-442`；`login_runtime.rs:816,1668`；测试 | ✅ | 真实上游未验；PR #200 加 stale renewal after revoke 测试（未合入） |
| F6 | 撤销/停用/启用 + 迟到登录/回调围栏 | `provider_accounts.rs:609-700`；`login_runtime.rs`；e2e 并发撤销 | ✅ | PR #200 加迟到 callback/stale renewal 测试（未合入） |
| F7 | 会话取消 / `login.cancel` | `provider_accounts.rs:577-608`；`login_runtime.rs:189-200`；测试 | ✅ | — |
| F8 | 交互登录挑战（字段/选择/显隐/QR 三形态） | `login_runtime.rs:1170-1290`（parse_login_interaction）；`auth.rs` | ◐ | 解析/提交/轮询有；QR 纯文本/内联图/白名单 URL 与多阶段未完整验证 |
| F9 | 网关内置回调 `GET /api/session/login/wasm-callback/{flow}` 与 `callback_url_with_flow`/`callback_origin` | 全仓 grep 无 `wasm-callback` | ✗ | 无该路由/注入；仅管理员手动粘贴回调输入 |
| F10 | `managed_login.custom_loopback_profiles`（post_form/require_state=false/多阶段≤6/allow_poll_completion） | 无 | ✗ | 无 managed login 声明解析/回环端口 |
| F11 | 登录人机验证（阿里云 V2/V3、极验、Alicom4） | 仅 `policy.rs` 接受 | ✗ | 无验证弹窗/租约/轮询 |
| F12 | 短信登录（sms_send/sms_verify） | `provider_accounts.rs:343-345`；`wasm.rs:516-524` | ✅ | 代码+单测；真实短信上游未验 |
| F13 | 设备码登录（login.device.v1） | 无 | ✗ | — |
| F14 | 凭据静态加密（服务端信封、响应不回显密文/秘密） | `provider_accounts.rs:929,1210,1751`（`seal_secret`/`unseal_secret`）；e2e 无 `enc1:` | ✅ | 按 ABI secret 进 worker 内存限制另见 C4 |
| F15 | `account.update` CAS / `state.*` / generation fence | `assembly.rs:630,716-780,896-929`；`host.rs:1161,2008`；测试 | ✅ | 裸 `ProviderHost.account.update` 仍 unimplemented（`host.rs:2005-2007`） |
| F16 | `accounts.identity.v1` / `account.identity` | `policy.rs:46`；`auth.rs:48,1225` | ◐ | 仅 allowlist；无生产调用方 |
| F17 | 桌面凭据固定读取器（native helper / `desktop.credentials.read`） | `desktop_credentials.rs:26-33,98-...`；`host.rs:1635-1690` | ◐ | 仅 workbuddy/workbuddy-intl/raccoon/loomy；A2A manifest 还覆盖 kiro/autoclaw/autoclaw-intl/cline-free/catpaw/qoder/qwenwork/quwork 等 helper 白名单 |
| F18 | 旧凭据一次性导入（环境变量固定名） | `policy.rs:91,981-990`；`host.rs:2039,2537-2570` | ✅ | 上游 v3.7.4 退役；AIGX 本地兼容（⛔ 上游口径） |
| F19 | CodeArts 登录 + 对话心跳会话 | `codearts_host.rs`；`host.rs:478-482,2040-2090`；测试 | ✅ | 真实账号/真实上游未验 |
| F20 | CodeArts DPoP 刷新 | `host.rs:2091-2134,2129` | ⛔ | 上游退役；AIGX 一次性入口返回 `codearts_refresh_unavailable` fail-closed |
| F21 | Raccoon 外部登录 `mode=external` 回环 `callbackOrigin` | 源码无 `callbackOrigin` | ✗ | 调用方只能内嵌/默认登录模式 |
| F22 | Kiro 外部续期（credential.kiro-external-refresh.v1） | 仅 `policy.rs:98` | ✗ | 无实现 |
| F23 | 账号元数据多实例/PostgreSQL | `provider_accounts.rs:97-103`；`bootstrap.rs:149-156` | ⛔ | DB 启用 503（与 E11 同门禁） |

### G. 模型目录/别名/路由/主备/权重/热更新（20）

| ID | 契约 | AIGX 现状 | 状态 | 缺口/备注 |
|---|---|---|---|---|
| G1 | 预登记模型目录 stage/change/validate/inspect/refresh/sync | `router.rs:667-694`；`account_registry.rs:85-310`；`catalog_runtime.rs`；测试 | ✅ | 真实上游同步未验 |
| G2 | runner 驱动 `models.refresh` + `models.list` 回退 + WorkBuddy scoped union | `catalog_runtime.rs:1-60,118-260`；13 测试 | ✅ | 真实上游未验 |
| G3 | 目录限额（1024 模型、512 B id、256 KiB、1024 别名、64 B err、4096 revision） | `account_registry.rs:21-36,540-553`；`catalog_store.rs:11-16` | ✅ | 限额对齐；**`valid_models` 用 `id.as_str()` 大小写敏感去重（`account_registry.rs:548-552`），未按 `to_ascii_lowercase()` 查重**（别名去重是 case-insensitive，`:529`），同名不同大小写模型可同时入库（models-routing 审计发现） |
| G4 | 草稿隔离、失败保留 stale、revision fence | `account_registry.rs:1420-1680`；e2e | ✅ | — |
| G5 | 审核显式 model_ids/aliases/account 绑定 | `account_registry.rs:1682-1830`；测试 | ✅ | — |
| G6 | 别名绑定校验与 public model 映射 | `account_registry.rs:268-270,516-540,796-800` | ✅ | — |
| G7 | 发布绑定精确 account/model/plugin/version/route_version/channel/role | `account_registry.rs:765-910,1051-1080`；`bridge/plugin.rs:25-60` | ✅ | — |
| G8 | 路由通道主/备、priority、weight、available | `account_registry.rs:145-175,567-610,1051-1080`；`resolve.rs:1450-1510` | ◐ | 数据模型/排序有 priority+weight；**插件候选在原生候选选完之后才追加（`resolve.rs:1730`），不经过 `select_target_candidates` 的通用 routing policy（weighted/round_robin/ranked/sticky 粘滞/priority 分组轮换，`resolve.rs:1588-1655`）**；插件侧权重仅用于绑定排序（`account_registry.rs:1051-1080`），见 G21 |
| G9 | route-network / route-preview / 通道 history / preview rollback / rollback | `router.rs:792-818`；`account_registry.rs:311-447`；`route_history.rs:1-166` | ✅ | 历史上限 8；回滚不复活已停用账号（`route_history.rs:104`） |
| G10 | 路由配置热更新（无需重启，写后失效缓存） | `account_registry.rs:1286-1345`（7 写路径失效）；`resolve.rs` 每请求读 | ✅ | 仅单进程可见 |
| G11 | 客户模型暴露 `/v1/models`、`/api/models/available` 与发布资格统一 | `resolve.rs:1401-1516`；e2e | ✅ | 合成 e2e；真实模型上游未验 |
| G12 | 传输选择：`AIGX_PLUGIN_ROUTE_UPSTREAM` → Http；已安装 runner → Runtime；否则 Unavailable | `bootstrap.rs:688-724`；`bridge/plugin.rs:277-375`；`transport.rs:63-90,296`；6 测试 | ✅ | e2e 走 HttpPluginTransport；真实原包 RuntimePluginTransport 端到端未验 |
| G13 | 路由计划权威/快照发布边界/多写者协议 | `docs/PLUGIN-ROUTE-PLAN-AUTHORITY.md:3`（test-only）；`docs/PLUGIN-ROUTE-SNAPSHOT-IO-PROBE.md:18,44-46`（not implemented）；`provider_accounts.rs:25-26` | ◐ | 仅原型测试；未接生产 |
| G14 | 生产统一预派发 guard / 单次计费 fence | `plugin_runtime/route_dispatch_guard.rs:41-80` 无生产调用方；仅 `mod.rs:46`；PR #199 删除 | ✗ | 实际检查分散在 `resolve.rs`/`transport.rs`；guard 模块死代码（PR #199 若合入则删除，不补统一围栏） |
| G15 | 插件关闭/无发布绑定零查库、零运行器调用 | `bootstrap.rs:149-156`；`resolve.rs:1387-1400,1730,2444-2450`；验收 §3 #15 | ✅ | 默认关闭快路径；显式开启仍有单进程 Book 缓存 |
| G16 | 隔离 HTTP 插件上游验证通道 | `bootstrap.rs:688-724`；`bridge/plugin.rs`；`tests/e2e/plugin-route-upstream.mjs` | ✅ | 验收用途，不替代真实原包 runner |
| G17 | 目录快照/账号作用域状态进程内 | `catalog_store.rs:1-4`；`host.rs:335`；`account_registry.rs:1286-1345` | ◐ | 重启丢快照/状态，靠下次刷新重建；多进程不共享 |
| G18 | 多实例/PostgreSQL 路由元数据 | `resolve.rs:1387-1400`（非本地模式禁用插件候选） | ⛔ | DB 启用不参与插件选路（fail-closed 返回原生/无候选） |
| G19 | 审核撤销/下架/停用/过期即时阻断 | `resolve.rs:1510-1560,2446`；`account_registry.rs:2137-2220`；e2e | ✅ | PR #200 补撤销后 stale 场景测试（未合入） |
| G20 | 插件路由计费（成功一次、失败无预扣/钱包兜底） | e2e `plugin-lifecycle.mjs` 断言成功 used_quota 增量=单条 cost；全失败不变；无独立生产 guard | ◐ | 合成 e2e 覆盖，生产统一 fence 缺失（G14） |
| G21 | 插件候选接入通用路由策略（weighted/round_robin/ranked、sticky 粘滞、priority 分组轮换、成员规则/Key 白名单） | `resolve.rs:1450-1516`（`build_plugin_candidates` 仅按绑定列表构造）、`resolve.rs:1626-1655`（`select_target_candidates` 仅原生/显式绑定）、`resolve.rs:1730`（插件候选在原生候选与策略之后追加） | ✗ | models-routing 审计确认：插件候选不经过 `resolve_profile`/`select_target_candidates`，`priority`/`weight` 只在绑定排序（`account_registry.rs:1051-1080`）生效，无通用组内加权随机/轮询/粘滞/多因子排序 |

### H. 签到/任务/活动/奖励/日历（17）

| ID | 契约 | AIGX 现状 | 状态 | 缺口/备注 |
|---|---|---|---|---|
| H1 | 能力分类：checkin vs claims(`claim.*`) vs tasks(`tasks.v1`) vs 只读状态查询 | `checkin.rs:667-760`；17 测试 | ✅ | 不把 claims/tasks/status 当签到 |
| H2 | `checkin.claim` 手动执行 | `checkin_runtime.rs:154-200`；`checkin.rs:1402`；e2e `:914-1125` | ✅ | 合成；真实上游未验 |
| H3 | `claim.status` 只读查证（verify 不等于签到成功） | `checkin_runtime.rs:253-290`；测试 | ✅ | — |
| H4 | 批量预览/执行（限并发、按账号与当地日期） | `router.rs:751-756`；`api/.../checkin.rs:71-96`；测试 | ✅ | — |
| H5 | 计划（cron/时区/默认关闭/显式开启） | `checkin.rs:766`（auto_enabled=false）；`router.rs:763-765`；测试 | ✅ | 需管理员显式开启 |
| H6 | 本地日历窗口（opt-in，非滚动推断） | `checkin_window.rs:1-225`；`router.rs:760-762` | ✅ | 无滚动窗口自动推断 |
| H7 | 日去重/账本 schema/重启/双实例 | `checkin.rs` 测试（含 two_independent_instances…） | ✅ | 单实例分支 SQLite；PG 槽见 H8 |
| H8 | PostgreSQL 共享时段槽 `CheckinSlots` | `bootstrap.rs:163-178`；`checkin.rs:565-588,1273-1281,1364-1386,1916`；`checkin_slot.rs:57+` | ✅ | `slots.status` 在 `postgres` feature 下经 `slot_evidence_for` **有生产调用**（纠正旧「无生产调用方」说法）；但账号/签到元数据 API 仍本地 SQLite |
| H9 | 历史记录/索引/保留/账号历史 | `router.rs:776-790`；`checkin_history.rs`；测试 | ✅ | — |
| H10 | 活动/奖励能力查询（只读参考，不执行奖励） | `router.rs:766-768`；`api/.../checkin.rs:204-220,725-760` | ◐ | 明确只读 `read_only_provider_activity_reference`；`manual_reward_claim_supported=false`、`scheduled_reward_claim_supported=false` |
| H11 | 奖励/领取执行（`claim`、`claim.doubao-tasks.v1` 等） | `auth.rs:50,77` 仅方法 allowlist；无生产调用；`policy.rs:87` | ✗ | 不执行任何奖励领取 |
| H12 | `tasks.v1` 插件私有周期任务注册/调度/执行 | `wasm.rs:503-509` 仅门；`checkin.rs:676-677` 仅分类；全仓无 `tasks.run` 调用 | ✗ | 仅分类，不执行/不排程 |
| H13 | QuickJS 定时任务调度器（Cron/时区/onSchedule/onAction/表单） | `task.rs` 沙箱；`task_calendar.rs` 仅预览；无任务插件注册/调度 API | ✗ | A3/A4 的运行侧缺口 |
| H14 | 取消/超时/不确定态（不重放、不伪造成功） | `checkin.rs` 测试；`checkin_runtime.rs:397-560` | ✅ | — |
| H15 | `checkin_policy.rs` 默认排除/通用校验 | `plugin_runtime/checkin_policy.rs:36,47` 无生产调用方；仅 `mod.rs:32`；PR #197 删除 | ✗ | 生产签到未调用该排除/校验；PR #197 合入后清理 |
| H16 | 签到后台 worker 循环 | `checkin.rs:2661-2678`（15s）；`bootstrap.rs:1317` | ✅ | 真实上游未验 |
| H17 | 与客户钱包签到隔离 | `checkin.rs:3-4`；独立键/接口/schema | ✅ | — |

### I. 隔离/取消/超时/崩溃/计费（10）

| ID | 契约 | AIGX 现状 | 状态 | 缺口/备注 |
|---|---|---|---|---|
| I1 | 每次调用独立进程 worker、清环境、仅 stdio | `supervisor.rs:1-10,48-56`；测试 | ✅ | — |
| I2 | IPC 握手/nonce/心跳/父进程代理 host calls | `supervisor.rs`；`ipc.rs`；测试 | ✅ | 心跳 1s/窗口 10s/握手 5s |
| I3 | 内存/栈/fuel 限制（provider/collector/task） | `limits.rs:11-23,42-115,229-250` | ✅ | 资源池差异见 B14 |
| I4 | 超时/取消→kill+reap | `supervisor.rs`（REAP_TIMEOUT 500ms）；测试 | ✅ | — |
| I5 | 流式 drop/取消取消 runtime handle | `transport.rs:216-230,400-430`；测试 | ✅ | — |
| I6 | 崩溃/协议错误→固定错误码，不伪造成功 | `wasm.rs:835-860`；`supervisor.rs`；测试 | ✅ | — |
| I7 | 出网公网 DNS 校验/禁自动重定向/公网图片魔数 | `host.rs:39-40,1966-1984`；`resource.fetch_public`；测试 | ✅ | — |
| I8 | 未授权/未安装/禁用/卸载 fail-closed | `registry.rs`；`resolve.rs`；`login_runtime.rs`；e2e | ✅ | — |
| I9 | 单次计费/失败无预扣/无钱包兜底 | e2e 合成断言；`route_dispatch_guard.rs` 未接线 | ◐ | 无生产统一 billing fence（G14/G20） |
| I10 | 插件状态持久化（catalog/account state/book cache） | `catalog_store.rs:1-4`；`host.rs:335`；`account_registry.rs:1286-1345` | ◐ | 进程内；重启/多进程丢失 |

### J. 管理台/前端展示（7）

| ID | 契约 | AIGX 现状 | 状态 | 缺口/备注 |
|---|---|---|---|---|
| J1 | 插件中心来源/校验/安装/生命周期页面 | `frontend/src/pages/PluginCenter.tsx`、`PluginInstallations.tsx`；vitest + Playwright API 桩 | ◐ | 真实后端浏览器点击流未补；PR #195 删除源 UI 未合入 |
| J2 | 插件总览 7 只读端点状态分类（404/503/失败不伪装） | `PluginOverview.tsx`；`PluginOverview.test.tsx` | ✅ | 前端单测+桩 E2E；真实后端浏览器点击流未验 |
| J3 | 兼容矩阵 17 行四态与证据标签 | `PluginCompatibilityMatrix.tsx:64-66`；`plugin-compatibility.json`；单测 | ✅ | 矩阵固定 0 通过；基线仍 3.7.2，未反映 v3.7.4/官方 51/社区 17/642 行 |
| J4 | 插件账号/预登记/模型/路由页面 | `PluginProviderAccounts.tsx`、`PluginAccountPreEnrollments.tsx`、`PluginSourceMatch.tsx`、`components/plugins/*` | ✅ | 桩 E2E；真实浏览器点击流缺 |
| J5 | 上游签到/账号签到页面 | `UpstreamCheckins.tsx`、`PluginAccountCheckin.tsx` | ✅ | 桩 E2E；奖励只读展示 |
| J6 | 脚本/Magpie 预览页 | `PluginMagpieSampleCheck.tsx`、`api/admin/plugin_catalog/script_manifest.rs` | ◐ | 仅 manifest 候选/metadata 预览；无运行/安装 |
| J7 | 动态源发现/来源管理 UI | `PluginSourceMatch.tsx`、`components/plugins/PluginSourceDiscovery*`、`PluginCatalogControls*` | ◐ | 官方/社区 discovery 展示有；Magpie 目录/安装/升级 UI 无 |

---

## 3. 与 AIGX v3.7.2 固定基线的差异（需同步更新账本）

| 项 | AIGX 固定值 | A2A v3.7.4 | 影响 |
|---|---|---|---|
| 提交 | `d11b649…`（`compat.rs:14`） | `ba2afa31…` | 兼容账本仍按 v3.7.2 样本/样本版本（AtomCode `0.1.0-beta.2` 等） |
| `presence_file` storage / `keyring: null` | 源码无实现 | `desktop.launch.v1` 新增；新包需主程序 ≥3.7.4 | 新版本 antigravity 0.1.8 等清单/运行会失败（B8/C53） |
| 退出/退役能力 | AIGX 仍接受 `credential.codearts-refresh.v1`、`credentials.legacy-import.v1`（provider 作用域） | v3.7.4 `RETIRED_CAPABILITIES` 拒绝（manifest.rs:27-30） | AIGX 本地兼容策略需明确边界，不宣上游兼容 |
| 资源池 | 96 MiB（`host.rs:34`） | 128 MiB（provider-plugins.md §6） | 大正文/资源分片可能被 AIGX 提前拒绝（B14） |
| 并发/helper 限额 | concurrency 1–1024；helpers ≤16/len 128 | concurrency 1–4096；helpers ≤8/len 80 | 校验宽严不一致（B5/B6） |
| 目录规模/版本 | 17 行固定样本（5 原包 + 161 喜鹊/4 skill） | 官方 51 + 社区 17 + Magpie 642 行 | 逐版本门禁：官方 6 行 release tag 前进、社区新增 1 行、Magpie +10 行 |
| 官方 provider 签名 | detached zip sha256（或拒绝内嵌） | 官方包内嵌 Ed25519；社区/第三方可未签+确认 | 官方 provider 包无法按原生三态安装（D9） |

---

## 4. 按优先级排序的实现清单（可直接拆给各线）

> 统一红线：**不得硬编码包 ID/版本/签名/默认源**。目录/包身份必须来自管理员配置源 +
> 当次快照 pin + 校验证据；provider-specific 约束只能来自 A2A manifest 契约表（或在策略中
> 由 provider id 派生）而非样本包名；测试夹具 pin 仅用于测试，不得成为运行时白名单。
> 官方任务 custody 固定官方 host 属于显式协议绑定，须保持“仅官方任务 + 直连固定路径”。

### P0（阻塞「全 A2A 插件系统」兼容宣称）

| 优先级 | 缺口 | 负责线 | 实施要点 | 不能硬编码 / 验收 |
|---|---|---|---|---|
| P0-1 | 脚本 provider 宿主整体缺失（A6/D6/J6/C） | magpie-host（#19） | 固定 Bun 进程宿主（版本/摘要 pin）、`loader.mjs` 等价加载 OpenCode v1/v2 与 Pi 适配、host 模块（accounts/catalog/models/fetch/login/http2/websocket/usage 等）、Manifest/package 预览→安装→启用→运行→取消→停用/升级/回滚；Magpie catalog 642 行解析（source/selector/publisher）与 provenance 分离 | 不按包名/别名特判；不写死 registry/publisher 默认源；不得在进程内执行；验收须用固定源码树/包 + 真实隔离 Bun + 目录外样本失败用例 |
| P0-2 | 官方/社区目录不可安装 + 签名三态 + 防串源（D4/D5/D9/D10/D18） | plugin-center（#20） | 官方 51 与社区 v1/v2 进入可安装候选（保留 requires/verified/origins/providers）；官方 provider 内嵌 Ed25519 与 task-script 双协议校验；第三方/社区未签确认；源→包归属/防跨源顶替；自动更新仅官方签名且在显式策略下；来源移除 PR #195 合入 | 禁止写死官方包 ID/版本/签名；信任密钥仅来自源配置/固定官方公钥文件；跨源替换必须 409；未签必须确认；不得把目录声明当验收 |
| P0-3 | 宿主能力大面积仅策略接受无实现（B3/B5–B11/C） | plugin-runtime（#18） | 按 §2C 逐项实现：websocket、managed login/loopback 与网关回调路由、captcha/verification、desktop.launch（含 `presence_file`/`keyring: null`）、account-origin、inbound-images、images 路由、tasks.v1 执行、settings/schema、sanitize_rules、client-fingerprint、desktop helper 通用映射、crypto.*、error/retry 方法调用；补齐 manifest 依赖/限额/声明严格校验；资源池 96→128 MiB | 先补契约校验（未知字段不得静默忽略）；provider 作用域映射对照 manifest.rs 而不新增包名分支；能力未实现时 manifest 应显式拒绝或能力返回 forbidden，不能静默成功 |
| P0-4 | 任务/采集无生产调用方（A3–A5/H11–H13/H15） | checkin-scheduler（#22）+ plugin-runtime | QuickJS 任务插件注册/调度/onAction/表单/状态/超时/取消；`tasks.v1` 私有周期任务；local_collector 扫描/增量/预览/结果入库 API；奖励领取明确不执行或按 A2A 只读边界；删除/接线 `checkin_policy.rs`（PR #197） | 不按插件 ID 硬编码任务逻辑；所有任务按已审批版本/摘要/权限运行；验收用固定原包+合成日志目录；无生产调用方的模块不得保留为“已实现” |
| P0-5 | 路由生产围栏/发布边界 + 多实例 503（G13/G14/G17/G18/E11/F23） | models-routing（#21）+ plugin-runtime | `route_dispatch_guard` 要么接入生产（统一预派发+单次计费围栏）要么经 PR #199 删除并在文档明确分散检查；发布不可变 authority 快照（离线 hydration + 写者围栏）；PG/多实例插件元数据存储与 503 解除；进程内状态持久化 | 不得用轮询陈旧 revision 兜底多写者；多实例未实现前继续 fail-closed 503；不得把 test-only plan 当授权 |

### P1（补齐族内完整能力）

| 优先级 | 缺口 | 负责线 | 实施要点 |
|---|---|---|---|
| P1-1 | 账号登录/凭据族缺口（C21/C22/C39–C41/C49/F8–F11/F13/F16/F17/F21/F22） | provider-accounts（#21） | 网关 `wasm-callback/{flow}` + `callback_origin`/`callback_url_with_flow`；managed loopback（post_form/require_state/多阶段/allow_poll_completion）；captcha 三引擎；sms alicom4/device；桌面 helper 通用固定读取器（按 manifest.rs 白名单与 provider 派生）；Kiro external refresh；Raccoon callbackOrigin；CodeArts DPoP 刷新实现或保持 fail-closed；PR #200 测试合入 |
| P1-2 | 本地文件导入/安装 + GitHub 仓库直装（D7/D8） | plugin-center（#20） | 管理员上传 zip/js/任务包走 preview→approve→install（与源同一证据链，不绕过签名/权限确认）；`owner/repo` 直装按固定 release 资产 + 摘要 pin；不新增隐式默认源 |
| P1-3 | 管理台全量展示与真实浏览器流（J1/J3/J6/J7/D20） | admin-ui-matrix（#23） | 按 §2 全量展示官方/社区/Magpie/脚本/四类包、能力/权限/信任状态、来源归属、升级/回滚/删除源；兼容矩阵升级到 3.7.4 口径（不伪造通过）；真实后端浏览器点击流 |
| P1-4 | 真实验收与 CI 门禁（§5） | verifier（#24） | 按家族精确包 + 真实账号/上游闭环；5 原包组合、官方 51/社区 17/Magpie 样本逐一登记；源码实现不写成验收通过 |
| P1-5 | 路由/模型子系统缺口（G8/G21/G3/G17/C31） | models-routing（#21） | 插件候选接入通用 routing policy（weighted/round_robin/ranked/sticky/priority 分组）与 Key/provider/模型规则过滤；`valid_models` 大小写不敏感查重；`protocol.open` 保留 session 与 converter 关联；`catalog_store` 持久化/多实例；`classify/error.policy/retry.*/cooldown_models` 生产接线或明确不调用 |

### P2（一致性/清理/增强）

| 优先级 | 项 | 负责线 | 要点 |
|---|---|---|---|
| P2-1 | `checkin.rolling.v1` 语义、活动/奖励能力（C13/H10） | checkin-scheduler | 与 A2A 对齐滚动签到/奖励边界；不执行未声明能力 |
| P2-2 | 能力清单差异核对（policy 三个额外名称、manifest.rs 退役列表） | plugin-runtime | 与上游 manifest.rs 逐项对齐，未知能力拒绝 |
| P2-3 | 旧基线账本更新（compat.rs / plugin-compatibility.json / fixture） | plugin-center + admin-ui | 以 v3.7.4/新目录快照重新固定，不沿用旧样本结论 |
| P2-4 | 预览/页面的 i18n 与状态文案 | admin-ui-matrix | 沿用统一状态字典 |

---

## 5. 验收门槛（独立于代码实现）

1. **真实账号 + 真实上游**：每个声明支持的家族至少一个精确原包，经隔离环境真实后端完成登录/续期（含取消）→ 签到/任务（若适用）→ 模型同步 → 审核发布 → 客户 `/v1/models` + 网页/API 流式/取消/计费 → 停用/撤销/回滚。合成夹具、loopback 上游、API 桩不计。
2. **目录对象逐版本**：官方 51、社区 17、Magpie 642 行不是验收数；每个通过项登记精确版本、ZIP/wasm/源码树摘要、发布者签名/信任来源、验收 CI run/链接。当前 AIGX 已验收数 = **0**。
3. **5 个 Agent2Providers 原包**：现有唯一 CI 记录是 AtomCode 单包生命周期（`workflow_dispatch` run `50436335389`，`1d525662f`）；5 包组合无 CI 记录；升级/回滚因单版本（`0.1.0-beta.1`）SKIP。
4. **CI 证据（2026-12-20 查询）**：`origin/main 7dcc04858` 的 e2e-browser run `50551131915` success（real backend + mock upstream）、alerts-lint `50551132017` success、Gateway benchmark `50551131986` skipped、CI `50551131827` 查询时 in_progress；不得把 mock upstream 当真实上游。
5. **基线变更**：任何升级到 A2A v3.7.4 或新目录版本的结论必须重新固定摘要并复跑；不得沿用 v3.7.2 结论（`docs/PLUGIN-A2A-V374-CATALOG-BASELINE.md:136-143`）。
6. **源码 ≠ 验收**：本文件 §2 的 ✅/◐ 只代表代码/测试状态；对外只读兼容视图必须同时展示「真实账号未验收 / 基线版本 / 证据来源」。

---

## 6. 复核命令（只读）

```sh
# 上游文档/清单固定点（本地临时只读副本）
sha256sum D:/tmp/a2a-374/plugin_host/manifest.rs D:/tmp/a2a-374/plugin_host/loader.mjs
grep -n 'PROVIDER_CAPABILITIES' -A 70 src/plugin_runtime/policy.rs

# AIGX 死模块 / 无生产调用方检查
grep -rn 'verify_before_dispatch\|settle_billing' src --include='*.rs'
grep -rn 'checkin_policy' src --include='*.rs'
grep -rn 'tasks\.run\|collector\.scan\|images\.generate' src --include='*.rs'

# 基线/账本固定点
grep -n 'A2A_COMMIT\|A2A_COMPAT_BASELINE' src/plugin_runtime/compat.rs src/plugin_runtime/mod.rs
grep -n 'v3\.7\.2\|d11b649' frontend/src/lib/plugin-compatibility.json tests/fixtures/plugin-compat-inventory.json

# 本文件覆盖统计
grep -c '^| [A-J][0-9]' docs/PLUGIN-A2A-V374-FULL-GAP-MATRIX.md
```
