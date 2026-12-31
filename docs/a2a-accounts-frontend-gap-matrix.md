# A2A 账号菜单 → AIGX 插件账号页：全量前端操作差距矩阵

> 审计范围：只读比对 A2A 账号前端与 AIGX 账号页当前实现，不改源码。  
> A2A 参照：`D:\tmp\a2a-beta4\desktop-tauri\ui-islands\src\islands`（`accounts-*`、`add-account-*`、`add-provider-*`、`add-custom-provider.tsx`、`add-dynamic-provider.tsx`、`add-workbuddy-provider.tsx`、`table-shell.tsx`）。  
> AIGX 现状：`D:\tmp\aigx-acct-a2a\frontend\src\pages\accounts\**`；后端核对：`src/api/admin/plugin_catalog/provider_accounts.rs`、`src/app/router.rs`。  
> 判定口径：`已实现` = 入口存在且可操作/有真实接口；`占位/只读` = 有 UI 但不可操作、禁用或只读说明；`缺失` = 没有入口；`不适用` = 仅 A2A 桌面客户端/Tauri/本机进程专有，Web 端 AIGX 无法等价提供。

## 0. 先说明几个容易误判的口径

- A2A 当前 `ACCOUNT_COLUMNS` 实际为 10 列：`pick / order / account / proxy / connections / status / limits / expiry / usage / actions`（`accounts-columns.ts:54-83`）。AIGX 的注释与 `AccountColumns.ts` 仍提到「今日消耗」列（`AccountColumns.ts:37-49`），但本快照 A2A 列定义中没有该列；本文不把「今日消耗」计作 A2A 缺口。
- A2A 没有表头点击排序，也没有自定义右键菜单；排序来自「分组/组内拖拽 + 分组设置里的自动消耗规则」，更多操作来自行尾 `⋯` 菜单。AIGX 同样无表头排序/右键菜单；不把不存在的交互计为缺口。
- A2A 的「导入」分段当前被 `IMPORT_SEGMENT_ENABLED = false` 关闭（`add-provider-pick.tsx:52-60`），`add-provider-import.tsx` 的导入面板不可达；但 WorkBuddy 的「导入凭证文件」分段是可达的，且多家内置 provider 的 `fileImport` 可达，本文按实际可达入口计数，并在添加账号一节注明该隐藏分段。
- AIGX 的 `rowsByProvider()` 按 provider 名字母序重排（`mappers.ts:39-48`），所以「调整提供商顺序/保存排序」虽然会调用 `reorderAccounts`，列表显示仍按字母序，用户看不到组顺序变化；矩阵中该项判 `已实现`，但在缺口说明中标注为显示缺陷，不把它误报成「没有接口」。
- AIGX `AccountColumns.ts:25` 把 `connections` 标为不可用，但 `AccountTable.tsx:357-359` 实际使用 `/connections` 真实读数；这是列设置标注与实现的漂移，矩阵中「连接数」判 `已实现`。
- AIGX 后端明确拒绝 `proxy / maxConcurrent / maxRpm / userAgent / usageQuery` 等 PATCH 字段（`provider_accounts.rs:2409-2423`），同时另有独立 `/rpm-policy`、`/usage-schedule` 端点（`router.rs:761,872`）。因此「请求速率」不能笼统写成“AIGX 不支持限速”：按账号的 RPM 策略已实现，A2A 的多条件限制器未实现。

## 1. 页面工具栏、刷新与加载态

| # | A2A 操作 | A2A 位置 | AIGX 现状 | 判定 | 缺口说明 | 需要的后端支持 |
|---|---|---|---|---|---|---|
| T1 | 刷新账号列表（重读账号与插件状态，不刷新 Token/余额） | `accounts-page.tsx:476-480` | `PluginAccountsPage.tsx:896-898` 调 `load()`；`load` 同时读账号/连接数/快照 | 已实现 | 无 | 无 |
| T2 | 刷新中禁用并显示「刷新中…」 | `accounts-page.tsx:476-480` | `PluginAccountsPage.tsx:896-898` `pending` 禁用；按钮无「刷新中」文案 | 已实现 | 仅文案差异 | 无 |
| T3 | 添加账号按钮 | `accounts-page.tsx:484-488` | `PluginAccountsPage.tsx:899-901` 打开 `AddAccountDialog` | 已实现 | 向导内容差距见第 14 节 | 无 |
| T4 | 查询全部账号余额（含禁用账号） | `accounts-page.tsx:489-492`；`accounts-usage.ts:167-175` | `PluginAccountsPage.tsx:881-885` 调 `queryProviderUsage`，结果渲染在 `915-946` | 已实现 | 仅查询；不含逐账号取消/进度，见 U 节 | 无 |
| T5 | 取消全部余额查询 | `accounts-page.tsx:493`；`accounts-usage-tasks.ts:157-161` | 无对应入口；仅选中查询的 `DurableUsageJob` 可请求停止（`DurableUsageJob.tsx:105`） | 缺失 | 全量查询一旦发出无法从页面取消 | 查询任务取消/批量 cancel 接口；或把全量查询改为可取消的后台任务 |
| T6 | 查询余额按钮在无支持账号时禁用 | `accounts-page.tsx:489-490` | `PluginAccountsPage.tsx:881` 只按 pending/loading 禁用，不按能力禁用 | 缺失 | 无支持账号时仍可点，依赖接口返回 unsupported | 前端可读取能力位；无需新增后端 |
| T7 | 查询中显示「启动中…/重新查询」 | `accounts-page.tsx:489-492` | `PluginAccountsPage.tsx:884` 仅「查询中…」 | 已实现 | 无 | 无 |
| T8 | 自动事件推送（账号/连接数/余额状态变化） | `accounts-page.tsx:686-689`；`accounts-realtime.ts`；`accounts-data.ts:106-143` | `PluginAccountsPage.tsx:188-197` 用 10s 轮询；`listAccountConnections` 同轮读取 | 已实现 | 机制降级为轮询，不是 SSE；连接数只在刷新轮次更新 | 若要实时：SSE/WebSocket 事件流 |
| T9 | 自动刷新开关（AIGX 额外提供） | A2A 无开关；SSE 自动 | `PluginAccountsPage.tsx:199-205,891-895`；localStorage 持久化 | 已实现 | AIGX 额外能力，不计 A2A 缺口 | 无 |
| T10 | 加载骨架/失败重试/空态（无账号、筛选无结果、全部隐藏） | `accounts-page.tsx:578-594` | `PluginAccountsPage.tsx:1062-1095`；`AccountMobileView.tsx:77-90` | 已实现 | 无 | 无 |
| T11 | 刷新失败保留上一次成功列表并显示错误 | A2A 3.7.5 `accounts-page.tsx`：`showFloatingListError`、`retryListLoad` | 同一登录会话遇到临时网络/服务错误，桌面列表与手机卡片保留为只读，可重试；权限拒绝、保管不可用、切换会话及首次加载失败均不展示旧账号 | 已实现（前端） | 旧记录不参与写操作；验收见 `plugin-account-menu-journey.spec.ts` 和 `PluginAccountsPage.test.tsx` | 无 |
| T12 | 顶部状态摘要（已加载/总数/各状态数） | `accounts-page.tsx:517-524` 的表格计数 | `AccountTable.tsx:517-524` 显示总数/已授权/待登录/已停用/已撤销 | 已实现 | 无 | 无 |

## 2. 搜索、筛选与状态分段

| # | A2A 操作 | A2A 位置 | AIGX 现状 | 判定 | 缺口说明 | 需要的后端支持 |
|---|---|---|---|---|---|---|
| F1 | 提供商筛选下拉（全部 + 每家计数） | `accounts-page.tsx:407-435`；`providerSummaryList` | `AccountListControls.tsx:5-39` 多选 popover；`PluginAccountsPage.tsx:843-850` | 已实现 | AIGX 为多选，A2A 为单选；AIGX 是超集 | 无 |
| F2 | 提供商下拉内搜索/无匹配提示 | `accounts-page.tsx:424-431` | `AccountListControls.tsx:30-36` 搜索框与「没有匹配的提供商」 | 已实现 | 无 | 无 |
| F3 | 账号搜索框（按名字/邮箱/备注定位） | `accounts-page.tsx:438-446`；`accounts-domain.ts:890-904` | `PluginAccountsPage.tsx:833-841`；`mappers.ts:57-67` | 已实现 | 有搜索框，但匹配字段不同，见 F4 | 无 |
| F4 | 搜索命中邮箱/昵称/UID/备注名/ID | `accounts-domain.ts:892-904` | `mappers.ts:64-67` 只匹配 id/label/group/channel/provider/tenant/source_lock/status | 缺失 | AIGX 账号模型没有 email/nickname/identifier 字段，搜不到这些内容 | 后端账号视图补充 email/nickname/identifier；前端扩展匹配字段 |
| F5 | 状态分段：全部/启用/禁用 | `accounts-page.tsx:449-462` | `PluginAccountsPage.tsx:91-97,858-868` 提供全部/已授权/待登录/已停用/已撤销 | 已实现 | AIGX 多出待登录/已撤销两档；A2A 的启用/禁用语义可由 active/disabled 对应 | 无 |
| F6 | 状态分段计数 | `accounts-page.tsx:456-461`；`accounts-domain.ts:953+` | `PluginAccountsPage.tsx:266,864-865`；`mappers.ts:51-55` | 已实现 | 计数按 provider/搜索/分组收窄，但未按限额筛选收窄 | 无 |
| F7 | 限额分段：全部/正常/已限流 | `accounts-page.tsx:464-472`；`accounts-domain.ts:917-928` | 无对应筛选；`PluginAccountsPage.tsx:91-97` 只有状态 | 缺失 | 无法筛出限流/余额不足/Token 限额账号 | 账号视图需暴露限流状态/限额摘要；前端加第三分段 |
| F8 | 状态选「禁用」时限额分段置灰 | `accounts-page.tsx:467-469` | 无 | 缺失 | 没有限额分段，也就没有联动禁用 | 前端实现；依赖 F7 |
| F9 | 清除全部筛选 | `accounts-page.tsx:535-539,591-593` | `PluginAccountsPage.tsx:1016-1020,1089-1093` | 已实现 | 无 | 无 |
| F10 | 移动端筛选角标显示生效条数 | `accounts-page.tsx:393-401` | `PluginAccountsPage.tsx:909` 计算 provider+status+group；`AccountMobileView.tsx:20-35` | 已实现 | AIGX 角标不计 query；属显示细节 | 无 |
| F11 | 搜索/筛选变化自动回第一页并滚到顶部 | `accounts-page.tsx:153-158` | `AccountTable.tsx:475` 的 `windowScope` 变化会回第一页；滚动容器未重置 | 已实现 | 页码会重置，滚动位置不一定回顶 | 前端补 scrollTop 重置 |
| F12 | 自定义分组筛选（AIGX 额外） | A2A 无账号分组标签概念 | `PluginAccountsPage.tsx:851-856`；`mappers.ts:70-77` | 已实现 | AIGX 额外能力，不计 A2A 缺口 | 无 |
| F13 | 筛选后保留已选并提示隐藏数量 | `accounts-page.tsx:240-247,540-545` | `PluginAccountsPage.tsx:271-272,1008-1015` 警告并排除隐藏已选 | 已实现 | 语义不同：AIGX 排除隐藏已选，A2A 仍参与并提示；AIGX 更安全，但不等价 | 无 |

## 3. 分组带与组级操作

