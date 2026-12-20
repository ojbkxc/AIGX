# 异步批量签到作业（后台 start/status/stop）

管理员鉴权、local sqlite 单实例门禁与现有 `/api/plugins/checkins/*` 一致；同步
`batch/preview` 与 `batch/run` 行为保持不变。后台作业不绑定 HTTP 连接：离开页面或
断开查看不会停止作业，只有显式 stop 或时间预算到期才停止派发新账号。

## 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/plugins/checkins/batch/start` | 与 `batch/run` 相同的已审核 `{accounts:[{account_id,excluded,fence?}]}`（1–16 个唯一账号，非 excluded 必须带 fence）；立即返回 `{receipt}`；已有活动作业返回 409 |
| GET | `/api/plugins/checkins/batch/status` | 当前/最近一次作业 `{receipt}`；从未启动作业时 `{receipt:null}` |
| GET | `/api/plugins/checkins/batch/status/:id` | 按作业 id 读取 `{receipt}`；未知 id 404 |
| POST | `/api/plugins/checkins/batch/stop` | 请求停止运行中的作业，body `{id, expected_revision}`；`expected_revision` 不匹配或作业非 `running` 返回 409；未知 id 404；成功返回 phase=`stopping` 的 `{receipt}` |

响应沿用现有信封 `{success:true,data:...}` / `{success:false,error}` 且 `Cache-Control: no-store`。
管理员鉴权先于 body 解析；数据库模式或非本地注册表返回 503（同现有 checkins）。

## Receipt（camelCase，对齐前端 `BatchReceipt`）

```json
{
  "id": "…",
  "revision": 3,
  "phase": "running",
  "settled": false,
  "total": 5,
  "done": 2,
  "failed": 1,
  "remainingSeconds": 31,
  "manualAccountIds": ["…"]
}
```

- `phase`: `running` → `stopping` → `cancelled`；正常跑完 `completed`；预算到期 `deadline`。
- `settled`: 全部在途结果记入后才为 true。预算到期暂停新派发，仍按原 ID 读取直至收尾；收尾前不得用新批次覆盖。
- `revision`: 每次状态/进度变更单调 +1；`stop` 的 `expected_revision` 为 CAS 围栏。
- 不变量：`done <= total`、`failed <= done`；终态 `remainingSeconds = 0`。
- `done` 含已处理的 excluded 行；`failed` 只统计已派发但未 `checked_in` 的账号（excluded 不计失败）。
- `manualAccountIds` 只由真实结果派生：`outcome` 为 `unconfirmed` / `indeterminate`，或结果
  `occurrence.verification.outcome` 为 `unknown` / `not_checked_in`；不包含 `rejected`、
  `unsupported`、`ineligible`、`excluded`、`stale_preview`、`runtime_unavailable`、`account_not_found`、
  `busy`、`storage_unavailable`。

## 时间预算、互斥与执行语义

- 预算 45 秒（对齐 Agent2API `MANUAL_BATCH_BUDGET`）：到期后不再派发新账号，在途账号可继续完成；
  未处理账号不派发、不补签。`deadline` 由后台定时器及时写入 receipt，并在每次派发前再次检查。
- stop 后 `phase=stopping`，在途账号可能完成并计入 `done/failed/manualAccountIds`；全部在途结束后
  才转为 `cancelled`。不提供「继续执行」接口。
- 单实例互斥仅约束异步作业之间（第二个 start 409）；同步 `batch/preview|run` 保持原有并发契约。
- 复用现有 `BATCH_SLOTS`（8）与 `PER_BATCH`（4）并发限制；每个账号仍走现有 `manual_fence` +
  `run_reviewed_manual` 账本去重/租约，不自动重试、不补签、不重派。
- 不存储凭据；每个账号的真实结果由现有 `plugin_checkin:v1:ledger:*` 持久化与审计。
  作业 receipt 为进程内单实例状态（与现有 local registry 门禁一致），进程重启后 `status` 返回
  `{receipt:null}`，逐账号历史仍可在账号详情/历史接口读取。

## 上游参考

Agent2API v3.7.4（`ba2afa31f8b6f81df4b37682f774e7399563aa49`）：

- `desktop-tauri/src-tauri/server/src/server/api/accounts.rs:1514-1565`（`POST checkin/start`、
  `GET checkin/status`、`POST checkin/cancel`）。
- `desktop-tauri/src-tauri/server/src/server/core/auto_checkin.rs:736-861,895-912`
  （后台作业状态、单实例 claim、`cancel_manual_batch`）。
- `desktop-tauri/src-tauri/server/src/server/core/billing/checkin/batch.rs:25-130,177-210`
  （`MANUAL_BATCH_BUDGET=45s`、`StopReason`、`BatchControl`、`step_through`）。
- `desktop-tauri/ui-islands/src/islands/checkin-store.ts:469-515`
  （`watchCheckinJob`、`cancelAllCheckin`、`reportRunResult`）。

AIGX 在该语义上补充了前端契约要求的 `id`/`revision`/`phase`/`remainingSeconds`/
`manualAccountIds` 与显式 stop 的 revision CAS；不改变同步批量契约。
