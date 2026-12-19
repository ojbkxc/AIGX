# AIGX 插件 GA 兼容矩阵与证据（原包 / 喜鹊）

- 日期：2026-12-19（兼容清单与固定证据补齐；原 P8 交付 2026-12-18；同日复核合并波次）
- 基线：AIGX `1.0.235`（`02008f048d1874209ee7c83c60a93584b0bbe739`）；Agent2API `v3.7.2`（`d11b649bac0042cc5afbe8e0b36de5fedfd6f8db`）；Magpie 契约 `2cf5f35ef09add4d86eb5d5bdf613897b12688be`、社区清单 `e66e09178e9407326fd5fc881a0d1284f09badd0`
- 合并后复核：本地 main `5702d6993af07fa265d979a638559a30eb406ef0`（已合入 #25/#26/#27/#31/#32）；17 行四态（0/5/6/6）与各 lifecycle 步骤本次未变，理由见 §3.1。
- 机器可读数据：`frontend/src/lib/plugin-compatibility.json`（管理台兼容矩阵页直接渲染同一份 JSON）；固定上游清单与摘要：`tests/fixtures/plugin-compat-inventory.json`
- 管理台页面：`/plugin-compatibility`（兼容矩阵）、`/plugin-center`（插件总览统一状态）；侧栏管理员可见
- 口径：只记录固定原包/固定上游源码与 CI 可核对的事实。**预览、预登记、离线证据、单次内存 hook 都不等于安装、运行、登录、签到或路由通过。**

## 1. 四态结果与判定规则

| 结果 | 判定规则 | 当前数量 |
|---|---|---:|
| 通过 | 未改动原包的全部 7 个生命周期步骤（install/configure/run/upgrade/disable/uninstall/rollback）均显式 `passed` | 0 |
| 不适用 | 上游明确不支持该包形态，且必须有不支持依据的**原包来源证据**（`kind=source`）；无依据则记为阻塞 | 5 |
| 未验证 | 原包字节已固定，但生命周期未逐项实测；`partial` 仅显示为「仅离线证据」，不等于通过 | 6 |
| 阻塞 | 上游已拒绝该包，或缺少固定的原包字节与摘要（`manifest_only` / `sha256=null`）；本机无法验证 | 6 |

硬规则：

1. 不拿合成插件顶替原包。`inspection.scope=synthetic_fixture` 或证据 `scope=synthetic` 只作为离线自检，永远不能把行提升为「通过」。
2. 找不到原包或权限不足记为**阻塞**，不得写成未验证通过。
3. 「不适用」必须有原包依据（如 `magpie-session-title` 的清单与 A2A `loader.mjs` 源码）；否则归为阻塞（`missing_upstream_basis`）。
4. 页面中「仅离线证据」是 `partial` 的独立徽章，与「通过」分开显示。

## 2. 逐原包矩阵（17 行）

> 管理台页面对应 `frontend/src/lib/plugin-compatibility.json` 的 `rows` 与 `evidence`；下面摘要 SHA 均为完整摘要前缀（完整值在 JSON、页面展开详情与 `tests/fixtures/plugin-compat-inventory.json`）。证据 URL 为固定提交源码、固定 release 资产或具体 CI job（`ojbkxc/AIGX`）。喜鹊社区按类别给出代表样本行，完整 161 个包与 4 个 skill 的固定清单在 `tests/fixtures/plugin-compat-inventory.json`。