| # | A2A 操作 | A2A 位置 | AIGX 现状 | 判定 | 缺口说明 | 需要的后端支持 |
|---|---|---|---|---|---|---|
| G1 | 按 provider 显示分组带（图标/名称/账号数） | `accounts-panels.tsx:234-288` | `AccountTable.tsx:580-592`；`ProviderIcon.tsx` | 已实现 | 无 | 无 |
| G2 | 点击分组带折叠/展开本组 | `accounts-panels.tsx:226-231`；`accounts-page.tsx:267-268` | `AccountTable.tsx:583-591` 仅箭头按钮可点；`PluginAccountsPage.tsx:819-826` | 已实现 | AIGX 不支持点整条带宽折叠，只支持按钮 | 前端事件委托即可 |
| G3 | 折叠全部/展开全部 | `accounts-page.tsx:555-560` | `PluginAccountsPage.tsx:1036-1041`；`AccountTable.tsx:829` | 已实现 | 无 | 无 |
| G4 | 组头显示「第 N 顺位」 | `accounts-panels.tsx:241-243` | 无；`AccountTable.tsx:583-591` 只显示 provider 与数量 | 缺失 | 看不出组优先级/队列位置 | 后端需返回组顺位或前端按有序队列计算 |
| G5 | 拖动分组带调整整组顺序 | `accounts-panels.tsx:238-240`；`accounts-page.tsx:301-323`；`accounts-queue-drag.ts:159-170` | 无拖拽；仅 `GroupSettingsDialog` 上下按钮；`rowsByProvider` 仍字母序 | 缺失 | 没有组拖拽；组顺序保存后列表也不按保存顺序渲染 | 后端有序队列已有；前端需按队列渲染并加拖拽 |
| G6 | 组头统计（总数/启用/禁用/限流数） | `accounts-panels.tsx:250-255` | `AccountTable.tsx:590` 只显示该组行数 | 缺失 | 看不到每组启用/禁用/限流分布 | 账号列表需返回分组汇总；或前端按状态聚合 |
| G7 | 组头显示本页数量 | `accounts-panels.tsx:256` | 无 | 缺失 | 分页时不知道本页占全组多少 | 前端可按 pageMembers 计算；需后端分页数据 |
| G8 | 组头余额合计徽章（可用合计/最低比例/部分读数警告） | `accounts-panels.tsx:257`；`accounts-usage-group.tsx:82-225` | 无 | 缺失 | 缺少整组可用余额/最低额度概览，无法一眼看组额度 | 需按组返回各账号余额读数；纯前端聚合也可但要有全量读数 |
| G9 | 组头排序规则摘要按钮（点击进分组设置） | `accounts-panels.tsx:258-265` | 无 | 缺失 | 看不出当前组是否启用自动消耗规则 | 后端排序规则接口/字段 |
| G10 | 组头「＋」添加该 provider 账号 | `accounts-panels.tsx:267-278` | 无组头添加入口；只能顶部添加后选 provider | 缺失 | 从某组直接加号要回顶部再选一次 | 前端可复用 `openProvider`；AIGX 需新增直达 provider 的打开参数 |
| G11 | 组头齿轮打开分组设置 | `accounts-panels.tsx:279-282` | 无组头齿轮；只能批量条「分组设置」 | 缺失 | 入口位置不一致，组内操作不顺手 | 前端 |
| G12 | 组头 `⋯` 菜单：全部启用（含被筛选隐藏账号） | `accounts-panels.tsx:151-155` | 无组级菜单；`PluginAccountsPage.tsx:1030-1035` 只有「分组设置」 | 缺失 | 只能逐行或到批量弹窗选，不能一键整组启用 | 后端已有 batch enable；前端补组级入口 |
| G13 | 组头 `⋯`：全部禁用 | `accounts-panels.tsx:156-160` | 无 | 缺失 | 同上 | 后端已有 batch disable |
| G14 | 组头 `⋯`：批量操作本组（预选整组） | `accounts-panels.tsx:161-165` | 无 | 缺失 | 不能在组内直接打开批量弹窗并预选 | 前端；复用 BatchActionsDialog |
| G15 | 组头 `⋯`：导出本组账号（每账号一个 JSON，含隐藏账号） | `accounts-panels.tsx:166-170`；`accounts-export.ts:20-31` | 无组级导出；仅单账号 `PluginAccountsPage.tsx:689-716` | 缺失 | 不能整组导出，筛选隐藏的组内账号也导不到 | 后端 `export-files` 支持 provider 选择；或前端循环单账号导出 |
| G16 | 组头 `⋯`：折叠/展开本组 | `accounts-panels.tsx:172-175` | 由 `AccountTable.tsx:583-591` 箭头实现 | 已实现 | 功能有，但不在组菜单里 | 无 |
| G17 | 组头显示排序规则摘要/自动规则生效时锁行拖拽 | `accounts-panels.tsx:258-265`；`accounts-page.tsx:324-328,370-374` | 无自动规则；`AccountTable.tsx:255-295` 无规则锁 | 缺失 | 无规则时行拖拽正常；规则锁不存在 | 后端排序规则接口 |

## 4. 选择与批量条

| # | A2A 操作 | A2A 位置 | AIGX 现状 | 判定 | 缺口说明 | 需要的后端支持 |
|---|---|---|---|---|---|---|
| S1 | 行首勾选单选 | `accounts-table-row.tsx`；`accounts-panels.tsx:1577-1582` | `AccountTable.tsx:242-250,562-566` | 已实现 | 无 | 无 |
| S2 | 表头全选当前页/已加载账号 | `accounts-page.tsx:507-515`；`accounts-panels.tsx:1579-1582` | `AccountTable.tsx:562-566` | 已实现 | 无 | 无 |
| S3 | 全选半选态（indeterminate） | `accounts-page.tsx:507-510`；`accounts-panels.tsx:1579` | `AccountTable.tsx:564-566`；`PluginAccountsPage.tsx:997-998` | 已实现 | 无 | 无 |
| S4 | 批量条全选复选框 | `accounts-page.tsx:506-515` | `PluginAccountsPage.tsx:992-1004` | 已实现 | 无 | 无 |
| S5 | 选择当前页/已加载账号 | `accounts-page.tsx:508-515` | `PluginAccountsPage.tsx:994-1004`；`AccountTable.tsx:562-566` | 已实现 | 无 | 无 |
| S6 | 选择全部筛选结果（跨分页/全量 ID） | `accounts-page.tsx:516-518,251-263`；`getAccountSelection` | `PluginAccountsPage.tsx:287-299` 只对 `visible` 全选；`api.ts:682-688` 有 `selectAccountIds` 但页面未调用 | 缺失 | 只能全选当前页/当前已加载，不能“全选筛选结果 N 个” | 后端已有 `/selection`；前端接入即可 |
| S7 | 取消选择 | `accounts-page.tsx:519` | `PluginAccountsPage.tsx:1005-1007` | 已实现 | 无 | 无 |
| S8 | 已选数量/总数量读数 | `accounts-page.tsx:520-522` | `PluginAccountsPage.tsx:1003` | 已实现 | 无 | 无 |
| S9 | 当前显示「N 家 · M 行」摘要 | `accounts-page.tsx:523-528` | 无 | 缺失 | 批量条不显示当前分组/行数摘要 | 前端 |
| S10 | 被筛选隐藏的已选账号提示 | `accounts-page.tsx:541-545` | `PluginAccountsPage.tsx:1008-1015` | 已实现 | AIGX 提示并排除隐藏项；A2A 提示但仍参与 | 无 |
| S11 | 不在本页但仍在筛选结果内的已选提示 | `accounts-page.tsx:540` | 无 | 缺失 | AIGX 只区分 visible/隐藏，不区分「同筛选但不在当前页」 | 前端需区分 pageRows 与 filterIds |
| S12 | 组顺位锁定提示 | `accounts-page.tsx:529-534` | 无 | 缺失 | 无自动规则/组拖拽，故无锁定态 | 依赖 G5/G17 |
| S13 | 批量操作按钮仅在已选时出现 | `accounts-page.tsx:564-570` | `PluginAccountsPage.tsx:1042-1048`；`992-993` 整条仅在 visible 或 selected 时出现 | 已实现 | 无 | 无 |
| S14 | 打开批量操作并预选已选账号 | `accounts-page.tsx:568-570`；`accounts-data.ts:59-78` | `PluginAccountsPage.tsx:1044-1048,1202-1207` | 已实现 | 无 | 无 |
| S15 | 批量条内清除筛选 | `accounts-page.tsx:535-539` | `PluginAccountsPage.tsx:1016-1020` | 已实现 | 无 | 无 |
| S16 | 批量条「调整提供商顺序」 | `accounts-page.tsx:550`；`accounts-group-order.tsx:24-41` | `PluginAccountsPage.tsx:1030-1035` 打开 `GroupSettingsDialog`；内部有组顺序上下移动/保存（`GroupSettingsDialog.tsx:330-347,386-390`） | 已实现 | 保存后 `rowsByProvider` 仍按字母序显示，属显示缺陷 | 无新增；前端按保存的队列渲染 |
| S17 | 隐藏账号入口 | `accounts-page.tsx:551`；`accounts-hidden-notice.tsx:22-35` | `PluginAccountsPage.tsx:905-907`；`HiddenAccountsDrawer.tsx:57-70` | 已实现 | 入口有；抽屉能力缺口见 X 节 | 无 |
| S18 | 列设置入口 | `accounts-page.tsx:561-563` | `AccountTable.tsx:537-542` | 已实现 | 无 | 无 |
| S19 | 折叠/展开全部分组 | `accounts-page.tsx:555-560` | `PluginAccountsPage.tsx:1036-1041` | 已实现 | 无 | 无 |

## 5. 表格列、列设置、排序、拖拽与分页

| # | A2A 操作 | A2A 位置 | AIGX 现状 | 判定 | 缺口说明 | 需要的后端支持 |
|---|---|---|---|---|---|---|
| TB1 | 账号表列集合（选择/顺序/账号/代理/连接数/状态/限流/有效期/余额/操作） | `accounts-columns.ts:54-83` | `AccountColumns.ts:37-49` 全部包含，另加 catalog；`AccountTable.tsx:241-393` 均渲染 | 已实现 | 代理/限流是占位列；余额/有效期列细节见 R 节 | 无 |
| TB2 | 列显示/隐藏 | `accounts-page.tsx:210-224`；`accounts-columns.ts` | `AccountTable.tsx:470,538-541`；`lib/tableColumns.ts:229-247`；`TableColumnSettings.tsx:207-244` | 已实现 | 锁定列比 A2A 多（pick/order/account/status/actions 不可隐藏） | 无 |
| TB3 | 列顺序拖拽 | `accounts-page.tsx:210-224`；`TableColumnSettings` 公共件 | `TableColumnSettings.tsx:131-175,212-235`；`lib/tableColumns.ts` | 已实现 | 无 | 无 |
| TB4 | 列对齐三档（左/中/右） | `table-col-settings` 公共件；`accounts-page.tsx:210-224` | `TableColumnSettings.tsx:244-257`；`AccountTable.tsx:416` | 已实现 | 无 | 无 |
| TB5 | 列宽拖拽 | `accounts-columns.ts:254-300` | `AccountTable.tsx:498-514,568-570`；`useColumnResize` | 已实现 | 无 | 无 |
| TB6 | 列宽双击还原 | `accounts-columns.ts:302-313` | `AccountTable.tsx:568-570`；`useColumnResize` 约定 | 已实现 | 无 | 无 |
| TB7 | 列设置恢复默认 | `table-col-settings` 公共件；`accounts-page.tsx:210-224` | `AccountTable.tsx:539-541`；`TableColumnSettings.tsx:263-266` | 已实现 | 无 | 无 |
| TB8 | 列设置持久化 | `accounts-columns.ts:152-173`；列设置公共件 | `lib/tableColumns.ts:153-200`；`AccountTable.tsx:470,492-496` | 已实现 | 无 | 无 |
| TB9 | 列设置显示「不可用」原因 | A2A 无不可用列 | `TableColumnSettings.tsx:233`；`AccountColumns.ts:23-28` 标 proxy/connections/limits/dailyburn | 已实现 | `connections` 被误标不可用；见口径说明 | 前端修正 AVAILABLE_COLUMN_KEYS |
| TB10 | 组内序号 `#N` | `accounts-panels.tsx:123` | `AccountTable.tsx:298` | 已实现 | 无 | 无 |
| TB11 | 行首拖拽把手（组内排序） | `accounts-panels.tsx:116-122`；`accounts-queue-drag.ts:159-202` | `AccountTable.tsx:252-296` | 已实现 | 只支持同 provider 行间拖拽；跨组禁止 | 无 |
| TB12 | 拖动落点前后指示线 | `accounts-queue-drag.ts:100-106,108-116` | `AccountTable.tsx:271-282` 设置 `data-drag-over/edge`；CSS 绘制 | 已实现 | 无 | 无 |
| TB13 | Esc 取消拖拽 | `accounts-queue-drag.ts:140-143` | `AccountTable.tsx:255-261` Escape 只清 pointer/over 状态，不完整取消 capture | 缺失 | 拖拽中按 Esc 不能保证回滚/释放 | 前端补 pointer capture release 与状态复位 |
| TB14 | 行上移/下移按钮（AIGX 额外） | A2A 仅拖拽，无箭头按钮 | `AccountTable.tsx:299-310` | 已实现 | AIGX 额外能力，不计 A2A 缺口 | 无 |
| TB15 | 拖拽/箭头键盘上下排序（AIGX 额外） | A2A 无 | `AccountTable.tsx:255-259` | 已实现 | AIGX 额外能力，不计 A2A 缺口 | 无 |
| TB16 | 每页条数选择（20/50/100/200/全部） | `table-shell.tsx:44-52,237-248` | `AccountListControls.tsx:77-81` 提供 25/50/100/200，无 20/全部 | 已实现 | 档位不同，默认 50 vs 25；无「全部」 | 前端补档位 |
| TB17 | 跳转到指定页 | `table-shell.tsx:25-29,254-260` | 无；`AccountListControls.tsx:77-86` 只有上一页/下一页/连续模式 | 缺失 | 大数据集只能连续翻页 | 前端 |
| TB18 | 上一页/下一页 | `table-shell.tsx` TableFooter | `AccountListControls.tsx:84-85` | 已实现 | 无 | 无 |
| TB19 | 连续滚动/虚拟列表/加载更多 | `accounts-list-body.tsx:92-120,170-172`；`accounts-page.tsx:127-129` | `AccountListControls.tsx:81-85` 连续模式 + IntersectionObserver；`AccountTable.tsx:475-482` | 已实现 | 非虚拟列表；数据量大时性能不同 | 前端可选虚拟化 |
| TB20 | 页码/总页数读数 | `table-shell.tsx` TableFooter | `AccountListControls.tsx:82` 只显示范围，不显示「第 x/y 页」 | 缺失 | 只能看范围，不能看总页数 | 前端 |
| TB21 | 分页/筛选变化回第一页 | `accounts-page.tsx:153-158` | `AccountListControls.tsx:52-63` scope 变化回 page 0 | 已实现 | 无 | 无 |
| TB22 | 表格横向滚动与最小宽度 | `accounts-page.tsx:596-601`；`accounts-columns.ts:201-216` | `AccountTable.tsx:543-548`；`accounts.css` | 已实现 | 无 | 无 |

## 6. 行内读数与单元格（账号/状态/有效期/连接数/代理/限流/余额）

