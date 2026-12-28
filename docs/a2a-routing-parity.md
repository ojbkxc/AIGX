# 路由菜单（/routing）前端 1:1 —— 差距矩阵（对照 A2A v3.7.4 `routing-page.tsx`）

> **证据口径**：本仓 2026-12-23 起已用 `git archive` 导出 A2A v3.7.4（tag `ba2afa3`）参照树逐文件比对
> （`ui-islands/src/islands/routing-*.tsx`、`ui-shared/routing-errors-*`、
> `server/src/server/{api,config,core}`）。下表中标「已对齐 v3.7.4」的行均按源码核对过；
> 仍标「待复核」的行才是仅凭文档推断的旧结论。

范围：`frontend/src/pages/Routing.tsx`、`pages/routing/*`、`components/routing/*`。

| A2A 能力 | AIGX 现状 | 状态 |
|---|---|---|
| 模式切换：配置 / 回放 / 插件 / 网络 | `RoutingMode = config｜replay｜plugins｜proxy` | 已有 |
| 路由分组（自定义路由组）增删改、成员排序 | `ProviderGroupsColumn`、`GroupEditor`、`routing-drag` | 已对齐 v3.7.4 |
| 生效优先级（会话粘滞 vs 消耗顺序） | `RoutingPriorityRow` 摘要行 + `RoutingPriorityDialog` 排序弹窗（组/模型/全局），「继承全局：…」「恢复跟随全局」 | 已对齐 v3.7.4 |
| 路由规则：策略（加权/轮询/顺序/粘滞）、会话粘滞 | `RoutingConfigView` 策略与粘性档位（三态） | 已有 |
| 分层档案（全局默认 / 模型覆盖）、能力需求、参与名单 | `ProfileForm`、`TriStateField`、`profileChanges` | 已有 |
| 模型覆盖对比（逐字段来源层） | `RoutingWorkspace` | 已有（端点缺失时明示） |
| 路由关系图（画布） | `RoutingCanvas*` | 已有 |
| 候选预演 / 高级预演（指定组） | `PreviewEvidence` + 预演面板 | 已有（服务不支持时明示） |
| 保存前影响检查、回滚上一版档案 | `RoutingChanges`、回滚确认 | 已有 |
| 错误处理：规则预设 / 场景 / 429 匹配范围 / 规则级重发 / 附加类型 / 安全边界 / 保护校验 | `RoutingErrorsPanel` + `RoutingErrorsFeatures` | 已对齐 v3.7.4（见下） |
| 特殊请求路由（紧凑/标题/图片理解）与命中 | `components/routing/special/*` | 已有 |
| 请求回放：筛选（时间 5/10/30/60/模型/在途）、分页、链接复制、执行过程 | `Routing.tsx` replay 走 flow 端点（A2A 同端同参）+ `trace-exec-model` | 已对齐 v3.7.4（「仅失败」随 flow 口径移除） |
| 插件路由（候选/主备/影响预览/历史/回滚） | `PluginRouting`、`PluginsRoutingView`、`PluginRouteHistory` | 已有 |
| 网络代理池 | `ProxyPool` | 已有 |
| 并发请求按目标配置（全局 / 模型 / 组） | `ParallelRequestsPanel`（双栏实时推演 `parallelSim.ts` + 搜索/仅看已开/全部关闭/恢复建议值/4 项安全边界）+ `RoutingParallelTargetDialog` + `GroupParallelDialog` | 已对齐 v3.7.4 |
| 会话粘滞强制改绑（候选 / 租户 / CAS） | `StickyRebindDialog` + `RouteSticky`（弹窗承载，不再页底内联滚动） | 已对齐 v3.7.4 |
| 组成员账号范围（all/selected + 排除账号） | 后端 `RoutingMember.account_scope/excluded_accounts` 契约字段已补；账号池下线，数据面不按成员账号裁候选 | 字段兼容；数据面不生效（有意偏差） |
| 逐行 UI 细节（间距、文案、快捷键、空态） | 已按源码对照主结构 | 已对齐 v3.7.4（细节微调除外） |

## 后端差异与有意偏差（2026-12-23）

- **错误策略**：`ErrorRule` 已补 `extraKinds`（≤4、去重、不得与主类型相同）、规则级
  `resends`（0–10）/ `intervalSeconds`（0–300），校验与默认值对齐 v3.7.4
  （余额不足 = 指数退避 600s 起、封顶 21600s；提供商例外上限 200）；决策沿用规则级重发间隔；
  v2 默认余额规则按 v3.7.4 `migrate_untouched_v1_defaults` 升级。
- **组保存 CAS**：`PUT /api/routing/profiles/group/:id` 接受 A2A `GroupSave` 形状
  `{id?, group, revision}`，`revision` 为 `GET /api/routing/profiles/groups` 返回的组内容指纹，
  失配 409（草稿不动）；旧裸 `RoutingGroup` 形状仍可用（无 CAS，有意兼容）。
