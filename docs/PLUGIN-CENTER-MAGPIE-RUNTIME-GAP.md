# 插件中心与喜鹊（Magpie）运行时 —— A2A 契约与 AIGX 现状差距

- 基线：AIGX `main@51a76e427`；参考 A2A `ba2afa3`（只读 `git show`）。
- 目标（任务 #31）：统一插件页内补喜鹊包受信来源、权限审批、隔离运行、按插件/版本安装、启停、升级、回滚、卸载；自定义源；精确包身份；来源/权限变化重新核对；不把「目录可见」算成「可运行」。

## 1. A2A 的「喜鹊」是什么（源码证据）

A2A 的 Magpie 插件是 **由 Bun 宿主执行的 JavaScript/TypeScript 提供商脚本**，不是 WASM：

| 事实 | A2A 证据（`ba2afa3`） |
|---|---|
| 独立 Bun 宿主，下载/探测 Bun 1.4.2 | `desktop-tauri/src-tauri/server/src/server/core/plugin_host/script/bun.rs`（`VERSION = "1.4.2"`、`agent2api-bun:` 探测、启动超时） |
| 脚本模块由 Bun 进程加载并走 JSON 行协议 | `.../script/protocol.rs`、`.../script/host/main.mjs`、`.../script/host/wire.mjs`、`.../script/host/loader.mjs` |
| 庞大宿主 API 面（~30 个 `host/*.mjs`） | `host/{http2,fetch,websocket,login,login-policy,login-prompts,accounts,auth-record,models,model-records,catalog,images,gemini,opencode-v2,pi-adapter,usage-policy,concurrency,environment,local-process,…}.mjs` |
| 包可为 npm / github，含依赖与解包上限 | `.../script/packages.rs`（`MAX_PACKAGE_BYTES = 32MiB`、`MAX_UNPACKED_BYTES = 128MiB`、scoped npm 名校验）、`dependencies.rs`、`distribution.rs`、`download.rs` |
| 目录 feed + 更新评估 + 身份对账 | `.../script/catalog/{cache,refresh,types}.rs`、`updates.rs`、`identities.rs`、`storage.rs` |
| 类型判定（provider 类型） | `catalog/types.rs` `Entry::is_provider()`：`kind == "provider"` 且 `provider_verified` 或 `publisher ∈ {official, recommended}` 且有 providers |

因此 A2A 能「安装并运行」WorkBuddy 国内/国际版、小浣熊、Loomy、CodeArts 等喜鹊脚本，前提是 Bun 宿主 + 上表宿主 API + npm 依赖安装链路全部可用。

## 2. AIGX 现状（`main@51a76e427`）

### 2.1 已具备的插件中心生命周期（原生 WASM 与 QuickJS 任务脚本）—— 验收即可，不重复造

- 受信来源、目录快照、签名/摘要校验、权限集与审批记录、按版本安装/启用/停用/升级/回滚/卸载：`src/plugin_package/center.rs`、`src/plugin_package/center/{updatable,official_task,upstream_catalog}.rs`、`src/api/admin/plugin_catalog/center.rs`（`/api/plugins/sources*`、`/api/plugins/installs*`）。
- 精确包身份（archive/module sha256、source_id/source_revision、permissions_digest）与同版本不同来源/摘要不继承审批：`center.rs` `VersionRecord`/`ApprovalRecord` 与 `updatable::assess_install`（`identity_mismatch`、`snapshot_stale`、`untrusted_source` 等状态）。
- 安装/卸载后的界面以 `/api/plugins/installs` 服务端回执为准（前端 `api/pluginCenter.ts` `PluginInstall`）。
- 运行时装配：`src/plugin_package/runner_install.rs`（`runner_status` / `sync_plugin_global`），WASM 提供商插件与 `PackageKind::ScheduledTask`（QuickJS 任务脚本）走各自 supervisor。
- 上游新插件发现不写死名单：目录条目来自源快照（`snapshotEntries`/`CatalogEntry`），按 `Category` 分派。

### 2.2 喜鹊：目录只读，运行明确受阻（不是漏写，是刻意围栏）

| 位置 | 现状 |
|---|---|
| `src/plugin_package/magpie_catalog.rs` | 模块文档明言 "AIGX does not include a Magpie script host on this branch, so the catalog is read-only metadata"；每条 `blocked_reason = "script_host_unavailable"`、`aigx_install_supported = false`；feed URL 为编译期常量，API 不接受调用方 URL |
| 路由 `src/app/router.rs` | 仅 `GET /api/plugins/magpie/catalog`、`POST /api/plugins/magpie/catalog/refresh` |
| `src/plugin_package/magpie_provenance.rs` | 目录 selector / Git 修订 / 交付产物 / 安装实例 / 协议五层分离（脚手架，`#![allow(dead_code)]`） |
| `src/plugin_runtime/magpie_session.rs` + `magpie_identity_contract.rs` | 只验证外部「可信 launcher」签名的只读启动报告；模块注释：`Runtime admission stays blocked until a trusted launcher can bind both reports to a verified worker/package generation` |
| `src/plugin_runtime/supervisor/hosted_quickjs.rs` | 仅编译内置脚本 + 固定 fixture 的宿主冒烟测试 |
| `src/plugin_runtime/supervisor/manual_quickjs.rs` | 单次授权准入表，注释：`No registered authority or launcher in production; no HTTP/registry/scheduler caller. A custody approval or a disabled installation is never an execution grant.` |

### 2.3 未合 PR 核查