| # | A2A 操作 | A2A 位置 | AIGX 现状 | 判定 | 缺口说明 | 需要的后端支持 |
|---|---|---|---|---|---|---|
| R1 | 账号主行（备注名/名称）与副行（provider/渠道/租户/分组/ID） | `accounts-panels.tsx:1305-1363` | `AccountTable.tsx:312-319` | 已实现 | AIGX 显示 label/来源/channel/provider/tenant/group/id | 无 |
| R2 | 账号名回退链（备注名/邮箱/昵称） | `accounts-panels.tsx:1305-1313`；`accounts-domain.ts:displayNameOf` | `mappers.ts:displayName` 只用 label/tenant/provider/id 等 | 缺失 | AIGX 模型没有 email/nickname；无法按 A2A 口径回退 | 后端账号视图补 email/nickname；前端改 displayName |
| R3 | 账号单元格悬停详情（邮箱/标识/备注名/昵称/更新时间/来源/需重登） | `accounts-panels.tsx:1314-1347` | `AccountTable.tsx:314-318` 只有静态文本，无 tooltip | 缺失 | 看不到身份细节/更新时间/来源 | 后端补字段；前端 tooltip |
| R4 | 表头「隐藏账号名」眼睛（打码/恢复） | `accounts-panels.tsx:1628-1637`；`accounts-page.tsx:385` | 无 | 缺失 | 演示/截图时无法一键打码 | 前端 + localStorage |
| R5 | 代理异常行内红字（代理不可用：原因） | `accounts-panels.tsx:1358-1361` | 无（代理列固定显示 —） | 缺失 | 代理坏了看不到原因 | 后端账号需返回 proxy.error |
| R6 | 状态开关（启用/禁用，即点即生效） | `accounts-panels.tsx:298-327` | `AccountTable.tsx:321-338`；`PluginAccountsPage.tsx:806-809` | 已实现 | 无 | 无 |
| R7 | 状态健康标签（需要重新登录/仅账号管理/未配置凭证/代理异常/Token 限额已禁用/上游限制） | `accounts-panels.tsx:298-327`；`accounts-domain.ts:1252-1294` | `AccountTable.tsx:334-337` 只有状态 Badge + dispatch 原因；无健康标签 | 缺失 | 看不到需要重登、缺凭证、仅账号管理、代理异常等 | 后端补 needsRelogin/chatSupported/hasCredentials/proxy.error 等字段 |
| R8 | 有效期相对读数（分钟/小时/天） | `accounts-panels.tsx:411-431` | `AccountTable.tsx:340-350`；`mappers.ts:90-104` 只按天（已过期 N 天/几天内到期/几天后） | 已实现 | 粒度较粗，分钟/小时级到期显示不精确 | 前端补粒度 |
| R9 | 双凭证有效期两行（Access Token/Refresh Token） | `accounts-panels.tsx:415-417,443-451`；`credentialExpiryRowsOf` | 无；只显示 `credential.expires_at_ms` 一条 | 缺失 | 双令牌账号只看到一条到期 | 后端需返回 refresh token 到期/授权截止等字段 |
| R10 | 长期有效/无到期时间语义 | `accounts-panels.tsx:418-421` | `mappers.ts:expiryState` 无 `longLived`，无到期显示「未设置」 | 缺失 | 长期有效被显示成「未设置」，语义不对 | 后端 capability `longLived` |
| R11 | 已过期徽章 | `accounts-panels.tsx:423` | `AccountTable.tsx:344-348` 显示「已过期 N 天」文本 | 已实现 | 无徽章样式但读数存在 | 无 |
| R12 | 连接数只在 >0 时显示，0/未知不伪造 | `accounts-panels.tsx:460-467` | `AccountTable.tsx:357-359` 显示数字或 —；`PluginAccountsPage.tsx:141-150` 真实接口 | 已实现 | 列设置误标不可用；见口径说明 | 无 |
| R13 | 连接数悬停说明（请求数/失败原因） | `accounts-panels.tsx:460-467` | `AccountTable.tsx:229-231,357-359` | 已实现 | 无 | 无 |
| R14 | 代理列内联下拉（直连/已保存代理/当前值补位/自定义…） | `accounts-panels.tsx:1367-1450`；`accounts-data.ts:245-280` | `AccountTable.tsx:356` 仅 `—` + title；`AccountSettingsPanes.tsx:28-48` 只读说明 | 占位/只读 | 代理列有格子但不可操作；无下拉、无保存、无错误标红 | 后端账号 PATCH 支持 proxy；代理池/Clash/系统代理读取与测试接口 |
| R15 | 代理下拉禁用项置灰/当前值回显/读取中/空池提示 | `accounts-panels.tsx:1382-1420` | 无 | 缺失 | 无代理选择器，自然无这些状态 | 依赖 R14 后端 |
| R16 | 限流列：正常/已限流/余额不足/Token 限额/限制器命中 | `accounts-panels.tsx:344-390` | `AccountTable.tsx:360` 仅 `—` + title；`AccountSettingsPanes.tsx:15-25` 只读说明 | 占位/只读 | 限流列不可用，无法看当前限流模型/原因 | 后端账号视图补 rateLimits/limiterStates/quota 状态 |
| R17 | 限流列最早恢复小字与明细入口 | `accounts-panels.tsx:380-388`；`accounts-limit-detail.tsx:124-213` | 无 | 缺失 | 无限流倒计时/模型明细/清除入口 | 后端限流状态/清除接口 |
| R18 | 余额列基础读数（余额/剩余/已用/总额/单位/重置） | `accounts-panels.tsx:552-652` | `safeUsageReadings.ts:11-25`；`AccountTable.tsx:362-364` | 已实现 | 只支持平铺字段；窗口/积分包不显示 | 无（基础） |
| R19 | 余额列未查询/查询失败/不支持/无数据状态 | `accounts-panels.tsx:552-564,1072-1081` | `safeUsageReadings.ts:12,24`；`PluginAccountsPage.tsx:915-926`；`AccountTable.tsx:226-228,362-364` | 已实现 | 失败/未查询用 — + title，能力提示在页顶 | 无 |
| R20 | 余额列分窗口额度（5h/每日/每周/每月，分组，模型配额） | `accounts-panels.tsx:575-590`；`accounts-usage-windows.tsx:58-127` | 无；`safeUsageReadings.ts` 只读 `balance/remaining/used/limit` | 缺失 | 无法看多窗口额度、模型配额、重置时间 | 后端 usage 结果需返回 windows/modelQuotas 结构 |
| R21 | 余额列主额度桶（套餐名 + 剩余/总量 + 进度条） | `accounts-panels.tsx:736-815,1178-1202` | 无 | 缺失 | 无法看套餐名/主桶剩余比例 | 后端 usage 结果需返回 wallets/planName/remainingPercent |
| R22 | 余额列待生效套餐徽章 | `accounts-panels.tsx:517-541,1108-1113` | 无 | 缺失 | 看不到「已领到但未生效」的套餐 | 后端 usage 结果需返回 plans/pendingUntil |
| R23 | 余额列积分明细入口（整格可点） | `accounts-panels.tsx:1084-1087,1128-1136,1190-1197`；`accounts-credit-detail.tsx:405-465` | 无 | 缺失 | 不能点开逐份积分包/流水明细 | 后端 usage 结果需返回 credits[] |
| R24 | 余额列限流跳过/禁用徽章（余额不足·已跳过/Token 限额·已跳过） | `accounts-panels.tsx:1091-1103` | 无 | 缺失 | 看不到为何账号被跳过 | 后端 limiter 状态 + 余额/Token 读数 |
| R25 | 余额列 Token 限制器第二行（周期已用/上限/倒计时） | `accounts-panels.tsx:1010-1043,1104-1105` | 无 | 缺失 | 配了 Token 规则的账号看不到消耗进度 | 后端 tokenUsage/limiter 规则 |
| R26 | 余额列更新时间/读数年龄 | `accounts-panels.tsx:1049-1066`；`accounts-usage-windows.tsx:240-267` | 无；页面只显示快照时间（`PluginAccountsPage.tsx:958`） | 缺失 | 无法判断单账号读数新旧 | 后端需返回每账号 checkedAt/updatedAt |
| R27 | 余额列「配置已变更，请重新查询」/queued/running 状态 | `accounts-panels.tsx:1049-1066` | 无 | 缺失 | 配置变更后旧读数无提示 | 后端查询任务状态 + 前端状态 |
| R28 | 状态列不重复显示「启用」徽章 | `accounts-panels.tsx:295-327` 注释 | `AccountTable.tsx:334` 同时显示状态 Badge | 已实现 | 风格差异，不算功能缺口 | 无 |

## 7. 行内操作与 `⋯` 菜单

| # | A2A 操作 | A2A 位置 | AIGX 现状 | 判定 | 缺口说明 | 需要的后端支持 |
|---|---|---|---|---|---|---|
| A1 | 行内「余额」查询该账号 | `accounts-panels.tsx:1477-1481`；`accounts-usage.ts:177-191` | 无行内按钮；`AccountSettingsDialog` 查询页有单账号「查询余额」（`AccountUsageDetail.tsx:38-50`） | 缺失 | 列表行内不能一键查余额；要进设置→查询 | 后端单账号 `/usage` 已有；前端加行按钮/状态 |
| A2 | 行内「设置」 | `accounts-panels.tsx:1482-1483` | `AccountTable.tsx:376` | 已实现 | 无 | 无 |
| A3 | 行尾 `⋯` 更多菜单 | `accounts-panels.tsx:1501-1551` | `AccountTable.tsx:101-183,382-383` | 已实现 | 无 | 无 |
| A4 | `⋯` 取消余额查询（仅查询中显示） | `accounts-panels.tsx:1514-1515`；`accounts-usage-tasks.ts:144-155` | 无 | 缺失 | 单账号查询中无法从菜单取消 | 后端单账号取消接口已有；前端接入 |
| A5 | `⋯` 启用/禁用 | `accounts-panels.tsx:1516-1519` | `AccountTable.tsx:129-136`；`PluginAccountsPage.tsx:806-809` | 已实现 | 无 | 无 |
| A6 | `⋯` 设为首选（移到全局第一位） | `accounts-panels.tsx:1520-1524`；`accounts-data.ts:144-147` | 无 | 缺失 | 不能一键置顶；AIGX 只能拖动/上移多步 | 后端已有 reorder，可把该账号移到队首；或新增 switch 语义 |
| A7 | `⋯` 并发上限入口（显示当前值） | `accounts-panels.tsx:1525-1529` | 无；`BatchActionsDialog.tsx:23` 也标不可用 | 缺失 | 无并发上限概念，入口也不存在 | 后端 PATCH maxConcurrent + 运行时执行器 |
| A8 | `⋯` 刷新 Token（逐个、未到期也尝试） | `accounts-panels.tsx:1530-1533` | `AccountTable.tsx:147-154`；`PluginAccountsPage.tsx:788-791` | 已实现 | 无 | 无 |
| A9 | `⋯` 导出账号（含凭据） | `accounts-panels.tsx:1534-1538`；`accounts-export.ts:6-54` | `AccountTable.tsx:155-160`；`PluginAccountsPage.tsx:689-716` | 已实现 | 无 | 无 |
| A10 | `⋯` 删除账号（物理删除） | `accounts-panels.tsx:1540-1546` | `AccountTable.tsx:168-175`；`PluginAccountsPage.tsx:335-362` | 已实现 | 无 | 无 |
| A11 | `⋯` 刷新 Token 禁用条件（已撤销/无接口） | `accounts-panels.tsx:1520-1533` | `AccountTable.tsx:147-154` 已按 `revoked` 禁用 | 已实现 | 无 | 无 |
| A12 | `⋯` 菜单点外关闭/Esc 关闭 | `accounts-panels.tsx:1510` Popover | `AccountTable.tsx:112-119` | 已实现 | 无 | 无 |
| A13 | 行内登录/取消登录/续期/撤销/删除（AIGX 额外） | A2A 当前无这些行按钮 | `AccountTable.tsx:365-391`；`PluginAccountsPage.tsx:309-362,579-663` | 已实现 | AIGX 额外生命周期能力，不计 A2A 缺口 | 无 |
| A14 | 行内复制账号 ID（AIGX 额外） | A2A 当前无 | `AccountTable.tsx:137-141,382-383` | 已实现 | AIGX 额外能力，不计 A2A 缺口 | 无 |
| A15 | 行内重查/详情展开（AIGX 额外） | A2A 当前无 | `AccountTable.tsx:377-381,394-399` | 已实现 | AIGX 额外能力，不计 A2A 缺口 | 无 |

## 8. 用量查询、窗口与额度明细

