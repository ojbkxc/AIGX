# A2A 插件工作流融入 AIGX：前端验收表

基准：[Agent2API v3.7.3](https://github.com/aimod-cc/Agent2API/releases/tag/v3.7.3) / f1f77a082ddfc76733e9c6980f1136a9388bad84；AIGX 从 01f716f8 核对（插件安装独立入口另见 [#188](https://github.com/ojbkxc/AIGX/pull/188)）。只自研界面和适配已有接口，不复用上游实现，不改后端。本表是操作验收清单，不是兼容认证，第一轮不声称已穷尽供应商插件生成的界面。

| 工作流 / A2A 对照 | AIGX 落点与当前边界 | 下一步前端验收 |
|---|---|---|
| [插件分类与安装状态](https://github.com/aimod-cc/Agent2API/blob/f1f77a082ddfc76733e9c6980f1136a9388bad84/desktop-tauri/ui-islands/src/islands/plugins-rail.tsx)：提供商、定时任务、采集、已安装、待更新、启动失败 | 已有目录、精确版本校验和版本管理；私有禁用记录与普通安装记录仍分开。 | 三类业务入口和「已安装／待更新／异常」按真实数据展开；用同一版本串起目录、审核、安装、启动、停用、回滚。不能用安装记录推断运行健康。 |
| [插件来源](https://github.com/aimod-cc/Agent2API/blob/f1f77a082ddfc76733e9c6980f1136a9388bad84/desktop-tauri/ui-islands/src/islands/plugins-sources-pane.tsx)：添加、刷新、移除、从指定仓库或包发起安装 | 已有自定义 HTTPS 来源配置、刷新和目录查看；本页未提供同等的来源移除或任意仓库/包直装流程。 | 从来源进入指定插件，点选准确版本；加源不安装；卸载、删除账号、移除来源分别确认。未接入的动作明示不可执行。 |
| [账号](https://github.com/aimod-cc/Agent2API/blob/f1f77a082ddfc76733e9c6980f1136a9388bad84/desktop-tauri/ui-islands/src/islands/accounts-page.tsx)与[批量操作](https://github.com/aimod-cc/Agent2API/blob/f1f77a082ddfc76733e9c6980f1136a9388bad84/desktop-tauri/ui-islands/src/islands/accounts-batch-dialog.tsx)：供应商/分组、授权、续期、余额、限额、排序 | 「供应渠道 → 插件账号」已有登录挑战和账号操作；预登记账号和供应商账号标识不同。 | 分别核对 WorkBuddy 国内/国际、小浣熊、Loomy、CodeArts 和支持的 Magpie 提供商；不能假设每家支持同一认证方式、额度查询或批量动作。 |
| [上游签到](https://github.com/aimod-cc/Agent2API/blob/f1f77a082ddfc76733e9c6980f1136a9388bad84/desktop-tauri/ui-islands/src/islands/checkin-page.tsx)：账号与福利入口、计划、定时补签、记录 | 已有手动/批量预检、账号排程与分页留存记录。本轮分开账号和记录、加插件过滤；隐藏已选账号时不执行批量操作。 | 计划、补签和领奖不能模拟成功，由真实能力驱动。自动签到保持管理员可见且默认关闭；不改客户领额度的签到。 |
| [模型](https://github.com/aimod-cc/Agent2API/blob/f1f77a082ddfc76733e9c6980f1136a9388bad84/desktop-tauri/ui-islands/src/islands/models-page.tsx)：提供商分组、拉取、勾选、上游名/映射名、批量可见性 | 已有账号隔离的模型同步和审核入口；上游模型标识不是统一客户别名。 | 从账号直达其模型，不输入内部 ID；导入、发布、可用路由分别验证；保留已有定价和权限。 |
| [路由](https://github.com/aimod-cc/Agent2API/blob/f1f77a082ddfc76733e9c6980f1136a9388bad84/desktop-tauri/ui-islands/src/islands/routing-page.tsx)：分组、规则、成员排序、执行过程和请求回放 | 插件路由已有候选、主备、影响预览和回滚入口；不代表覆盖全部执行选项。 | 以别名串起候选、排除原因、修复入口和回跳；草稿、网关应用与调用证据分开。历史只读，不重发客户请求。 |

**跨页验收**：来源 → 原包和版本 → 安装状态 → 账号授权 → 模型同步/审核 → 路由主备和排除原因。每一步验证可用、不支持、请求失败和配置未生效。只凭 UI 或模拟请求不能宣称插件已经运行。桌面宿主能力须区分本机与服务器，不在 AIGX 网页伪造本机安装。

## 全 A2A 插件系统总览页（`/plugin-system`，#23）

- 布局与路由：管理员页 `/plugin-system`（由插件工作区总览快捷入口与兼容矩阵内链进入；侧栏插件分组维持「插件工作区」+「兼容矩阵」两项；非管理员深链不请求 `/api/plugins/*`）。
- 数据源：只读后端实时端点 `/api/plugins/sources`、`/installs`、`/package/source-locks`、`/accounts/pre-enrollments`（含每账号 `/catalog`，首屏最多 32 个未撤销账号，超出明示未逐项读取）、`/provider-accounts`、`/checkins`、`/route-network`（含每渠道 `/history`，最多 16 个渠道）、`/api/plugin-task-grants`。页面不硬编码包 ID、版本、默认源或签名；503/404/读取失败与空列表分开显示。
- 展示范围：A2A v3.7.4 契约插件族（agent WASM、web WASM、QuickJS 定时任务、本机采集、脚本 provider、Magpie 非 provider 扩展）× 生命周期阶段（来源/目录 → 验证/签名 → 审核/批准 → 安装 → 启用/运行 → 停用/升级回滚/卸载），以及账号登录/续期/撤销/预登记、模型同步/审核/发布、签到/受控任务、路由候选/主备/排除原因/历史修订、能力权限与签名信任汇总、缺口矩阵域级快照。
- 四态与口径：与 `docs/PLUGIN-A2A-V374-FULL-GAP-MATRIX.md` 对齐。没有运行健康接口时「通过」恒为 0；预览、目录声明、合成样本、单测与静态检查不计为已运行或已兼容。真实账号/真实上游验收仍为 0，须由独立验收（#24）在隔离环境完成。
- 验证：`src/lib/a2aPluginSystem.test.ts`、`src/pages/PluginSystemCompatibility.test.tsx`、`e2e/plugin-system-compatibility.spec.ts`（E2E 均为本地 API 桩，不构成真实验收）。

## 定时插件、任务实例和自动维护

- [A2A v3.7.4 定时插件视图](https://github.com/aimod-cc/Agent2API/blob/ba2afa31f8b6f81df4b37682f774e7399563aa49/desktop-tauri/ui-islands/src/islands/plugins-scheduled-pane.tsx)分开读取任务插件、任务实例。在 AIGX 也分别验收：原包来源、版本、安装与卸载，和选插件、配置参数/时区/排程、立即运行、结果记录。目录、保管、禁用安装都不是实例已排程或运行证明。
- AIGX 插件定时任务页当前只读取已有安装管理记录并可进入定时插件目录。不把不存在的任务实例接口接到系统维护的预设任务接口；前端未提供伪造的创建、运行、计划或历史。私有禁用记录仍由对应原包工作区显示，不冒充通用安装记录。
- 系统自动维护保留本机已有的模型目录刷新与更新检查。插件源自动同步、插件版本检查、升级/失败回执和维护历史单独跟踪。手工刷新目录不是自动维护计划，定时插件实例也不是维护任务。
- 喜鹊另作验收线：用 [Magpie 主仓库](https://github.com/yetone/magpie)和[社区插件目录](https://github.com/magpie-community/plugins)对照提供商、网关中间件、钩子、路由策略、工具、页面及 Agent 等插件面；A2A 能发现社区包不等于 AIGX 支持喜鹊的这些能力。

### 自动维护的插件侧独立验收

以 [A2A v3.7.4 自动维护的任务注册](https://github.com/aimod-cc/Agent2API/blob/ba2afa31f8b6f81df4b37682f774e7399563aa49/desktop-tauri/src-tauri/server/src/server/core/maintenance/mod.rs)和[插件维护结果](https://github.com/aimod-cc/Agent2API/blob/ba2afa31f8b6f81df4b37682f774e7399563aa49/desktop-tauri/src-tauri/server/src/server/core/maintenance/tasks.rs)为证：原生社区目录检查与 Magpie 检查是独立的维护项。Magpie 的清单刷新和已安装脚本更新检查也分别记录。AIGX 前端对照时应分别展示计划、最新结果、明细和失败重试（后端真实支持才开放），不能把检查更新显示成自动安装，也不能把手工刷新或任务插件执行记成这两项。维护页迁移不改现有模型目录与软件更新任务。
