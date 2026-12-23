# AIGX 后端：插件账号删除与用量容量（待远端编译验证）

工作区：`D:\tmp\aigx-acct-a2a`（分支 feat/a2a-accounts-1to1）。**本机不编译 Rust**，改动只做源码级自检，编译/测试交给 CI 或远端。

## 现状

`/api/plugins/provider-accounts` 只有 `revoke/disable/enable`，没有 `DELETE /:id`；A2A 有 `DELETE /api/accounts/:id`。
线上账号只能撤销，不能真正从列表里消失。

## 待补（按优先级）

1. **DELETE /api/plugins/provider-accounts/:id** + `ProviderAccounts::remove(tenant, id, ActionInput)`：
   - 校验 `expected_revision`（ActionInput 已有 CAS 语义）、`tenant_id`；
   - 已 Active 且有凭据的账号：先销毁 `credential_key(tenant,id,generation)`（tombstone），再删记录，写 `removed` 审计事件；
   - 有待处理登录会话时先 `cancel_pending_sessions(SessionPhase::Cancelled)`；
   - `Book::validate` 的 `MAX_ACCOUNTS` 与预登记映射（`pre_enroll_account_id` 唯一性）要在删除后保持一致；
   - 路由表 + `openapi.rs` 的 `real_admin_routes()` + `paths_*` + `agent::registry::tests::every_real_route_is_registered` 需要同步（CI 的 route inventory gate 会拦）。
2. **connections**：账号级活跃连接数（A2A `GET /api/accounts/connections`），AIGX 当前无对应实现，需在网关连接生命周期里记账。
3. **usage/snapshot**：定时查询轮次的快照，与 `usage_jobs` 已有持久任务合并。

## 验证

- 本机：`git diff` 自检 + 单测逻辑走查；
- 远端：`cargo test --locked --features sqlite-kv`（或让 CI 跑），重点 `provider_accounts::tests`、`openapi::tests::covers_all_real_admin_routes`、`agent::registry::tests::every_real_route_is_registered`。