| # | 原包 / 族 | 版本 | 原包产物与摘要 | 上游结论 | 结果 | 证据（关键） | 阻塞 / 说明 |
|---|---|---|---|---|---|---|---|
| 1 | AtomCode `agent2api-wasm-atomcode` / Agent WASM | `0.1.0-beta.2` | release ZIP 已核验：ZIP `3a507e30…`，WASM `69079d0b…` | 格式支持 | **未验证**（configure/run 仅离线证据） | `atomcode-archive-ci`、`atomcode-account-ci`、`atomcode-cancel-ci`（run 50236310181）、`atomcode-offline-operator-ci`、`atomcode-sealed-receiver-ci`（run 50250406217） | install/upgrade/disable/uninstall/rollback untested；真实账号、登录、签到、模型同步、路由 untested |
| 2 | CodeArts `agent2api-wasm-codearts` / Agent WASM | `0.1.0-beta.1` | release ZIP 已核验：ZIP `ba0df16b…`（706,865 B），WASM `fbc3af1c…` | **拒绝**（退役 `credential.codearts-refresh.v1`） | **阻塞**（上游拒绝） | 上游依据 `a2a-wasm-manifest`、`codearts-manifest`；`codearts-archive-ci`、`codearts-release-asset`、`codearts-discovery-ci`（run 50209321672） | 上游 v3.7.2 已拒绝，不能宣称上游兼容；AIGX #25 在显式 provider 作用域策略下接受该包（CodeArts DPoP 刷新仍 fail-closed `codearts_refresh_unavailable`）；仅只读 init/无账号目录证据，不可提升 |
| 3 | WorkBuddy 国内版 `agent2api-wasm-workbuddy` / Agent WASM | `0.1.0-beta.1` | release ZIP 已核验：ZIP `d216c1fe…`（1,211,649 B），WASM `bb496ab5…` | **拒绝**（退役 `credentials.legacy-import.v1`） | **阻塞**（上游拒绝） | 上游依据 `a2a-wasm-manifest`、`workbuddy-manifest`；`workbuddy-release-asset`（含 ed25519 签名声明、21 项能力、`tasks.v1`、helper `desktop.credentials.workbuddy.v1`） | 上游 v3.7.2 拒绝；全部生命周期 untested；AIGX #25 在显式兼容策略下接受退役能力（不改变上游 rejected 结论）；签名公钥未在 AIGX 信任列表内，预览不得声称 verified |
| 4 | WorkBuddy 国际版 `agent2api-wasm-workbuddy-intl` / Agent WASM | `0.1.0-beta.1` | release ZIP 已核验：ZIP `f1952752…`（971,310 B），WASM `a012b215…` | **拒绝**（退役 `credentials.legacy-import.v1`） | **阻塞**（上游拒绝） | 上游依据 `a2a-wasm-manifest`、`workbuddy-intl-manifest`；`workbuddy-intl-release-asset`（20 项能力，无 `tasks.v1`，helper `desktop.credentials.workbuddy-intl.v1`） | 同上；全部生命周期 untested；AIGX #25 显式兼容策略接受退役能力，不代表上游兼容 |
| 5 | 小浣熊 Raccoon `agent2api-wasm-raccoon` / Agent WASM | `0.1.0-beta.1` | release ZIP 已核验：ZIP `ceb90c72…`（758,385 B），WASM `dac40c3d…` | **拒绝**（退役 `credentials.legacy-import.v1`） | **阻塞**（上游拒绝） | 上游依据 `a2a-wasm-manifest`、`raccoon-manifest`；`raccoon-release-asset`（23 项能力，helpers `desktop.credentials.raccoon.v1`、`desktop.refresh.raccoon.v1`） | 同上；全部生命周期 untested；外部登录 `mode=external` 所需 `callbackOrigin` 回环端口尚未提供（见 §3.1） |
| 6 | Loomy `agent2api-wasm-loomy` / Agent WASM | `0.1.0-beta.1` | release ZIP 已核验：ZIP `0727877e…`（588,245 B），WASM `800da96e…` | 格式支持（20 项能力均有效，无退役能力；helper `desktop.credentials.loomy.v1`） | **未验证** | 上游依据 `a2a-provider-format`、`loomy-manifest`；`loomy-release-asset`（`login.sms.v1` + `login.interaction.v1`，2 origins） | 全部生命周期 untested；AIGX WASM 宿主、登录/续期与目录刷新已随 #25/#27/#31 合入，但仍无真实账号与全步骤 CI 实测（§3.1） |
| 7 | DeepSeek Web `agent2api-wasm-deepseek-web` / Web WASM | `0.1.0-beta.1` | release ZIP 已核验：ZIP `ebe80068…`，WASM `52790e34…` | 格式支持 | **未验证** | `deepseek-web-archive-ci`（run 50204205845，17 项能力声明，`runtime_supported=false`） | 全部生命周期 untested；无隔离会话、登录、取消/关流验证 |
| 8 | AI Status Watch `agent2api-task-ai-status-watch` / QuickJS 脚本 | `1.0.0` | 原包源码已核验：`script.js` 31048 B，SHA-256 `a40a225d…` | 格式支持 | **未验证** | `ai-status-watch-script`、`ai-status-watch-manifest`、`quickjs-raw-original-ci`（run 50256124203） | 仅只读原始源码预览；不执行/不调度；全部生命周期 untested |
| 9 | AI Status Watch ZIP / QuickJS 任务 ZIP | `1.0.0` | **仅清单**（无固定 ZIP 摘要） | 格式支持 | **阻塞**（缺少固定原包字节与摘要） | `ai-status-watch-manifest`；上游 `a2a-task-import` | 未预览、untested；无固定字节不能验收 |
| 10 | Claude Code `agent2api-collector-claude-code` / 本机用量采集器 | `0.1.0` | **仅清单**（无固定 ZIP 摘要） | 格式支持 | **阻塞**（缺少固定原包字节与摘要；仅有合成样本） | `claude-code-manifest`、`claude-code-permissions`；`claude-code-synthetic-static-ci`（run 50261526757，**scoped synthetic**） | 合成样本静态预览不计入原包证据；无采集运行、无原包 ZIP |
| 11 | Magpie LiteLLM `magpie-provider-litellm` / 喜鹊提供商 | `0.1.5` | npm tarball 已核验：`2cf8727c…`；依赖 zod `4.6.7` `84efd155…` | 格式支持 | **未验证**（configure/run 仅离线证据） | `magpie-litellm-offline-ci`（run 50215652088）、`magpie-litellm-gateway-ci`（run 50196752703） | install/upgrade/disable/uninstall/rollback untested；AIGX 无 Bun/喜鹊脚本宿主；真实 SDK/供应商/登录/模型/签到/路由 untested |
| 12 | Magpie 社区 provider 代表 `@magpie-community/opencode-atomcode-auth` / 喜鹊提供商 | `0.3.5` | 固定源码树已核验：`a84464e5…`，47 文件 / 581,701 B | 格式支持（README 与源码清单；社区树共 67 个 provider 包） | **未验证** | 上游依据 `a2a-script-provider-loader`、`magpie-provider-contract`、`magpie-community-provider-listing`；`magpie-community-provider-source`（固定提交 `e66e0917…`） | 全部生命周期 untested；仅代表行，完整 67 包见 inventory fixture |
| 13 | Session Title `@magpie-community/middleware-session-title` / 喜鹊非提供商扩展（middleware 代表） | `0.2.1` | 固定源码树已核验：`191a9dcb…`，12 文件 / 204,735 B | **不支持**（middleware/page/options，无 provider；社区树共 23 个 middleware 包） | **不适用**（有上游原包依据） | 上游依据 `a2a-script-provider-loader`、`magpie-session-title-source`（固定提交 `e66e0917…`） | A2A script host 要求 provider；不进入首版。若依据缺失则必须记为阻塞 |
| 14 | Magpie hooks 代表 `@magpie-community/hooks-mail-watch` / 喜鹊非提供商扩展 | `0.1.0` | 固定源码树已核验：`3a5248d7…`，11 文件 / 108,362 B | **不支持**（`magpie.hooks`，无 provider；社区树共 6 个 hooks 包） | **不适用**（有上游原包依据） | 上游依据 `a2a-script-provider-loader`、`magpie-community-hooks-source`（固定提交 `e66e0917…`） | A2A script host 只注册 provider；全部生命周期 unsupported |
| 15 | Magpie tools 代表 `@magpie-community/tools-calc` / 喜鹊非提供商扩展 | `0.1.1` | 固定源码树已核验：`8ba88720…`，5 文件 / 36,275 B | **不支持**（tools 包，无 provider；社区树共 10 个 tools 包） | **不适用**（有上游原包依据） | 上游依据 `a2a-script-provider-loader`、`magpie-community-tools-source`（固定提交 `e66e0917…`） | 同上；全部生命周期 unsupported |
| 16 | Magpie agents 代表 `@magpie-community/agent-aemeath` / 喜鹊非提供商扩展 | `0.1.0` | 固定源码树已核验：`64a4833c…`，4 文件 / 27,309 B | **不支持**（`magpie.agent`，无 provider；社区树共 33 个 agent 包） | **不适用**（有上游原包依据） | 上游依据 `a2a-script-provider-loader`、`magpie-community-agents-source`（固定提交 `e66e0917…`） | 同上；全部生命周期 unsupported |
| 17 | Magpie pages 代表 `@magpie-community/page-agent-console` / 喜鹊非提供商扩展 | `1.3.13` | 固定源码树已核验：`3be5386d…`，601 文件 / 8,132,456 B | **不支持**（`magpie.page`，无 provider；社区树共 22 个 page 包） | **不适用**（有上游原包依据） | 上游依据 `a2a-script-provider-loader`、`magpie-community-pages-source`（固定提交 `e66e0917…`） | 同上；全部生命周期 unsupported |

