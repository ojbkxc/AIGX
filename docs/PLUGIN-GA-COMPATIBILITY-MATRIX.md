# AIGX 插件 GA 兼容矩阵与证据（原包 / 喜鹊）

- 日期：2026-12-18（P8 交付）
- 基线：AIGX `1.0.226`（`8acbf58affa847702ed5927908cda6893a4d4524`）；Agent2API `v3.7.2`（`d11b649bac0042cc5afbe8e0b36de5fedfd6f8db`）；Magpie 契约 `2cf5f35ef09add4d86eb5d5bdf613897b12688be`、社区清单 `020ecc61a5e47439c06957cbaba7ebad77ab86c6`
- 机器可读数据：`frontend/src/lib/plugin-compatibility.json`（管理台兼容矩阵页直接渲染同一份 JSON）
- 管理台页面：`/plugin-compatibility`（兼容矩阵）、`/plugin-center`（插件总览统一状态）；侧栏管理员可见
- 口径：只记录固定原包/固定上游源码与 CI 可核对的事实。**预览、预登记、离线证据、单次内存 hook 都不等于安装、运行、登录、签到或路由通过。**

## 1. 四态结果与判定规则

| 结果 | 判定规则 | 当前数量 |
|---|---|---:|
| 通过 | 未改动原包的全部 7 个生命周期步骤（install/configure/run/upgrade/disable/uninstall/rollback）均显式 `passed` | 0 |
| 不适用 | 上游明确不支持该包形态，且必须有不支持依据的**原包来源证据**（`kind=source`）；无依据则记为阻塞 | 1 |
| 未验证 | 原包字节已固定，但生命周期未逐项实测；`partial` 仅显示为「仅离线证据」，不等于通过 | 4 |
| 阻塞 | 上游已拒绝该包，或缺少固定的原包字节与摘要（`manifest_only` / `sha256=null`）；本机无法验证 | 3 |

硬规则：

1. 不拿合成插件顶替原包。`inspection.scope=synthetic_fixture` 或证据 `scope=synthetic` 只作为离线自检，永远不能把行提升为「通过」。
2. 找不到原包或权限不足记为**阻塞**，不得写成未验证通过。
3. 「不适用」必须有原包依据（如 `magpie-session-title` 的清单与 A2A `loader.mjs` 源码）；否则归为阻塞（`missing_upstream_basis`）。
4. 页面中「仅离线证据」是 `partial` 的独立徽章，与「通过」分开显示。

## 2. 逐原包矩阵（8 行）

> 管理台页面对应 `frontend/src/lib/plugin-compatibility.json` 的 `rows` 与 `evidence`；下面摘要 SHA 均为完整摘要前缀（完整值在 JSON 与页面展开详情）。证据 URL 为固定提交源码或具体 CI job（`ojbkxc/AIGX`）。

