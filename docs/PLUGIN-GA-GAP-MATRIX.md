# AIGX 插件正式发版（GA）基线缺口矩阵

- 审计日期：2026-12-18
- 兼容清单更新：2026-12-19（5 个 Agent2Providers 原包 + Magpie 社区 161 个包/4 个 skill 固定清单；见 §1.5）
- 合并后复核：2026-12-19 本地 main `5702d6993af07fa265d979a638559a30eb406ef0`（#25/#26/#27/#31/#32 已合入；§2/§3 保留 `074403d5c` 审计快照，最新现状见 §5）
- 代码基线（历史快照）：`origin/main` `074403d5ccb355142873a33d8dac939ecfff1554`（分支 `feat/plugin-ga-baseline`，worktree `D:/tmp/aigx-team-plugin/baseline`）
- 兼容基线：Agent2API v3.7.2 `d11b649bac0042cc5afbe8e0b36de5fedfd6f8db`；Magpie 契约 `2cf5f35ef09add4d86eb5d5bdf613897b12688be`
- 口径：只记录本仓库/固定上游源码与 CI 中可核对的事实。**现状是离线预览、元数据预登记与只读证据，不是可用的插件系统**；预览、预登记、查询、预演均不等于安装、真实登录、签到或转发。

## 0. 结论与首版范围边界

### 0.1 一句话现状

`252b057e1`（2026-12-12，`refactor(slim)`）删除了旧 `src/plugin_host`、`src/account_session`、`src/checkin` 与 `frontend/src/components/plugins/*`（`PluginManagerPage` 等）。当前 main 只剩：

- `src/plugin_package/`：目录/文件/ZIP 静态预览、来源匹配与固定记录、离线保管 CLI、账号预登记与手动模型草稿、签到日历预览与 PostgreSQL 时段契约；
- `src/plugin_trial/`：Linux 实验特性下的内置自检 worker（不是第三方运行器）；
- `frontend`：系统设置「维护」里的「插件文件检查」、供应渠道里的「插件账号预登记」Tab，以及一份只被 vitest 使用的兼容矩阵 JSON。

**没有**插件安装/启用/禁用/升级/回滚/卸载、没有第三方 WASM/QuickJS/Magpie 运行器、没有账号登录/续期/凭据保管、没有真实签到派发、没有发布与插件路由。CI 在 `origin/main` 上当前也不是全绿（见 §2.3）。

### 0.2 首版范围边界（所有交付线共同遵守）

1. **客户自带账号不进首版**：首版只做**管理员管理的上游供应账号**及其签到；不开放普通客户绑定/导入自己的上游账号。
2. **面向客户的自动签到不进首版**：客户每日签到（`/api/checkin`，钱包奖励）与上游插件签到完全分离，不得互相复用。
3. **自动签到后续仅在允许的上游账号「高级设置」中提供，且默认关闭**；首版默认只做手动/显式计划的管理员操作。
4. **不得把原包预览 / 预登记 / 签到结果查询 / 逐模型路由预演 / 离线回执 当作正式安装、真实登录、签到或转发**；UI 与文档必须明确区分「目录/文件已识别」「已预登记」「已审核」「已发布且可路由」。
5. 不在首版宣称全兼容：按 [PLUGIN-COMPATIBILITY-DESIGN.md](./PLUGIN-COMPATIBILITY-DESIGN.md) 首版对照 A2A v3.7.2 的 Agent WASM / Web WASM / QuickJS 定时任务 / 本机采集器 / A2A 支持的喜鹊 provider 脚本五类；A2A 未接入的喜鹊 middleware/page/tool 不算首版；上游已拒绝的 CodeArts `0.1.0-beta.1`（退役 `credential.codearts-refresh.v1`）只记不兼容。
6. 不写 provider 伪装/风控绕过；不打包分发 AGPL 上游代码；不把未改动原包替换成合成包来宣称覆盖。

## 1. A2A v3.7.2 实际支持的插件形态与可获取原包/喜鹊清单

> 本仓库不 vendor Agent2API 源码与原包字节，只保存固定 URL/摘要/CI 证据。本机 `D:/GitHub/Agent2API` 是 `v3.5.1`（`33f5e797`），**不含** v3.7.2 `d11b649`；以下 v3.7.2 事实通过 GitHub raw 在固定提交读取文档与 `loader.mjs` 核对。

### 1.1 A2A v3.7.2 文档支持的插件形态