| # | A2A 操作 | A2A 位置 | AIGX 现状 | 判定 | 缺口说明 | 需要的后端支持 |
|---|---|---|---|---|---|---|
| U1 | 全量查询余额（有余额能力的账号） | `accounts-usage.ts:69-72,167-175`；`accounts-page.tsx:489-492` | `PluginAccountsPage.tsx:881-885`；`api.ts:364-378` | 已实现 | 无 | 无 |
| U2 | 全量查询启动中/重新查询状态 | `accounts-page.tsx:489-492` | `PluginAccountsPage.tsx:884` | 已实现 | 只有「查询中…」 | 无 |
| U3 | 取消全量查询 | `accounts-page.tsx:493`；`accounts-usage-tasks.ts:157-161` | 无 | 缺失 | 全量查询不可取消 | 后端批量取消/任务化 |
| U4 | 全量查询结果逐账号展示（含不支持原因） | `accounts-page.tsx:489-492`；`accounts-panels.tsx:1045-1068` | `PluginAccountsPage.tsx:927-946` | 已实现 | 无 | 无 |
| U5 | 全量查询失败重试 | `accounts-usage.ts:167-175`；toast | `PluginAccountsPage.tsx:921-925`「重查」 | 已实现 | 无 | 无 |
| U6 | 单账号行内查询/重查 | `accounts-panels.tsx:1477-1481`；`accounts-usage.ts:177-191` | 仅设置→查询页 `AccountUsageDetail.tsx:38-50`；无行内按钮 | 缺失 | 列表不能直接查/重查单账号 | 后端 `/usage` 已有；前端加行内状态 |
| U7 | 单账号查询启动中/查询中/重查状态 | `accounts-page.tsx:489-492`；`accounts-panels.tsx:1477-1481` | 设置页只有 `loading`（`AccountUsageDetail.tsx:45-46`） | 已实现 | 仅设置页有；行内缺 | 无（前端） |
| U8 | 单账号取消查询 | `accounts-usage-tasks.ts:144-155` | 无（`DurableUsageJob` 只取消后台批量任务） | 缺失 | 单账号查询中不能取消 | 后端单账号 cancel 已有；前端接入 |
| U9 | 查询任务排队/运行/配置变更/超时状态 | `accounts-usage-tasks.ts:24-45,73-97`；`accounts-panels.tsx:1049-1066` | 无逐账号任务状态 | 缺失 | 看不到 queued/running/config_changed/timeout | 后端任务状态投影/SSE；前端状态 |
| U10 | 全量查询含禁用账号、按能力筛选目标 | `accounts-usage.ts:69-72` | `api.ts:364-378` 全量调用；具体过滤在后端 | 已实现 | 前端不按能力过滤，依赖后端返回 | 无 |
| U11 | 自动查询开关（每账号） | `accounts-dialog-usage.tsx:122-128` | `AccountUsageSchedule.tsx:38-60`；`api.ts:837+` | 已实现 | AIGX 是「定时查询计划」，语义相近 | 无 |
| U12 | 查询间隔输入 | `accounts-dialog-usage.tsx:129-148` | `AccountUsageSchedule.tsx:48-49` 仅分钟，15–720 | 已实现 | A2A 支持秒/分/时与 30 秒–24 小时；AIGX 仅 15–720 分钟 | 后端 schedule 支持秒级/单位换算 |
| U13 | 查询间隔单位选择（秒/分钟/小时） | `accounts-dialog-usage.tsx:137-146` | 无单位选择 | 缺失 | 只能填分钟 | 前端；后端字段若为秒可直接换算 |
| U14 | 整轮查询时限（15–180 秒） | `accounts-dialog-usage.tsx:150-156` | 无 | 缺失 | 不能设置超时 | 后端 usageQuery.timeoutSeconds |
| U15 | 失败重试次数（0–上限） | `accounts-dialog-usage.tsx:157-165` | 无 | 缺失 | 不能设置重试 | 后端 usageQuery.retries |
| U16 | 查询设置复制自某账号（批量） | `accounts-batch-dialog.tsx:279-294` | 无 | 缺失 | 批量设置无模板复制 | 后端批量 usageQuery 或前端逐账号 PATCH |
| U17 | 分窗口额度显示（5h/每日/每周/每月） | `accounts-usage-windows.tsx:58-95,210-328` | 无；设置页用量窗口只读平铺字段（`AccountSettingsPanes.tsx:75-101`） | 缺失 | 不能看多窗口/模型配额/重置时间 | 后端 usage 返回 windows/modelQuotas；前端渲染 |
| U18 | 额度详情弹层：模型配额/分组窗口两个视图 | `accounts-usage-windows.tsx:279-311` | 无 | 缺失 | 无模型配额卡片、分组窗口明细 | 同上 |
| U19 | 额度详情：重置时间/到期时间/未知提示 | `accounts-usage-windows.tsx:303-308` | 无 | 缺失 | 只读字段里没有窗口时间 | 同上 |
| U20 | 积分明细：逐份积分包（面额/已用/剩余/单位） | `accounts-credit-detail.tsx:136-240,405-465` | 无 | 缺失 | 不能看逐份包 | 后端 usage 返回 credits[] |
| U21 | 积分流水（带符号金额/时间/备注） | `accounts-credit-detail.tsx:158-195` | 无 | 缺失 | 不能看收支流水 | 后端 credits[].record/amount/remark/at |
| U22 | 已用完/已过期积分包折叠组 | `accounts-credit-detail.tsx:343-360,438-460` | 无 | 缺失 | 长列表无法折叠已失效包 | 后端 credits[].spent/expireAt |
| U23 | 待生效套餐徽章/悬停清单 | `accounts-panels.tsx:517-541,1108-1113` | 无 | 缺失 | 看不到待生效套餐 | 后端 plans/pendingUntil |
| U24 | 积分到期提醒（即将到期汇总） | `accounts-credit-detail.tsx` 顶部 `expiryText`；`accounts-panels.tsx:1085-1087` | 无 | 缺失 | 无到期提醒 | 后端 credits[].expireAt |
| U25 | 限流明细弹层：模型/倒计时/恢复时刻/原因/冷却进度 | `accounts-limit-detail.tsx:83-114,124-213` | 无 | 缺失 | 无限流明细 | 后端 rateLimits/cooldown |
| U26 | 清除单个模型限流标记 | `accounts-limit-detail.tsx:190-192`；`accounts-data.ts:216-225` | 无 | 缺失 | 不能手动清某模型限流 | 后端 clearRateLimits(id, model) |
| U27 | 清除账号全部限流标记 | `accounts-limit-detail.tsx:200-205`；`accounts-data.ts:216-225` | 无 | 缺失 | 不能清全部 | 后端 clearRateLimits(id, null) |
| U28 | 清除提供商共享冷却（二次确认） | `accounts-data.ts:216-220`；`accounts-limit-detail.tsx:167-179` | 无 | 缺失 | 共享冷却无法清除 | 后端 includeProvider 参数 |
| U29 | 组头余额合计/最低可用/部分读数警告 | `accounts-usage-group.tsx:82-225`；`accounts-panels.tsx:257` | 无 | 缺失 | 无组级额度概览 | 后端按组余额或前端聚合全量读数 |
| U30 | 定时查询计划读取/保存/重新绑定 | `accounts-dialog-usage.tsx`；AIGX `AccountUsageSchedule.tsx:38-60` | AIGX 已实现读取/保存/重绑/暂停态 | 已实现 | 无（AIGX 额外更细） | 无 |
| U31 | 余额查询任务的后台持久化/按编号读取（AIGX 额外） | A2A 当前无 durable job | `DurableUsageJob.tsx:94-112`；`SelectedUsageQuery.tsx:69-83` | 已实现 | AIGX 额外能力，不计 A2A 缺口 | 无 |

## 9. 批量操作弹窗

### 当前批量配置入口

下表及文末计数保留最初审计结果。以下更新覆盖 U16、B6–B9、B15–B18、B21 和 B22 的配置操作，参照 Agent2API `ba2afa31f8b6f81df4b37682f774e7399563aa49`。

在「插件管理 → 账号」勾选账号后，打开「批量操作」。选择动作，填写草稿并点「预览变更」。只有再次确认才会提交。切换筛选、修改草稿或账号修订变化后，需要重新预览。

| 动作 | 已接入 | 范围与限制 |
|---|---|---|
| 修改代理 | 直连、代理池条目、全部启用条目轮询、自定义 URL、手动测试 | 测试只检查出口连通性。保存回执仅证明账号配置已写入。 |
| 并发上限 | 0–999 的整数 | 只更新 `maxConcurrent`，沿用提供商的并发策略。 |
| 查询设置 | 从可见账号填入查询间隔、超时和重试次数 | 间隔为 0 关闭自动查询。保留目标账号的查询凭据和告警阈值。插件是否提供余额查询需要单独核对。 |
| 限制器 | 追加、替换、全部启用、全部停用、清空 | 追加和切换开关时保留原生条件组。仅可复制编辑器能完整还原的通用规则。不会跨账号复制套餐实例。 |

`BatchActionsDialog.tsx` 只将当前筛选结果中勾选的账号交给 `BatchAccountSettings.tsx`。`settings/batch.ts` 逐项调用 `PATCH /api/plugins/provider-accounts/:id`，带上 `expected_revision`，核对账号身份、插件来源、修订号与写入字段。遇到冲突或回执不完整时停止后续提交。已确认的修改保留，未提交的账号可重新选择。账号预热暂不可用。

对于 B20、B23、B24，停用、撤销或删除租户全部已启用的插件账号时，确认框会提示转发中断风险。判断时计入当前筛选外的账号。批量刷新 Token 会先展示符合条件的名单，再逐项更新进度。普通单项失败后继续，遇到 401、403 或 429 则停止后续提交。成功回执需与原账号、渠道、插件来源一致，修订号和凭据代次均需递增。

### 原始审计记录

| # | A2A 操作 | A2A 位置 | AIGX 现状 | 判定 | 缺口说明 | 需要的后端支持 |
|---|---|---|---|---|---|---|
| B1 | 批量操作弹窗打开（已选账号） | `accounts-page.tsx:568-570`；`accounts-dialogs.tsx:34-35` | `PluginAccountsPage.tsx:1202-1207`；`BatchActionsDialog.tsx:44-88` | 已实现 | 无 | 无 |
| B2 | 批量动作选择 | `accounts-batch-dialog.tsx:239-245` | `BatchActionsDialog.tsx:89-104` | 已实现 | AIGX 用胶囊按钮；A2A 用 RadioGroup | 无 |
| B3 | 批量启用 | `accounts-batch-dialog.tsx:26`；`accounts-data.ts:189-213` | `BatchActionsDialog.tsx:12`；`PluginAccountsPage.tsx:1230-1231` | 已实现 | 无 | 无 |
| B4 | 批量禁用 | `accounts-batch-dialog.tsx:27` | `BatchActionsDialog.tsx:13` | 已实现 | 无 | 无 |
| B5 | 批量刷新 Token（逐个、未到期也尝试） | `accounts-batch-dialog.tsx:28,172-173`；`accounts-batch-refresh.ts:8-39` | `BatchActionsDialog.tsx:15`；`PluginAccountsPage.tsx:1216-1229` | 已实现 | 无逐账号进度；见 B23 | 无 |
| B6 | 批量修改代理 | `accounts-batch-dialog.tsx:29,246-248`；`accounts-proxy-form.tsx` | `BatchActionsDialog.tsx:21-27` 仅列禁用 chip「修改代理」 | 占位/只读 | 有动作名但不可用；无代理表单 | 后端 batch proxy + proxy 字段/解析 |
| B7 | 批量设置并发上限 | `accounts-batch-dialog.tsx:30,249-260` | `BatchActionsDialog.tsx:23` 禁用 chip「并发上限」 | 占位/只读 | 有动作名但不可用 | 后端 batch maxConcurrent + 执行器 |
| B8 | 批量查询设置（usageQuery） | `accounts-batch-dialog.tsx:31,143-147,290-297` | 无；`BatchActionsDialog.tsx:11-27` 未列该动作 | 缺失 | 不能批量设自动查询开关/间隔/重试/超时 | 后端 batch usageQuery |
| B9 | 批量限制器（追加/替换/启用/停用/清空） | `accounts-batch-dialog.tsx:32,36-42,148-158,261-277` | `BatchActionsDialog.tsx:25` 仅禁用 chip「限制器」 | 占位/只读 | 有动作名但不可用；无五种模式 | 后端 batch limiters/limiterMode |
| B10 | 批量删除 | `accounts-batch-dialog.tsx:33,87-95` | `BatchActionsDialog.tsx:17`；`PluginAccountsPage.tsx:1231`；`deleteSelected` | 已实现 | 无 | 无 |
| B11 | 批量撤销 | A2A 批量无撤销（只有启用/禁用/刷新/代理/并发/查询设置/限制器/删除） | `BatchActionsDialog.tsx:16`；`PluginAccountsPage.tsx:1231` | 已实现 | AIGX 额外能力，不计 A2A 缺口 | 无 |
| B12 | 批量续期 | A2A 批量无续期 | `BatchActionsDialog.tsx:14`；`PluginAccountsPage.tsx:1213-1215` | 已实现 | AIGX 额外能力，不计 A2A 缺口 | 无 |
| B13 | 批量目标账号清单预览 | `accounts-batch-dialog.tsx:229-236` | `BatchActionsDialog.tsx:107-127` 可展开名单/搜索/状态筛选/全选 | 已实现 | AIGX 额外有搜索筛选；目标清单可展开 | 无 |
| B14 | 不支持余额查询的账号跳过提示 | `accounts-batch-dialog.tsx:231-233,62-66` | 无；AIGX 批量动作不做能力筛选 | 缺失 | 批量查询/限制器不支持账号不会提前列出 | 后端能力位 + 前端过滤 |
| B15 | 批量代理表单（直连/池/轮询/自定义/测试） | `accounts-batch-dialog.tsx:246-248`；`accounts-proxy-form.tsx` | 无 | 缺失 | 动作不可用，表单也不存在 | 后端 proxy + batch |
| B16 | 批量并发输入（0–999，0=不限） | `accounts-batch-dialog.tsx:249-260` | 无 | 缺失 | 动作不可用，输入也不存在 | 后端 maxConcurrent |
| B17 | 批量查询设置表单（开关/间隔/重试/超时/复制自账号） | `accounts-batch-dialog.tsx:279-297` | 无 | 缺失 | 动作未列出，表单不存在 | 后端 batch usageQuery |
| B18 | 批量限制器表单（条件组/复制设置/五种模式） | `accounts-batch-dialog.tsx:261-294` | 无 | 缺失 | 动作不可用，表单不存在 | 后端 batch limiters |
| B19 | 批量删除二次确认 | `accounts-batch-dialog.tsx:87-95` | `PluginAccountsPage.tsx:374-401,464-505` | 已实现 | 无 | 无 |
| B20 | 批量停用/删除导致「全部启用账号消失」的二次警告 | `accounts-batch-dialog.tsx:96-107` | 无 | 缺失 | 只确认动作本身，不检查是否清空全部启用账号 | 前端需全局启用账号列表；无需新增后端 |
| B21 | 批量限制器替换/清空的二次确认 | `accounts-batch-dialog.tsx:108-125` | 无 | 缺失 | 动作不可用，故无确认 | 依赖 B9 |
| B22 | 批量结果汇总（成功/未变更/跳过/失败原因） | `accounts-batch-dialog.tsx:179-202` | `PluginAccountsPage.tsx:404-429,981-989` 仅 ok/conflict/failed/untouched/manual；失败只列 id | 缺失 | 无未变更/跳过原因/逐账号错误明细 | 后端 batch 返回 skipped/failed reason 已存在；前端需渲染 |
| B23 | 批量刷新 Token 逐账号进度 | `accounts-batch-dialog.tsx:303-305`；`accounts-batch-refresh.ts` | `PluginAccountsPage.tsx:1216-1229` 无进度文案 | 缺失 | 刷新期间只显示 pending，结束才汇总 | 前端逐步更新；无需新增后端 |
| B24 | 批量刷新失败继续/汇总 | `accounts-batch-refresh.ts:20-39` | `PluginAccountsPage.tsx:1221-1228` 逐个 try/catch 继续并汇总 | 已实现 | 无 | 无 |
| B25 | 批量操作仅影响当前显示/可操作账号的提示 | `accounts-batch-dialog.tsx:231-236` | `BatchActionsDialog.tsx:134` | 已实现 | 无 | 无 |