### 2.1 生命周期明细（与 JSON 一致）

| 原包 | install | configure | run | upgrade | disable | uninstall | rollback |
|---|---|---|---|---|---|---|---|
| AtomCode | 未验证 | 仅离线证据 (partial) | 仅离线证据 (partial) | 未验证 | 未验证 | 未验证 | 未验证 |
| CodeArts | 未验证 | 未验证 | 仅离线证据 (partial) | 未验证 | 未验证 | 未验证 | 未验证 |
| WorkBuddy 国内版 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 |
| WorkBuddy 国际版 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 |
| 小浣熊 Raccoon | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 |
| Loomy | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 |
| DeepSeek Web | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 |
| AI Status Watch（JS） | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 |
| AI Status Watch（ZIP） | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 |
| Claude Code | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 |
| Magpie LiteLLM | 未验证 | 仅离线证据 (partial) | 仅离线证据 (partial) | 未验证 | 未验证 | 未验证 | 未验证 |
| Magpie 社区 provider 代表 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 |
| Session Title（middleware 代表） | 不适用 | 不适用 | 不适用 | 不适用 | 不适用 | 不适用 | 不适用 |
| Magpie hooks 代表 | 不适用 | 不适用 | 不适用 | 不适用 | 不适用 | 不适用 | 不适用 |
| Magpie tools 代表 | 不适用 | 不适用 | 不适用 | 不适用 | 不适用 | 不适用 | 不适用 |
| Magpie agents 代表 | 不适用 | 不适用 | 不适用 | 不适用 | 不适用 | 不适用 | 不适用 |
| Magpie pages 代表 | 不适用 | 不适用 | 不适用 | 不适用 | 不适用 | 不适用 | 不适用 |

> 注意：CodeArts 的 run(partial) 是上游拒绝前的只读发现证据；整行结果为阻塞，不得因某个 partial 步骤而显示通过。新增 5 个 Agent2Providers 原包中，只有 Loomy 通过 A2A v3.7.2 清单校验；其余 4 个（WorkBuddy 国内/国际、Raccoon、CodeArts）均因退役能力被上游拒绝。AIGX #25 已为这 4 个包提供显式本地兼容策略（见 `docs/PLUGIN-COMPAT-RUNTIME.md`），但上游状态与矩阵结果仍以「阻塞（上游拒绝）」为准，不写成上游兼容。

