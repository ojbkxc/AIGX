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
