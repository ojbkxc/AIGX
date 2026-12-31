# 签到中心前端 1:1 + parity：差距矩阵（对照 A2A v3.7.4）

以下矩阵沿用早期对照结果。本次定时补签已复核 Agent2API 固定版本的
[平台补签时间](https://github.com/aimod-cc/Agent2API/blob/ba2afa31f8b6f81df4b37682f774e7399563aa49/desktop-tauri/src-tauri/server/src/server/core/auto_checkin/times.rs#L146)、
[补签页](https://github.com/aimod-cc/Agent2API/blob/ba2afa31f8b6f81df4b37682f774e7399563aa49/desktop-tauri/ui-islands/src/islands/checkin-makeup-tab.tsx)
和[设置编辑器](https://github.com/aimod-cc/Agent2API/blob/ba2afa31f8b6f81df4b37682f774e7399563aa49/desktop-tauri/ui-islands/src/islands/checkin-makeup-editor.tsx)。

范围：`/channels/checkins`，`frontend/src/pages/checkin/*`、`PluginAccountCheckin.tsx`、`CheckinBatch.tsx`。

## 前端

| A2A 能力 | AIGX 现状 | 本轮 | 状态 |
|---|---|---|---|
| 四 tab（每日签到/定时签到/定时补签/记录） | `CHECKIN_TABS` 同序，URL `?tab=` 同步 | 守卫测试锁定 | 已做 |
| 顶栏：自动执行徽标 + 刷新 | `AutoBadge`（已暂停/还有 N 个平台未执行/已开启） | — | 已做 |
| 四格总览（可点切 tab） | `Stats`；无账号时显示「—」，不造 0 | 守卫测试锁定 | 已做 |
| 左侧供应商 rail + 计数 | `ProviderRail`，`?plugin=` 筛选 | — | 已做 |
| 每日签到：状态分段 + 搜索 + 结果/处理状态筛选 + 重置 | `CenterTab` | — | 已做 |
| 全部签到批量 + 进度 | `CheckinBatch` + `AsyncCheckinProgress` | — | 已做 |
| 定时签到：平台级计划 CRUD / 启停 / 结果明细 / 应用结果 | `ScheduleTab` + `/api/plugins/checkin/platform-schedules` | — | 已做 |
| 账号级计划（时区/日期/版本校验） | `ScheduleLine` → 账号详情 | — | 已做 |
| 定时补签 | 默认关闭，支持平台单独配置、继承、按主签到时间预览、补签前查询和记录 | 旧后端仅显示核对 | 仅补未发起的当日漏签 |
| 签到记录：跨账号保留历史 + 多维筛选 | `RecordsTab` → `CheckinRetainedHistory` | — | 已做 |
| 新手福利 / 活动福利 / 成长任务 / 保活 / 旅行 | 不渲染；页面级一处说明 `ck-degrade-note` | 守卫测试禁止假入口 | 降级（缺后端） |
| 多语言 | 签到页使用 `t()`，守卫测试校验 zh/en 键齐全 | 补签文案同步 zh、en、zh-Hant 词典 | 已做 |

## 需要后端（前端不能诚实补齐）

| 能力 | 缺口 |
|---|---|
| 福利/成长任务/保活/旅行 | provider 插件未声明对应能力；需能力声明与执行接口 |
| 活动窗口重试 | 需要插件提供可重试的活动窗口证据。已发起的每日签到不重放 |
| 供应商展示名/图标之外的 A2A 平台元数据 | rail 目前以 `plugin_id` 作标签 |

## 测试与门禁

- `frontend/src/pages/checkin/a2a-parity-contract.test.tsx`（源码标记 + 渲染 MakeupTab + 全 `t()` 键 zh/en 覆盖）。
- 既有：`CheckinCenterPage.test.tsx`、`ScheduleTab.test.tsx`。


## A2A v3.7.4 缺口复核与补齐（2026-12-26，routing-checkin）

- 「今日已签」按本地日判定：`AccountCheckinView` 新增 `today_day` / `done_today`（按排程时区计算本地日），前端 `lib/checkinAccountStatus.ts` 与后端平台汇总 `platform_summary` 统一按今日口径统计，昨日已确认不再冒充今日已签。
- 批量与单账号反馈：批量回执透出真实 `reason`，支持「重选未成功账号重跑（不含人机验证）」（仍走预演→确认链）与「前往账号处理」；`Async c heckinProgress` 新增 `onSettled` 终态回调，完成后自动刷新列表且不丢当前提示；单账号内联结果复用 `runMessage` 并展示真实原因、账号标签与失败跳转链接。
- 记录与深链：保留历史接口新增 `keyword`（服务端匹配 detail/outcome，≤128 字符）与 `total` 匹配总数；前端展示 `detail` 说明与总数、支持 `initialFilters` 深链自动查询（无深链不自动请求）；账号/计划/记录筛选同步 URL（`q/cstatus/coutcome/cf`、`outcome/from/to/kw`），未命中 `accountId` 显示诚实提示。
- 其余：页面可见时 15s 静默轮询索引；统计卡展示下一窗口时间与保留事件数诚实口径；计划行展示时间窗口文本并附「查看签到记录」深链；待核对支持「逐一核对全部（不补签）」串行真实 `/verify`。完整证据见共享目录 `reports/gap-routing-checkin.md`。

## 当日漏签补签

管理员可在「签到中心 → 定时补签」设置全平台默认规则，或给单个平台独立设置时间、停用、恢复默认。左侧选中平台时只编辑当前平台。预览按已启用主计划的本地时间分组，不代表执行结果。关闭自动执行总开关会暂停所有补签，手动签到和已有记录的人工核对不受影响。

`GET /api/plugins/checkins/settings` 和签到索引都返回 `settings`。缺少 `makeup` 时只读核对，缺少 `makeup_platforms` 时仅提供默认规则。管理员通过同一地址的 PUT 提交一项修改。

| 目标 | 请求体示例 |
|---|---|
| 暂停所有自动执行 | `{"auto_enabled":false}` |
| 开启默认补签 | `{"makeup":{"enabled":true,"time":"08:30","gap_minutes":10,"expected_revision":0,"confirm":true}}` |
| 只关闭指定平台 | `{"plugin_id":"example","inherit":false,"makeup":{"enabled":false,"time":"08:30","gap_minutes":10,"expected_revision":1,"confirm":false}}` |
| 恢复跟随默认 | `{"plugin_id":"example","inherit":true,"makeup":{"enabled":true,"time":"08:30","gap_minutes":10,"expected_revision":2,"confirm":true}}` |

每次保存使用最新 `settings.makeup.revision`。版本冲突返回 409。平台设置中 `rule: null` 表示已恢复继承，保留恢复时间防止追补。启用或恢复默认需要显式确认。修改总开关保留所有补签规则。此设置仅用于管理员管理的上游插件账号，与客户签到和钱包隔离。

- 补签取设定时间和主时段结束加等待间隔的较晚者。例如主时段为 08:00 至 08:30，等待 10 分钟，设定不早于 08:35，则最早 08:40 核对。间隔接受 0 至 120 分钟，实际至少等待 1 分钟。
- 后台每分钟独立检查。只接受时和分均为单个数字的 Cron，仍遵循日期限制。日历窗口须有当天已错过的时段记录。跨日、夏令时造成的时间歧义、主计划之后才启用的配置都跳过。
- 同一账号在计划本地日内最多预留一次自动核对，清空历史不会恢复核对次数。只有未占用过当日签到名额、账号仍参与、运行环境就绪且 `claim.status` 明确未签才可进入原有每日签到流程。再次检查绑定、计划版本和总开关。核对失败、状态矛盾、请求已在处理或账号变化都不重试。
- 记录中的补签核对与最终签到结果分开。已发起、待核对、被拒绝和验证码状态均不重新发起。人工核对仍只调用 `verify`。当前未实现活动窗口多次重试。