### 2.2 固定上游清单（`tests/fixtures/plugin-compat-inventory.json`）

该 fixture 是新增原包与喜鹊社区清单的固定常量来源，供后续测试与成员分支直接引用（不生成运行时代码）；所有摘要按文件原始字节计算。

**Agent2Providers `v3.5.0-beta.2`**（tag commit `694d5d95e2ad721dc0980bf114997d507e5997fa`，release 发布于 `2026-11-18T15:52:03Z`）：5 个 ZIP 均从 release 下载并用 `sha256sum --strict --check` 核对，且与 GitHub release API `digest` 一致；ZIP 内 `pack.json`、`wasm.json` 与 wasm 入口字节均已记录。

| 包 / 版本 | ZIP 字节 / SHA-256 前缀 | wasm 字节 / SHA-256 前缀 | 能力数 / 退役能力 | helpers | origins | A2A v3.7.2 清单审计 |
|---|---|---:|---|---|---:|---|
| `agent2api-wasm-workbuddy` `0.1.0-beta.1` | 1,211,649 / `d216c1fe…` | 1,182,724 / `bb496ab5…` | 21 / `credentials.legacy-import.v1` | `desktop.credentials.workbuddy.v1` | 6 | **rejected**（退役能力） |
| `agent2api-wasm-workbuddy-intl` `0.1.0-beta.1` | 971,310 / `f1952752…` | 907,987 / `a012b215…` | 20 / `credentials.legacy-import.v1` | `desktop.credentials.workbuddy-intl.v1` | 1 | **rejected**（退役能力） |
| `agent2api-wasm-raccoon` `0.1.0-beta.1` | 758,385 / `ceb90c72…` | 699,434 / `dac40c3d…` | 23 / `credentials.legacy-import.v1` | `desktop.credentials.raccoon.v1`, `desktop.refresh.raccoon.v1` | 1 | **rejected**（退役能力） |
| `agent2api-wasm-loomy` `0.1.0-beta.1` | 588,245 / `0727877e…` | 514,897 / `800da96e…` | 20 / 无 | `desktop.credentials.loomy.v1` | 2 | **format_supported** |
| `agent2api-wasm-codearts` `0.1.0-beta.1` | 706,865 / `ba0df16b…` | 606,258 / `fbc3af1c…` | 18 / `credential.codearts-refresh.v1` | 无 | 2 | **rejected**（退役能力） |

补充事实：

- 5 个包均声明 `protocol: 1`、`abi: 1`、`verified: false`、`memory_mib: 64`、`concurrency: 8`。发布 ZIP 内的 `pack.json` 带 `signature`（`algorithm: ed25519`、`keyId: official-2026`、`target: wasm32-unknown-unknown`）；固定提交源码里的 `wasm/<provider>/pack.json` 不含该签名（签名在发布构建时加入）。官方公钥未在 AIGX 信任列表内，因此 AIGX 预览不得把该内嵌签名显示为已验证；如 E2E 使用自定义源，需要独立可验证的 detached catalog 签名（`plugin-center` 已在 `tests/e2e/original-plugins.json` 采用临时 ed25519 密钥的同等做法，不声称上游发布者身份）。
- Agent2API v3.7.2 `manifest.rs` 的 `RETIRED_CAPABILITIES = ["credentials.legacy-import.v1", "credential.codearts-refresh.v1"]`（固定文件 SHA-256 `b9acbebd967934d3edba7c1e88472b581567a41a5a8e5d86398a7d512c103700`），在依赖/helper 校验之前直接拒绝。AIGX #25 已把这两个能力纳入 `src/plugin_runtime/policy.rs` 的显式 provider 作用域策略（CodeArts 三项仅允许 `codearts`；`credentials.legacy-import.v1` 仅允许 raccoon/autoclaw/autoclaw-intl/catpaw/workbuddy/workbuddy-intl）。这是本地兼容而非上游兼容：4 个 rejected 包的上游结论不变，不能写成「上游严格兼容」。
- 登录/续期能力线索：Loomy 使用 `login.sms.v1` + `login.interaction.v1` + helper `desktop.credentials.loomy.v1`（A2A 宿主 SMS 动作 `login.sms.send`/`login.sms.verify` 要求 `payload.methodIndex` 匹配当前登录任务）；Raccoon 使用 `login.interaction.v1` + `desktop.credentials`/`desktop.refresh` helpers（A2A 宿主在 `login.start` 的 `mode=external` 时注入 `callbackOrigin`）；WorkBuddy 国内/国际使用 `login.interaction.v1` + 各自 helper（国内额外 `tasks.v1`）；CodeArts 使用宿主管理 `login.codearts.v1`（browser 方法、`methodIndex=1`、本地回环 `/oauth/callback`、无 state 路径绑定回调）、`http.codearts-session.v1`/`sessions.v1`，且 WASM 内调用宿主方法 `credential.codearts.refresh`（对应退役能力 `credential.codearts-refresh.v1`）。以上为宿主侧能力约束；AIGX 宿主与账号登录/续期适配已随 #25/#27 合入（见 `docs/PLUGIN-COMPAT-RUNTIME.md`、GAP-MATRIX §5），具体登录界面仍在 WASM 包内，尚未做真实账号验收。