## 10. 分组设置、自动消耗排序与提供商顺序

| # | A2A 操作 | A2A 位置 | AIGX 现状 | 判定 | 缺口说明 | 需要的后端支持 |
|---|---|---|---|---|---|---|
| GS1 | 分组设置弹窗入口 | `accounts-panels.tsx:279-282`；`accounts-dialogs.tsx:31-33` | `PluginAccountsPage.tsx:1030-1035` 批量条「分组设置」 | 已实现 | 入口存在，但不在组头齿轮 | 无 |
| GS2 | 消耗顺序规则列表（积分到期时间/可用余额/账号添加时间） | `accounts-group-settings.tsx:46-79,295-306` | 无；`GroupSettingsDialog.tsx:372-378` 只列「本版本没有的组设置」 | 缺失 | 没有三条自动消耗规则 | 后端排序规则保存/读取接口 |
| GS3 | 规则启用/停用 | `accounts-group-settings.tsx:152-154` | 无 | 缺失 | 无规则开关 | 后端 sorting rules |
| GS4 | 规则方向选择（最快到期/最晚到期；余额大/小；最新/最早添加） | `accounts-group-settings.tsx:164-175` | 无 | 缺失 | 无方向选择 | 后端 sorting rules |
| GS5 | 规则优先级上移/下移 | `accounts-group-settings.tsx:181-198` | 无 | 缺失 | 不能调整规则比较顺序 | 后端 sorting rules |
| GS6 | 手动顺序兜底说明/当前规则摘要 | `accounts-group-settings.tsx:307-344` | 无 | 缺失 | 看不到当前规则/手动兜底 | 后端 sorting rules |
| GS7 | 恢复默认规则 | `accounts-group-settings.tsx:361-367` | 无 | 缺失 | 无恢复默认 | 后端 sorting rules |
| GS8 | 规则即时保存/失败回读 | `accounts-group-settings.tsx:260-277`；`accounts-sort.ts:81-105` | 无 | 缺失 | 无自动规则保存 | 后端 sorting rules |
| GS9 | 余额/到期规则的能力/无数据/混合单位提示 | `accounts-group-settings.tsx:118-130,247-252` | 无 | 缺失 | 无规则可用性提示 | 后端 balanceSortStates/credit 数据 |
| GS10 | 调整提供商顺序（上移/下移/保存） | `accounts-group-order.tsx:8-43` | `GroupSettingsDialog.tsx:330-347,386-390`；`api.ts:554-561` | 已实现 | 保存后显示仍按字母序，见口径说明 | 无新增 |
| GS11 | 拖拽分组带调整组顺序 | `accounts-page.tsx:301-323`；`accounts-queue-drag.ts:159-170` | 无 | 缺失 | 只有弹窗按钮，没有拖拽 | 后端 reorder 已有；前端按队列渲染 |
| GS12 | 组内手动顺序拖拽 | `accounts-page.tsx:324-356`；`accounts-queue-drag.ts:177-185` | `AccountTable.tsx:252-310`；`PluginAccountsPage.tsx:301-307,814-817` | 已实现 | 无 | 无 |
| GS13 | 自动规则启用时锁组内拖拽并说明原因 | `accounts-page.tsx:324-328,370-374` | 无 | 缺失 | 无自动规则，故无锁定 | 后端 sorting rules |
| GS14 | 规则影响全局路由/严格顺序说明 | `accounts-group-settings.tsx:334-343` | 无 | 缺失 | 无自动规则说明 | 后端 sorting rules |
| GS15 | 自定义服务端分组 CRUD（AIGX 额外） | A2A 无 | `GroupSettingsDialog.tsx:118-297`；`api.ts:505-552` | 已实现 | AIGX 额外能力，不计 A2A 缺口 | 无 |

## 11. 单账号设置弹窗

| # | A2A 操作 | A2A 位置 | AIGX 现状 | 判定 | 缺口说明 | 需要的后端支持 |
|---|---|---|---|---|---|---|
| ST1 | 打开/关闭设置弹窗 | `accounts-data.ts:43-57`；`accounts-dialogs.tsx:23-25` | `PluginAccountsPage.tsx:810,1149-1181`；`AccountSettingsDialog.tsx:82-104` | 已实现 | 无 | 无 |
| ST2 | 分区导航（基本信息/凭据/查询/限制器/网络/连接设置） | `accounts-settings-dialog.tsx:100-107,571-591` | `AccountSettingsDialog.tsx:46,106-117` 为 8 个 tab（概览/凭据/查询/提供商/代理/限流/用量窗口/导出） | 已实现 | AIGX tab 结构不同，且没有 A2A 的「连接设置」；各 tab 缺口见下 | 无 |
| ST3 | 未保存修改关闭确认（放弃/继续编辑） | `accounts-settings-dialog.tsx:215-220` | `AccountSettingsDialog.tsx:77-101` | 已实现 | 仅覆盖概览 label/group/enabled | 无 |
| ST4 | 分区未保存脏点 | `accounts-settings-dialog.tsx:574-585` | 无 | 缺失 | 看不到哪个分区有改动 | 前端 |
| ST5 | 跨分区统一保存/保存中状态 | `accounts-settings-dialog.tsx:387-516,707-719` | `AccountSettingsDialog.tsx:96-101` 只保存概览；其余 tab 各自保存/自动保存 | 缺失 | 不能一次保存所有分区；保存状态不统一 | 前端重构；后端 PATCH 需支持多字段 |
| ST6 | 基本信息：备注名 | `accounts-settings-dialog.tsx:604-609` | `AccountSettingsDialog.tsx:119-130`；上限 64（A2A 100） | 已实现 | 上限 64 vs A2A 100 | 无 |
| ST7 | 基本信息：账号 ID 只读 | `accounts-settings-dialog.tsx:610` | `AccountSettingsDialog.tsx:202` 在「提供商」tab 显示 ID | 已实现 | 位置不同，可见 | 无 |
| ST8 | 基本信息：启用账号开关 | `accounts-settings-dialog.tsx:611-616` | `AccountSettingsDialog.tsx:151-163` | 已实现 | 无 | 无 |
| ST9 | 基本信息：失败后允许换号（allowRouteSkip） | `accounts-settings-dialog.tsx:618-624` | 无 | 缺失 | 无该开关 | 后端账号字段 allowRouteSkip + 路由执行 |
| ST10 | 基本信息：并发上限（0–999） | `accounts-settings-dialog.tsx:625-634` | 无 | 缺失 | 无并发上限输入 | 后端 maxConcurrent + 运行时 |
| ST11 | 基本信息：User-Agent 输入/预置客户端下拉 | `accounts-settings-dialog.tsx:635-644`；`add-account-user-agent.tsx:110-210` | 无 | 缺失 | 无 UA 覆盖 | 后端 userAgent 字段 + `/api/client-identification` 预置接口 |
| ST12 | 基本信息：并发默认值说明 | `accounts-settings-dialog.tsx:633-634` | 无 | 缺失 | 无并发概念 | 依赖 ST10 |
| ST13 | 凭据：凭证状态/版本/更新时间 | `accounts-settings-dialog.tsx:651-666` 部分；A2A 凭据页无 AIGX 这种版本读数 | `AccountSettingsDialog.tsx:166-172` | 已实现 | AIGX 额外读数，不计缺口 | 无 |
| ST14 | 凭据：登录/续期/撤销/删除 | A2A 当前无这些凭据页按钮 | `AccountSettingsDialog.tsx:173-188` | 已实现 | AIGX 额外能力，不计 A2A 缺口 | 无 |
| ST15 | 凭据：余额查询凭证（CatPaw 等） | `accounts-settings-dialog.tsx:651-653`；`accounts-settings-fields.tsx:46-65` | 无 | 缺失 | 不能设/清余额查询专用凭证 | 后端 balanceToken/balanceQuery 字段 |
| ST16 | 凭据：自定义 API Key 新值/显示隐藏/清除 | `accounts-settings-dialog.tsx:654-657`；`accounts-settings-fields.tsx:68-125` | 无 | 缺失 | 无自定义 API Key 管理 | 后端 custom credentials PATCH |
| ST17 | 凭据：无需鉴权单选（API Key/无鉴权） | `accounts-settings-fields.tsx:83-94` | 无 | 缺失 | 无 noAuth 管理 | 后端 noAuth 字段 |
| ST18 | 凭据：使用套餐通道（ZCode Coding/Start Plan） | `accounts-settings-dialog.tsx:658-660`；`accounts-zcode-plan.tsx:151-166` | 无 | 缺失 | 无套餐通道切换 | 后端 zcodePlan 字段 + 通道执行 |
| ST19 | 凭据：连接设置快捷入口 | `accounts-settings-dialog.tsx:661-665` | 无 | 缺失 | 无自定义 provider 连接设置 | 依赖 ST30-37 |
| ST20 | 查询：自动查询开关 | `accounts-dialog-usage.tsx:122-128` | `AccountUsageSchedule.tsx:47` | 已实现 | 语义为定时查询计划 | 无 |
| ST21 | 查询：间隔输入 | `accounts-dialog-usage.tsx:129-148` | `AccountUsageSchedule.tsx:48-49`（15–720 分钟） | 已实现 | 范围/单位窄于 A2A | 后端 schedule 支持秒级/单位 |
| ST22 | 查询：整轮查询时限 | `accounts-dialog-usage.tsx:150-156` | 无 | 缺失 | 无 timeout 配置 | 后端 usageQuery.timeoutSeconds |
| ST23 | 查询：失败重试次数 | `accounts-dialog-usage.tsx:157-165` | 无 | 缺失 | 无 retries 配置 | 后端 usageQuery.retries |
| ST24 | 查询：余额查询凭证方案字段（自定义家） | `accounts-settings-dialog.tsx:672-677`；`balance-query.tsx` | 无 | 缺失 | 无查询凭证方案表单 | 后端 balanceQuery 字段/方案定义 |
| ST25 | 查询：查询凭证清除（即时、确认） | `accounts-settings-dialog.tsx:319-341` | 无 | 缺失 | 无清除入口 | 后端 balanceQuery PATCH null |
| ST26 | 限制器：规则组/条件/动作/范围/实时状态 | `accounts-dialog-limiter.tsx:14-108` | `AccountSettingsPanes.tsx:15-25` 只读说明；`AccountSettingsDialog.tsx:227-229` | 占位/只读 | 有限流 tab 但只有说明，无任何控件 | 后端 limiterGroups/limiterStates + 条件求值 |
| ST27 | 限制器：刷新套餐与额度 | `accounts-dialog-limiter.tsx:53-57` | 无 | 缺失 | 无刷新按钮 | 后端 refreshUsageAfterCheckin/快照 |
| ST28 | 网络：账号级代理表单 | `accounts-settings-dialog.tsx:687-695`；`accounts-proxy-form.tsx` | `AccountSettingsPanes.tsx:28-48` 只读说明 | 占位/只读 | 有代理 tab 但只读 | 后端 proxy 字段 + 代理池/测试接口 |
| ST29 | 网络：当前代理不可用错误提示 | `accounts-settings-dialog.tsx:690-692` | 无 | 缺失 | 无 proxy.error 读数 | 后端 proxy.error |
| ST30 | 连接设置：提供商共用配置警示 | `accounts-settings-dialog.tsx:435-437,696-701`；`accounts-settings-fields.tsx:164-169` | 无 | 缺失 | 无自定义 provider 共用配置 | 后端 custom provider 记录/更新接口 |
| ST31 | 连接设置：提供商名称 | `accounts-settings-fields.tsx:172-176` | 无 | 缺失 | 不能改 provider 名称 | 后端 custom provider PATCH |
| ST32 | 连接设置：协议（OpenAI Chat/Responses/Anthropic） | `accounts-settings-fields.tsx:177-183` | 无 | 缺失 | 不能改协议 | 后端 custom provider PATCH |
| ST33 | 连接设置：Base URL + 请求端点预览 | `accounts-settings-fields.tsx:184-200` | 无 | 缺失 | 不能改 Base URL/看端点 | 后端 custom provider PATCH |
| ST34 | 连接设置：账号级 Base URL 覆盖/改回跟随 | `accounts-settings-dialog.tsx:285-308`；`accounts-settings-fields.tsx:186-197` | 无 | 缺失 | 不能设/清账号级地址覆盖 | 后端 account.baseUrl 字段 |
| ST35 | 连接设置：高级兼容/模拟 OpenCode 官方客户端 | `accounts-settings-fields.tsx:205-221` | 无 | 缺失 | 无 clientEmulation 开关 | 后端 provider.clientEmulation |
| ST36 | 连接设置：模型管理入口 | `accounts-settings-fields.tsx:201-203`；`accounts-settings-dialog.tsx:541-547` | `AccountSettingsDialog.tsx:203-205` 有「查看审核模型」链接 | 已实现 | 链接目标为模型审核，不是模型管理；入口有 | 无 |
| ST37 | 连接设置：删除提供商（级联删除名下账号） | `accounts-settings-fields.tsx:223-226`；`accounts-settings-dialog.tsx:525-539` | 无 | 缺失 | 不能删自定义 provider | 后端 custom provider remove（级联） |
| ST38 | 保存后刷新列表/余额快照 | `accounts-settings-dialog.tsx:494-507` | `PluginAccountsPage.tsx:212-233` mutate 后 load | 已实现 | 无 | 无 |
| ST39 | 保存失败留在弹窗并定位出错分区 | `accounts-settings-dialog.tsx:390-432,508-511` | `PluginAccountsPage.tsx:221-225` 只 toast/notice；弹窗不定位 | 缺失 | 错误定位弱 | 前端 |
| ST40 | 保存提供商共用配置二次确认 | `accounts-settings-dialog.tsx:435-437` | 无 | 缺失 | 无该确认 | 依赖 ST30-37 |
| ST41 | 账号不存在提示 | `accounts-settings-dialog.tsx:137-147` | `PluginAccountsPage.tsx:273-276` 找不到时传 null，弹窗不渲染 | 缺失 | 账号被删后无提示 | 前端 |