- **flow search**：`GET /api/routing/flow` 支持 `search` / `sessionSearch` 过滤；`sessionSearch`
  无会话级数据源，恒不命中（数据面未建会话索引，有意不伪造）。
- **并发多路发车**：AIGX 数据面已接通（`executionWired: true`）；仅在旧版视图（无该字段）时
  面板明示「数据面尚未接入并发多路发车执行」。
- **组成员账号范围**：字段保留供契约/存档，数据面不生效（账号池下线）。
- **状态码归类**：AIGX 数据面决策入口（`error_policy::decide`）尚未接入上游正文证据层
  （余额信号升级、候选码集合），目前只按状态码/业务码归类；属于后续独立工作项。

## 本轮收口（2026-12-23）

- 全覆盖补齐：错误处理面板（预设/场景/高级选项/安全边界浮层/仿真），路由组生效优先级排序弹窗，
  并发按目标配置，回放切流端点，粘滞强制改绑，组保存 CAS，成员账号范围契约字段。
- 守卫测试 `frontend/src/pages/routing/a2a-parity-contract.test.tsx` 已更新为 v3.7.4 口径
  （flow 回放筛选、`executionWired` 诚实文案），并改为直接读源码文本，避免 `?raw` 把运行时代码
  带进同批测试的模块图。

## Wave 3 补齐与缺陷修复（2026-12-25）

- 后端 `src/api/admin/routing_parallel.rs`：模型目标补齐 `candidates` 数组与准确的 `accountCount`（与路由组目标对齐），支撑前端并发推演按真实候选排序。
- 7 项缺陷修复：
  1. `Routing.tsx`：0 个自定义路由组时左侧仍展示「自定义路由组」分组与「新增路由组」入口（不改变 `railItemCount`）。
  2. `RoutingConfigView.tsx`：groups 层展示底部保存/撤销草稿栏。
  3. `routing-member-card.tsx` / `GroupEditor.tsx`：成员拖拽 `groupId` 参数修复（避免误传 member key）。
  4. `GroupEditor.tsx`：移除重复的第二个「会话粘滞」字段块。
  5. `routing-create-dialog.tsx`：清理字面量 `\x00` 控制字节，改用 `routeModelKey(choice)`。
  6. `RoutingConfigView.tsx`：优先级弹窗标题改为实际层名（`全局默认` / 模型 key / `模型覆盖`），不再误用 `inheritSource`。
  7. `RoutingConfigView.tsx`：`openParallelPanel` 固定切至 `parallel` 面板。
- A2A 体验对齐：`Routing.tsx` 会话粘滞改用 `Modal` 弹窗；`ParallelRequestsPanel.tsx` 升级为双栏布局（右侧粘性「过程推演」时间轴，`parallelSim.ts` 三场景推演 + 搜索/仅看已开/全部关闭/恢复建议值确认框/0 目标警告/候选不足提醒/4 项安全边界卡片）。

## 需要后端的缺口

| 缺口 | 说明 |
|---|---|
| 错误策略正文证据层 | 数据面 `decide` 未吃上游正文（余额信号/候选码），仅状态码归类 |
| 回放 `sessionSearch` | 无会话索引数据源，恒不命中 |


## A2A v3.7.4 缺口复核与补齐（2026-12-26，routing-checkin）

- 路由组 `description` 后端落库与回显（`RoutingGroup.description` + 校验 ≤512 字符），删除路由组确认弹窗，新建/编辑弹窗不再承诺虚假的「客户端填写模型 ID 即调用」；删除路由组时同步清理草稿与后端已保存策略中的悬空 `default_group` 引用。
- 预演增强：支持携带未保存草稿（`group` / `profile` / `profile_scope`，仅内存 overlay 不落库，非法草稿 400）与「模拟首选失败」（`fail_first`，响应带 `simulatedFailFirst` / `simulatedFirstId` 标记）。
- 深链与联动：URL `tab=replay`、配置面板 `panel/group/scope/sticky` 参数同步；顶栏常驻「会话粘滞」入口；`wb:routing-errors-open` / `wb:routing-parallel-open` 事件打开对应面板；`RouteSticky` 支持 `initialModel`；未保存草稿离开页面 `beforeunload` 提醒；策略行按组/模型/全局作用域展示生效值。
- 回放与粘滞诚实化：路由回放接口在落账日志未命中时回退返回真实在途快照（`inflight: true` + 实时 `latency_ms`），前端 2.5s 轮询并在结束后如实提示在途编号与落账编号不同；存储回放补充 `latency_ms` 总耗时。
- 完整逐条证据见共享报告 `reports/gap-routing-checkin.md`（共享目录）。
