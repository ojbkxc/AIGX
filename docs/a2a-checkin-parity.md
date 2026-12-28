# 签到中心前端 1:1 + parity：差距矩阵（对照 A2A v3.7.4）

参照（只读）：`desktop-tauri/ui-islands/src/islands/checkin-page.tsx`。本轮环境 `D:\tmp\a2a-beta4` 不存在，
对照依据为 `docs/PLUGIN-GENERIC-CHECKIN-CAPABILITY.md`、`PLUGIN-CHECKIN-ASYNC-BATCH.md`、`PLUGIN-A2A-FRONTEND-PARITY.md`
以及既有页面实现；A2A 源码级细节未能逐行复核，相关行标注「待源码复核」。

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
| 定时补签 | 无自动补签接口；仅「待核对」+「核对（不补签）」 | 守卫测试锁定不出现补签按钮 | 已做（降级，诚实） |
| 签到记录：跨账号保留历史 + 多维筛选 | `RecordsTab` → `CheckinRetainedHistory` | — | 已做 |
| 新手福利 / 活动福利 / 成长任务 / 保活 / 旅行 | 不渲染；页面级一处说明 `ck-degrade-note` | 守卫测试禁止假入口 | 降级（缺后端） |
| 多语言 | 全部文案走 `t()`；守卫测试校验 zh/en 键齐全 | 本轮无新增 UI 文案，无需新增 key | 已做 |

## 需要后端（前端不能诚实补齐）

| 能力 | 缺口 |
|---|---|
| 福利/成长任务/保活/旅行 | provider 插件未声明对应能力；需能力声明与执行接口 |
| 自动补签 | 无补签接口；只有 `verify` 联机核对 |
| 供应商展示名/图标之外的 A2A 平台元数据 | rail 目前以 `plugin_id` 作标签 |

## 测试与门禁

- `frontend/src/pages/checkin/a2a-parity-contract.test.tsx`（源码标记 + 渲染 MakeupTab + 全 `t()` 键 zh/en 覆盖）。
- 既有：`CheckinCenterPage.test.tsx`、`ScheduleTab.test.tsx`。


## A2A v3.7.4 缺口复核与补齐（2026-12-26，routing-checkin）

- 「今日已签」按本地日判定：`AccountCheckinView` 新增 `today_day` / `done_today`（按排程时区计算本地日），前端 `lib/checkinAccountStatus.ts` 与后端平台汇总 `platform_summary` 统一按今日口径统计，昨日已确认不再冒充今日已签。
- 批量与单账号反馈：批量回执透出真实 `reason`，支持「重选未成功账号重跑（不含人机验证）」（仍走预演→确认链）与「前往账号处理」；`Async c heckinProgress` 新增 `onSettled` 终态回调，完成后自动刷新列表且不丢当前提示；单账号内联结果复用 `runMessage` 并展示真实原因、账号标签与失败跳转链接。
- 记录与深链：保留历史接口新增 `keyword`（服务端匹配 detail/outcome，≤128 字符）与 `total` 匹配总数；前端展示 `detail` 说明与总数、支持 `initialFilters` 深链自动查询（无深链不自动请求）；账号/计划/记录筛选同步 URL（`q/cstatus/coutcome/cf`、`outcome/from/to/kw`），未命中 `accountId` 显示诚实提示。
- 其余：页面可见时 15s 静默轮询索引；统计卡展示下一窗口时间与保留事件数诚实口径；计划行展示时间窗口文本并附「查看签到记录」深链；待核对支持「逐一核对全部（不补签）」串行真实 `/verify`。完整证据见共享目录 `reports/gap-routing-checkin.md`。