- `#162`（`feat/quickjs-admin-private-install-lifecycle`，+305/−61）只为**官方任务（QuickJS `scheduled_task`）**加「停用态私有安装」管理与回执；是任务脚本的安装门禁，不是喜鹊/Bun 脚本宿主。
- `#164/#166/#170/#172/#175/#176/#177/#178` 为 QuickJS 准入/代理/测试修补；`#198` 维护页快照展示；`#200` 账号回执。均不提供 Magpie 提供商脚本运行时。
- `2e47443` 在本仓 `git cat-file -t 2e47443` 不存在（仅其他 fork/补丁提及），不作为主线已有能力。

## 3. 差距矩阵

| 能力 | A2A ba2afa3 | AIGX 51a76e427 | 结论 |
|---|---|---|---|
| 原生 WASM 插件：受信来源/审批/安装/启停/升级/回滚/卸载 | （A2A 为另一套） | 有（2.1） | 已有，验收不重写 |
| QuickJS 任务脚本（`scheduled_task`）：安装/启停/升级/回滚/审批 | 有（part of task plugins） | 有（center + #162 门禁） | 已有 |
| **喜鹊提供商脚本运行时**（Bun 宿主、host API、npm 依赖） | 有 | **无** | **未支持**：需引入 Bun 兼容运行时与其 30+ 宿主 API；QuickJS（rquickjs）既无 Bun API 也无 npm 依赖链，且其 supervisor 当前只支持任务协议（onAction/onSchedule），无法承载 A2A `host/*.mjs` 的 provider 协议（http2/websocket/login/accounts/models…） |
| 按插件/版本安装喜鹊脚本 | 有 | 无 | 无运行时 → 保持 `aigx_install_supported=false`，不提供假安装 |
| 喜鹊目录可见但不可运行 | — | 有（`script_host_unavailable`） | 保持诚实围栏 |
| 喜鹊自定义源 | 有（目录 + github/npm 源） | 无（feed URL 固定） | 无运行时下暴露自定义源只会产生不可运行条目，列为未支持 |
| 已安装脚本清单 + 更新检查（供维护页 #30） | 有（`script::refresh_update_outcomes`） | **本 PR 新增** `src/plugin_package/script_inventory.rs` | 只列真实安装的 QuickJS 脚本（`scheduled_task`）；无脚本返回空表不造数；更新可用性取 `updatable::assess_install` 真实评估 |
| 新上游插件发现不写死名单 | 有 | WASM/任务脚本：来自源快照，按 category 分派，不写死 | 已有（喜鹊脚本同样只按目录展示） |

## 4. 本 PR 实际交付

- `src/plugin_package/script_inventory.rs`：共享给自动维护（任务 #30）的只读清单与更新检查：
  - `installed_scripts(&FileStore) -> Result<Vec<InstalledScript>>`
  - `installed_script_update_check(&FileStore, manual: bool) -> Result<Vec<ScriptUpdateOutcome>>`
  - 口径：只收 `package_kind == "scheduled_task"` 且已安装的激活版本；`available = updatable && update.is_some()`；`snapshot_stale/untrusted_source/identity_mismatch/...` 等未决状态写入该条 `error`，不冒充「已是最新」；空 registry 返回空表。
- `Registry::read_only`（`center.rs`）：供无需 artifact 文件的只读调用方使用（生产路径，非 `#[cfg(test)]`）。
- 只读影响面与脚本 HTTP 面：
  - `GET /api/plugins/installs/:plugin_id/impact`（`account_registry.rs`）返回绑定账号/公开别名/相关路由，只读；前端 `PluginCenter` 停用/卸载确认框（单条与批量）展示该影响面，读取失败只提示不阻断操作。
  - `GET /api/plugins/scripts/installed`、`POST /api/plugins/scripts/update-check`（`api/admin/plugin_catalog/scripts.rs`）：`script_inventory` 的管理员 HTTP 面，仅在 `sqlite-kv` 特性下提供。
- 身份与权限复核加固：`Registry::approve` 对已存在版本仅在 `source_id` + 归档/模块摘要 + 权限摘要 + 签名/验证状态全部一致且审批有效时视为幂等；同版本换来源或换字节返回 `VersionEvidenceConflict`，不继承原审批。
- 单元测试：脚本/非脚本过滤、候选版本与逐项错误、空 registry、同版本换来源/换字节不继承审批（`same_version_from_other_source_or_changed_bytes_never_inherits_approval`）；前端 `PluginCenter.test.tsx` / `pluginCenter.test.ts` 覆盖影响面渲染、校验、失败不阻断与刷新失败提示。

## 5. 仍未支持（明确报出）

- 喜鹊（Magpie）**提供商脚本**的安装与运行：WorkBuddy 国内版/国际版、小浣熊、Loomy、CodeArts 脚本版，以及 OpenCode/Pi/Magpie 社区脚本。
  - 注：CodeArts 在 AIGX 以原生 WASM 插件（`agent2api-wasm-codearts`）形态受支持，不走喜鹊脚本路径。
- Bun 运行时下载/探测、npm 依赖安装、A2A `host/*.mjs` 协议面、喜鹊自定义源、喜鹊脚本级权限审批（脚本级权限声明与当前 WASM 权限集不同源）。
- 结论：实现上述能力等价于嵌入/维护一个 Bun 兼容 JS 宿主与完整 provider 协议，属独立项目规模，且涉及外部二进制下载与供应链安全评审；本波不应以「目录可见」或假安装/假运行凑数。现有诚实围栏（`script_host_unavailable` + admission blocked）保留。
