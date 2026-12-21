# 插件中心与喜鹊（Magpie）运行时 —— A2A 契约与 AIGX 当前状态

- 基线：AIGX `main@51a76e427`；本波成果已合入集成分支 `feat/a2a-wave-integration`（含本任务 #240 `feat/a2a-magpie-runtime` 与 #246/#38 自动维护接桥）。参考 A2A `ba2afa3`（只读 `git show`）。
- 目标（任务 #31）：统一插件页内补喜鹊包受信来源、权限审批、隔离运行、按插件/版本安装、启停、升级、回滚、卸载；自定义源；精确包身份；来源/权限变化重新核对；不把「目录可见」算成「可运行」。
- 口径：本文件区分**已落地**与**未落地**；未落地的喜鹊脚本能力不会写成已完成，目录可见不等于可运行。

## 0. 当前完成度（2026-12-22，基于 `feat/a2a-wave-integration`）

### 0.1 已落地

**A. 原生 WASM 提供商插件与 QuickJS 任务脚本（`scheduled_task`）的插件中心**

- 受信来源/目录快照/签名与摘要校验/权限集审批/按版本安装、启用、停用、升级、回滚、卸载**真执行**：`src/plugin_package/center.rs`、`center/{updatable,official_task,upstream_catalog}.rs`、`src/api/admin/plugin_catalog/center.rs`（`/api/plugins/sources*`、`/api/plugins/installs*`）；生命周期 API 变更后调用 `runner_install::sync_plugin_global` 装配/撤下 runner，同步失败回滚安装元数据（`restore_after_runner_sync_failure`）。
- 真执行 e2e：`tests/e2e/plugin-lifecycle.mjs`（loopback 合成源 + 可选固定原包，驱动真实 plugin-center / provider-account / model-sync / check-in API；原包只做校验/审批/装配，不请求上游）。
- 隔离运行：WASM 与 QuickJS 任务脚本各走自己的 supervisor（`src/plugin_package/runner_install.rs`、`src/plugin_runtime/supervisor/*`）；单个插件超时/崩溃/升级失败只影响该插件装配，原生渠道与其它账号不经过插件中心表，不受牵连。
- 精确包身份与来源/权限变化复核：
  - `Registry::approve` 审批绑定 `source_id` + archive/module `sha256` + `permissions_digest` + signature/verification 状态；同版本换来源（即便字节相同）或换字节/改权限摘要返回 `VersionEvidenceConflict`，**不继承原审批**（#240 加固 + 回归测 `same_version_from_other_source_or_changed_bytes_never_inherits_approval`）。
  - 权限变化：新版本权限摘要与已有版本不同必须显式 `confirm_permission_change`，并记录 `permission_change_from`（`approval_permission_change_and_lifecycle_rollback_are_revision_protected`）。
  - 生命周期/装配复核：`enable/upgrade/rollback` 与 `runner_install` 装配前调用 `check_approval`；权限摘要漂移 → `PermissionChangeRequiresApproval`，归档/模块摘要或签名/验证状态漂移 → `ApprovalStale`（#240 新增直接回归测 `check_approval_blocks_permission_drift_and_tampered_package_identity`）。
  - 更新评估：`updatable::assess_install` 要求来源仍受信、快照未过期、身份匹配；`snapshot_stale`/`untrusted_source`/`identity_mismatch`/`current_unverified` 等未决状态写入脚本清单该条 `error`，不冒充「已是最新」。
  - 边界（未覆盖，如实标注）：修改来源配置（例如从自定义源移除 trusted key）本身不会主动触发已装配 runner 的重新核对；复核发生在审批、预览、生命周期动作、runner 装配（下次同步/重启）与更新评估时。被安装记录引用的源仍被 `remove_source` 拒绝移除。
- 停用/卸载影响面预览（对账号/公开别名/路由）：#240 新增 `GET /api/plugins/installs/:plugin_id/impact`（只读）与前端 `PluginCenter` 停用/卸载确认框（单条与批量）展示绑定账号、公开别名、相关路由；影响面读取失败只提示、不阻断操作；新增「确认停用」二次确认；操作已成功但列表刷新失败时明确提示「插件操作已完成，但列表刷新失败，请重新加载。」。