**Magpie 社区 `magpie-community/plugins`**（固定 commit `e66e09178e9407326fd5fc881a0d1284f09badd0`，提交时间 `2026-12-19T03:21:30Z`，tarball 快照）：

| 主类别 | 包数 | 说明 |
|---|---:|---|
| provider | 67 | 65 个 `@magpie-community/opencode-*-auth` + `inferyard` + `magpie-magnific-api`；providerIds 来自 `registry.json`，`antigravity` 由 README 补齐 |
| middleware | 23 | 22 个 `@magpie-community/middleware-*` + `gateway-agentcompass`（`magpie.middleware`） |
| hooks | 6 | 5 个 `gateway-*`（`magpie.hooks`）+ `hooks-mail-watch` |
| tools | 10 | `@magpie-community/tools-*` |
| agents | 33 | `@magpie-community/agent-*` |
| pages | 22 | `@magpie-community/page-*` |
| **合计** | **161** | 另含 4 个仅 `SKILL.md` 的 skills（`magpie-api/quota/sessions/setup`，无 `package.json`/版本，不计入包） |

- 19 个包具有多重核心角色（provider/middleware/hooks/tools/agent/page；`fingerprint` 另有 page+actions，合计 20 个含 actions/panels，如 `aelios` hooks+page、`company-guard` middleware+hooks+page、`memorysql` tools+hooks+page、`magnific-api` provider+tools、`atomcode` provider+page、`kimi-desktop` agent+page 等），fixture 为每个包记录 `primaryCategory` 与完整 `roles`。
- 分类以包名与 `package.json` 的 `magpie`/keywords 字段为准，并用 `registry.json` 核对。`registry.json` 覆盖 159 个包，缺 `antigravity`（`opencode-antigravity-auth`）与 `block-patterns`（`middleware-block-patterns`）；其 `kind` 粒度较粗，6 个 `magpie.hooks` 包（`aelios`/`mail-watch`/`notify`/`nowledge-mem`/`powercontext`/`respire-memory`）被标成 `middleware`，主类别仍以 `package.json` 为准（fixture `classification.registryKindMismatches` 已列出）。README 表格并非完整清单（25 个目录未出现在任何 README 表格中，含 10 个 provider 目录），因此不以 README 行数作为包数。
- 固定 tarball：`.../tar.gz/e66e0917…` 共 19,230,962 B，SHA-256 `243a95d1dac7f91c1b062a770bd66b77820800a7cdb478a1c79b7047d6f3f6bb`（对同一 codeload URL 重新下载核对）；`antigravity` 的 providerId 由 README 表格补齐为 `antigravity`（`registry.json` 缺该包）。
- 每个包记录 `dir`、`name`、`version`、`primaryCategory`、`roles`、`providerIds`、`packageJsonSha256`、`fileCount`、`bytes`、`treeSha256` 与固定提交 `sourceUrl`/`packageJsonUrl`。`treeSha256` 算法：目录内全部普通文件按相对 POSIX 路径升序，拼接 UTF-8 行 `<file_sha256>  <bytes>  <relative_path>\n`（字段间两个空格）后取 SHA-256；skill 使用同一算法。
- 上游不支持依据：A2A v3.7.2 `loader.mjs` 的 script host 只调用 provider 配置/请求头 hook 且要求注册 provider；Magpie middleware/hooks/tools/agents/pages 均不是 provider 包，因此这 5 类代表行记为 `unsupported`（不适用）；喜鹊 provider 代表行记为 `format_supported`（未验证，需脚本宿主实现后实测）。

## 3. 本机/环境阻塞事实

- 仓库不 vendor Agent2API v3.7.2 源码与固定原包字节；本机 `D:/GitHub/Agent2API` 为 v3.5.1，不含 `d11b649`；本次复核在临时目录 `D:/tmp/aigx-plugin-compat/upstream` 下载并核对了 5 个 ZIP 与 Magpie tarball（不入库，摘要与重新下载一致）。任何「本机离线原包验收」都缺少仓库内原包字节，必须由联网 CI 或运维提供已验摘要的离线包。新增 5 个 Agent2Providers 原包与喜鹊社区快照已固定到 `tests/fixtures/plugin-compat-inventory.json`（字节/摘要/能力声明），但仓库仍不存放 ZIP/tarball 字节。
- Agent2API v3.7.2 已拒绝 CodeArts（退役 `credential.codearts-refresh.v1`）、WorkBuddy 国内/国际与小浣熊（退役 `credentials.legacy-import.v1`）；这 4 个包的上游结论保持 rejected。AIGX #25 已在 `src/plugin_runtime/policy.rs` 中按 provider 作用域显式接受这两个退役能力（本地兼容，不宣称上游兼容）；这 4 行在矩阵中仍为「阻塞（上游拒绝）」。只有 Loomy 通过 v3.7.2 清单校验，但其全部生命周期仍 untested。
- AIGX 已随 #25 合入 WASM 插件宿主能力（`src/plugin_runtime/host.rs`、`policy.rs`、`codearts_host.rs`、`desktop_credentials.rs` 等）与 #26 原包生命周期 E2E 脚本；随 #27/#31/#32 合入账号登录/续期、模型目录刷新/断流、签到能力分类。Magpie 社区脚本宿主（#28）尚未合入。页面仍只把预览/预登记/离线证据与真实安装/运行/签到/转发分开显示，不以脚本或单测存在替代 CI 验收。