## 12. 代理表单（设置/批量/添加账号共用）

| # | A2A 操作 | A2A 位置 | AIGX 现状 | 判定 | 缺口说明 | 需要的后端支持 |
|---|---|---|---|---|---|---|
| P1 | 代理方式分段：无代理（直连） | `accounts-proxy-form.tsx:326-345` | 无 | 缺失 | 无代理表单 | 后端 account.proxy=null |
| P2 | 已保存的代理（池条目下拉） | `accounts-proxy-form.tsx:355-392` | 无 | 缺失 | 不能选池条目 | 后端 proxy 字段 + 代理池列表 |
| P3 | 轮询（换 IP，仅 OpenCode Zen） | `accounts-proxy-form.tsx:334-340,395-442` | 无 | 缺失 | 无轮询模式 | 后端 proxy rotate 支持 |
| P4 | Clash Verge 出口选择（存量） | `accounts-proxy-form.tsx:342,444-464` | 无 | 缺失 | 无 Clash 出口 | 后端 `/api/proxies`/Clash 配置 |
| P5 | 自定义代理 | `accounts-proxy-form.tsx:343,466-509` | 无 | 缺失 | 无自定义代理表单 | 后端 proxy custom |
| P6 | 自定义协议 HTTP/SOCKS5 | `accounts-proxy-form.tsx:470-479` | 无 | 缺失 | 无协议选择 | 后端 proxy custom |
| P7 | 主机/端口/用户名/密码 | `accounts-proxy-form.tsx:481-503` | 无 | 缺失 | 无这些字段 | 后端 proxy custom |
| P8 | 非直连代理开关 | `accounts-proxy-form.tsx:504-507` | 无 | 缺失 | 无 nonDirect | 后端 proxy custom |
| P9 | 测试出口（自定义/池/轮询最多 8 条） | `accounts-proxy-form.tsx:223-319` | 无 | 缺失 | 无测试按钮/结果 | 后端 testProxy/testProxyPoolItem |
| P10 | 代理池读取/失败/空池/重新读取 | `accounts-proxy-form.tsx:170-184,381,429` | 无 | 缺失 | 无池列表状态 | 后端 proxy pool |
| P11 | 填入系统代理（读取网关系统代理） | `accounts-proxy-form.tsx:197-221,347-353` | 无 | 缺失 | 无「填入系统代理」 | 后端 `/api/proxies/system` |
| P12 | 轮询全部节点/多选指定节点 | `accounts-proxy-form.tsx:395-442` | 无 | 缺失 | 无轮询多选 | 后端 proxy rotate |
| P13 | 代理只作用于当前账号说明 | `accounts-settings-dialog.tsx:694` | `AccountSettingsPanes.tsx:27-47` 只读说明 | 占位/只读 | 只有说明，无表单 | 无 |
| P14 | 批量代理表单 | `accounts-batch-dialog.tsx:246-248` | 无 | 缺失 | 批量动作不可用 | 后端 batch proxy |

## 13. 限流器与条件构建器

| # | A2A 操作 | A2A 位置 | AIGX 现状 | 判定 | 缺口说明 | 需要的后端支持 |
|---|---|---|---|---|---|---|
| L1 | 限流器分区（规则列表/状态） | `accounts-dialog-limiter.tsx:14-108` | `AccountSettingsPanes.tsx:15-25` 只读说明 | 占位/只读 | 有 tab 无控件 | 后端 limiterGroups/limiterStates |
| L2 | 添加条件组 | `accounts-dialog-limiter.tsx:53-54` | 无 | 缺失 | 无添加按钮 | 后端 limiterGroups PATCH |
| L3 | 条件组启用/停用 | `accounts-dialog-limiter.tsx:64-65` | 无 | 缺失 | 无开关 | 后端 limiterGroups PATCH |
| L4 | 删除组 | `accounts-dialog-limiter.tsx:70-72` | 无 | 缺失 | 无删除 | 后端 limiterGroups PATCH |
| L5 | 添加条件 | `accounts-dialog-limiter.tsx:89` | 无 | 缺失 | 无添加条件 | 后端 limiterGroups PATCH |
| L6 | 编辑条件 | `accounts-dialog-limiter.tsx:84` | 无 | 缺失 | 无条件编辑器 | 后端 limiterGroups PATCH |
| L7 | 删除条件（至少保留一条） | `accounts-dialog-limiter.tsx:85-87` | 无 | 缺失 | 无删除条件 | 后端 limiterGroups PATCH |
| L8 | 与/或连接符 | `accounts-dialog-limiter.tsx:73-79` | 无 | 缺失 | 无与或选择 | 后端 limiterGroups 求值 |
| L9 | 触发动作：跳过/禁用整个账号 | `accounts-dialog-limiter.tsx:90-95` | 无 | 缺失 | 无动作选择 | 后端 limiterGroups 求值/执行 |
| L10 | 跳过范围：命中模型/整个账号 | `accounts-dialog-limiter.tsx:96-99` | 无 | 缺失 | 无范围选择 | 后端 limiterGroups 求值 |
| L11 | 条件组实时状态（已停用/已触发/未触发） | `accounts-dialog-limiter.tsx:65-69` | 无 | 缺失 | 无状态徽章 | 后端 limiterStates |
| L12 | 条件当前读数（模型/数值/原因） | `accounts-dialog-limiter.tsx:80-83` | 无 | 缺失 | 无当前值 | 后端 limiterStates/readings |
| L13 | 刷新套餐与额度 | `accounts-dialog-limiter.tsx:53-57` | 无 | 缺失 | 无刷新按钮 | 后端 usage 刷新 |
| L14 | 条件编辑器：套餐选择 | `accounts-limiter-condition.tsx:156-168` | 无 | 缺失 | 无编辑器 | 后端 quotaSources |
| L15 | 条件编辑器：额度来源（总积分/账号主额度/本地保护/套餐） | `accounts-limiter-condition.tsx:169-177` | 无 | 缺失 | 无来源选择 | 后端 quotaSources |
| L16 | 条件编辑器：总积分卡片/按总积分设置限制 | `accounts-limiter-condition.tsx:178-187` | 无 | 缺失 | 无总积分快捷设置 | 后端 quotaSources |
| L17 | 条件编辑器：模型范围多选 | `accounts-limiter-condition.tsx:188-193` | 无 | 缺失 | 无模型多选 | 后端 limiterModels |
| L18 | 条件编辑器：指标（剩余/剩余%/已用/已用%/本地 Token/请求数） | `accounts-limiter-condition.tsx:194-204`；`accounts-limiter-model.ts:99-108` | 无 | 缺失 | 无指标选择 | 后端 limiter 求值 |
| L19 | 条件编辑器：比较符（< / ≤ / ≥） | `accounts-limiter-condition.tsx:205-210` | 无 | 缺失 | 无比较符 | 后端 limiter 求值 |
| L20 | 条件编辑器：阈值与 Token 单位（个/万/亿） | `accounts-limiter-condition.tsx:211-218` | 无 | 缺失 | 无阈值输入 | 后端 limiter 求值 |
| L21 | 条件编辑器：统计周期（固定/滚动/自然日/周/月/生效至到期） | `accounts-limiter-condition.tsx:219-231` | 无 | 缺失 | 无周期选择 | 后端 limiter window |
| L22 | 条件编辑器：窗口长度/累计起点/到期时间 | `accounts-limiter-condition.tsx:227-237` | 无 | 缺失 | 无时间字段 | 后端 limiter window |
| L23 | 条件编辑器：重置时区（本地/北京/UTC） | `accounts-limiter-condition.tsx:238-245` | 无 | 缺失 | 无时区选择 | 后端 limiter window |
| L24 | 条件校验错误（阈值/百分比/窗口/结束时间） | `accounts-limiter-condition.tsx:115-149` | 无 | 缺失 | 无编辑器/校验 | 前端 |
| L25 | 批量限制器五种模式（追加/替换/启用/停用/清空） | `accounts-batch-dialog.tsx:36-42,261-277` | `BatchActionsDialog.tsx:25` 仅禁用 chip | 占位/只读 | 有动作名不可用 | 后端 batch limiterMode |
| L26 | 套餐实例不可跨账号复制提示 | `accounts-batch-dialog.tsx:152-155` | 无 | 缺失 | 无批量限制器 | 依赖 L25 |
| L27 | 余额不足/Token 限额徽章 | `accounts-panels.tsx:1091-1103`；`accounts-limiter-status.tsx:7-17` | 无 | 缺失 | 无状态徽章 | 后端 limiter 状态 |

## 14. 添加账号向导