**B. #240（本任务 PR，已合入集成分支）交付**

- `src/plugin_package/script_inventory.rs` + 管理员 HTTP：`GET /api/plugins/scripts/installed`、`POST /api/plugins/scripts/update-check`；只列真实已安装的 QuickJS `scheduled_task` 脚本；空表不造数；`sqlite-kv` 门控。
- `GET /api/plugins/installs/:plugin_id/impact` + 前端接入（见 A 末条）。
- 审批身份绑定加固、脚本 HTTP 与影响面测试、static 同源重建、zh-Hant 12 键译文（基线保持 2061 不增长）。
- 文档：本文件。

**C. #246/#38（已合入集成分支，非本任务 PR）**

- `src/plugin_package/installed_script_check.rs` 接 `script_inventory::installed_script_update_check`；无 `sqlite-kv` → `NotConnected`；真实安装 scheduled_task 的集成夹具与自动维护 e2e。

### 0.2 未落地（不得算作完成）

- 喜鹊（Magpie）**提供商脚本**的安装/启用/停用/升级/回滚/卸载**真执行**：WorkBuddy 国内版/国际版、小浣熊、Loomy、CodeArts 脚本版，以及 OpenCode/Pi/Magpie 社区脚本。
  - 注：CodeArts 在 AIGX 以原生 WASM 插件（`agent2api-wasm-codearts`）受支持，走原生插件路径，不是喜鹊脚本。
- Bun 1.4.2 下载/探测、`host/*.mjs` ~30 个宿主 API 协议、npm/github 包与依赖安装（32MiB/128MiB 上限等）。
- 喜鹊自定义源（github/npm/目录 URL）；当前 feed URL 为编译期常量，API 不接受调用方 URL。
- 喜鹊脚本级权限审批（脚本权限声明与 WASM/任务脚本权限集不同源）。
- 上述未落地能力保留诚实围栏：`blocked_reason = "script_host_unavailable"`、`aigx_install_supported = false`、`magpie_session` admission blocked、`manual_quickjs` 无生产授权。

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

## 2. AIGX 现状

### 2.1 插件中心生命周期（原生 WASM 与 QuickJS 任务脚本）—— 已存在并验收/加固

- 见 §0.1 A：受信来源、目录快照、签名/摘要校验、权限集与审批、按版本安装/启停/升级/回滚/卸载真执行、runner 装配与失败回滚。
- 精确包身份与审批记录：`center.rs` `VersionRecord`/`ApprovalRecord`；`updatable::assess_install` 状态（`identity_mismatch`、`snapshot_stale`、`untrusted_source`、`current_unverified` 等）。
- 界面以 `/api/plugins/installs` 服务端回执为准（`frontend/src/api/pluginCenter.ts`），影响面预览走 `GET /api/plugins/installs/:plugin_id/impact`。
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

### 2.3 开工前未合 PR 核查（结论不变）

- `#162`（`feat/quickjs-admin-private-install-lifecycle`，+305/−61）只为**官方任务（QuickJS `scheduled_task`）**加「停用态私有安装」管理与回执；是任务脚本的安装门禁，不是喜鹊/Bun 脚本宿主。
- `#164/#166/#170/#172/#175/#176/#177/#178` 为 QuickJS 准入/代理/测试修补；`#198` 维护页快照展示；`#200` 账号回执。均不提供 Magpie 提供商脚本运行时。
- `2e47443` 在本仓 `git cat-file -t 2e47443` 不存在（仅其他 fork/补丁提及），不作为主线已有能力。

## 3. 差距矩阵