### 3.1 合并后本地兼容实现与剩余阻塞（2026-12-19）

本地 main `5702d6993` 已合入以下兼容波次；矩阵四态（0/5/6/6）保持不变，原因是没有新增「全部 7 步 passed」或真实账号/全步骤 CI 记录：

| 波次 | 合并提交 | 已落地 | 仍未验证/阻塞 |
|---|---|---|---|
| #25 WASM 宿主 | `9c535719f`（分支提交 `22c48692d`） | `policy.rs` 显式接受两个退役能力（provider 作用域）；宿主方法（clock/http/state/session/ledger/settings/catalog/lock/resources/protocol/native helpers/desktop credentials/codearts）；`docs/PLUGIN-COMPAT-RUNTIME.md` | CodeArts DPoP 刷新未启用（固定 `codearts_refresh_unavailable` fail-closed）；Raccoon `mode=external` 缺 `callbackOrigin`；desktop credential 读取器仅 workbuddy/workbuddy-intl/raccoon/loomy；catalog/account 状态为进程内；未做真实账号运行 |
| #26 原包生命周期 E2E | `4fdbe13d8`（`a2386af3a`、`2cd49421c`） | `tests/e2e/original-plugins.json` 哈希与 fixture 一致；verify/approve/enable/disable/re-enable/uninstall + 卸载后 login fail-closed；runner assembly 单测 | 仅 `workflow_dispatch` + `plugin_original_e2e` 真跑（需固定 ZIP）；本次复核无该 CI 运行记录；真实原包只发布单版本，升级/回滚 SKIP（合成包覆盖）；临时 ed25519 detached 签名不代表上游发布者身份 |
| #27 账号登录/续期 | `64517c55a`（分支提交 `42a1d661d`） | `login-methods` 安全投影、`import`（manual/desktop）、`step` 的 submit/poll/callback/sms_send/sms_verify、renew 自更新与 revision/generation fence、服务端 sealed 凭据引用；前后端测试 | 未做真实账号与真实上游登录/续期验收；凭据信封/过期与撤销 fencing 仅由单测/e2e 桩覆盖 |
| #31 模型目录/断流 | `f1f508e59`（分支提交 `a211cf54f`） | `models.refresh` + 有界 `models.list` 回退、WorkBuddy account-scoped union 补充读取、固定错误码（`not_refreshed`/`incomplete` 及 `syncFailureCodes`）、新限额（1024 模型 / 512 B id / 256 KiB / 1024 别名 / 4096 revision）、桥接拒绝无终止标记的流 | 未对真实上游账号做目录同步；别名/定价/发布链路仍按原结论；e2e 仅截断流桩 |
| #32 签到/任务能力 | `5702d6993`（分支提交 `259b03e37`） | 签到 vs `claim.*`/`tasks.v1`/只读状态查询分离；claims/tasks-only 不当作签到、不派发/不自动排程；从已批准安装版本读取 manifest 能力；移除 CodeArts 硬编码 `upstream_rejected`；按 sealed 账号解析 provider/account/generation/source-lock；单账号损坏隔离；管理台 zh/en/zh-Hant | 真实上游签到未验收；自动签到默认关闭，需显式开启；未做真实账号端到端 |

> Magpie 社区脚本宿主（#28）与 `feat/plugin-compat-ui`（`54043ace1`，新证据类别展示）在本次复核时仍未合入本地 main。verifier 需在隔离环境用固定 ZIP/tarball 与真实后端跑 CI；矩阵状态以 CI 结果为准，不以脚本存在或单测通过替代。
- 旧的 `docs/MAGPIE-PLUGIN-PARITY.md` 与 `MAGPIE-VERIFY-REPORT-2026-11-22.md` 记录的是 v1.0.84 时代旧 `/api/plugins/scripts/*` 生产快照与单 Bun 宿主（该端点已删除），仅作历史参考，不作为当前能力或可用工具。

## 4. 管理台统一状态与只读端点

兼容矩阵页（`/plugin-compatibility`）读取前端固定 JSON；插件总览页（`/plugin-center`）只读聚合下列真实管理端点，每个端点独立显示分类，不把失败当作空列表：