| # | A2A 操作 | A2A 位置 | AIGX 现状 | 判定 | 缺口说明 | 需要的后端支持 |
|---|---|---|---|---|---|---|
| AD1 | 顶部「添加账号」打开向导 | `accounts-page.tsx:484-488`；`add-account-modal.tsx:333-340` | `PluginAccountsPage.tsx:899-901`；`AddAccountDialog.tsx:30-39` | 已实现 | 无 | 无 |
| AD2 | 两步向导（选提供商→表单/授权） | `add-account-modal.tsx:58,114-133,217-256` | `AddAccountDialog.tsx:23-29,110-177,329-385` | 已实现 | 无 | 无 |
| AD3 | 账号类型分段：全部/Agent/Web | `add-provider-pick.tsx:35-43,324-340` | `AddAccountDialog.tsx:21,253-263` | 已实现 | AIGX 只有 all/agent/web | 无 |
| AD4 | API 模板分段与预置卡 | `add-provider-pick.tsx:35-36,110-127,333` | 无 | 缺失 | 没有预置模板提供商 | 需要模板/预置目录接口与新建 provider 接口 |
| AD5 | 已建 API 分段与自定义提供商卡 | `add-provider-pick.tsx:36,129-138,334` | 无 | 缺失 | 不能管理/选择已有自定义 provider | 后端 custom provider 列表/CRUD |
| AD6 | 导入分段（当前 A2A 禁用） | `add-provider-pick.tsx:52-60`；`add-provider-import.tsx` | 无 | 缺失 | A2A 当前不可达；若恢复需另做 cc-switch 导入面板 | 后端 `/api/import/cc-switch` |
| AD7 | 提供商搜索 | `add-provider-pick.tsx:341-354` | `AddAccountDialog.tsx:264-273` | 已实现 | 无 | 无 |
| AD8 | 清除搜索 | `add-provider-pick.tsx:341-354` | `AddAccountDialog.tsx:274-275` | 已实现 | 无 | 无 |
| AD9 | 跨分类命中提示/看全部匹配 | `add-provider-pick.tsx:357-369` | `AddAccountDialog.tsx:231-252` | 已实现 | 无 | 无 |
| AD10 | 「全部」视图按类型分组带 | `add-provider-pick.tsx:381-399` | 无；`AddAccountDialog.tsx:288-317` 单一卡片列表 | 缺失 | 没有分组带与「只看这一类」 | 前端 |
| AD11 | 卡片：图标/名称/provider/版本/账号数 | `add-provider-pick.tsx:199-220` | `AddAccountDialog.tsx:289-316` | 已实现 | AIGX 无 site/template 元数据 | 无 |
| AD12 | 卡片在无原包来源时禁用并说明 | `add-provider-pick.tsx:140-142`；`AddAccountDialog.tsx:290-299` | `AddAccountDialog.tsx:290-299,319-324` | 已实现 | 无 | 无 |
| AD13 | 空目录「去安装插件」 | `add-provider-pick.tsx:412-423` | `AddAccountDialog.tsx:278-283` | 已实现 | 无 | 无 |
| AD14 | 新建自定义提供商卡片 | `add-provider-pick.tsx:229-245` | 无 | 缺失 | 没有入口 | 后端 custom provider 创建接口 |
| AD15 | 预置 API 模板卡片 | `add-provider-pick.tsx:110-127` | 无 | 缺失 | 无模板目录 | 后端预置目录 |
| AD16 | 已建 API 卡片（custom providers） | `add-provider-pick.tsx:129-138` | 无 | 缺失 | 无自定义 provider 列表 | 后端 custom provider 列表 |
| AD17 | 赞助商/推广卡片 | `add-provider-pick.tsx:271,402`；`add-provider-sponsor.tsx` | 无 | 缺失 | 无广告/赞助位 | 后端 advertisements（可选） |
| AD18 | 选择已有自定义 provider 添加账号 | `add-custom-provider.tsx:447-510,613-653` | 无 | 缺失 | 无该路径 | 后端 custom account 创建 |
| AD19 | 新建自定义 provider（名称/协议/BaseURL/API Key/无需鉴权/余额查询凭证/UA/代理） | `add-custom-provider.tsx:349-445,535-603` | 无 | 缺失 | 无自定义 provider 表单 | 后端 `/api/custom-providers` 及字段 |
| AD20 | 重复 endpoint 检测弹窗（新建/添加到已有/取消） | `add-custom-provider.tsx:545-552,692-699`；`add-provider-duplicate-dialog.tsx` | 无 | 缺失 | 无重复检测 | 前端可基于 provider 列表；后端接口需返回列表 |
| AD21 | 删除自定义 provider（级联账号，确认） | `add-custom-provider.tsx:665-673,702-711` | 无 | 缺失 | 无删除入口 | 后端 custom provider remove |
| AD22 | 内置 provider 手工凭证表单（每家字段不同） | `add-provider-blocks.tsx:112-225`；`add-account-configs.ts:154-1083` | 无内置 provider 表单；仅通用插件登录方式（`LoginPanel.tsx`） | 缺失 | AIGX 不内置 30+ 家 provider 的字段级表单；若插件声明等价方法则走通用动态表单，不是复刻 | 插件登录方式 schema 或按 provider 内置表单 |
| AD23 | 内置 provider 文件导入（JSON/auth.json/Cookies 等） | `add-provider-blocks.tsx:230-285`；`add-provider-file.tsx`；`add-account-configs.ts:147-151` | 无文件选择/解析入口 | 缺失 | 不能导入凭证文件 | 后端凭证文件解析/导入接口 |
| AD24 | 内置 provider 访客模式（免登录） | `add-provider-blocks.tsx:286-343`；`add-account-configs.ts:1194` | 无 | 缺失 | 无访客模式入口 | 后端 guest 登录支持 |
| AD25 | WorkBuddy 账号版本切换（国内/国际） | `add-workbuddy-provider.tsx:362-376` | 无 | 缺失 | 无 WorkBuddy 专用区块 | 后端 provider 路由/账号版本字段 |
| AD26 | WorkBuddy 添加方式（网页/导入文件/桌面端） | `add-workbuddy-provider.tsx:378-391` | 无 | 缺失 | 无 WorkBuddy 专用区块 | 后端 WorkBuddy 登录/文件导入 |
| AD27 | WorkBuddy 网页登录打开方式（内嵌/系统浏览器） | `add-workbuddy-provider.tsx:400-412` | 无 | 缺失 | 无打开方式选择 | 桌面/浏览器桥；Web 端只能新标签页 |
| AD28 | WorkBuddy 恢复 Google/GitHub 入口开关 | `add-workbuddy-provider.tsx:413-424` | 无 | 缺失 | 无该开关 | WorkBuddy 登录偏好接口 |
| AD29 | WorkBuddy 文件导入（选择文件/备注名） | `add-workbuddy-provider.tsx:73-178` | 无 | 缺失 | 无文件导入 | 后端 WorkBuddy 文件导入 |
| AD30 | DeepSeek 网页登录/粘贴令牌切换 | `add-provider-deepseek-block.tsx:174-178` | 无 | 缺失 | 无 DeepSeek 专用区块 | 后端 DeepSeek 登录/令牌导入 |
| AD31 | DeepSeek 网页访问令牌/Cookie/显示隐藏/如何获取 | `add-provider-deepseek-block.tsx:25-42,183-195` | 无 | 缺失 | 无令牌/Cookie 表单 | 后端 DeepSeek 账号创建 |
| AD32 | DeepSeek 备注名/代理 | `add-provider-deepseek-block.tsx:196-208` | 无 | 缺失 | 无备注/代理字段 | 后端创建账号支持 name/proxy |
| AD33 | 动态插件登录方式选择 | `add-dynamic-provider.tsx:574-578` | `LoginPanel.tsx:71-103`；`PluginAccountsPage.tsx:579-615` | 已实现 | 无 | 无 |
| AD34 | 登录方式不可用原因/登录说明 | `add-dynamic-provider.tsx:602-614` | `LoginPanel.tsx:85-106` | 已实现 | 无 | 无 |
| AD35 | 动态提示字段（文本/密码/下拉/可选/条件显示） | `add-dynamic-provider.tsx:605-618`；`add-account-dynamic-fields.ts` | `LoginPanel.tsx:107-128`；`methodInputs.ts` | 已实现 | AIGX 支持 options/secret/optional；条件 `when` 需核对 methodInputs | 无 |
| AD36 | 内嵌窗口/系统浏览器选择 | `add-dynamic-provider.tsx:65,265-271,615-616` | 无；`LoginPanel.tsx` 不渲染 browser mode 选择，只传 method.browser_mode | 缺失 | 不能选择登录窗口模式 | 后端/桥接支持 embedded/external；前端加选择 |
| AD37 | 开始 OAuth/SMS 登录 | `add-dynamic-provider.tsx:619-625` | `LoginPanel.tsx:129-134`；`PluginAccountsPage.tsx:617-626` | 已实现 | 无 | 无 |
| AD38 | API 凭据导入 | `add-dynamic-provider.tsx:626-629` | `LoginPanel.tsx:135-138`；`PluginAccountsPage.tsx:628-638` | 已实现 | 无 | 无 |
| AD39 | 插件桌面端凭据导入（kind=desktop） | `add-dynamic-provider.tsx:458-460` | `PluginAccountsPage.tsx:628-638` 对 `method.kind==='desktop'` 传 `{source:'desktop'}` | 已实现 | 通用插件方式可用；A2A 内置家桌面导入不适用 | 无 |
| AD40 | 手动回调地址/授权码提交 | `add-dynamic-provider.tsx:504-554,630-650` | `LoginPanel.tsx:270-281`；`PluginAccountsPage.tsx:640-653` | 已实现 | 无 | 无 |
| AD41 | 短信发码/验证码验证 | `add-dynamic-provider.tsx:504-554`；`LoginPanel.tsx:207-248` | `LoginPanel.tsx:207-248`；`PluginAccountsPage.tsx:640-653` | 已实现 | 无 | 无 |
| AD42 | 轮询/继续检查 | `add-dynamic-provider.tsx:588-601`；`LoginPanel.tsx:174-187,282-284` | `LoginPanel.tsx:174-187,282-284` | 已实现 | 无 | 无 |
| AD43 | 取消登录/取消等待 | `add-dynamic-provider.tsx:497-502,624-625` | `LoginPanel.tsx:282-285`；`PluginAccountsPage.tsx:655-663` | 已实现 | 无 | 无 |
| AD44 | 设备授权码显示 | `add-dynamic-provider.tsx:603` | 无 | 缺失 | 不显示 userCode | 前端字段已有 `userCode`? AIGX Session 类型无；后端补 |
| AD45 | 登录诊断详情 | `add-dynamic-provider.tsx:652-659`；`PluginLoginDiagnostic` | 无；`LoginPanel.tsx` 只显示纯文本错误 | 缺失 | 失败时无诊断信息 | 后端返回诊断结构；前端展示 |
| AD46 | 「打开下一步授权页」按钮 | `add-dynamic-provider.tsx:630-634` | 无 | 缺失 | 无法打开 nextAuthUrl | 后端回调响应含 nextUrl；前端按钮 |
| AD47 | 添加时备注名 | `add-dynamic-provider.tsx:663-671` | 无；`AddAccountDialog.tsx:329-385` 无备注字段 | 缺失 | 添加时不能命名，只能创建后设置 | 后端创建接口支持 name；前端字段 |
| AD48 | 添加时 User-Agent | `add-dynamic-provider.tsx:672-676` | 无 | 缺失 | 添加时不能设 UA | 后端创建接口支持 userAgent |
| AD49 | 添加时代理 | `add-dynamic-provider.tsx:660-662` | 无 | 缺失 | 添加时不能设代理 | 后端创建接口支持 proxy |
| AD50 | 网关本机环境提示（localOnly） | `add-dynamic-provider.tsx:606-609` | 无 | 缺失 | 不提示「本机指网关机器」 | 前端字段 localOnly |
| AD51 | 创建后继续授权（同向导） | `add-account-modal.tsx` | `AddAccountDialog.tsx:214-221` | 已实现 | 无 | 无 |
| AD52 | 添加成功/失败提示与刷新 | `add-account-bridge.ts:afterAdd` | `AddAccountDialog.tsx:164-177`；`PluginAccountsPage.tsx:1125-1137` | 已实现 | 无 | 无 |

### 14.1 A2A 内置 provider 覆盖清单（用于说明 AD22-AD32 的“全量”范围）

`add-account-configs.ts:1085-1148` 的 `BUILTIN_CONFIGS` 覆盖：小浣熊、CatPaw、AutoClaw 国内/国际、Qoder 中国/国际、千问办公国内/国际、Cline Free、Cline Pass、Accio 国际/国内、ZCode 国内/国际、CodeArts、Trae、Loomy、KukuAI、MonkeyCode 国内/国际、Command Code、Antigravity、OfficeAce、OrcaTerm、智谱清言、ModelScope 国内/国际、AtomCode、LobsterAI、豆包办公、DeepSeek 网页、Tabbit 国内/国际；另有 WorkBuddy 专用块。  
每家支持的添加方式由 `methodsOf()` 裁剪（`add-account-configs.ts:1243-1253`）：访客、OAuth、短信、网页、手工凭证、文件导入、桌面端导入。手工凭证字段包括但不限于 `token/accessToken/refreshToken/apiKey/cookie/session/pat/jwt/userId/deviceId/machineId/uid/projectId/baseUrl/modelAppKey/modelAppSecret/email/phone/name`，具体以各家 `fields` 为准（`add-account-configs.ts:154-1083`）。AIGX 没有这些内置字段表单，只有插件声明的通用登录方式。

## 15. 导出、凭据、隐藏账号、移动端与杂项

