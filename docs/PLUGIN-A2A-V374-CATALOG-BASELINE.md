# A2A v3.7.4 官方目录与插件来源基线（只读快照）

**这份文档只固定「上游发布了什么」。** 它不声称任何一行已经通过 AIGX 的签名、安装、运行、账号、路由或计费验收；这些门槛仍以 [A2A v3.7.3 覆盖门槛](PLUGIN-A2A-V373-COVERAGE.md) §2/§4 和 [GA 验收](PLUGIN-GA-ACCEPTANCE.md) 为准。

- 上游基准：[Agent2API v3.7.4](https://github.com/aimod-cc/Agent2API/releases/tag/v3.7.4)，提交 `ba2afa31f8b6f81df4b37682f774e7399563aa49`（published `2026-12-19T19:10:23Z`）。上一版 v3.7.3 `f1f77a082ddfc76733e9c6980f1136a9388bad84`，再前 v3.7.2 `d11b649bac0042cc5afbe8e0b36de5fedfd6f8db`。
- AIGX 核对基准：main [`01f716f8d`](https://github.com/ojbkxc/AIGX/commit/01f716f8d61ce66944378797562f19ca21266875)（2026-12-20 04:26 UTC+8，版本号仍为 `1.0.236`；已发布 tag `v1.0.236` 指向 `e2c94bba7`，只作参照）。
- 目录快照取样窗口：**2026-12-19 21:50–21:53 UTC（2026-12-20 05:50–05:53 UTC+8）**。CDN 索引独立于 A2A tag 更新；四个源各自的 `updatedAt` 见下表。
- 机器可读投影：[`fixtures/a2a-v3.7.4-catalog-inventory.json`](fixtures/a2a-v3.7.4-catalog-inventory.json)（`schema=1`，包含每条目录行的原始行号 `source_index`、名称、版本/tag、声明字段；**不是发版白名单**，不会被网关加载或执行）。v3.7.3 旧快照保留不动。
- 取样窗口内官方 feed 正好在 `2026-12-19T21:50:52.541Z` 更新到 revision 2996；此前 21:41 UTC 的临时观测为 revision 2995。本文以固定下来的 revision 2996 与原始 SHA-256 为准，不混用两次观测。

## 1. 固定快照

| 目录（相对 `https://cdn.agent2api.dev/agent2api/feeds/`） | 源更新时间 UTC | revision / policy | 原始 SHA-256 | 字节 | 目录行 | 家族声明 |
|---|---|---|---|---:|---:|---|
| `plugins/catalog.json`（官方） | 2026-12-19T21:50:52.541Z | rev **2996**（schema 1） | `264aefb3e6ec316f9838db7258e98cb4e96d6f8a72af202bfe266a8808509dbc` | 298743 | 51 | agent 35、local_collector 8、scheduled_task 3、web 5 |
| `plugins/community-plugins.json`（社区原生 v2） | 2026-12-19T21:40:33.197Z | policyRevision 1（schemaVersion 2） | `5f2ab33c3c01f2e3ce48e4e2fc7f120c439da0c4d2b69274377aae5a4e0a3253` | 65313 | 17 | agent 17 |
| `plugins/community-wasm.json`（社区原生 v1 legacy） | 2026-12-19T21:50:33.197Z | policyRevision 1（schemaVersion 1） | `5cc20fa4359795a090796bde048fc3debb79071541f80022b4487c04372fb081` | 65211 | 17 | agent 17 |
| `community/catalog.json`（喜鹊/Magpie 脚本索引） | 2026-12-19T21:41:21.627Z | policyRevision 1（schemaVersion 1） | `3507046008764aed765fe25f3a898b22e4a95422f76e6951902e37b4c9807af2` | 833836 | 642 | provider 642（`kind=provider`） |

- 社区原生 v1 与 v2 两个源本次投影为**同一 17 个 ID + 版本 + tag**，只计 17 个候选，原始摘要分别保留。
- 加入目录不是 AIGX 验收。原始响应（含发布说明全文、资产 digest）不随仓库分发；本仓库只固定投影与源摘要。

## 2. 上游 v3.7.3 → v3.7.4 的插件宿主契约差异

逐文件对比 v3.7.2 / v3.7.3 / v3.7.4 后，与本项目直接相关的部分：

| 文件 | 结论 |
|---|---|
| `desktop-tauri/src-tauri/server/src/server/core/plugin_host/wasm/manifest.rs` | 三版相同，SHA-256 `b9acbebd967934d3edba7c1e88472b581567a41a5a8e5d86398a7d512c103700` |
| `desktop-tauri/.../plugin_host/script/host/loader.mjs` | 三版相同，SHA-256 `4bd15f0a4f215d09b849d078b362f44c9928448cec2a4d53b5e28dbed8c77d36` |
| `docs/provider-plugins.md` | v3.7.4 新增：`desktop.launch.v1` 的 `storage` 支持 `presence_file`（`location: {root, path}`，单文件 ≤ 4 KiB；`prepare` 只接受布尔，`true` 创建空文件 / `false` 删除，读取返回布尔存在态）；`keyring` 的 `prepare` 接受 `null` 清空 Windows 凭据槽（保留加密备份）；宿主切号契约 `storage` 列表为 `["json_file","sqlite","keyring","presence_file"]`；官方 `agent2api-wasm-antigravity` 同步适配 Antigravity 2.41+ 双槽。 |
| `docs/plugin-development.md`、task / collector 文档 | v3.7.4 未改 task/collector 格式；`pack.json`（protocol 1）与 `wasm.json`（abi 1）向后兼容；使用新 `presence_file` 或 `keyring: null` 的新包需要主程序 ≥ 3.7.4。 |

因此 AIGX 侧若要接 v3.7.4 新包（例如 `agent2api-wasm-antigravity` 0.1.8），**需要宿主实现 `presence_file` 与 `keyring: null` prepare 语义**；本轮只记录契约差异，不宣称已实现或已验收。

## 3. 官方目录 51 行（`plugins/catalog.json`，revision 2996）

全部 51 行的 `repository` 与 `source.repo` 都是 `Agent2Builder/agent2api-providers-releases`，`homepage` 都是 `https://github.com/ProvidersPlugin/Agent2Providers`，`protocol=1`、`enabled=true`、`requireSigned=true`。

**「支持的动作」在这一层没有目录声明**：官方 feed 每行的键只有 `id/name/description/category/repository/tagTemplate/assetTemplate/homepage/icon/protocol/order/enabled/downloads/source/requireSigned/detail/releases`；`detail` 只含 `homepage/protocol/release`。动作/能力必须从固定原包的 manifest（例如 `wasm.json`/`pack.json`/`tasks.json`）读取；本次**未下载或解析任何原包**，下表动作列一律标为「未声明（需原包 manifest）」，不按家族外推。包版本取自 release tag/资产文件名（`version` 字段为 null）。

| ID | 名称 | 家族 | 最新 release tag（包版本） | 资产文件 | protocol / requireSigned | 目录声明动作 |
|---|---|---|---|---|---|---|
| `agent2api-wasm-commandcode` | Command Code | agent | `wasm-commandcode-v0.1.2` | `agent2api-wasm-commandcode-0.1.2-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-modelscope` | ModelScope 国内版 | agent | `wasm-modelscope-v0.1.3` | `agent2api-wasm-modelscope-0.1.3-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-modelscope-intl` | ModelScope 国际版 | agent | `wasm-modelscope-intl-v0.1.3` | `agent2api-wasm-modelscope-intl-0.1.3-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-loomy` | Loomy | agent | `wasm-loomy-v0.1.3` | `agent2api-wasm-loomy-0.1.3-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-lobsterai` | LobsterAI | agent | `wasm-lobsterai-v0.1.2` | `agent2api-wasm-lobsterai-0.1.2-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-raccoon` | 小浣熊 | agent | `wasm-raccoon-v0.1.10` | `agent2api-wasm-raccoon-0.1.10-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-autoclaw` | AutoClaw 国内版 | agent | `wasm-autoclaw-v0.1.5` | `agent2api-wasm-autoclaw-0.1.5-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-autoclaw-intl` | AutoClaw 国际版 | agent | `wasm-autoclaw-intl-v0.1.5` | `agent2api-wasm-autoclaw-intl-0.1.5-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-officeace` | OfficeAce 果办 | agent | `wasm-officeace-v0.1.4` | `agent2api-wasm-officeace-0.1.4-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-zcode` | ZCode 国内版 | agent | `wasm-zcode-v0.1.8` | `agent2api-wasm-zcode-0.1.8-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-atomcode` | AtomCode | agent | `wasm-atomcode-v0.1.2` | `agent2api-wasm-atomcode-0.1.2-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-zcode-intl` | ZCode 国际版 | agent | `wasm-zcode-intl-v0.1.8` | `agent2api-wasm-zcode-intl-0.1.8-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-workbuddy` | WorkBuddy 国内版 | agent | `wasm-workbuddy-v0.1.8` | `agent2api-wasm-workbuddy-0.1.8-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-workbuddy-intl` | WorkBuddy 国际版 | agent | `wasm-workbuddy-intl-v0.1.8` | `agent2api-wasm-workbuddy-intl-0.1.8-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-cline-free` | Cline 免费池 | agent | `wasm-cline-free-v0.1.2` | `agent2api-wasm-cline-free-0.1.2-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-kuku` | KukuAI 库库 | agent | `wasm-kuku-v0.1.4` | `agent2api-wasm-kuku-0.1.4-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-monkeycode` | MonkeyCode 国内版 | agent | `wasm-monkeycode-v0.1.3` | `agent2api-wasm-monkeycode-0.1.3-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-monkeycode-intl` | MonkeyCode 国际版 | agent | `wasm-monkeycode-intl-v0.1.3` | `agent2api-wasm-monkeycode-intl-0.1.3-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-qoder` | Qoder 中国版 | agent | `wasm-qoder-v0.1.2` | `agent2api-wasm-qoder-0.1.2-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-qoder-intl` | Qoder 国际版 | agent | `wasm-qoder-intl-v0.1.2` | `agent2api-wasm-qoder-intl-0.1.2-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-qwenwork` | 千问办公 国内版 | agent | `wasm-qwenwork-v0.1.2` | `agent2api-wasm-qwenwork-0.1.2-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-catpaw` | CatPaw | agent | `wasm-catpaw-v0.1.2` | `agent2api-wasm-catpaw-0.1.2-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-qwenwork-intl` | 千问办公 国际版 | agent | `wasm-qwenwork-intl-v0.1.3` | `agent2api-wasm-qwenwork-intl-0.1.3-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-accio` | Accio 国际版 | agent | `wasm-accio-v0.1.4` | `agent2api-wasm-accio-0.1.4-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-trae` | Trae | agent | `wasm-trae-v0.1.9` | `agent2api-wasm-trae-0.1.9-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-trae-intl` | TRAE 国际版 | agent | `wasm-trae-intl-v0.1.3` | `agent2api-wasm-trae-intl-0.1.3-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-accio-cn` | Accio 国内版 | agent | `wasm-accio-cn-v0.1.4` | `agent2api-wasm-accio-cn-0.1.4-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-codearts` | CodeArts | agent | `wasm-codearts-v0.1.3` | `agent2api-wasm-codearts-0.1.3-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-antigravity` | Antigravity | agent | `wasm-antigravity-v0.1.8` | `agent2api-wasm-antigravity-0.1.8-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-doubaowork` | 豆包工作 | agent | `wasm-doubaowork-v0.1.5` | `agent2api-wasm-doubaowork-0.1.5-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-kiro` | Kiro | agent | `wasm-kiro-v0.1.3` | `agent2api-wasm-kiro-0.1.3-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-astudio` | AStudio | agent | `wasm-astudio-v0.1.3` | `agent2api-wasm-astudio-0.1.3-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-quwork` | QuWork | agent | `wasm-quwork-v0.1.3` | `agent2api-wasm-quwork-0.1.3-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-dumate` | 百度搭子 DuMate | agent | `wasm-dumate-v0.1.4` | `agent2api-wasm-dumate-0.1.4-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-codar` | 科搭 Codar | agent | `wasm-codar-v0.1.5` | `agent2api-wasm-codar-0.1.5-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-chatglm` | 智谱清言 | web | `wasm-chatglm-v0.1.4` | `agent2api-wasm-chatglm-0.1.4-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-deepseek-web` | DeepSeek 网页 | web | `wasm-deepseek-web-v0.1.2` | `agent2api-wasm-deepseek-web-0.1.2-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-tabbit` | Tabbit 国内版 | web | `wasm-tabbit-v0.1.2` | `agent2api-wasm-tabbit-0.1.2-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-tabbit-intl` | Tabbit 国际版 | web | `wasm-tabbit-intl-v0.1.2` | `agent2api-wasm-tabbit-intl-0.1.2-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-wasm-orcaterm` | OrcaTerm | web | `wasm-orcaterm-v0.1.2` | `agent2api-wasm-orcaterm-0.1.2-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-task-newapi-login-checkin` | New API 登录保活与签到 | scheduled_task | `task-newapi-login-checkin-v1.0.2` | `agent2api-task-newapi-login-checkin-1.0.2-task-script.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-task-ai-status-watch` | AI 厂商官方状态监控 | scheduled_task | `task-ai-status-watch-v1.0.0` | `agent2api-task-ai-status-watch-1.0.0-task-script.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-task-supabase-keepalive` | Supabase 免费项目保活 | scheduled_task | `task-supabase-keepalive-v1.0.0` | `agent2api-task-supabase-keepalive-1.0.0-task-script.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-collector-antigravity` | Antigravity | local_collector | `collector-antigravity-v0.1.2` | `agent2api-collector-antigravity-0.1.2-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-collector-claude-code` | Claude Code | local_collector | `collector-claude-code-v0.1.0` | `agent2api-collector-claude-code-0.1.0-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-collector-codex` | Codex | local_collector | `collector-codex-v0.1.0` | `agent2api-collector-codex-0.1.0-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-collector-cline` | Cline | local_collector | `collector-cline-v0.1.0` | `agent2api-collector-cline-0.1.0-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-collector-gemini-cli` | Gemini CLI | local_collector | `collector-gemini-cli-v0.1.0` | `agent2api-collector-gemini-cli-0.1.0-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-collector-kimi-cli` | Kimi CLI | local_collector | `collector-kimi-cli-v0.1.0` | `agent2api-collector-kimi-cli-0.1.0-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-collector-opencode` | OpenCode | local_collector | `collector-opencode-v0.1.0` | `agent2api-collector-opencode-0.1.0-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |
| `agent2api-collector-roo-code` | Roo Code | local_collector | `collector-roo-code-v0.1.0` | `agent2api-collector-roo-code-0.1.0-wasm32-unknown-unknown.zip` | 1 / true | 未声明（需原包 manifest） |

与 v3.7.3 快照（revision 2897）相比：**无增删**，6 行 release tag 前进：`agent2api-wasm-antigravity` v0.1.7→v0.1.8、`agent2api-wasm-kuku` v0.1.3→v0.1.4、`agent2api-wasm-quwork` v0.1.2→v0.1.3、`agent2api-wasm-raccoon` v0.1.9→v0.1.10、`agent2api-wasm-trae` v0.1.8→v0.1.9、`agent2api-wasm-workbuddy-intl` v0.1.7→v0.1.8。每个新版本都是新的原包与验证门槛，不能沿用旧版本结论。

## 4. A2A 社区原生 17 行（`plugins/community-plugins.json`，单列，非喜鹊）

社区原生 feed 每行提供 `requires` 能力列表（下表最后一列，原样记录，**目录声明 ≠ AIGX 已支持**）、`verified`（上游目录声明，非 AIGX 验收）、`origins`、`providers`。`repository` 为各自第三方仓库；`protocol=1`、`abi=1`。

| ID | 名称 | 版本 / tag | 来源仓库 | verified | 声明 provider | 声明的 requires（动作/能力） |
|---|---|---|---|---|---|---|
| `scnet-agent2api` | SCNet | `0.1.6` / `v0.1.6` | `1720609125/scnet-agent2api` | false | scnet | http.v1, http.timeout.v1, resources.v1, accounts.cas.v1, accounts.identity.v1, catalog.v1, chat.stream.v1, login.forms.v1, login.sms.v1, login.interaction.v1, checkin.rolling.v1, native.helpers.v1, random.v1, state.v1, clock.v1, locks.v1, errors.v1 |
| `workswarm-agent2api` | WorkSwarm | `0.1.3` / `v0.1.3` | `1720609125/workswarm-agent2api` | false | workswarm | http.v1, http.timeout.v1, resources.v1, accounts.cas.v1, accounts.identity.v1, catalog.v1, chat.stream.v1, login.forms.v1, login.callback.v1, random.v1, state.v1, clock.v1, locks.v1, errors.v1 |
| `leo-provider` | 小猿口算 Leo AI | `0.1.3` / `v0.1.3` | `sxdhhh/leo-provider` | false | leo | http.v1, http.timeout.v1, accounts.cas.v1, accounts.identity.v1, settings.v1, settings.schema.v1, sessions.v1, clock.v1, random.v1, locks.v1, state.v1, catalog.v1, chat.stream.v1, protocol.convert.v1, errors.v1, login.forms.v1, login.interaction.v1, login.sms.v1 |
| `agent2api-wasm-amd-token-factory` | AMD Token Factory | `0.1.1` / `v0.1.1` | `daloyanf/agent2api-wasm-amd-token-factory` | false | amd-token-factory | http.v1, resources.v1, accounts.cas.v1, accounts.identity.v1, clock.v1, catalog.v1, catalog.accounts.v1, state.v1, chat.stream.v1, login.forms.v1, errors.v1 |
| `agent2api-wasm-halo-codex` | Halo Codex | `0.2.16` / `v0.2.16` | `postbiancheng/halo-codex` | false | halo-codex | websocket.v1, accounts.cas.v1, chat.stream.v1, clock.v1, random.v1, http.v1, state.v1, login.forms.v1, login.interaction.v1, locks.v1, settings.v1, settings.schema.v1, catalog.v1, tasks.v1 |
| `agent2api-wasm-halo-cursor` | Halo Cursor | `0.2.10` / `v0.2.10` | `postbiancheng/halo-cursor` | false | halo-cursor | http.v1, http.timeout.v1, accounts.cas.v1, chat.stream.v1, clock.v1, random.v1, state.v1, login.forms.v1, login.interaction.v1, locks.v1, settings.v1, settings.schema.v1, catalog.v1 |
| `agent2api-wasm-deveco` | DevEco Code | `0.0.23` / `v0.0.24` | `1720609125/agent2api-wasm-deveco` | false | deveco | http.v1, http.timeout.v1, accounts.cas.v1, accounts.identity.v1, catalog.v1, chat.stream.v1, login.forms.v1, clock.v1, errors.v1, state.v1, random.v1, login.interaction.v1 |
| `agent2api-wasm-phanthy` | PhanthyWork | `0.1.4` / `v0.1.4` | `1720609125/phanthywork-agent2api` | false | phanthy | http.v1, http.timeout.v1, accounts.cas.v1, accounts.identity.v1, catalog.v1, chat.stream.v1, protocol.convert.v1, login.forms.v1, login.callback.v1, random.v1, runtime.platform.v1, runtime.architecture.v1, state.v1, clock.v1, locks.v1, errors.v1 |
| `agent2api-wasm-today` | Today 今日AI | `0.4.6` / `v0.4.6` | `yamin888/agent2api-today-provider` | false | today | http.v1, http.timeout.v1, resources.v1, accounts.cas.v1, accounts.identity.v1, catalog.v1, catalog.accounts.v1, chat.stream.v1, locks.v1, clock.v1, errors.v1, state.v1, settings.v1, login.sms.v1, login.forms.v1 |
| `agent2api-wasm-mobook` | 墨宝 | `0.1.55` / `v0.1.55` | `wocaoniubi123/agent2api-wasm-mobook` | true | mobook-claw | http.v1, http.timeout.v1, accounts.cas.v1, accounts.identity.v1, clock.v1, catalog.v1, checkin.rolling.v1, chat.stream.v1, login.forms.v1, login.sms.v1, state.v1, settings.v1, settings.schema.v1, errors.v1 |
| `welfare-hub-comate` | AI 福利社 · WPS CoMate | `0.1.3` / `v0.1.3` | `Zeq-Liu/welfare-hub-comate` | false | comate | http.v1, http.timeout.v1, accounts.cas.v1, accounts.identity.v1, settings.v1, clock.v1, random.v1, locks.v1, catalog.v1, catalog.accounts.v1, chat.stream.v1, login.forms.v1, errors.v1 |
| `welfare-hub-scnet` | AI 福利社 · SCNet 超算互联网 | `0.1.1` / `v0.1.1` | `Zeq-Liu/welfare-hub-scnet` | false | scnet | http.v1, http.timeout.v1, accounts.cas.v1, accounts.identity.v1, settings.v1, clock.v1, random.v1, locks.v1, catalog.v1, catalog.accounts.v1, chat.stream.v1, login.forms.v1, errors.v1, login.sms.v1, state.v1, checkin.rolling.v1 |
| `longcat-agent2api` | LongCat | `0.1.1` / `v0.1.1` | `BandieraRosa/longcat-agent2api` | false | longcat | http.v1, http.timeout.v1, resources.v1, accounts.cas.v1, accounts.identity.v1, catalog.v1, chat.stream.v1, login.forms.v1, clock.v1, errors.v1 |
| `agent2api-wasm-intern-inkstone` | 书生·端砚 | `0.0.3` / `v0.0.3` | `1214368261/agent2api-wasm-intern-inkstone` | true | intern-inkstone-api | http.v1, http.timeout.v1, resources.v1, accounts.cas.v1, accounts.identity.v1, clock.v1, random.v1, locks.v1, catalog.v1, chat.stream.v1, login.forms.v1, login.sms.v1, login.captcha.aliyun.v1, state.v1, errors.v1, sessions.v1, settings.v1, settings.schema.v1 |
| `meoo-agent2api` | Meoo 秒悟 | `0.1.0` / `v0.1.0` | `1720609125/meoo-agent2api` | false | meoo | http.v1, http.timeout.v1, accounts.cas.v1, accounts.identity.v1, clock.v1, random.v1, locks.v1, state.v1, catalog.v1, catalog.accounts.v1, chat.stream.v1, login.forms.v1, login.callback.v1, errors.v1 |
| `leo-ai-provider` | 小猿口算 Leo AI | `0.2.2` / `v0.2.2` | `yuaichimao/leo-provider` | false | leo | http.v1, http.timeout.v1, accounts.cas.v1, accounts.identity.v1, settings.v1, settings.schema.v1, sessions.v1, clock.v1, random.v1, locks.v1, state.v1, catalog.v1, chat.stream.v1, protocol.convert.v1, errors.v1, login.forms.v1, login.interaction.v1, login.sms.v1 |
| `scnet-lite-agent2api` | SCNet Lite | `0.1.3` / `v0.1.3` | `BandieraRosa/scnet-lite-agent2api` | true | scnet | http.v1, http.timeout.v1, resources.v1, accounts.cas.v1, accounts.identity.v1, catalog.v1, chat.stream.v1, login.forms.v1, login.sms.v1, checkin.rolling.v1, random.v1, state.v1, clock.v1, locks.v1, errors.v1 |

与 v3.7.3 快照（16 行）相比：新增 `scnet-lite-agent2api` 0.1.3；`agent2api-wasm-mobook` 0.1.40→0.1.55；`scnet-agent2api` 0.1.5→0.1.6；`agent2api-wasm-deveco` 的 `release_tag` v0.0.23→v0.0.24，但 feed 的 `version` 字段仍写 `0.0.23`（**上游目录自身不一致，原样保留、不替它改写**）；`leo-ai-provider` 与 `meoo-agent2api` 的目录顺序互换。目录标 `checkin.rolling.v1` 的只有 `scnet-agent2api`、`agent2api-wasm-mobook`、`welfare-hub-scnet`、`scnet-lite-agent2api` 4 行；其余声明均为外部目录字段，不代表 AIGX 已实现或已验证这些动作。

## 5. 喜鹊 / Magpie 社区脚本索引（`community/catalog.json`，**单列**）

这是 Magpie/opencode 系 provider 脚本的目录索引，与 §3 官方包、§4 社区原生 WASM 包分开统计，**不得混入官方 51 行或社区原生 17 行**。

- 642 行 = 642 个不同 `(source, selector)`；`kind` 全部为 `provider`；591 个不同包名，42 个包名出现多行；55 行未声明 provider ID，16 行声明多个 provider。
- 来源前缀：`github:` 575 行、`magpie:` 66 行（全部 `@magpie-community/*`，`selector=latest`，`publisher=official`）、`magpie-opencode-byok:` 1 行。`publisher` 分布：third-party 576、official 66。
- 目录声明状态：`providerVerified=true` 642 行；`installable=true` 641 行，唯一不可安装行是 `github:Geek0x0/magpie-devin-plugin`（`selector=main`，原因「插件尚未声明有效版本，暂时无法安装」）。这是目录候选数，**不是 AIGX 实跑数**；本宿主侧已验收为 0。
- 这些行**没有** `requires` 动作字段；动作/能力只能从固定原包的 manifest 核对，脚本行也没有不可变包摘要。`provider` 只是目录声明的 provider ID，不是运行时身份。
- 独立仓库 `magpie-community/plugins` 本次观察到 `main` HEAD `2584c5b922428f9e6d22546c2143f5a769717f19`（2026-12-19T14:36:19Z，仅观察，未固定 tarball）；既有 GA 矩阵/前端矩阵里的 Magpie 固定点仍是旧值（见 §7）。

与 v3.7.3 快照（632 行）相比：新增 11 行、移除 1 行、净增 10 行；44 行版本号变化（另 1 行名称变化），大量 `source_index` 位移不具语义。新增：`github:Johorion/magpie-marvis-plus`（0.3.0）、`github:NekoYume517/opencode-antmaas-auth`（0.1.1）、`github:anton1615/magpie-river-pilot`（0.1.0）、`github:huipengcheng/magpie-quota-feed`（0.2.1）、`github:kaipol/magpie-plugin-gateways`（0.13.1）、`github:kedoupi/magpie-studio-lab`（1.4.0）、`github:lwj19959632901-alt/magpie-fusion`（`master`，0.15.0）、`github:prnake/opencode-stencil-auth`（0.1.0）、`github:prnake/opencode-vercel-token-pass-auth`（0.1.0）、`github:sukiyra/magpie-maas`（0.2.3）、`github:xiyingruyi/magpie-maas-antdigital`（0.4.3）；移除 `github:Johorion/magpie-marvis`（`main`，`@johorion/magpie-marvis` 0.2.60）。

## 6. 这份快照能证明什么

| 能证明 | 不能证明 |
|---|---|
| 710 个目录候选（官方 51 + 社区原生 17 + 喜鹊/脚本 642 行按 `(source, selector)` 去重 642）在上述源、上述时间被上游列出，及其原始字节摘要与行号可复算 | 任何包的来源授权、发布者签名、下载可得、安装、启用或运行 |
| 官方 51 行与社区原生 17 行的 release tag / 声明字段 / `requires` 原始内容 | 这些声明在 AIGX 宿主上成立，或真实供应商账号可用 |
| v3.7.4 与 v3.7.3 的宿主契约差异（§2）与目录变化（§3–§5） | 新版本已通过原包验收；`presence_file` / `keyring: null` 已实现 |
| 喜鹊脚本索引与官方/社区原生包是三个独立来源 | 喜鹊包已具备可直接启用的生产宿主（既有文档仍记为被阻止） |

## 7. 未覆盖 / 待后续线接手

- **未下载任何原包**：本快照未读取 ZIP/tgz 字节、未校验发布者签名、未运行隔离宿主；所有「动作」仍待各线用固定原包 manifest 与隔离验收补齐。
- **前端兼容矩阵仍是旧基线**：`frontend/src/lib/plugin-compatibility.json`（与 `tests/fixtures/plugin-compat-inventory.json`、`docs/PLUGIN-GA-COMPATIBILITY-MATRIX.md`、`docs/PLUGIN-GA-GAP-MATRIX.md`）当前仍固定 Agent2API `3.7.2` / Magpie `e66e09178e...` / `v3.5.0-beta.2` 5 个 ZIP；本次不改前端/矩阵文件，避免与同事的 UI 线与兼容矩阵任务冲突。
- **官方 51 行的逐包动作声明缺失**：需要读取各版本原包 manifest（含 6 个新版本）后才能填写并进入验收。
- **A2A v3.7.4 新包 v3.7.4 宿主特性**（`presence_file`、`keyring: null`）需宿主线单独实现与验证；`manifest.rs` 与 `loader.mjs` 虽未变，文档契约已扩展。

## 8. 默认源与安装入口（AIGX 后端实现）

- **默认源幂等播种**：管理员首次请求 `GET /api/plugins/sources` 时，若持久标记键 `plugin_center_default_sources:v1` 不存在，则一次性写入两个默认源（`signature_format=detached_zip_sha256`、无 `trusted_keys`）：
  - `a2a-official` → `https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json`（§3 官方 51 行）
  - `a2a-community` → `https://cdn.agent2api.dev/agent2api/feeds/plugins/community-plugins.json`（§4 社区原生 v2 17 行）
  标记与源在同一事务写入；管理员之后删除或改写默认源不会在下次请求/重启被塞回。已有管理员源不被覆盖：默认 id 已被占用或默认 URL 已由其他 id 配置时跳过该项，只补缺。`community-wasm.json`（v1 legacy）与 Magpie `community/catalog.json` 不单独建源。环境变量 `AIGX_PLUGIN_CENTER_DEFAULT_SOURCES=0` 可关闭播种（e2e 隔离夹具用）。
- **快照尽力刷新**：`list_sources` 发现默认源（id+URL 匹配）尚无 `upstream_discovery` 包时，异步触发一次 `refresh_source_now`（沿用 HTTPS/大小/超时/单飞许可/出站地址校验）。默认源是 detached 签名，`prepare_refresh` 的 `official_task_transport=false`，不会误入 `official_task` 直连保管路径；刷新失败只记日志、不写空快照，管理员可手动刷新。成功快照的 `entries` 为空，`upstream_discovery` 携带 feed 行（前端按 `status` 区分 `listed_only` / `upstream_disabled` / `unsupported_family` / `unsupported_protocol`）。
- **安装链路逐家族**（`refresh → verify(feed_candidate) → approve(acknowledge_unsigned) → enable → disable/upgrade/rollback/uninstall`）：
  - `agent` / `web`（`provider_wasm`）与 `local_collector`：`lookup_discovery_target` 可构造目标，走包摘要固定 + 显式无签名确认；`verify_package_bytes` 与 `approve` 的 `runtime_policy_rejection` 覆盖 provider/collector 两套策略。
  - `scheduled_task`：feed 候选被 `lookup_discovery_target` 以 `FeedCustodyRequired` 拒绝，需管理员另行配置 `a2a_task_v1` 签名格式 + 可信公钥的官方任务源走原包保管流程；默认源不提供该路径，前端也只对这类条目显示保管入口。
  - Magpie / 脚本宿主仍为 blocked（无 Bun host），默认源不包含 Magpie 索引，也不伪造支持。

## 9. 复核

```sh
# 校验仓库内投影完整且自洽（不联网）；v3.7.3 旧快照仍可单独校验
python tools/a2a_catalog_inventory.py verify --baseline v3.7.4
python tools/a2a_catalog_inventory.py verify --baseline v3.7.3

# 有本次采集的原始响应时（按 URL 相对路径存放），核对原始 SHA、元数据与每一行
python tools/a2a_catalog_inventory.py verify --baseline v3.7.4 --inputs /path/to/archived-feeds

# 重新观察新快照；不要覆盖旧证据再声称是这次快照
python tools/a2a_catalog_inventory.py capture --baseline v3.7.4 > /tmp/a2a-current-inventory.json
```

工具只在显式 `capture` 且未给 `--inputs` 时读取四个固定 CDN 索引，不访问或执行索引指向的包；Windows 下如控制台非 UTF-8，使用 `PYTHONIOENCODING=utf-8 python -X utf8 ...` 避免重定向写坏中文。