| 端点 | 所属交付线 | 总览用途 | 响应缺失时的分类语义 |
|---|---|---|---|
| `GET /api/plugins/sources` | P2 插件中心 | 源、修订、目录快照 | 404=后端未接入；503=当前部署未启用；其他=读取失败 |
| `GET /api/plugins/installs` | P2 插件中心 | 安装记录、`runner_attached`、`runtime_authorized`、生命周期状态 | 同上；`approved` 永远显示为「已批准安装 · 未启用」；`enabled` 在运行器未授权时显示「已批准启用 · 运行器未就绪（不参与路由）」 |
| `GET /api/plugins/provider-accounts` | P4 供应渠道账号 | 账号状态（pending_login/active/disabled/revoked）、凭据元数据、`dispatch.eligible/reason` | 同上；被排除原因链接到 `/channels?tab=provider-accounts` |
| `GET /api/plugins/checkins` | P5 上游签到 | capability.state/reason、plan.auto_enabled（默认关闭）、latest 状态/查证、host_available、与客户签到分离标记 | 同上；unsupported 明确显示「不支持签到（不适用，不当作失败）」，查证不等于签到成功 |
| `GET /api/plugins/accounts/pre-enrollments` | P6/P7 模型与账号 | 预登记账号、撤销状态、原包锁定摘要 | 同上（当前 main 为本地单实例 SQLite 开关，禁用返回 503） |
| `GET /api/plugins/accounts/pre-enrollments/:id/catalog` | P6/P7 模型与路由 | 审核/同步状态、发布阻塞、逐模型 `route_preflight`、已发布/客户可见模型 | 每个账号独立读取（首屏最多 32 个活跃账号，其余标记「部分账号未读取」而非静默截断）；被排除原因链接到 `/channels?tab=plugin-accounts`；兼容 main 旧响应（无 state/sync_state 时按字段存在情况展示，不伪造已发布） |
| `GET /api/plugins/package/source-locks` | 既有离线证据 | 来源固定记录数/明细 | 同上 |

页面透明列出以上端点及实时分类（「状态来源与接口」折叠区）。

> 合并后新增/扩展端点（#27/#32）：`GET /api/plugins/provider-accounts/:id/login-methods`、`POST /api/plugins/provider-accounts/:id/import`，以及 `sessions/:session_id/step` 的 `submit|poll|callback|sms_send|sms_verify` 动作；`/api/plugins/checkins/accounts/:id/capability` 等签到能力端点已在 main。完整路由以 `src/app/router.rs` 为准，摘要见 `docs/PLUGIN-GA-GAP-MATRIX.md` §5。

### 4.1 统一状态与下一步链接（`frontend/src/lib/pluginStatus.ts`）

所有页面共用同一份状态字典与可行动链接，不在前端从预览/草稿推导启用：

- 待审核/已批准安装 → 「已批准安装 · 未启用」，绝不显示「已启用」；运行器未授权时 `enabled` 也显示「运行器未就绪（不参与路由）」。
- 派发/路由/发布阻塞原因（`login_pending`、`credential_expired`、`model_not_approved`、`review_revoked`、`alias_binding_missing`、`account_binding_mismatch`、`catalog_stale`、`not_published`、`publication_stale`、`publication_blocked`、`runner_unavailable` 等）均映射到修复页面：
  - `/channels?tab=provider-accounts`（插件账号）
  - `/channels?tab=plugin-accounts`（预登记/签到/模型审核）
  - `/settings?tab=about&section=settings-sec-maintenance`（插件中心）
  - `/routing`（路由网络）
- 签到能力：`supported/unsupported/unknown` 与原因文案分开显示；`unsupported` 不当作失败；`unknown` 不自动发起。
- 兼容矩阵四态与生命周期步骤独立徽章（通过 / 不适用 / 未验证 / 仅离线证据 / 阻塞）。

## 5. 测试与 fixture

- 单测：
  - `frontend/src/lib/pluginCompatibilityMatrix.test.ts`：17 行四态数量（0/5/6/6）、partial 不等于 passed、上游拒绝/缺原包字节为 blocked、不适用必须有来源依据、合成样本不能提升为通过、证据链接仅 https；并覆盖 WorkBuddy 国内/国际、Raccoon 为 blocked/upstream_rejected，Loomy 与喜鹊 provider 代表为 unverified，喜鹊 hooks/tools/agents/pages 为 not_applicable。
  - `frontend/src/lib/plugin-compatibility.test.ts`：固定证据与产物校验；新增 `kind=release` 固定 release 资产证据（`ProvidersPlugin/Agent2Providers` v3.5.0-beta.2）与 `source_bytes_verified` 的 `source_tree` 产物类型（喜鹊社区固定源码树）。
  - `frontend/src/pages/PluginCompatibilityMatrix.test.tsx`：页面渲染 17 行四态徽章、阻塞文案、合成样本提示与证据链接。
  - `frontend/src/lib/pluginStatus.test.ts`：安装状态不把 approved 显示为启用、原因→下一步链接、zh/en/zh-Hant 状态词条完整。
  - `frontend/src/pages/PluginOverview.test.tsx`：stateful fetch fixture 覆盖全部 7 个只读端点；验证同一状态跨分区一致、404/503/500 分类不当作空、刷新重读、待审核不显示启用。