| # | A2A 操作 | A2A 位置 | AIGX 现状 | 判定 | 缺口说明 | 需要的后端支持 |
|---|---|---|---|---|---|---|
| X1 | 单账号导出（含凭据，二次确认） | `accounts-export.ts:6-54`；`accounts-panels.tsx:1534-1538` | `PluginAccountsPage.tsx:689-716`；`AccountSettingsPanes.tsx:103-123` | 已实现 | 无 | 无 |
| X2 | 导出本组账号（每账号 JSON，含筛选隐藏账号） | `accounts-panels.tsx:166-170`；`accounts-export.ts:20-31` | 无 | 缺失 | 无组级导出入口 | 后端 export-files 支持 provider 选择；或前端循环 |
| X3 | 导出失败/部分无凭据提示 | `accounts-export.ts:36-48` | `PluginAccountsPage.tsx:710-713` 统计 missing 数 | 已实现 | AIGX 提示「无凭据」数量；无逐账号失败列表 | 无 |
| X4 | 查看凭据明文（AIGX 额外） | A2A 当前无 reveal | `PluginAccountsPage.tsx:718-771`；`RevealCredentialsDialog.tsx` | 已实现 | AIGX 额外能力，不计 A2A 缺口 | 无 |
| X5 | 账号元数据导出（AIGX 额外） | A2A 当前无 | `accountMetadataExport.ts`；`PluginAccountsPage.tsx:1023-1024` | 已实现 | AIGX 额外能力，不计 A2A 缺口 | 无 |
| X6 | 隐藏账号入口 | `accounts-page.tsx:551`；`accounts-hidden-notice.tsx:22-35` | `PluginAccountsPage.tsx:905-907`；`HiddenAccountsDrawer.tsx:57-70` | 已实现 | 无 | 无 |
| X7 | 隐藏原因分段：待就绪/未安装/已停用/加载异常 | `accounts-hidden-notice.tsx:67-73` | `HiddenAccountsDrawer.tsx:29-37` 只有全部/未安装/已停用/原包不一致 | 缺失 | 缺「待就绪」「加载异常」两档；AIGX 用 inactivePin 额外档 | 后端插件启动状态/加载异常诊断接口 |
| X8 | 隐藏账号每行「去插件/诊断」动作 | `accounts-hidden-notice.tsx:48-52,74-82` | `HiddenAccountsDrawer.tsx:142-155` 只有只读行，无动作按钮 | 缺失 | 不能从隐藏账号直达插件/诊断 | 前端跳转；诊断接口按需 |
| X9 | 隐藏账号底部「去插件页」 | `accounts-hidden-notice.tsx:86-88` | `HiddenAccountsDrawer.tsx:160-165` 只有刷新状态/知道了 | 缺失 | 无直达插件页按钮 | 前端路由 |
| X10 | 打开隐藏账号抽屉自动刷新插件状态 | `accounts-hidden-notice.tsx:44` | `HiddenAccountsDrawer.tsx:104-115` 仅手动刷新 | 缺失 | 打开时看到旧状态 | 前端 |
| X11 | 隐藏账号手动刷新状态 | `accounts-hidden-notice.tsx:63-66` | `HiddenAccountsDrawer.tsx:104-115,160-163` | 已实现 | 无 | 无 |
| X12 | 移动端卡片视图 | `accounts-page.tsx` 响应式；`accounts-table-row.tsx` compact | `AccountTable.tsx:400-412`；`AccountMobileView.tsx:38-74` | 已实现 | 无 | 无 |
| X13 | 移动端筛选抽屉（搜索+筛选） | `accounts-page.tsx:393-406` | `AccountMobileView.tsx:20-35`；`PluginAccountsPage.tsx:909-912` | 已实现 | 无 | 无 |
| X14 | 移动端加载更多 | `accounts-page.tsx:127-129`；`table-shell.tsx` | `AccountTable.tsx:475-482,525-530`；`AccountMobileView.tsx:66-71` | 已实现 | 步长 25，A2A 默认 50；可接受 | 无 |
| X15 | 移动端空态（添加第一个/重置筛选） | `accounts-page.tsx:584-594` | `AccountMobileView.tsx:77-90`；`PluginAccountsPage.tsx:1073-1085` | 已实现 | 无 | 无 |
| X16 | 移动端批量条（选中后才展开操作） | `accounts-page.tsx:506-572` | `PluginAccountsPage.tsx:992-1007,1021-1057` | 已实现 | 无 | 无 |
| X17 | 宽屏平铺/窄屏抽屉筛选 | `accounts-page.tsx:393-406,473` | `PluginAccountsPage.tsx:909-912`；`AccountMobileView.tsx:20-35` | 已实现 | 无 | 无 |
| X18 | Esc 取消拖拽 | `accounts-queue-drag.ts:140-143` | `AccountTable.tsx:255-261` 不完整 | 缺失 | 见 TB13 | 前端 |
| X19 | 自定义右键菜单 | A2A 无 | AIGX 无 | 已实现 | 双方都无；不构成缺口 | 无 |
| X20 | 关键动作二次确认（撤销/删除/导出） | `accounts-page.tsx`；`wbConfirm` | `PluginAccountsPage.tsx:309-362,689-716`；`ConfirmDialog` | 已实现 | 无 | 无 |
| X21 | 错误提示映射（runner_unavailable/login_cancelled/timeout/busy/409/404） | `accounts-shared.ts:errorMessage`；各调用点 | `PluginAccountsPage.tsx:235-245`；`api.ts:20-27` | 已实现 | 仅覆盖登录/通用错误；AIGX 无查询/代理等错误映射 | 无 |
| X22 | 操作失败后回滚/刷新列表 | `accounts-data.ts:148-158,269-279` | `PluginAccountsPage.tsx:212-233` mutate finally load | 已实现 | 无 | 无 |
| X23 | 设置页只读说明占位（代理/限流/用量窗口） | A2A 无占位页 | `AccountSettingsPanes.tsx:6-125` | 占位/只读 | AIGX 用只读说明替代缺失表单；用户明确认为不够，应按 ST/P/L 节补齐 | 见各节 |

## 16. A2A 桌面端专有（不适用）

| # | A2A 操作 | A2A 位置 | AIGX 现状 | 判定 | 缺口说明 | 需要的后端支持 |
|---|---|---|---|---|---|---|
| D1 | 行内「启动」本机客户端并切换凭证 | `accounts-panels.tsx:1474-1481`；`accounts-desktop-launch.tsx:19-45` | 无 | 不适用 | 依赖 Tauri `__TAURI_INTERNALS__`、Windows 本机客户端、`pickDesktopClient` | 无（桌面端专有） |
| D2 | 桌面启动对话框（选客户端/程序/切换） | `accounts-desktop-launch.tsx:39-44`；`PluginDesktopLaunchDialog` | 无 | 不适用 | 本机客户端启动/凭证切换，Web AIGX 无进程控制 | 无 |
| D3 | 桌面启动恢复横幅（未完成切换的原凭证备份/恢复） | `accounts-desktop-recovery.tsx:10-52` | 无 | 不适用 | 读取本机凭证备份并恢复，Tauri/本机专有 | 无 |
| D4 | 内置 provider 本机桌面端登录态导入 | `add-provider-blocks.tsx:230-285`；`add-account-configs.ts:1233-1240` | 无 | 不适用 | 读取本机 Electron/DPAPI/客户端登录态，桌面端专有 | 无 |
| D5 | 桌面端账号实时登录态（desktop 账号） | `accounts-shared.ts:174-176`；`accounts-panels.tsx:1321` | 无 | 不适用 | 凭证每次从客户端本机文件读取，AIGX 服务端无此上下文 | 无 |

## 17. 用户点名行内动作的专项核对（不计入第 18 节 A2A 计数）

A2A 当前行内只有「启动（桌面）/余额/设置/⋯」及 `⋯` 菜单（`accounts-panels.tsx:1469-1551`），没有续期、撤销、链接目录等按钮。AIGX 额外实现的行内动作如下，均经源码核对可用：

| 动作 | AIGX 位置与调用 | 判定（AIGX 自身） | 说明 |
|---|---|---|---|
| 登录 | `AccountTable.tsx:367-369` → `PluginAccountsPage.tsx:579-615` → `discoverLoginMethods` / `startLogin` | 已实现 | 支持 OAuth/SMS/API/桌面方式选择与登录挑战（`LoginPanel.tsx:36-69`）。 |
| 取消登录 | `AccountTable.tsx:370-372` → `PluginAccountsPage.tsx:800-805` → `cancelSession` | 已实现 | 仅 `login_session.phase === 'pending'` 时显示。 |
| 续期 | `AccountTable.tsx:373-375` → `PluginAccountsPage.tsx:795-798` → `runAccountAction('renew')` | 已实现 | 仅启用状态显示。 |
| 撤销 | `AccountTable.tsx:384-386` → `PluginAccountsPage.tsx:309-329` → `runAccountAction('revoke')` | 已实现 | 二次确认后销毁服务端凭据。 |
| 删除 | `AccountTable.tsx:388-390` → `PluginAccountsPage.tsx:335-362` → `deleteProviderAccount` | 已实现 | 二次确认后物理删除记录。 |
| 设置 | `AccountTable.tsx:376` → `PluginAccountsPage.tsx:810` 打开 `AccountSettingsDialog` | 已实现 | 弹窗内各分区缺口见第 11 节。 |
| 复制 ID | `AccountTable.tsx:137-141,382-383` → `copyText` | 已实现 | 写剪贴板，有失败提示。 |
| 链接/查看模型目录 | `AccountTable.tsx:351-355`「查看审核模型」；`AccountSettingsDialog.tsx:217-221`「创建并关联模型目录」 → `PluginAccountsPage.tsx:1162-1180` `linkPrivateCatalog` | 已实现 | 创建关联需未关联模型目录、非撤销、无待登录会话（`AccountSettingsDialog.tsx:217`）。 |
| 刷新 Token | `AccountTable.tsx:147-154` → `PluginAccountsPage.tsx:788-791` `refreshProviderAccount` | 已实现 | `⋯` 菜单内。 |

## 18. 汇总统计

> 统计口径：只统计上表带编号的行；每个编号一行；`已实现` 包含「功能有但存在显示/文案/范围差异」的项，差异写在缺口说明中。

| 判定 | 数量 |
|---|---:|
| 总条目 | 359 |
| 已实现 | 152 |
| 占位/只读 | 11 |
| 缺失 | 191 |
| 不适用 | 5 |

## 19. 按优先级排序的缺口清单

### P0（用户最常用/最显眼）

1. **行内「余额」单账号查询/重查/取消**（A1，U6-U9）：A2A 每行一颗余额按钮；AIGX 只能进设置→查询，且无行内进度/取消。
2. **代理列内联下拉 + 设置-网络代理表单**（R14-R15，ST28-ST29，P1-P14）：直连/池/轮询/Clash/自定义/测试/系统代理全部缺失。
3. **设置-限制器条件构建器**（ST26-ST27，L1-L27）：目前只有只读说明，无任何规则编辑/状态/刷新。
4. **设置-查询设置完整项**（ST20-ST25，U11-U16）：只有 15–720 分钟定时；缺秒/时单位、30 秒–24 小时、超时、重试、查询凭证方案。
5. **设置-基本信息的并发上限/失败换号/User-Agent**（ST9-ST12）：三项都不存在，属账号转发行为核心配置。
6. **添加账号-自定义提供商新建/已有/模板/余额凭证/重复检测/删除**（AD4-AD5，AD14-AD21）：整条自定义 provider 产品线缺失。
7. **添加账号-内置 provider 专用表单（手工凭证/文件导入/访客/WorkBuddy/DeepSeek）**（AD22-AD32）：只有通用插件登录方式，A2A 30+ 家内置表单未复刻。
8. **批量操作-代理/并发/查询设置/限制器**（B6-B9，B15-B18，B21）：UI 仅禁用 chip，无法执行。
9. **分组带操作菜单（整组启停/批量本组/导出本组/添加账号/分组设置）**（G10-G15）：组级高频操作全部缺失。
10. **组头统计与余额合计**（G6-G8，U29）：看不到每组启用/禁用/限流数与可用余额合计。
11. **自动消耗排序规则**（GS2-GS9，GS13-GS14）：积分到期/可用余额/添加时间三规则及启停/方向/优先级/恢复默认全缺。
12. **限额筛选（正常/已限流）及联动**（F7-F8）：无法筛出限流账号，分段计数也不完整。
13. **选择全部筛选结果（跨分页/全量 ID）**（S6）：只能全选当前已加载，API 已存在但未接。
14. **用量窗口/模型配额/积分明细/限流明细弹层**（R20-R27，U17-U28）：只有平铺余额，窗口、积分包、限流模型明细与清除入口全缺。
15. **账号身份/健康信息**（R2-R7，R9-R10）：无邮箱/昵称回退、无悬停详情、无隐藏账号名、无健康标签、无双凭证有效期。

### P1（常用）

- 分组带拖拽/组顺位/组头余额与规则摘要（G4-G5，G9，G17）。
- 批量结果明细/刷新进度/全部启用账号消失警告（B20，B22-B23）。
- 导出本组账号（X2，G15）。
- 隐藏账号抽屉的待就绪/加载异常分段、逐行去插件、底部去插件、打开自动刷新（X7-X10）。
- 查询任务排队/运行/配置变更/超时状态（U9）。
- 分页 20/全部档位、跳页、总页数读数（TB16-TB17，TB20）。
- 添加时备注名/User-Agent/代理、内嵌/系统浏览器选择（AD36，AD47-AD49）。
- 设置保存失败定位分区、跨分区统一保存/脏点（ST4-ST5，ST39）。
- 账号搜索匹配邮箱/昵称/UID（F4）。

### P2（长尾）

- 页面级「查询全部」在无支持账号时禁用（T6）。
- 组带整条点击折叠、批量条显示 N 家 M 行、跨页已选提示（G2，S9，S11）。
- 列设置对 connections 的错误「不可用」标记修正（TB9）。
- 移动端筛选角标不计 query（F10）。
- 拖拽 Esc 完整取消（TB13，X18）。
- 账号不存在提示（ST41）。
- 保存提供商共用配置二次确认、删除自定义 provider（ST40，AD21）。
- 导出部分失败逐账号列表（X3 的细化）。
- 自定义服务端分组（AIGX 额外）保持现状，不在本轮复刻范围内。

## 20. AIGX 已超出 A2A 的能力（不计缺口，避免误伤）

- 行内登录/取消登录/续期/撤销/删除、复制 ID、详情展开、重查（`AccountTable.tsx:365-399`）。
- 查看凭据明文（probe + confirm）、账号元数据导出（`PluginAccountsPage.tsx:718-771,1023-1024`）。
- 选中账号批量余额查询、后台余额任务（`SelectedUsageQuery.tsx`、`DurableUsageJob.tsx`）。
- 按账号 RPM 策略（`AccountRpmPolicy.tsx`）。
- 定时查询计划读取/保存/重新绑定（`AccountUsageSchedule.tsx`）。
- 自定义服务端分组 CRUD（`GroupSettingsDialog.tsx:118-297`）。
- 自动刷新开关（10s 轮询）与刷新临期令牌（`PluginAccountsPage.tsx:773-781,891-895`）。
- 列设置对齐三档、列宽拖拽/双击还原、列设置持久化（A2A 也有，但 AIGX 实现细节更完整）。

> 说明：A2A 的桌面启动/恢复、本机凭证导入、本机实时登录态共 5 项标 `不适用`，其余均按缺失/占位/已实现逐项列出，未用“架构不同”泛化掉。