| # | 原包 / 族 | 版本 | 原包产物与摘要 | 上游结论 | 结果 | 证据（关键） | 阻塞 / 说明 |
|---|---|---|---|---|---|---|---|
| 1 | AtomCode `agent2api-wasm-atomcode` / Agent WASM | `0.1.0-beta.2` | release ZIP 已核验：ZIP `3a507e30…`，WASM `69079d0b…` | 格式支持 | **未验证**（configure/run 仅离线证据） | `atomcode-archive-ci`、`atomcode-account-ci`、`atomcode-cancel-ci`（run 50236310181）、`atomcode-offline-operator-ci`、`atomcode-sealed-receiver-ci`（run 50250406217） | install/upgrade/disable/uninstall/rollback untested；真实账号、登录、签到、模型同步、路由 untested |
| 2 | CodeArts `agent2api-wasm-codearts` / Agent WASM | `0.1.0-beta.1` | release ZIP 已核验：ZIP `ba0df16b…`，WASM `fbc3af1c…` | **拒绝**（退役 `credential.codearts-refresh.v1`） | **阻塞**（上游拒绝） | 上游依据 `a2a-wasm-manifest`、`codearts-manifest`；`codearts-archive-ci`、`codearts-discovery-ci`（run 50209321672） | 上游 v3.7.2 已拒绝，不能作为可安装目标；仅只读 init/无账号目录证据，不可提升 |
| 3 | DeepSeek Web `agent2api-wasm-deepseek-web` / Web WASM | `0.1.0-beta.1` | release ZIP 已核验：ZIP `ebe80068…`，WASM `52790e34…` | 格式支持 | **未验证** | `deepseek-web-archive-ci`（run 50204205845，17 项能力声明，`runtime_supported=false`） | 全部生命周期 untested；无隔离会话、登录、取消/关流验证 |
| 4 | AI Status Watch `agent2api-task-ai-status-watch` / QuickJS 脚本 | `1.0.0` | 原包源码已核验：`script.js` 31048 B，SHA-256 `a40a225d…` | 格式支持 | **未验证** | `ai-status-watch-script`、`ai-status-watch-manifest`、`quickjs-raw-original-ci`（run 50256124203） | 仅只读原始源码预览；不执行/不调度；全部生命周期 untested |
| 5 | AI Status Watch ZIP / QuickJS 任务 ZIP | `1.0.0` | **仅清单**（无固定 ZIP 摘要） | 格式支持 | **阻塞**（缺少固定原包字节与摘要） | `ai-status-watch-manifest`；上游 `a2a-task-import` | 未预览、untested；无固定字节不能验收 |
| 6 | Claude Code `agent2api-collector-claude-code` / 本机用量采集器 | `0.1.0` | **仅清单**（无固定 ZIP 摘要） | 格式支持 | **阻塞**（缺少固定原包字节与摘要；仅有合成样本） | `claude-code-manifest`、`claude-code-permissions`；`claude-code-synthetic-static-ci`（run 50261526757，**scoped synthetic**） | 合成样本静态预览不计入原包证据；无采集运行、无原包 ZIP |
| 7 | Magpie LiteLLM `magpie-provider-litellm` / 喜鹊提供商 | `0.1.5` | npm tarball 已核验：`2cf8727c…`；依赖 zod `4.6.7` `84efd155…` | 格式支持 | **未验证**（configure/run 仅离线证据） | `magpie-litellm-offline-ci`（run 50215652088）、`magpie-litellm-gateway-ci`（run 50196752703） | install/upgrade/disable/uninstall/rollback untested；AIGX 无 Bun/喜鹊脚本宿主；真实 SDK/供应商/登录/模型/签到/路由 untested |
| 8 | Session Title `@magpie-community/middleware-session-title` / 喜鹊非提供商扩展 | `0.2.1` | 仅清单（`sha256=null`） | **不支持**（middleware/page/options，无 provider） | **不适用**（有上游原包依据） | 上游依据 `a2a-script-provider-loader`、`magpie-session-title-source` | A2A script host 要求 provider；不进入首版。若依据缺失则必须记为阻塞 |

### 2.1 生命周期明细（与 JSON 一致）

| 原包 | install | configure | run | upgrade | disable | uninstall | rollback |
|---|---|---|---|---|---|---|---|
| AtomCode | 未验证 | 仅离线证据 (partial) | 仅离线证据 (partial) | 未验证 | 未验证 | 未验证 | 未验证 |
| CodeArts | 未验证 | 未验证 | 仅离线证据 (partial) | 未验证 | 未验证 | 未验证 | 未验证 |
| DeepSeek Web | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 |
| AI Status Watch（JS） | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 |
| AI Status Watch（ZIP） | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 |
| Claude Code | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 | 未验证 |
| Magpie LiteLLM | 未验证 | 仅离线证据 (partial) | 仅离线证据 (partial) | 未验证 | 未验证 | 未验证 | 未验证 |
| Session Title | 不适用 | 不适用 | 不适用 | 不适用 | 不适用 | 不适用 | 不适用 |

> 注意：CodeArts 的 run(partial) 是上游拒绝前的只读发现证据；整行结果为阻塞，不得因某个 partial 步骤而显示通过。

## 3. 本机/环境阻塞事实