- Playwright e2e（`frontend/e2e/`，本地 `npm run test:e2e`，不跑 cargo）：
  - `plugin-compatibility-matrix.spec.ts`：真实静态页面渲染矩阵（含移动端与英文）。
  - `plugin-overview.spec.ts`：真实管理页面对 API 桩的状态分类/下一步链接/响应式。
  - `plugin-admin-flow.spec.ts`：stateful mock 驱动管理页面流（添加/固定来源 → 插件源配置与批准安装 → 账号登录 → 真实预登记页面 → 签到/同步 → 审核发布 → 撤销账号/升级回滚/停用/撤销预登记）。来源固定、预登记、模型草稿入口与撤销均走真实页面按钮；插件中心/插件账号/签到/模型审核页面已在本地 main，但仍以同源 `fetch` 走 stateful mock 端点推进，并逐步由真实页面状态断言。最终验收须由 lead/verifier 用真实后端+隔离上游复跑；mock 不作为最终验收。
  - 既有 `plugin-account-pre-enrollment.spec.ts`、`plugin-preview.spec.ts` 继续覆盖预登记与离线预览页面。本机用系统 Chrome 时 Playwright 无法读取 multipart `fetch` 请求体（既有 `plugin-preview.spec.ts` 同现），应使用 Playwright 自带 Chromium（CI 默认）运行。
- 合并后实现证据（2026-12-19）：`docs/PLUGIN-COMPAT-RUNTIME.md`（#25 WASM 宿主与 CodeArts 显式兼容）、`docs/PLUGIN-COMPAT-ORIGINALS-E2E.md` + `tests/e2e/original-plugins.json`（#26，5 个原包 ZIP/wasm 摘要与 fixture 一致）、#27 登录/续期、#31 catalog/断流、#32 签到分类（摘要见 GAP-MATRIX §5）。原包 E2E 仅由 `workflow_dispatch` 的 `plugin_original_e2e` 下载固定 ZIP 后运行；本次复核未记录该 CI 运行，故矩阵 lifecycle 仍保持原状态，不把脚本存在写成通过。
- fixture 说明：总览单测使用固定隔离数据（账号 `acct-1/acct-2`、预登记 UUID `…0001`、模型 `Claude/Model`、原包 `agent2api-wasm-atomcode@0.1.0-beta.2`）；e2e 使用内存响应桩，不触生产、不访问外部网络。兼容清单 fixture `tests/fixtures/plugin-compat-inventory.json` 固定 5 个 Agent2Providers 原包（release/ZIP/wasm/清单/能力/上游审计）与 161 个喜鹊社区包 + 4 个 skill（源码树摘要、类别、角色、providerIds、registry/README 覆盖与分类差异），并记录 #31 的模型目录限额/错误码口径（`implementationBaselines.modelCatalog`：1024 模型、512 B model id、256 KiB 总字节、1024 别名、revision 4096；新增错误码 `not_refreshed`/`incomplete` 及完整 `syncFailureCodes`/语义；`integratedOnMain=f1f508e59`）。固定上游文件还包括 A2A v3.7.2 `manifest.rs` SHA-256 `b9acbebd…` 与 Magpie 社区 tarball `243a95d1…`（19,230,962 B）。#25/#26/#27/#28/#29/#30 的测试与验收可直接引用其中常量，来源与算法见文件内 `sources` / `digestAlgorithms`。

## 6. 未集成接口与阻塞（供集成/验收）

- 总览读取的 P2/P4/P5/P6/P7 端点已在本地 main `5702d6993` 合入（#25/#26/#27/#31/#32）；页面按接口契约逐端点容错（404 显示「未接入」）。管理台矩阵/总览的新类别与证据展示仍由 `feat/plugin-compat-ui`（`54043ace1`）扩展，本次复核时尚未合入。
- P8 既有页面（`PluginCenter.tsx`、`PluginOverview.tsx`、`PluginProviderAccounts.tsx`、`PluginCompatibilityMatrix.tsx`、`PluginAccountPreEnrollments.tsx`、`Gateways.tsx`、`Maintenance.tsx` 等）已在 main；本波未改这些页面实现，后续可直接引用 `lib/pluginStatus.ts` 的同一状态字典与下一步链接（集成点）。
- 真实后端完整链路（添加源→批准安装→账号授权→签到/同步→审核发布→客户 API/网页真实调用→撤销/回滚）所需的 WASM 宿主与固定原包 E2E 脚本已随 #25/#26 合入；本机仍缺原包字节且不跑 cargo，故本次只做清单/文档/夹具复核。最终验收须在隔离环境以真实后端 + 隔离上游按 `workflow_dispatch` 固定 ZIP 实跑。
- 新增证据类型约定（供管理台/成员分支同步）：`evidence.kind=release` 且 `scope=original` 表示固定 GitHub release 资产（`commit` 为 tag 指向的提交，URL 为 release 下载地址）；`artifact.kind=source_tree` 且 `status=source_bytes_verified` 表示固定提交的喜鹊社区源码树摘要（`sha256` 为 `treeSha256`，`bytes` 为目录总字节）。`pluginCompatibilityMatrix.ts` 的四态判定无需改动；`PluginCompatibilityMatrix.tsx` 可为 `source_tree`/`release` 增加展示文案（管理台分支 #29 负责）。
- 本文件与基线的 `docs/PLUGIN-GA-GAP-MATRIX.md` 保持同一事实口径；缺口汇总仍以该文档（含 §5 合并后复核）为准。