| 能力 | A2A ba2afa3 | AIGX（本波后） | 结论 |
|---|---|---|---|
| 原生 WASM 插件：受信来源/审批/安装/启停/升级/回滚/卸载真执行 | （A2A 为另一套） | 有（§0.1 A） | 已有 + 本波验收/加固 |
| QuickJS 任务脚本（`scheduled_task`）：安装/启停/升级/回滚/审批/装配 | 有（part of task plugins） | 有（center + #162 门禁 + runner_install） | 已有 |
| 同版本不同来源/摘要不继承审批 | 有（身份对账） | 有（#240 加固 + 回归测） | 已落地 |
| 停用/卸载影响面预览（绑定账号/公开别名/路由） | — | 有（#240 impact + 前端确认框） | 已落地（原生/QuickJS 插件） |
| 已安装脚本清单 + 更新检查（供维护页 #30） | 有（`script::refresh_update_outcomes`） | 有（#240 `script_inventory` + `scripts/*` HTTP；#246/#38 接桥） | 已落地 |
| **喜鹊提供商脚本运行时**（Bun 宿主、host API、npm 依赖） | 有 | **无** | **未支持**：QuickJS（rquickjs）无 Bun API 与 npm 依赖链，supervisor 只承载任务协议（onAction/onSchedule） |
| 按插件/版本安装喜鹊脚本（安装/启停/升级/回滚/卸载） | 有 | 无 | **未落地**：无运行时 → 保持 `aigx_install_supported=false`，不提供假安装 |
| 喜鹊目录可见但不可运行 | — | 有（`script_host_unavailable`） | 保持诚实围栏 |
| 喜鹊自定义源（github/npm/目录） | 有 | 无（feed URL 固定） | **未落地**：无运行时下暴露只会产生不可运行条目 |
| 喜鹊脚本级权限审批 | 有（脚本权限声明） | 无 | **未落地**：脚本权限声明与 WASM/task 权限集不同源 |
| 新上游插件发现不写死名单 | 有 | WASM/任务脚本：来自源快照，按 category 分派 | 已有（喜鹊脚本同样只按目录展示） |

## 4. 本任务（#240）实际交付明细

- `src/plugin_package/script_inventory.rs`：共享给自动维护（#30/#38）的只读清单与更新检查：
  - `installed_scripts(&FileStore) -> Result<Vec<InstalledScript>>`
  - `installed_script_update_check(&FileStore, manual: bool) -> Result<Vec<ScriptUpdateOutcome>>`
  - 口径：只收 `package_kind == "scheduled_task"` 且已安装的激活版本；`available = updatable && update.is_some()`；未决评估状态写入 `error`，不冒充「已是最新」；空 registry 返回空表。
- `Registry::read_only`（`center.rs`）：生产路径只读调用入口（非 `#[cfg(test)]`）。
- HTTP 面（`sqlite-kv` 门控，管理员鉴权）：
  - `GET /api/plugins/installs/:plugin_id/impact`：绑定账号/公开别名/相关路由，只读。
  - `GET /api/plugins/scripts/installed`、`POST /api/plugins/scripts/update-check`。
- 前端：`pluginInstallImpact` 严格校验响应；`InstallImpactNotice` 接入单条与批量停用/卸载确认框；新增「确认停用」；刷新失败显式提示；`PluginCenter.tsx`/`pluginCenter.ts` 测试与 e2e mock/spec 同步；static 重建、zh-Hant 译文。
- 审批身份加固：`Registry::approve` 幂等需 `source_id` + archive/module `sha256` + `permissions_digest` + signature/verification 全一致且 `approval_valid`；否则 `VersionEvidenceConflict`。
- 回归测试：`script_inventory`（过滤/候选/错误/空 registry）、`same_version_from_other_source_or_changed_bytes_never_inherits_approval`、`check_approval_blocks_permission_drift_and_tampered_package_identity`；前端 `PluginCenter.test.tsx` / `pluginCenter.test.ts`（影响面渲染、校验、失败不阻断、刷新失败提示）。

## 5. 仍未支持（明确报出）

- 喜鹊（Magpie）提供商脚本的安装、运行与完整生命周期（安装/启停/升级/回滚/卸载），含 WorkBuddy 国内/国际版、小浣熊、Loomy、CodeArts 脚本版与社区脚本。
  - 注：CodeArts 在 AIGX 以原生 WASM 插件（`agent2api-wasm-codearts`）形态受支持。
- Bun 运行时下载/探测、npm 依赖安装、A2A `host/*.mjs` 协议面、喜鹊自定义源、喜鹊脚本级权限审批。
- 结论：实现上述能力等价于嵌入/维护一个 Bun 兼容 JS 宿主与完整 provider 协议，属独立项目规模，且涉及外部二进制下载与供应链安全评审；本波不以「目录可见」或假安装/假运行凑数。现有诚实围栏（`script_host_unavailable` + admission blocked）保留。