- 仓库不 vendor Agent2API v3.7.2 源码与固定原包字节；本机 `D:/GitHub/Agent2API` 为 v3.5.1，不含 `d11b649`；`D:/tmp` 无固定摘要原包缓存。任何「本机离线原包验收」都缺少原包字节，必须由联网 CI 或运维提供已验摘要的离线包。
- CodeArts 已被上游 v3.7.2 拒绝（退役凭据能力），不再作为可安装目标。
- AIGX 当前没有第三方运行器/脚本宿主（插件宿主在 `252b057e1` 已删除）；P8 只做只读状态与矩阵展示，不把预览/预登记/离线证据渲染为安装、启用、签到或转发成功。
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
  - `frontend/src/lib/pluginCompatibilityMatrix.test.ts`：8 行四态数量（0/1/4/3）、partial 不等于 passed、上游拒绝/缺原包字节为 blocked、不适用必须有来源依据、合成样本不能提升为通过、证据链接仅 https。
  - `frontend/src/pages/PluginCompatibilityMatrix.test.tsx`：页面渲染逐原包徽章、阻塞文案、合成样本提示与证据链接。
  - `frontend/src/lib/pluginStatus.test.ts`：安装状态不把 approved 显示为启用、原因→下一步链接、zh/en/zh-Hant 状态词条完整。
  - `frontend/src/pages/PluginOverview.test.tsx`：stateful fetch fixture 覆盖全部 7 个只读端点；验证同一状态跨分区一致、404/503/500 分类不当作空、刷新重读、待审核不显示启用。
- Playwright e2e（`frontend/e2e/`，本地 `npm run test:e2e`，不跑 cargo）：
  - `plugin-compatibility-matrix.spec.ts`：真实静态页面渲染矩阵（含移动端与英文）。
  - `plugin-overview.spec.ts`：真实管理页面对 API 桩的状态分类/下一步链接/响应式。
  - `plugin-admin-flow.spec.ts`：stateful mock 驱动管理页面流（添加/固定来源 → 插件源配置与批准安装 → 账号登录 → 真实预登记页面 → 签到/同步 → 审核发布 → 撤销账号/升级回滚/停用/撤销预登记）。来源固定、预登记、模型草稿入口与撤销均走真实页面按钮；尚未合入本分支的模块页面动作（插件中心/插件账号/签到/模型审核）通过同源 `fetch` 走同一套 stateful mock 端点推进，并逐步由真实页面状态断言。合入全部后端/页面分支后应把这些 `adminFetch` 替换为真实按钮点击，并由 lead/verifier 用真实后端+隔离上游复跑；mock 不作为最终验收。
  - 既有 `plugin-account-pre-enrollment.spec.ts`、`plugin-preview.spec.ts` 继续覆盖预登记与离线预览页面。本机用系统 Chrome 时 Playwright 无法读取 multipart `fetch` 请求体（既有 `plugin-preview.spec.ts` 同现），应使用 Playwright 自带 Chromium（CI 默认）运行。
- fixture 说明：总览单测使用固定隔离数据（账号 `acct-1/acct-2`、预登记 UUID `…0001`、模型 `Claude/Model`、原包 `agent2api-wasm-atomcode@0.1.0-beta.2`）；e2e 使用内存响应桩，不触生产、不访问外部网络。

## 6. 未集成接口与阻塞（供集成/验收）

- 总览读取的 P2/P4/P5/P6/P7 端点目前位于各自成员分支（`feat/plugin-ga-center` / `accounts` / `checkin` / `models-routing`），尚未合入 `feat/plugin-ga-ui` 基线；本分支页面按当前接口契约实现并逐端点容错（404 显示「未接入」），合入后无需改页面即可读取真实状态。
- P8 未修改各成员模块页面实现（`PluginCenter.tsx`、`PluginProviderAccounts.tsx`、`PluginAccountCheckin.tsx`、`PluginAccountPreEnrollments.tsx`、`Gateways.tsx`、`Maintenance.tsx`）；这些页面后续可直接引用 `lib/pluginStatus.ts` 的同一状态字典与下一步链接（集成点）。
- 真实后端完整链路（添加源→批准安装→账号授权→签到/同步→审核发布→客户 API/网页真实调用→撤销/回滚）需要运行器/脚本宿主及固定原包字节；本机缺原包字节且不跑 cargo，因此当前分支只验证页面与状态层；最终验收须在合入后的隔离环境以真实后端 + 隔离上游执行。
- 本文件不覆写基线的 `docs/PLUGIN-GA-GAP-MATRIX.md`；缺口汇总仍以基线文档为准。
