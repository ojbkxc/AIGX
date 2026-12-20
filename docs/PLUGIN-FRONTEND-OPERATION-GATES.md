# 插件前端验收矩阵：A2A v3.7.4 / Magpie

前端核对基线：AIGX `7dcc04858e3652cb9feb73e519a6f0d162ab50b8`。上游比较基线：[Agent2API v3.7.4](https://github.com/aimod-cc/Agent2API/releases/tag/v3.7.4) (`ba2afa31f8b6f81df4b37682f774e7399563aa49`)、[Magpie v0.1.6842](https://github.com/yetone/magpie/releases/tag/v0.1.6842)、[Magpie 社区 registry（schema 1，独立更新）](https://raw.githubusercontent.com/magpie-community/plugins/main/registry.json)。后者并非固定包版本，不作为安装授权；按 [A2A 官方源基线](PLUGIN-A2A-V374-CATALOG-BASELINE.md) 核对具体 A2A 包版本，按原始发行物核对其他包，不以目录类别推断实际能力。

## 喜鹊在 A2A 中的位置：统一提供商目录

以下是**操作验收条件**，不是已通过的测试。AIGX 核对基线为 `1e92229`：当时仍有独立的 `/magpie-plugins` 链接。以 A2A v3.7.4 的实际接入为本期目标；下表原有的 Magpie 独立宿主扩展清单仅记录产品差异，不等于本期要再造一套桌面管理台。

|操作|应观察到的结果|
|---|---|
|进入插件页，切换全部 / Agent2API / Magpie|同一个提供商目录；切换生态重置来源分级。上游有脚本能力才显示 Magpie 选项；AIGX 的只读发现不能冒充可执行能力。|
|选 Agent2API 或 Magpie 后筛来源|前者为官方、社区；后者为官方、推荐、社区。没有可核对的来源分级时不得推断，未知与已知分开；「全部」视图可筛受信来源。|
|由模型或提供商定位插件|回到同一插件页并定位对应详情，不能将目录包名直接当作账号或 provider ID；找不到或有歧义时不默认选择另一条记录。|
|从原喜鹊链接进入、后退、刷新|保持生态筛选，不重复创建入口、来源或安装记录；单纯导航不应下载或启用包。|
|两种生态均有同名条目，或一个包有多个提供商|名称可相同，实际身份、来源和版本不能混用；逐条核对安装、账号授权与运行状态，不能把目录搜索命中当作运行成功。|

上游依据：[目录及来源分级](https://github.com/aimod-cc/Agent2API/blob/ba2afa31f8b6f81df4b37682f774e7399563aa49/desktop-tauri/ui-islands/src/islands/plugins-filter-bar.tsx#L96-L164)、[提供商到插件详情的导航](https://github.com/aimod-cc/Agent2API/blob/ba2afa31f8b6f81df4b37682f774e7399563aa49/desktop-tauri/ui-islands/src/islands/plugins-navigation.ts#L15-L42)。建议桌面及窄屏分别测试同名条目、无脚本能力、旧链接、空目录、分级未知与取消操作。不以页面数量计算兼容率。

**判据**：UI=静态界面可达；Mock=已有本地浏览器用例、不是实测运行；契约=未见完成该操作所需的 AIGX API/UI 闭环；宿主=能力只属于本机/专属宿主，主控制台不得冒充支持。不将“来源可核对”“已安装”“已启用”“实际运行过”“对客户可见”合并。

|工作台 / 操作|当前边界|验收及缺口|
|---|---|---|
|插件总览、安装管理、源和目录|UI + Mock：导航、源证据、安装状态|刷新、搜索/按更新时间排序、详情、源增删、版本固定、验证、明确批准安装/启用/升级/停用/卸载/回退须独立验收。源列表区分失联、未接入、空；核对安装影响和现网修订。|
|A2A 官方任务原包|Mock：托管复核、过期审批不重放、精确就绪才可记录私有禁用安装；不是任务启用|官方目录列出 New API 登录保活与签到 1.0.2、AI 厂商官方状态监控 1.0.0、Supabase 免费项目保活 1.0.0。分别核对原包声明；不把三个都映射成签到。|
|插件任务/作业生命周期|契约|配置表单和所需授权、保存但不启用、时区与下次执行、手动提交、进度、取消、失败/不确定、历史、停用及回滚均需按原包动作确认；关闭/刷新页面不代表取消或重复派发。|
|自动维护|UI：系统设置中的模型目录与软件更新维护设置及记录|与插件作业、供应账号签到、本平台客户签到分别记账；不能用自动维护页证明插件作业存在。|
|供应插件账号|Mock：账号列表和续期流程、任务状态只读|登录/续期/取消/停用/撤销、凭据状态、同插件多账号、账号级支持能力；人机验证只显示待人工处理及明确的人工入口。切号需本机文件/凭据槽的能力归宿主，不可在网页假装执行。|
|上游签到|Mock：手动批量预检→显式确认、日历、历史、动作状态、未确认不重派|v3.7.4 异步批量作业实时进度、预算/剩余、停止、人工验证状态定向刷新、与定时互斥需后端收据；需按能力区分每日签到、领取及任务，不支持不得显示为失败或成功。管理员专用，自动签到不对客户开放。|
|模型管理|Mock：账号草稿、同步/方法、发布区分；静态不能证实客户可达|上游模型按账号隔离，客户别名统一；审批和路由分离。v3.7.4 自定义积分倍率、模式、批量测试后的禁用及行为指纹留存各独立比较，不直接改线上默认值。|
|路由网络|Mock：预演、过期草稿、候选/排除与快照回滚|v3.7.4 周期性可用时段、按提供商自动纳入、兜底和按 Key/模型筛选强制粘滞改绑独立验收。保留预演/提交、网关生效和真实请求证据三种状态。|
|Magpie provider|UI：目录/兼容性可记录；原脚本宿主未因目录出现而恢复|显示包身份、实际 provider ID 与账号三者，验证多 provider 包；未验收原包安装、授权、模型、路由链条前不显示可用。|
|Magpie middleware / hooks|契约|按包显示启停、顺序、适用范围及每个 hook 是否支持，包括请求、账号、提供商、流事件、响应与用量；只展示数据，不动态运行第三方代码。|
|Magpie routing strategies|契约|已启用且实际注册的策略才可在路由选择器出现；禁用时预演影响、显式回退到安全内置策略。它不是 provider。|
|Magpie tools|契约|工具、适用范围、人工授权与拒绝分别展示；目录发现不代表可调用。|
|Magpie pages / panels|宿主，AIGX 先仅显示元数据|上游支持自有页面、内建页槽/替换；AIGX 背负管理员会话，未经隔离验收不能执行页面脚本、嵌入任意 URL 或继承管理员凭据。|
|Magpie agent 及行菜单扩展|宿主，AIGX 先仅显示元数据|有/无入口点都可声明 agent；桌面启停/接管与网页版模型账号不是同一身份。扩展菜单不替代核心按钮，不将宿主状态写成已部署。|
|A2A local collectors|宿主|明确数据采集端、版本和最后证据，本机采集不等于服务器采集，更不是网关推理。|

Magpie 行为依据：[官方运行时文档](https://github.com/yetone/magpie/blob/main/docs/subsystems/plugin-runtime.md)、[网关中间件文档](https://github.com/yetone/magpie/blob/main/docs/subsystems/gateway-middleware.md)、[社区注册规范](https://github.com/magpie-community/plugins#readme)。A2A 转发的 Magpie 脚本快照全部声明 provider；不能拿它证明 Magpie 的其他扩展类型已支持。架构优先级：先锁定目录/状态与安全只读降级，再交付账号、模型、路由、签到的独立操作收据，最后逐家族接入宿主专属能力。

**回归入口（本次仅源码核对，不代表重新运行）**：在 `frontend` 构建后执行 `npx playwright test e2e/plugin-workspace-navigation.spec.ts e2e/plugin-official-task-custody.spec.ts e2e/upstream-checkin-batch.spec.ts e2e/plugin-account-catalog-methods.spec.ts e2e/plugin-route-impact.spec.ts`。它们运行本地静态站和 API 桩；未测试客户流量、真实账号、第三方执行、计费或生产。