来源：[plugin-development.md](https://github.com/aimod-cc/Agent2API/blob/d11b649bac0042cc5afbe8e0b36de5fedfd6f8db/docs/plugin-development.md)、[provider-plugins.md](https://github.com/aimod-cc/Agent2API/blob/d11b649bac0042cc5afbe8e0b36de5fedfd6f8db/docs/provider-plugins.md)、[task-plugins.md](https://github.com/aimod-cc/Agent2API/blob/d11b649bac0042cc5afbe8e0b36de5fedfd6f8db/docs/task-plugins.md)、[collector-plugins.md](https://github.com/aimod-cc/Agent2API/blob/d11b649bac0042cc5afbe8e0b36de5fedfd6f8db/docs/collector-plugins.md)。

| 形态 | 运行时/沙箱 | 包形态与上限 | 权限/网络 | AIGX 现状 |
|---|---|---|---|---|
| 提供商插件（`agent` / `web`） | Rust → `wasm32-unknown-unknown`，无 WASI | `{id}-{version}-wasm32-unknown-unknown.zip` ≤ 24 MiB；`pack.json` + `wasm.json` + wasm 入口；禁 `ui/` | `origins` HTTPS 白名单（含受控单级子域）；能力声明最小化；官方签名/第三方未签名三态 | 仅 ZIP 布局/摘要静态预览 + 两个原包离线证据；**无安装与运行** |
| 定时任务插件（`scheduled_task`） | 单文件 JS，QuickJS-NG 隔离 | 单文件 `.js` ≤ 256 KB 或 `{id}-{version}-task-script.zip` ≤ 2 MB | `domains` 公网白名单；`@agent2api-task-plugin` 头部；`captcha`/`notify` 权限 | 仅头部/清单只读预览与合成 inert 自检；**无任务调度与执行** |
| 本机用量采集器（`local_collector`） | Rust → `wasm32-unknown-unknown`，零联网 | `{id}-{version}-wasm32-unknown-unknown.zip` ≤ 16 MiB | 只有 4 项只读能力：`collector.fs.v1`、`collector.sqlite.v1`、`clock.v1`、`runtime.platform.v1`；`allowed_roots` | 仅静态预览（合成样本）与原包 `<manifest>` 证据；**无采集运行** |
| 喜鹊/OpenCode/Pi 风格的 script provider（源码事实） | A2A 的 Bun 脚本宿主 | npm tarball / GitHub 包 | `hooks.auth.provider`、`config`、`chat.headers`、`magpie` 环境 | AIGX **无脚本宿主**；仅 CI 断网跑过固定 LiteLLM `0.1.5` 的配置元数据与单次内存 hook |

分发入口（三类通用）：GitHub 仓库打 `agent2api-plugin` Topic 自动收录（主清单 `community-plugins.json`，`schemaVersion: 2`）、自建 HTTPS 自定义源（`schemaVersion: 1|2`）、GitHub 仓库直装、本地文件导入。A2A v3.7.2 服务器发布包仅用于 AIGX→A2A 串联回环探针，固定于 `e2e-browser.yml`：`https://github.com/aimod-cc/Agent2API/releases/download/v3.7.2/agent2api-server-linux-amd64.tar.gz`（sha256 `f3d9d79c55016f7f231249912d79fbf2ce86e752da067afbd967be21d40fed7f`）。

### 1.2 仓库内已固定的原包/喜鹊样本（来自 `frontend/src/lib/plugin-compatibility.json`）

| 样本 | 族 | 版本 | 产物状态 | 原包来源/摘要 | 当前证据级别 |
|---|---|---|---|---|---|
| AtomCode（`agent2api-wasm-atomcode`） | `agent_wasm` | `0.1.0-beta.2` | 发布 ZIP 字节已核验 | Agent2Providers release v3.5.0-beta.2；ZIP `3a507e30…`，wasm `69079d0b…` | 离线原包 + 合成凭据 identity/取消；configure/run partial；install/升级/卸载/回滚 untested |
| CodeArts（`agent2api-wasm-codearts`） | `agent_wasm` | `0.1.0-beta.1` | 发布 ZIP 字节已核验 | 同 release；ZIP `ba0df16b…`，wasm `fbc3af1c…` | **上游 v3.7.2 拒绝**（退役 `credential.codearts-refresh.v1`）；仅只读 `init`/无账号目录证据 |
| DeepSeek Web（`agent2api-wasm-deepseek-web`） | `web_wasm` | `0.1.0-beta.1` | 发布 ZIP 字节已核验 | Agent2WebProviders release v3.5.0-beta.2；ZIP `ebe80068…`，wasm `52790e34…` | 仅真后端只读静态预览（17 项能力声明，`runtime_supported=false`）；运行 untested |
| AI Status Watch（`agent2api-task-ai-status-watch`） | `quickjs_script` | `1.0.0` | 源码字节已核验 | Agent2TaskPlugins `3881fba` 的 `script.js`，31048 B，sha256 `a40a225d…` | 仅只读原始源码预览；不执行/不调度 |
| AI Status Watch ZIP | `quickjs_zip` | `1.0.0` | 仅 manifest | `pack.json` 清单，无固定 ZIP 摘要 | 未预览、untested |
| Claude Code 采集器（`agent2api-collector-claude-code`） | `local_collector` | `0.1.0` | 仅 manifest | Agent2LocalCollectors `3f4b107` 清单 | 仅**合成样本**真后端静态预览；原包未验证、运行 untested |
| Magpie LiteLLM（`magpie-provider-litellm`） | `magpie_provider` | `0.1.5` | 原 npm tarball 已核验 | npm tarball sha256 `2cf8727c…`；依赖 zod `4.6.7` `84efd155…` | 断网原包配置元数据 + 单次内存 chat hook + 模拟 SSE/账本；install/运行 untested |
| Magpie Session Title（`@magpie-community/middleware-session-title`） | `magpie_non_provider` | `0.2.1` | 仅 manifest | 清单声明 middleware/page/options | **A2A 不支持**（无 provider），记为 unsupported |

> 2026-12-19 更新：`frontend/src/lib/plugin-compatibility.json` 已扩充为 17 行（新增 4 个 Agent2Providers 原包与 5 个 Magpie 社区类别代表行；Session Title 源码树摘要已固定），固定上游清单在 `tests/fixtures/plugin-compat-inventory.json`，详见 §1.5 与 `docs/PLUGIN-GA-COMPATIBILITY-MATRIX.md`。

### 1.5 上游兼容清单与固定证据补齐（2026-12-19）

- 来源与固定：Agent2Providers `v3.5.0-beta.2`（tag commit `694d5d95e2ad721dc0980bf114997d507e5997fa`，5 个 ZIP 均与 release API digest 及 `sha256sum` 核对一致）；Magpie 社区 `magpie-community/plugins` commit `e66e09178e9407326fd5fc881a0d1284f09badd0`（tarball 19,230,962 B，SHA-256 `243a95d1dac7f91c1b062a770bd66b77820800a7cdb478a1c79b7047d6f3f6bb`）；Agent2API v3.7.2 `d11b649` 的 `manifest.rs`（SHA-256 `b9acbebd967934d3edba7c1e88472b581567a41a5a8e5d86398a7d512c103700`）。所有常量/摘要/能力声明/源码树摘要记录在 `tests/fixtures/plugin-compat-inventory.json`（不存原包字节，不生成运行时代码）。
- **Agent2Providers 5 个原包清单审计**（`wasm.json` 能力声明 + A2A v3.7.2 `manifest.rs` 规则）：

| 包 | 版本 | ZIP / wasm 摘要前缀 | 能力数 | 退役能力 | helpers | 上游审计 |
|---|---|---|---:|---|---|---|
| `agent2api-wasm-workbuddy` | `0.1.0-beta.1` | `d216c1fe…` / `bb496ab5…` | 21（含 `tasks.v1`） | `credentials.legacy-import.v1` | `desktop.credentials.workbuddy.v1` | **rejected** |
| `agent2api-wasm-workbuddy-intl` | `0.1.0-beta.1` | `f1952752…` / `a012b215…` | 20 | `credentials.legacy-import.v1` | `desktop.credentials.workbuddy-intl.v1` | **rejected** |
| `agent2api-wasm-raccoon` | `0.1.0-beta.1` | `ceb90c72…` / `dac40c3d…` | 23 | `credentials.legacy-import.v1` | `desktop.credentials.raccoon.v1`, `desktop.refresh.raccoon.v1` | **rejected** |
| `agent2api-wasm-loomy` | `0.1.0-beta.1` | `0727877e…` / `800da96e…` | 20 | 无 | `desktop.credentials.loomy.v1` | **format_supported** |
| `agent2api-wasm-codearts` | `0.1.0-beta.1` | `ba0df16b…` / `fbc3af1c…` | 18 | `credential.codearts-refresh.v1` | 无 | **rejected** |

- 结论：只有 Loomy 通过 A2A v3.7.2 清单校验；WorkBuddy 国内/国际、Raccoon、CodeArts 因退役能力被上游拒绝（AIGX 矩阵记为 `blocked/upstream_rejected`）。AIGX #25 已在 `src/plugin_runtime/policy.rs` 中按 provider 作用域显式接受这两个退役能力（`credential.codearts-refresh.v1` 仅 codearts；`credentials.legacy-import.v1` 仅 raccoon/autoclaw/autoclaw-intl/catpaw/workbuddy/workbuddy-intl），这是本地兼容策略，不改变上游 rejected 结论，不能宣称上游兼容。5 个发布 ZIP 的 `pack.json` 均内嵌 ed25519 `signature`（`keyId=official-2026`），但源码 `pack.json` 不含签名，且官方公钥不在 AIGX 信任列表内；预览不得把内嵌签名显示为 verified，E2E 自定义源需使用可验证的 detached catalog 签名（#26 已采用临时 ed25519 密钥方案，不声称上游发布者身份）。
- 登录/续期宿主约束（供 #27/#32）：Loomy 使用 `login.sms.v1`+`login.interaction.v1`（SMS `admin.action` 的 `login.sms.send/verify` 要求 `payload.methodIndex` 匹配当前任务）；Raccoon 的 `login.start` 在 `mode=external` 时由宿主注入 `callbackOrigin`，并有 `desktop.credentials`/`desktop.refresh` helpers；WorkBuddy 国内/国际使用 `login.interaction.v1` + 各自 helper；CodeArts 使用宿主管理 `login.codearts.*`（browser、`methodIndex=1`、本地 `/oauth/callback`、无 state 路径绑定）与 `http.codearts-session.v1`/`sessions.v1`，WASM 内调用宿主 `credential.codearts.refresh`。未做真实账号验收。
- **Magpie 社区固定清单**（`e66e0917…`）：161 个包 = provider 67、middleware 23、hooks 6、tools 10、agents 33、pages 22；另有 4 个仅 `SKILL.md` 的 skills（`magpie-api/quota/sessions/setup`，无 `package.json`/版本）。19 个包有多个核心角色（另有 `fingerprint` 为 page+actions，合计 20 个含 actions/panels；fixture 同时记录 `primaryCategory` 与 `roles`）；分类依据包名 + `magpie`/keywords + `registry.json`（registry 覆盖 159 包，缺 `antigravity`/`opencode-antigravity-auth` 与 `block-patterns`/`middleware-block-patterns`；其 `kind` 粒度较粗，6 个 `magpie.hooks` 包被标成 middleware，主类别仍以 package.json 为准，差异写入 fixture `magpieCommunity.classification`）。README 表格不完整（25 个目录未列出，含 10 个 provider 目录）。每个包记录 `packageJsonSha256`、`fileCount`、`bytes`、`treeSha256`（排序后的 `<file_sha256>  <bytes>  <relative_path>\n` 行拼接摘要）及固定提交 URL。
- 矩阵新增行：`workbuddy`/`workbuddy-intl`/`raccoon` 为 `blocked/upstream_rejected`，`loomy` 为 `unverified`；`magpie-community-provider`（代表 `@magpie-community/opencode-atomcode-auth` `0.3.5`）为 `unverified`；`magpie-session-title`（middleware 代表）与 `magpie-community-hooks/tools/agents/pages` 为 `not_applicable`（A2A script host 要求 provider 的原包依据）。四态汇总为 17 行：通过 0、不适用 5、未验证 6、阻塞 6。
- 证据/产物类型扩展：`evidence.kind=release`（`scope=original`，固定 release 资产 URL 与 SHA-256）用于 5 个 Agent2Providers ZIP；`artifact.kind=source_tree` + `status=source_bytes_verified` 用于固定提交的喜鹊源码树（`sha256=treeSha256`，`bytes` 为目录总字节）。`pluginCompatibilityMatrix.ts` 四态判定无需改动；管理台展示文案由 #29 更新。

### 1.6 模型目录/同步限额与错误码口径（#31，`a211cf54f`）

#31 已提升账号模型目录限额并新增同步错误码；该变更已随 `f1f508e59`（merge `feat/plugin-compat-routing`）合入本地 main `5702d6993`（合并前 `02008f048` 仍是旧口径）。后续文档、接口与测试不得沿用旧的 ≤32 模型 / 128 B model id / 2048 B 总字节 / 32 别名 / 256 revision 口径：

| 项目 | 新口径 | 旧口径（已废弃） |
|---|---:|---:|
| 每账号模型数 `MAX_MODELS` | 1024 | 32 |
| 单个 model id 最大字节 | 512 B | 128 B |
| 目录总字节 | 256 KiB（262,144 B） | 2048 B |
| 每账号别名数 `MAX_ALIASES` | 1024（= `MAX_MODELS`） | 32 |
| 别名总字节 `MAX_ALIAS_BYTES` | 256 KiB（262,144 B） | 2048 B（共用 `MAX_MODEL_BYTES`） |
| catalog revision 上限 | 4096 | 256 |
| `catalog/sync` 新增固定错误码 | `not_refreshed`（refreshed=false 且非 pending/incomplete）、`incomplete`（refreshed=false 且 `readingPending` 或 `incomplete` 为 true） | 无 |

> 注：同步路径的完整固定错误码集合为 `account_unavailable`、`runner_unavailable`、`forbidden`、`protocol`、`timeout`、`worker_failed`、`invalid_models`、`not_refreshed`、`incomplete`（不泄漏内部错误）。管理台总览「首屏最多读取 32 个活跃账号」是页面读取分页上限，与账号模型目录限额无关。以上常量与错误码语义亦记录在 `tests/fixtures/plugin-compat-inventory.json` 的 `implementationBaselines.modelCatalog`。

### 1.3 历史喜鹊目录（仅历史证据，当前 main 不可用）

`docs/MAGPIE-PLUGIN-PARITY.md` / `MAGPIE-VERIFY-REPORT-2026-11-22.md` 记录的是 v1.0.84 时代生产 `GET /api/plugins/scripts/catalog` 快照（264→233 条：magpie 官方 44、npm 7、GitHub 182），以及 `MAX_SCRIPT_PACKAGES=64`、单 Bun 宿主等实现。该宿主/端点/UI 已在 `252b057e1` 删除；`tools/verify_magpie_plugins.py` 仍留在仓库但指向已删除的 `/api/plugins/scripts/*`，不能作为当前能力或可用工具。旧快照只能作为“来源分布与风险分类”的历史参考，不得当作 v3.7.2 当前清单。

### 1.4 本地/环境可获得性（阻塞事实）

- 仓库内没有 Agent2API v3.7.2 源码、没有原包 ZIP/tarball。仅能按固定 URL 在 CI 中下载并校验摘要（`stage-pinned.sh`、各 workflow）。
- 本机 `D:/GitHub/Agent2API` 为 v3.5.1，不能当作 v3.7.2 源码；本次复核在临时目录 `D:/tmp/aigx-plugin-compat/upstream` 下载并核对了 5 个 ZIP 与 Magpie tarball（不入库，重新下载摘要一致）。
- 因此**任何本机离线原包验收都缺少原包字节**；要么联网在隔离环境按固定 URL 下载校验，要么由运维提供已验摘要的离线包。不得用合成包顶替原包证据。

## 2. 当前 main 已实现能力与验收证据核对

> 2026-12-18 审计快照（`074403d5c`）。`02008f048` 已包含后续 W2 能力，2026-12-19 兼容波次合并后的现状与证据见 §5；本节历史结论不覆写。

### 2.1 真实存在的管理接口（`src/app/router.rs`）

| 端点 | 实际语义 | 分类 |
|---|---|---|
| `GET/PATCH /api/plugins/capacity` | 运行容量配置（beta.2 对齐） | 既有设置 |
| `POST /api/plugins/catalog/preview` | 管理员提交 JSON 目录元数据预览（v1/v2，≤4 MiB，≤200 项） | **仅预览**（不下载/不安装/不执行） |
| `POST /api/plugins/package/inspect` | 上传 ZIP/raw task 做布局与摘要检查（支持 `provider_wasm` / `scheduled_task` / `local_collector` / `scheduled_task_script`） | **仅预览** |
| `POST /api/plugins/script/manifest/preview` | 本地 `package.json` 入口候选预览 | **仅预览** |
| `GET/POST /api/plugins/package/receipts` | 保存/列出“待审核检查回执” | **离线证据** |
| `POST /api/plugins/package/source-match` | 一份目录 + 一份提供商 ZIP 一致性核对（需显式 ID/版本/目录摘要头） | **离线证据** |
| `GET/POST /api/plugins/package/source-locks` | 首次匹配到的来源/摘要/字节数固定记录（≤128 条，事务存储） | **离线证据** |
| `GET /api/plugins/previews/codearts/evidence` | 固定 CodeArts 是否已有唯一来源固定 + 匹配回执；即使齐全也报 `evidence_verified_runner_unavailable` | **离线证据** |
| `POST /api/plugins/tasks/calendar/preview` | 有界 Cron/时区日历预览（2000–2100，最多 14 天/8 项） | **仅预览**（无挂钟、无调度、无执行） |
| `GET/POST /api/plugins/accounts/pre-enrollments`、`/:id/catalog`、`/:id/revoke` | 本地账号**元数据**预登记、手动模型草稿/审核/撤回；支持插件元数据的后端（SQLite/单实例 PostgreSQL）默认开启，`AIGX_PLUGIN_ACCOUNT_REGISTRY=disabled` 可关闭；`runtime_authorized` 恒 false；拒绝凭据字段 | **仅预登记/草稿** |
| `POST /api/plugins/trials/builtin`、`/grant` | 仅 Linux `experimental-plugin-trial` 构建 + `AIGX_ENABLE_BUILTIN_PLUGIN_TRIAL=1` 的管理员一次性自检 worker（不接受脚本/密钥/任意路径） | **合成自检**（非第三方运行器） |

离线 CLI：`aigx --offline-import-plugin-original` / `--offline-check-plugin-original`（`src/plugin_package/source_match/offline_import.rs`），只在独立 UID、指定保管目录读写原包字节，不连网关、不执行。

### 2.2 逐项状态（已有测试 / 仅预览 / 合成测试 / 未验证 / 阻塞）

| 能力 | 现状分类 | 已有测试/证据 | 未覆盖/阻塞 |
|---|---|---|---|
| 目录元数据预览 | 仅预览 | Rust 单测 + 前端 `PluginPreviewPanel`、Playwright `plugin-preview.spec.ts`（页面桩） | 不拉取网络、不安装、不校验签名 |
| 提供商 ZIP/任务/采集器检查 | 仅预览 | 单测 + `tests/e2e/plugin-preview.mjs`（回环真后端，合成 ZIP） | 不解析模块行为、不运行、不授予权限 |
| 来源匹配/固定/回执 | 离线证据 | `bridge_gateway_tests.rs` 相关用例 + Playwright spec | 不验证发布者签名；连接可信摘要需外部确认 |
| 原包离线保管 CLI | 离线 CLI | `verify_offline_original_cli.py` 隔离 Linux 命名空间 CI | 无 HTTP、无安装/运行、未线上导入 |
| 账号预登记 | 仅预登记 | Rust `account_registry` 测试；真后端 e2e 段（两测试账号、并发撤销、拒绝凭据）；Playwright mock spec | 本地单实例 SQLite/PostgreSQL 元数据 + 默认开（可 disabled）；无凭据、无登录、无渠道绑定；**e2e-browser 当前红** |
| 手动模型草稿/审核/撤回 | 仅草稿/审核 | Rust 测试；真后端 e2e 段（逐账号隔离、并发、撤回）；`PluginAccountPreEnrollments.test.tsx` | 无同步（仅手动录入模型 ID）；`publish` 恒 409；无别名/绑定/过期标记 |
| 逐模型路由预演 | 仅静态说明 | `route_preflight` 字段（`route_eligible` 恒 false；原因 `review_revoked` / `model_not_approved` / `publication_blocked`）；Rust 单测；e2e 断言新增于 `52f5623c0` | 未接统一资格规则；前端未展示；**e2e-browser 自 52f5623c0 起失败** |
| 签到日历预览 | 仅预览 | 单测 + 真后端 e2e 段 | 无挂钟/无租约/无任务存储/无执行 |
| 签到时段 PostgreSQL 契约 | 合成/契约验收 | `tools/verify_plugin_slot_postgres.py --run-rust`；CI `Plugin slot PostgreSQL evidence` 在 `074403d5c` **success**；两 worker 同槽竞抢、重启防重放 | 仅 `postgres` feature；`CheckinSlots` 无 HTTP/宿主调用方；`status()` 查询仅在 PostgreSQL CI 测试中被调用，无生产调用方；无 SQLite 实现；无 UI/状态历史 |
| A2A ABI 固定样本 | 合成测试 | `tests/a2a_provider_abi_smoke.rs` + OCI workflow `50165471400` success | 零导入 WASM + 固定请求；不证明真实 SDK/原包/登录 |
| AtomCode 原包离线 | 原包部分（合成账） | `atomcode-original-evidence.yml` 两次运行 success（archive、合成账号/取消、operator、sealed receiver）；真后端 e2e 未跑 | 真实账号、安装、登录、签到、目录同步、路由均 untested |
| CodeArts 原包离线 | 原包只读 | `a2a-original-discovery.yml` 运行 success（init、无账号目录、source-match、断网 relay）；peer/operator/sealed CI success | 上游 v3.7.2 已拒绝该包；不能作为可安装目标 |
| DeepSeek Web 原包只读 | 原包仅预览 | `deepseek-web-original-static.yml` success；真后端只读预览 `56e98a7a7`（门控 `[web-wasm-original-preview]`，需手动触发） | 无运行、无登录、无会话 |
| AI Status Watch 源码 | 原包仅预览 | `quickjs-raw-original-ci` success（只读预览）；合成 raw-script 验收 success | 不执行/不调度；ZIP 版仅 manifest |
| Claude Code 采集器 | 合成测试 | 合成样本真后端静态预览 success | 原包 ZIP 未固定摘要、未验收；无采集运行 |
| Magpie LiteLLM | 原包离线钩子 | `magpie-original-discovery.yml` success（配置元数据、单次内存 chat hook、取消/迟到响应）；`synthetic-bridge-gateway-oci.yml` success（模拟 SSE + 账本） | 无 AIGX 脚本宿主；安装/真实 SDK/供应商/登录/目录/签到/路由均 untested |
| Magpie Session Title | 上游不支持 | 源码证据 | 不进入首版 |
| OpenCode synthetic init | 合成测试 | OCI workflow `50139865654` success | 只证明入口解析 oracle，不测试真实 Magpie/Pi/v2/安装 |
| QuickJS synthetic inert 任务 | 合成测试 | `quickjs-inert-oci.yml` success（`50296319366`） | 只跑内置常量脚本；不是任务运行时 |
| Rootless OCI synthetic descriptor | 合成测试 | 最新运行 `50299929344`（`eacad9663`）**failure** | 非插件核心但当前 CI 红项之一，需复核 |

### 2.3 当前 CI 状态（`origin/main` `074403d5c` 快照，2026-12-18 查询；后续复核见 §2.4）

| 工作流/任务 | 结果 | 链接 |
|---|---|---|
| CI（总） | `in_progress`（部分任务失败/进行中） | https://github.com/ojbkxc/AIGX/actions/runs/50302843180 |
| ├ `build frontend` | **failure**：第 9 步 `i18n key consistency check` 失败（本地 Node22 复现：`074403d5c` 新增 6 个 key 未写入 zh/en/zh-Hant 基线，如「账号详情」「原包 SHA-256」等） | 同上 |
| ├ `e2e (playwright)` | `in_progress`（截至查询时） | 同上 |
| ├ `cargo test` | **success** | 同上 |
| ├ `lint (fmt + clippy)` / `cargo audit` / 6 组 `cargo check` / `route inventory gate` | success | 同上 |
| e2e-browser（真后端 + mock 上游） | **failure**：第 11 步 `Run browser E2E` exit 1；`52f5623c0`、`074403d5c` 连续失败（`6dbe201f5` 曾 success）；日志下载需仓库管理员权限，原因未定位 | https://github.com/ojbkxc/AIGX/actions/runs/50302843619 |
| Plugin slot PostgreSQL evidence | **success** | https://github.com/ojbkxc/AIGX/actions/runs/50302843120 |
| alerts-lint | success | https://github.com/ojbkxc/AIGX/actions/runs/50302843177 |
| QuickJS inert task OCI evidence | success（`a0ea6824f`） | https://github.com/ojbkxc/AIGX/actions/runs/50296319366 |
| Rootless OCI synthetic descriptor handoff | **failure**（`eacad9663`） | https://github.com/ojbkxc/AIGX/actions/runs/50299929344 |
| Pinned original A2A metadata discovery | 最近一次 push 运行 skipped；最近成功证据 `eff9efe12` | https://github.com/ojbkxc/AIGX/actions/runs/50209321672 |
| Pinned AtomCode offline evidence | success（`2f0056790`） | https://github.com/ojbkxc/AIGX/actions/runs/50250406217 |
| Pinned DeepSeek Web archive evidence（静态） | success（`2b51d345d`） | https://github.com/ojbkxc/AIGX/actions/runs/50262203968 |
| Pinned original Magpie metadata discovery | success（`0d69d7949`） | https://github.com/ojbkxc/AIGX/actions/runs/50215652088 |
| Synthetic Bridge gateway OCI acceptance | success（`cd2013e5c`） | https://github.com/ojbkxc/AIGX/actions/runs/50196752703 |
| OpenCode synthetic init OCI acceptance | success | https://github.com/ojbkxc/AIGX/actions/runs/50139865654 |

> 阻塞：`build frontend` i18n 已本地复现，可直接修；`e2e-browser` 连续失败会阻塞任何“真实页面/接口链路”验收结论，需先定位（无管理员日志权限，只能从代码/本地回环或后续推送日志确认）。

### 2.4 P1b 复核（`origin/main` `97e76e13e` 含 `b2be6df2b`，2026-12-18 21:57 本地时间 / 13:57Z）

复核对象：`b2be6df2b`（补齐账号预登记 6 个 i18n key，并细分 route_preflight e2e 诊断）与 `97e76e13e`（e2e 改为按语义字段比对 route_preflight，修复 JSON 键序 `model_id/reason/route_eligible` 导致的字符串比对失败）。复核时 `origin/main` 最新提交为 `97e76e13e`。

| 任务 | commit | 结果 | 证据与说明 |
|---|---|---|---|
| `e2e-browser` | `b2be6df2b` | failure | https://github.com/ojbkxc/AIGX/actions/runs/50307036958 （route_preflight 对象键序仍导致比对失败） |
| `e2e-browser` | `97e76e13e` | **success** | https://github.com/ojbkxc/AIGX/actions/runs/50308422153 （job `155180121118`，13:54:56Z 完成）。真后端 `Run browser E2E` 重新通过：预登记、草稿隔离、route_preflight 语义比对、零上游调用等段落均已跑通 |
| `CI` → `lint (fmt + clippy)` / `cargo audit` / 6 组 `cargo check` / `route inventory gate` | `97e76e13e` | success | https://github.com/ojbkxc/AIGX/actions/runs/50308422225 |
| `CI` → `build frontend` | `97e76e13e` | **failure（新红，第 13 步 `Verify static/ matches source`）** | 同 run：步骤 9 `i18n key consistency check`、步骤 10 插值检查、步骤 11 构建、步骤 12 产物校验均 **success**，说明 i18n 修复生效；失败在 `static/` 与前端源码不一致。原因：`b2be6df2b` 改了 `frontend/src/i18n/{zh,en,zh-Hant}.json`，但提交未包含重新生成的 `static/`（该提交只改 4 个文件；CI 日志显示 `static/assets/*` 大面积 D/新增漂移）。需按 AGENTS.md 在 `frontend` 执行 `npm run sync:static` 并将 `static/` 与源码放入同一提交 |
| `CI` → `e2e (playwright)`、`cargo test` | `97e76e13e` | 查询时仍 in_progress | 同 run；完成后需再确认 |
| `alerts-lint` / `Gateway benchmark binary` | `97e76e13e` | success / skipped | 见 `head_sha=97e76e13e` 的 runs 列表 |

**rootless-oci-fd 合成测试失败原因（已定位）**

- 失败运行：https://github.com/ojbkxc/AIGX/actions/runs/50299929344 （job `155151095583`，提交 `eacad9663`，`runc version 1.5.3`，步骤 `Pass only a tiny inert descriptor to a rootless OCI guest` exit 1）。同一 workflow 的 4 次运行（`ce247ec50`、`e2b23ee3e`、`4a1bd4353`、`eacad9663`）全部失败；该 workflow 仅由这 3 个文件路径变更触发，不在普通 push 上运行。
- 日志实证：第一个用例 `ro` 输出 `verified synthetic OCI FD case: ro`；第二个用例 `rw` 在容器启动阶段失败：
  `RuntimeError: OCI guest did not start: b'time="..." level=error msg="runc run failed: unable to start container process: error during container init: configuring container /dev: error setting up /dev symlinks: symlinkat <tmp>/aigx-fd-oci.3dHQmW/rootfs/proc/1/fd/pipe:[16141]: no such file or directory"'`
- 根因（对照 runc v1.5.3 源码）：`tools/verify_rootless_fd.py` 的 4 个用例**复用同一个 `rootfs`**。首个 `ro` 用例由 runc `setupDevSymlinks` 在 `rootfs/dev` 下创建了 `/dev/stdin -> /proc/self/fd/0`、`/dev/stdout -> /proc/self/fd/1` 等符号链接。第二个用例启动时，`runc` 1.5.3 的 `internal/pathrs/mkdirall.go::hallucinateUnsafePath` 会解析 rootfs 内既有 `/dev/stdin` 符号链接；此时新挂载的 procfs 中 `/proc/self` 指向容器 PID 1（runc init），`/proc/1/fd/0` 的 magiclink 目标是管道 `pipe:[16141]`；路径解析把 `<rootfs>/proc/1/fd/pipe:[16141]` 当作路径，`symlinkat` 因父目录不存在返回 ENOENT（见 `libcontainer/rootfs_linux.go::setupDevSymlinks` 与 `internal/pathrs/root_pathrslite.go::SymlinkInRoot` 的 `dirFd.Name()+"/"+filename` 错误路径）。与 fd 3 的密封内容、`rw` 场景断言本身无关——第二个用例尚未进入客体程序。
- 判断：这是**合成 OCI 传输验收脚本自身复用 rootfs 的缺陷**（runc 1.5.3 + procfs 环境），不是插件 GA 业务代码缺陷，也不是生产启动器/运行器；不阻塞插件 GA 的 P2–P8 主链路。但如果要保留该合成证据为绿色，建议在 `tools/verify_rootless_fd.py` 为每个用例创建独立的 bundle/rootfs（复制 `/test` 并写各自 config），或至少在每次 `runc run` 前清理 `rootfs/dev`；随后用 `workflow_dispatch` 重跑验证。本次任务按范围只记录，不改业务/测试代码。
- 备注：修复该复用问题后，`rw`/`unsealed`/`wrong` 三个用例的真实断言（客体检测 O_RDONLY 与密封位）才首次真正被执行；当前它们仍**未验证**。

**P1b 结论**

1. `97e76e13e` 的 `e2e-browser` 已恢复绿色，i18n 检查也已通过，route_preflight 的语义比对修复有效。
2. 当前 `origin/main` 唯一已确认的新红是 `build frontend` 的 `static/` 漂移（`b2be6df2b` 未重建 `static/`）；需 lead 在合入批次里执行 `npm run sync:static` 并提交 `static/`。`cargo test` 与 `e2e (playwright)` 复核时仍在进行。
3. `rootless-oci-fd` 失败是独立合成测试脚本复用 rootfs 与 runc 1.5.3 pathrs 的兼容问题，建议单独修测试脚本；与插件 GA 业务无直接关系。

### 2.5 P1c 基线更新（`origin/main` `d8e2af1df`）与 rootless-oci-fd 脚本修复

基线变动：lead 在 `97e76e13e` 之后推送 `d8e2af1df`（`chore(static): 重建前端产物以匹配 i18n 与 e2e 修复`），只重建 `static/`（`static/assets/*` 资源哈希变化，无源码变化；`VERSION` 仍为 1.0.231）。复核时 `origin/main` 最新提交为 `d8e2af1df`。

| 任务 | 结果 | 证据与说明 |
|---|---|---|
| `alerts-lint` | success | https://github.com/ojbkxc/AIGX/actions/runs/50310188443 |
| `Gateway benchmark binary` | skipped | 同 `head_sha=d8e2af1df` |
| `e2e-browser` | **success**（14:05:58Z 完成） | https://github.com/ojbkxc/AIGX/actions/runs/50310188594 |
| `CI` → `build frontend` | **success** | https://github.com/ojbkxc/AIGX/actions/runs/50310188746 （job `155186355057`）。`static/` 漂移已消除，i18n/lint/tsc/vitest/构建/产物校验/static 一致性全部通过 |
| `CI` → `lint` / `cargo audit` / 6 组 `cargo check` / `route inventory gate` | success | 同 run |
| `CI` → `cargo test`、`e2e (playwright)` | 14:06Z 查询时仍 in_progress | 同 run；需完成后确认最终结论 |

**rootless-oci-fd 测试脚本修复（P1c，未 push，仅测试脚本）**

- 提交：`e91e67d1e` `test(plugin): 为 rootless OCI 交接用例隔离独立 rootfs`（分支 `feat/plugin-ga-baseline`；只改 `tools/verify_rootless_fd.py`，不改生产代码）。
- 改动：
  1. 启动时显式检查输入 `rootfs/test` 存在；
  2. 不再在模块加载时写 `bundle/config.json`；改为 `exercise()` 内为每个用例创建独立 `bundle/case-<label>/`：`0700` 的 `case-<label>` 与 `case-<label>/rootfs`，复制 `/test` 并 `chmod 0555`，在同一目录写入各自 `config.json`（`root.path="rootfs"`）；
  3. `runc run --bundle` 改为指向该用例的 `case_bundle`；`state_dir` 仍由 `--root` 共享，容器标签仍唯一；结束后 `runc delete --force` 并断言 state 回收，随后删除该用例的 `case_bundle`。
- 为何适配 runc 1.5.3（pathrs）：原脚本复用同一 rootfs，首个用例创建的 `/dev/stdin -> /proc/self/fd/0` 等符号链接会被下一用例的 `MkdirAllParentInRoot`/`hallucinateUnsafePath` 解析；新 PID 命名空间下 procfs 的 `/proc/1/fd/0` magiclink 目标是 `pipe:[...]`，runc 拼出 `<rootfs>/proc/1/fd/pipe:[...]` 并 `symlinkat` ENOENT（§2.4 已给日志与源码依据）。每个用例使用全新 rootfs 后，不存在上一用例留下的 `/dev/*` 链接，四个用例都走首次创建路径；同时避免了跨用例残留 `/dev`、`/proc` 挂载点目录的任何交互。
- 验证状态：本机无 Linux user namespace / runc / Docker，**未在本机实跑**；仅做 Python 语法编译检查通过（`compile(...)`）。修复需要 lead 集成到 main 后由 `Rootless OCI synthetic descriptor handoff` workflow（其 `paths` 已包含 `tools/verify_rootless_fd.py`，推送时会自动触发；也可 `workflow_dispatch`）实跑确认。在 CI 变绿前，`rw`/`unsealed`/`wrong` 三个用例的客体断言仍记为**未验证**，不得宣称 rootless 验收通过。
- 记录：`origin/main` 上 `rootless-oci-fd` 工作流最新记录仍为 `eacad9663` 的 failure（`50299929344`）；修复提交未合入前无需重复触发。

**P1c 结论**

1. 当前基线 `d8e2af1df` 上，`build frontend`（含 static 一致性）与 `e2e-browser` 均已转绿，`97e76e13e` 的 i18n/e2e 修复由 `static/` 重建补齐；仅剩 `cargo test`、`e2e (playwright)` 待完成（查询时 in_progress）。
2. `rootless-oci-fd` 的根因已实证并给出仅测试脚本的最小修复（独立 rootfs/用例），提交 `e91e67d1e` 留在 baseline 分支等 lead 集成与 CI 实跑；不阻塞插件 GA 主链路。

## 3. 六大交付线缺口矩阵

> 本节为 2026-12-18 合并前审计快照（`074403d5c`）；2026-12-19 合并后的实现与剩余阻塞见 §5。
> 负责人为团队成员名（对应任务 P2–P8）。状态口径：未实现 / 仅预览 / 仅离线证据 / 合成测试 / 部分 / 阻塞。

### 3.1 插件中心（负责人：plugin-center · 任务 P2）

| 工作项 | 负责人 | 当前状态 | 验收证据 | 缺口与阻塞 | 下一步 |
|---|---|---|---|---|---|
| 自定义源配置（HTTPS 源、目录拉取、刷新、来源记录） | plugin-center | 未实现 | 无；只有 `POST /api/plugins/catalog/preview` 接收管理员手工 JSON | 无源模型/存储/拉取器；不能联网订阅；旧 `/api/plugins/scripts/*` 已删除 | 定义来源/目录持久化与版本快照；仅服务端拉取、拒绝内网/非 HTTPS；先补接口测试 |
| 来源/版本/包/模块摘要验证与签名状态区分 | plugin-center | 部分（仅离线一致性） | `inspect` / `source-match` / `source-locks` / `receipts`；`bridge_gateway_tests.rs`；`docs/PLUGIN-COMPATIBILITY-DESIGN.md` | 不校验发布者签名；无三态签名/来源劫持防护；无模块摘要运行绑定 | 在现有离线证据上建立“已锁定来源”记录；显式区分 unsigned / signature_invalid / verified；不误称认证 |
| 预览权限与批准安装分离、安装/启用/禁用/升级/回滚/卸载/审计 | plugin-center | 未实现 | 无；`frontend/src/App.tsx` 明确“插件管理已下线（插件宿主删除）” | 无安装模型/目录/磁盘布局/版本切换/审计；依赖运行器（P3） | 先设计安装记录（包 ID/版本/摘要/批准权限/来源/回滚点），权限变更需重新批准；补 Rust+前端测试 |
| 修订号冲突保护、权限变更重批 | plugin-center | 未实现（仅草稿有 revision 保护） | `account_registry` 的 expected_revision 冲突返回 409 可借鉴 | 插件安装/审批尚无 revision 模型 | 安装/审批/升级接口统一 expected revision 语义并测试并发写入 |
| 不改原包；普通原生请求不查插件目录 | plugin-center | 未实现/需保持约束 | 当前原生路径完全无插件查询（因插件未接入）；`docs/DEPLOYMENT-BOUNDARIES.md` | 接入后必须验证普通请求零额外查询/派发；需要性能/调用计数回归 | 在路由/插件隔离设计中预留快照与门控，并加“插件关闭时原生路由零额外调用”测试 |
| Rust/前端测试与验收证据 | plugin-center | 部分 | 现有 preview/源匹配测试与 Playwright `plugin-preview.spec.ts`（桩） | `build frontend` i18n 红；`e2e-browser` 红；无安装链路测试 | 先修 CI 红；新增真实后端安装/启停/回滚 e2e |

### 3.2 隔离运行器（负责人：plugin-runtime · 任务 P3）

| 工作项 | 负责人 | 当前状态 | 验收证据 | 缺口与阻塞 | 下一步 |
|---|---|---|---|---|---|
| Agent WASM 运行（A2A provider ABI、账号/模型/流式） | plugin-runtime | 未实现（仅合成 ABI 冒烟） | `tests/a2a_provider_abi_smoke.rs` + OCI `50165471400`；AtomCode 原包离线合成证据 | 无 WASM 宿主/ABI 实现；`wasmtime` 仅依赖在位；AtomCode install/run untested | 基于固定 ABI 实装受限 WASM 实例（权限/资源/取消/版本固定）；不允许宿主导入越权 |
| Web WASM（DeepSeek Web 等） | plugin-runtime | 未实现 | DeepSeek 原包静态预览证据 | 无隔离会话、origin 白名单、取消/关流；原包运行 untested | 先做受控账号 + 模拟站点取消/关流验收，再谈真实站点 |
| QuickJS 定时任务脚本运行 | plugin-runtime | 未实现（仅合成 inert） | `scheduled_task.rs` 头部检查；`quickjs-inert-oci` success；AI Status Watch 只读预览 | 无 `@agent2api-task-plugin` 运行时、`ctx` API、网络域白名单、时间窗、重复触发防重 | 实装 QuickJS 沙箱与受限宿主接口；先单脚本后 ZIP；不执行真实脚本直到隔离验收通过 |
| 本地用量采集器运行（断网只读） | plugin-runtime | 未实现（仅合成静态预览） | 合成样本真后端预览 success | 无原包 ZIP 摘要、无采集器宿主（fs/sqlite/clock/platform）、无授权目录 | 先固定原包与断网 OCI 验收；只读 4 能力 + `allowed_roots` 拒绝越界 |
| A2A 支持的喜鹊 provider 脚本 | plugin-runtime | 未实现 | Magpie LiteLLM 原包离线配置/单 hook/SSE 账本证据（CI 非 AIGX 运行器） | AIGX 无 Bun 脚本宿主；无 `auth.provider`/`chat.headers` 契约与权限隔离；旧宿主已删 | 明确是否引入独立脚本宿主进程；与 A2A `loader.mjs` 行为对齐；先一个固定原包离线→隔离→路由链路 |
| 默认拒绝未授权文件/网络/凭据；资源上限；取消清理；版本固定；崩溃/禁用不影响原生 | plugin-runtime | 未实现 | 设计边界见 `PLUGIN-COMPATIBILITY-DESIGN.md` §1/§4；仅有 `plugin_trial` 自检 IPC 限制 | 无运行器进程隔离/配额/取消传播；无旧流固定版本与排空；无崩溃隔离验收 | 定义 IPC 状态机（未发送/已发未提交/输出/用量/终止/失败）；给每个插件族补资源/取消/崩溃测试 |
| 原包兼容证据与阻塞记录 | plugin-runtime | 部分 | 兼容矩阵 JSON 17 行 + 证据表；`tests/fixtures/plugin-compat-inventory.json` 固定上游清单（5 个 Agent2Providers 原包 + 喜鹊 161 包/4 skill）；`PLUGIN-COMPATIBILITY-DESIGN.md` 原包表 | 多数原包 lifecycle 为 untested；本地缺 v3.7.2 源码与原包字节；4 个新原包被上游拒绝（退役能力），仅 Loomy 格式支持 | 按原包逐项记录版本/结果/阻塞；不为通过而改包或扩权 |

### 3.3 供应渠道账号（负责人：provider-accounts · 任务 P4）

| 工作项 | 负责人 | 当前状态 | 验收证据 | 缺口与阻塞 | 下一步 |
|---|---|---|---|---|---|
| 管理员管理的上游账号接入供应渠道 | provider-accounts | 仅预登记（未启用） | 预登记 API + 页面 Tab；Rust 测试；真后端 e2e 段；Playwright mock spec | 单实例 SQLite/PostgreSQL（默认开启，`AIGX_PLUGIN_ACCOUNT_REGISTRY=disabled` 可关）；多实例未实现；`runtime_authorized=false`；不挂渠道、不可登录 | 设计真实供应账号记录（渠道类型/租户/插件版本/账号代次/状态），替换预登记临时存放 |
| 授权登录、取消、续期、撤销、停用 | provider-accounts | 未实现 | 预登记撤销（并发仅一次成功）与 `revoked` 墓碑测试；无登录 | 无登录会话/回调/表单状态；无续期与 token CAS；无凭据存储；无运行器可调用插件 | 先对齐 A2A 登录契约（表单/浏览器步骤/取消）；服务端保管凭据、前端不执行插件 HTML/JS；两测试账号隔离测试 |
| 凭据仅服务端保管，不进浏览器/日志/路由快照 | provider-accounts | 未实现 | 预登记接口显式拒绝 `credential` 字段（真后端 e2e 断言 400） | 无凭据存储/加密/脱敏日志设计；无路由快照可泄漏（尚未接入） | 建立服务端加密凭据引用与审计脱敏；测试浏览器响应/日志/快照不含密文 |
| 两测试账号不串号；旧登录/续期不覆盖撤销状态 | provider-accounts | 部分（仅预登记层） | 预登记两账号草稿隔离、并发撤销 200/409、撤回后旧版本写入 409 | 登录/续期竞态完全不覆盖；撤销需按代次 fencing | 账号代次 + revision 增加 fencing；补旧登录/续期与撤销并发测试 |
| 不做客户自带账号 | provider-accounts | 范围约束 | 任务描述与范围边界 | 实现时需防止 UI/API 暴露客户端添加入口 | 代码与文案保持管理员专属 |

### 3.4 上游签到与计划任务（负责人：checkin-scheduler · 任务 P5）

| 工作项 | 负责人 | 当前状态 | 验收证据 | 缺口与阻塞 | 下一步 |
|---|---|---|---|---|---|
| 手动签到、定时计划、状态/历史 | checkin-scheduler | 未实现 | `POST /api/plugins/tasks/calendar/preview` 仅有界日历预览；`CheckinSlots` SQL 契约（PostgreSQL） | 无手动触发/计划存储/调度器/宿主执行/状态历史 API 或页面；`CheckinSlots` 无调用方 | 先定义任务/排期/执行记录模型；把 `CheckinSlots` 接入受控宿主与管理员接口；禁止把预览当日历执行 |
| 与用户每日签到分离 | checkin-scheduler | 结构上已分离 | `src/plugin_package/task_calendar/checkin_slot.sql` 使用独立 `aigx_plugin_checkin` schema；用户签到 `/api/checkin` 独立 | 无共享模型需防止误接 | 保持独立表/接口/文案；测试确认插件签到不触碰钱包/客户签到 |
| 手动/定时共用去重与租约；双实例/重启不重复 | checkin-scheduler | 契约级（PostgreSQL） | CI `plugin-slot-postgres` success（`074403d5c`）；`checkin_slot/tests.rs`（ignored，由脚本拉起） | 只有 SQL/适配器契约，未接调度器/HTTP；仅 `postgres` feature；SQLite 单实例无实现 | 定义单实例首版与多实例门槛；将 slot 准入接到派发边界；重启/双 worker 集成测试 |
| 不确定结果先查证不盲补 | checkin-scheduler | 部分（数据层） | `Dispatch::{Indeterminate, StaleCompletion}`；`SlotStatus` 查询（`6dbe201f5`）；`started_at` 区分 `NoStartRecorded`/`StartedUnconfirmed`；PostgreSQL CI 测试覆盖 | `status()` 无生产调用方/HTTP/UI；无上游幂等核对流程 | 暴露“结果待核对”查询；调度器对不确定状态禁止自动重跑；补测试 |
| 不支持签到明确显示 | checkin-scheduler | 未实现 | 无 | 无账号/插件能力读取与 UI 状态 | 账号页按能力显示「此插件/账号未提供签到」而不是失败 |
| 自动签到仅高级设置默认关闭；首版仅管理员上游账号 | checkin-scheduler | 未实现 | 仅范围文档 | 无高级设置/开关/默认关闭实现 | 首版默认隐藏或关闭自动签到；补开关默认值与授权复核测试 |

### 3.5 模型管理与路由真实转发（负责人：models-routing · 任务 P6 + P7）

| 工作项 | 负责人 | 当前状态 | 验收证据 | 缺口与阻塞 | 下一步 |
|---|---|---|---|---|---|
| 按账号同步准确模型 ID 到私有草稿 | models-routing | 未实现（仅手动暂存） | `PUT /api/plugins/accounts/pre-enrollments/:id/catalog` 管理员手工录入（限额见 §1.6：最多 1024 模型、模型 ID ≤512 B、目录总字节 ≤256 KiB、别名 ≤1024、revision ≤4096；`catalog/sync` 错误码 `not_refreshed`/`incomplete`）；Rust 测试；e2e 段 | 无插件/上游模型发现调用；无账号模型同步任务；无 model_draft_fixture 之外实现 | 在运行器与账号就绪后接 `models.list` 同步；按租户/供应商/账号/代次/包版本隔离写入 |
| 同步失败保留上次成功草稿并标记过期 | models-routing | 未实现 | 无 | 无同步失败/过期状态/旧账号迟到结果丢弃实现 | 定义 draft 生命周期（fresh/stale/failed）与迟到写入 CAS；补测试 |
| 管理员审核模型/别名/账号绑定后发布 | models-routing | 部分（仅审核与撤回） | 审核 `approve`/`revoke` + 逐版本模型审核（`0a1fcacdd`）+ 撤回后旧修订 409；Rust/e2e 测试 | 无别名/账号绑定模型；`publish` 恒返回 409 与 3 个固定 blockers；`published/customer_visible/route_eligible` 恒 false | 定义发布前置条件（runner/validation/shared authority）；发布时原子生成快照；审核状态与启用状态分离 |
| 不自动改定价/费率/客户列表，不跨账号借用 | models-routing | 部分（测试覆盖隔离） | 真后端 e2e 断言草稿/审核不改变 `/v1/models`、`/api/models/available` 与同名原生模型；跨账号审核 400 | e2e-browser 当前红，该段未获最新绿色结果；无发布路径 | 保持发布链路不触碰定价；补真实页面 e2e 恢复绿色 |
| 逐模型路由预演接统一资格规则 | models-routing | 仅静态预演 | `GET .../catalog` 的 `route_preflight` 返回 `review_revoked`/`model_not_approved`/`publication_blocked`，`route_eligible=false`；Rust 单测 | 未接真实路由资格判定；前端未展示；e2e 断言在红任务中 | 建立统一资格函数供预演/客户列表/真实请求/网页共用；预演改为同一函数输出并覆盖排除原因 |
| 渠道主备/优先级/权重/可用账号与排除原因（插件） | models-routing | 未实现 | 原生路由网络已有既有实现（与本插件账号无关） | 插件账号未接入渠道/路由网络；无插件排除原因模型 | 在插件账号可发布后接入现有路由配置与快照；先做预演一致性测试 |
| 请求绑定账号/模型/插件版本/路由版本；撤销停用立即阻止新派发；旧流不切换不重放 | models-routing | 未实现 | 仅设计文档与原生流行为（`docs/request-failover.md`） | 无插件 Bridge/版本化快照/排空与撤销 fencing | 先做插件 Bridge 最小单一渠道：请求固定版本/账号代次，首字前可重试、首字后不重放 |
| 重试边界、SSE 心跳、断流报告、只扣一次、无残余预扣/钱包兜底 | models-routing | 原生能力已有；插件路径未实现 | 原生网关既有计费/心跳测试；Magpie 离线模拟 SSE 账本仅证明离线钩子 | 无插件请求计费链路；无断流/心跳/取消在运行器边界的验收 | 复用现有预留/结算与流式生命周期；补插件路径三方对账（模拟上游/客户事件/重启账本） |

### 3.6 管理台统一状态与完整兼容矩阵（负责人：admin-ui-matrix · 任务 P8）

| 工作项 | 负责人 | 当前状态 | 验收证据 | 缺口与阻塞 | 下一步 |
|---|---|---|---|---|---|
| 插件中心 / 供应账号 / 签到 / 模型管理 / 路由网络展示同一真实状态与下一步 | admin-ui-matrix | 未实现（仅两处预览入口） | 系统设置→维护：「插件文件检查」（`PluginPreviewPanel`）；供应渠道→「插件账号预登记」（`PluginAccountPreEnrollments`） | 无插件中心页、无插件账号正式页、无插件签到页、无插件模型管理/路由网络视图；前端未消费 `route_preflight` | 先定义统一状态字典（源未验证/待批准/运行器未就绪/需重新授权/未同步/同步失败/待发布/无合格账号）与可执行下一步链接 |
| 待审核不显示启用 | admin-ui-matrix | 部分（仅预登记） | 预登记页显示「已预登记 · 未启用」「已撤销」且无启用按钮；单元测试断言无登录/刷新按钮 | 插件中心的待审核/已批准/已安装/已启用/已发布状态尚未存在 | 状态由后端单一权威返回；前端不得从预览结果推导启用 |
| 完整兼容矩阵（原包/喜鹊）逐项版本/结果/证据/阻塞 | admin-ui-matrix | 数据与测试已有，UI 未实现 | `frontend/src/lib/plugin-compatibility.json`（17 行、7 个生命周期步骤、证据分区；四态 0/5/6/6）+ `plugin-compatibility.test.ts` + `tests/fixtures/plugin-compat-inventory.json` | 该 JSON 只被单测引用，管理台没有渲染；多数 lifecycle 为 `untested`；不拿合成样本顶替的规则需在页面显式标注 | 新增管理台兼容矩阵页，读取同一 JSON/后端状态；显示「上游不支持/未实现/仅离线证据/已实测」四态 |
| 不拿合成插件顶替原包 | admin-ui-matrix | 数据层已区分 | 矩阵 `inspection.scope` 区分 `original_archive`/`original_source`/`synthetic_fixture` | UI 未展示；测试已约束 atomcode/collector/task 不得提升为 lifecycle 通过 | 页面逐原包显示证据范围与版本摘要，缺少原包时显示阻塞 |
| 前端单测与真实页面 e2e | admin-ui-matrix | 部分 | `pluginPreview.test.ts`、`PluginAccountPreEnrollments.test.tsx`、`plugin-compatibility.test.ts`；`frontend/e2e/plugin-preview.spec.ts`、`plugin-account-pre-enrollment.spec.ts`（API 桩）；`tests/e2e/plugin-preview.mjs`（回环真后端） | `build frontend` i18n 红；`e2e-browser` 红；无兼容矩阵/正式插件中心真实页面 e2e | 修 i18n 与 e2e-browser；为新页面补单元 + 真实后端浏览器 e2e，覆盖统一状态与“待审核不显示启用” |

### 3.7 验收与发版门禁（跨交付线，供 P9/P10 参考）

| 门禁项 | 负责人 | 当前状态 | 证据/阻塞 |
|---|---|---|---|
| 未改动原包、隔离账号、完整真实管理页面/接口链路 | verifier-release | 未开始（只有离线片段） | 无运行器/账号/发布/路由，原包本地缺失；e2e-browser 已在 `97e76e13e` 恢复绿（见 §2.4） |
| 不同插件族、两账号隔离、草稿零上游、双实例去重、取消、断流、计费、回滚 | verifier-release | 部分前置证据（草稿零上游、PG 去重、离线取消/账本） | 多数为离线/合成；无完整链路；需要在隔离环境真实运行 |
| 迁移升级回滚、插件关闭原生路由无额外调用/查库 | verifier-release | 未验证 | 依赖安装与运行器；需要专门回归与计数测试 |
| 正式 GitHub Release（不部署生产、不覆盖旧版本） | verifier-release | 未开始 | 必须先满足 P9 与 main CI 绿；`97e76e13e` 上 `build frontend` 因 `static/` 漂移失败（见 §2.4） |

## 4. 近期可执行的下一步（按阻塞优先级）

> 以下为 2026-12-18 建议；合并后现状与剩余阻塞以 §5 为准。

1. **先修 `origin/main` 红灯**（否则所有验收结论失效；P1b 复核结果见 §2.4）：
   - `build frontend`：`i18n key consistency check` 已在 `b2be6df2b` 修复并绿；但该提交未重建 `static/`，`97e76e13e` 现失败在 `Verify static/ matches source`。需在 `frontend` 运行 `npm run sync:static` 并把 `static/` 与源码放进同一提交；
   - `e2e-browser`：`97e76e13e` 按语义字段比较 `route_preflight` 后已 success（run `50308422153`）；
   - `rootless-oci-fd`：已定位为合成测试脚本复用同一 rootfs 触发 runc 1.5.3 pathrs 解析已存在 `/dev/stdin` 链接的问题（非插件 GA 业务）；建议改为每用例独立 rootfs 后重跑，其余三个用例目前仍未验证。
2. **冻结首版范围与状态字典**：按 §0.2 守住「客户自带账号/客户自动签到不进首版」「自动签到后续仅高级设置默认关闭」「首版只管理员上游账号」；由 plugin-center 与 admin-ui-matrix 共用同一状态原因集合。
3. **运行器与插件中心先做最小闭环**：原包（先 AtomCode 或 Magpie LiteLLM 二选一，按能否获得本地/CI 固定字节）→ 安装审批 → 启停/回滚 → 账号登录 → 只读状态 → 手动签到 → 模型同步/审核 → 路由预演 → 真实转发；每步用独立隔离账号与模拟上游，不以预览/合成替代。
4. **持久化与 fencing 统一**：把预登记的 revision/代次语义推广到插件安装、账号登录/续期/撤销与签到槽；继续由 PostgreSQL 契约承担多实例验收，SQLite 仅单实例元数据。
5. **兼容矩阵页面化**：把 `plugin-compatibility.json` 提升为管理台可见页面，逐原包显示版本/结果/证据/阻塞，绝不让合成样本或只读预览被读成安装/运行/签到/转发。

## 5. 兼容波次合并后复核（2026-12-19，本地 main `5702d6993`）

本地 main `5702d6993af07fa265d979a638559a30eb406ef0`（VERSION 仍为 `1.0.235`）已合入：#24 inventory（`fe8e447d8`）、#25 runtime（`9c535719f`）、#26 center/E2E（`4fdbe13d8`）、#27 accounts（`64517c55a`）、#31 routing（`f1f508e59`）、#32 checkin（`5702d6993`）。尚未合入：Magpie 社区脚本宿主（`feat/plugin-compat-magpie`）、管理台新展示（`feat/plugin-compat-ui` `54043ace1`）与 rollout/验收（#30）。

### 5.1 已合入交付线与剩余阻塞

| 交付线 | 合并提交 / 分支提交 | 已落地（可核对） | 仍未验证 / 阻塞 |
|---|---|---|---|
| #25 运行时 | `9c535719f` / `22c48692d` | `src/plugin_runtime/policy.rs` 显式接受两个退役能力（provider 作用域）；`host.rs` 补齐 clock/http/state/session/ledger/settings/catalog/lock/resources/protocol/native helpers/desktop credentials/codearts 方法；`docs/PLUGIN-COMPAT-RUNTIME.md` | CodeArts 宿主 DPoP 刷新未启用（一次性机会 + `codearts_refresh_unavailable` fail-closed）；Raccoon `mode=external` 缺 `callbackOrigin` 回环端口；desktop credential 固定读取器仅 workbuddy/workbuddy-intl/raccoon/loomy；catalog 快照与 account 作用域状态为进程内；非标准上游协议扩展字段可能被忽略；真实账号运行未验收 |
| #26 插件中心 / 原包 E2E | `4fdbe13d8` / `a2386af3a`、`2cd49421c` | `tests/e2e/plugin-lifecycle.mjs` 6b 节覆盖 5 个固定原包 verify/approve/enable/disable/re-enable/uninstall + 卸载后 login 409 fail-closed；`tests/e2e/original-plugins.json` 固定 ZIP/wasm 摘要（与 inventory fixture 逐项一致）；runner assembly 单测；`docs/PLUGIN-COMPAT-ORIGINALS-E2E.md` | 仅有 `workflow_dispatch` + `plugin_original_e2e` 才下载固定 ZIP 运行，本次复核无该 CI 运行链接；原包仅单版本，升级/回滚 `SKIP`（仅合成包覆盖）；临时 ed25519 detached catalog 签名不代表上游发布者身份；矩阵 lifecycle 保持 untested |
| #27 账号登录/续期 | `64517c55a` / `42a1d661d` | 新增 `GET /api/plugins/provider-accounts/:id/login-methods`、`POST .../:id/import`；`sessions/:id/step` 动作 `submit|poll|callback|sms_send|sms_verify`；renew 自更新与 revision/generation fence；凭据信封 `crypto::secret` 服务端保管，浏览器不返回凭据/登录上下文；前后端测试 | 未做真实账号与真实上游登录/续期验收；刷新/过期/撤销 fencing 由单测与 e2e 桩覆盖；`runner_unavailable` 等阻塞状态仍为真实默认 |
| #31 模型目录 / 断流 | `f1f508e59` / `a211cf54f` | `models.refresh` + 有界 `models.list` 回退；WorkBuddy account-scoped union 追加读取；新限额与错误码（§1.6、fixture `implementationBaselines.modelCatalog`）；桥接拒绝无 finish/DONE/终止标记的流；e2e 截断流断言 | 未对真实上游账号做目录同步；别名/账号绑定/定价/发布链路未接入；截断流为桩验收 |
| #32 签到 / 任务能力 | `5702d6993` / `259b03e37` | 签到与 `claim.*`/`tasks.v1`/只读状态查询分离；claims/tasks-only 不当作签到且不派发/不自动排程；从已批准安装版本读取 manifest 能力；移除 CodeArts 硬编码 `upstream_rejected`；从 sealed 账号解析 provider/account/generation/source-lock；单账号损坏不阻塞其他账号；管理台能力展示 zh/en/zh-Hant | 真实上游签到未验收；自动签到默认关闭（需显式开启）；未做真实账号端到端；运行器须就绪（否则 `runner_unavailable`/`provider_account_unavailable`） |

### 5.2 端点与前端/夹具一致性

- 本地 main 的插件路由共 50 处（`src/app/router.rs`，含 sources/installs、provider-accounts、checkins、pre-enrollments、package/preview 等）；#27 新增 `login-methods`/`import` 与 `step` 五种动作；#32 使用既有 `capability`/`run`/`schedule`/`verify` 端点。
- 已完成交叉核对（无需改前端数据）：
  - `frontend/src/lib/plugin-compatibility.json` 的 17 行、四态（0/5/6/6）、lifecycle 状态与 `tests/fixtures/plugin-compat-inventory.json` 一致；5 个 Agent2Providers 与 6 个 Magpie 代表行的 `sha256`/`bytes` 与 fixture 完全匹配；`baselines.agent2api` 固定为 `3.7.2/d11b649…`。
  - `tests/e2e/original-plugins.json` 的 5 个包 ZIP/wasm 摘要、大小、requires/origins/helpers 计数与 fixture 逐项一致。
  - 本次合并未改变矩阵四态，故 `frontend/src/lib/plugin-compatibility.json` 与 `static/` 不需要重建；`feat/plugin-compat-ui` 合入时再统一扩展展示。
- fixture 本次补充（`tests/fixtures/plugin-compat-inventory.json`）：
  - `sources.agent2api.manifestSha256` 与 `sources.magpieCommunity.tarballBytes/tarballSha256`（均已对远端/重新下载核对）；
  - `magpieCommunity.classification`：registry 覆盖与缺失、6 个 `registryKind` 与主类别差异（hooks vs registry middleware）、README 未列出目录与 provider 目录、19 个核心多角色 + `fingerprint` page+actions；
  - `implementationBaselines.modelCatalog`：`errorCodeSemantics`、完整 `syncFailureCodes`、`integratedOnMain=f1f508e59`。
- 待 verifier 补齐：上述合并提交的 CI 运行链接、原包 E2E 真跑结果、真实账号/上游验收；在 CI 结果落库前，兼容矩阵保持既有四态与 lifecycle `untested`。
