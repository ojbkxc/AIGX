# 路由菜单（/routing）前端 1:1 —— 差距矩阵（对照 A2A v3.7.4 `routing-page.tsx`）

> **证据口径**：本轮执行环境没有 A2A 参照源码（`D:\tmp\a2a-beta4\...\islands\` 不存在），
> 只能依据 `docs/PLUGIN-A2A-FRONTEND-PARITY.md`（路由行：分组、规则、成员排序、执行过程、请求回放）与
> `docs/PLUGIN-ROUTE-PLAN-AUTHORITY.md` 审计 AIGX 现状。下表的「A2A 能力」来自这两份文档的描述，
> **不是**逐行源码比对；有源码后需复核「已有」列。未核实项一律标「待复核」，不宣称 1:1。

范围：`frontend/src/pages/Routing.tsx`、`pages/routing/*`、`components/routing/*`。

| A2A 能力 | AIGX 现状 | 状态 |
|---|---|---|
| 模式切换：配置 / 回放 / 插件 / 网络 | `RoutingMode = config｜replay｜plugins｜proxy` | 已有 |
| 路由分组（自定义路由组）增删改、成员排序 | `ProviderGroupsColumn`、`GroupEditor`、`routing-drag`、`routing-priority-dialog` | 已有 |
| 路由规则：策略（加权/轮询/顺序/粘滞）、会话粘滞、消耗顺序 | `RoutingConfigView` 策略与粘性档位 | 已有 |
| 分层档案（全局默认 / 模型覆盖）、能力需求、参与名单 | `ProfileForm`、`TriStateField`、`profileChanges` | 已有 |
| 模型覆盖对比（逐字段来源层） | `RoutingWorkspace` | 已有（端点缺失时明示） |
| 路由关系图（画布） | `RoutingCanvas*` | 已有 |
| 候选预演 / 高级预演（指定组） | `PreviewEvidence` + 预演面板 | 已有（服务不支持时明示） |
| 保存前影响检查、回滚上一版档案 | `RoutingChanges`、回滚确认 | 已有 |
| 错误处理规则（全局） | `RoutingErrorsPanel` | 已有 |
| 特殊请求路由（紧凑/标题/图片理解）与命中 | `components/routing/special/*` | 已有 |
| 请求回放：筛选（时间/模型/失败/在途）、分页、链接复制、执行过程 | `Routing.tsx` replay + `trace-exec-model` | 已有 |
| 插件路由（候选/主备/影响预览/历史/回滚） | `PluginRouting`、`PluginsRoutingView`、`PluginRouteHistory` | 已有 |
| 网络代理池 | `ProxyPool` | 已有 |
| 并发请求配置 | `ParallelRequestsPanel` | 配置可存；**数据面不执行**（文案已明示） |
| 逐行 UI 细节（间距、文案、快捷键、空态） | 未对照源码 | 待复核（缺参照源） |

## 本轮收口

- 前端侧未发现可在不伪造数据前提下补齐的缺口；没有改动运行时代码，避免无依据的"仿制"。
- 新增守卫测试 `frontend/src/pages/routing/a2a-parity-contract.test.tsx`：锁定模式切换、配置面板、策略/档案/预演控件、回放筛选、覆盖对比，
  并断言后端缺失能力的诚实说明文案不被删除。
- i18n：本轮无新增 key（所用中文原文 key 在 zh/en/zh-Hant 均已存在，守卫测试校验）。

## 需要后端的缺口

| 缺口 | 说明 |
|---|---|
| 并发多路发车执行 | 数据面未实现；前端只保存配置并明示 |
| 路由档案保存端点 / 版本校验（CAS） | 缺失时前端只存草稿并禁止保存，不假装生效 |
| 路由工作台 `workspace.profile` | 端点未就绪时覆盖对比显示原因 |
| 候选预演端点 | 不支持时显示「当前服务不支持候选预演」 |
