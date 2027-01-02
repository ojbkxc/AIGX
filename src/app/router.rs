use axum::routing::{delete, get, patch, post, put};
use axum::Router;

use crate::api;
use crate::api::openai::AppState;
use crate::config;
use crate::web;

use super::health::{handle_health, handle_livez, handle_metrics, handle_readyz};
use super::middleware::{build_cors_layer, compression_layer, security_headers, track_inflight};

/// 请求体大小上限在运行期可经管理后台修改，故此处用中间件每次请求实时读
/// 配置快照，并经 `DefaultBodyLimit::layer(next)` 写入 axum-core 实际读取的
/// 内部限额扩展（直接 insert `DefaultBodyLimit` 公开结构体在 Axum 0.7 下无效）。
async fn dynamic_body_limit(
    axum::extract::State(state): axum::extract::State<AppState>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    use tower::{Layer as _, ServiceExt as _};
    let limit = state.config_manager.max_request_body_bytes();
    let svc = axum::extract::DefaultBodyLimit::max(limit).layer(next);
    match svc.oneshot(req).await {
        Ok(res) => res,
        Err(never) => match never {},
    }
}

pub(crate) fn build_router(state: AppState, config: &config::AppConfig) -> Router {
    // 注意：axum 0.7（matchit 0.7）的路由参数语法是 `:id`，不是 `{id}`。
    // `{id}` 是 axum 0.8（matchit 0.8）的语法，在 0.7 下会被当作字面量路径段，
    // 导致所有带参数路由匹配失败、请求掉到 fallback_service 返回 405/404。
    // 管理 API 路由（模块化）
    let admin_routes = Router::new()
        // Auth handlers (来自 api::admin::auth)
        .route("/api/auth/login", post(api::admin::handle_login))
        // 公开端点：机器人校验领题（登录页提交前先解一道 ALTCHA proof-of-work）
        .route("/api/auth/captcha", get(api::admin::handle_captcha))
        // 公开端点：按客户端 IP 推荐界面语言（登录页默认语言；无代理头时返回 null）
        .route("/api/public/geo-lang", get(api::admin::handle_geo_lang))
        .route(
            "/api/public/quota-rate",
            get(api::admin::handle_public_quota_rate),
        )
        // 公开端点：面板品牌信息（登录页在拿到会话前就要渲染名称与 Logo）
        .route(
            "/api/public/branding",
            get(api::admin::handle_get_public_branding),
        )
        // 公开端点：品牌 Logo 字节流（登录页/页签图标；带 ETag，免鉴权）
        .route(
            "/api/public/branding/logo",
            get(api::admin::handle_get_public_branding_logo),
        )
        .route("/api/public/legal", get(api::admin::legal::get_public))
        // 系统信息读数（设置页「系统信息」；版本/环境/开关/计数，?hideUsername=1 脱敏路径）
        .route("/api/system-info", get(api::admin::handle_get_system_info))
        .route(
            "/api/auth/login/send-code",
            post(api::admin::handle_login_send_code),
        )
        .route(
            "/api/auth/login/code",
            post(api::admin::handle_login_with_code),
        )
        .route("/api/auth/login/totp", post(api::admin::handle_login_totp))
        // 2FA/TOTP 用户侧自助管理（P1 收尾）
        .route("/api/auth/totp/setup", post(api::admin::handle_totp_setup))
        .route(
            "/api/auth/totp/enable",
            post(api::admin::handle_totp_enable),
        )
        .route(
            "/api/auth/totp/disable",
            post(api::admin::handle_totp_disable),
        )
        .route("/api/auth/register", post(api::admin::handle_register))
        // 公开端点：注册页公共选项（注册开关/邮箱白名单后缀/机器人校验开关）
        .route(
            "/api/auth/register/options",
            get(api::admin::handle_register_options),
        )
        // 公开端点：第三方登录可用性（登录页隐藏未配置的 Google/GitHub/LinuxDO 按钮）
        .route(
            "/api/auth/oauth/providers",
            get(api::admin::handle_oauth_providers),
        )
        .route(
            "/api/auth/github",
            get(api::admin::handle_github_oauth_authorize),
        )
        .route(
            "/api/auth/github/callback",
            get(api::admin::handle_github_oauth_callback),
        )
        // OAuth 短回调别名：GitHub / Google / LinuxDO 的 OAuth App 里登记的回调
        // 常见形态是 `https://<host>/oauth/<provider>`（不带 `/api/auth` 前缀）。
        // 与上面的长路径指向**同一个 handler**，语义完全一致 —— 两套路径都保留，
        // 因为已经登记过长路径的部署、以及正在授权流程里的用户都还在用它。
        .route(
            "/oauth/github",
            get(api::admin::handle_github_oauth_callback),
        )
        // 阶段1：忘记密码 / 重置密码（参照 burncloud auth.rs）
        .route(
            "/api/auth/forgot-password",
            post(api::admin::handle_forgot_password),
        )
        .route(
            "/api/auth/reset-password",
            post(api::admin::handle_reset_password),
        )
        .route("/api/auth/logout", post(api::admin::handle_logout))
        // session 首屏/刷新（对照 Agent2API GET /api/session + POST /api/session/refresh）
        .route("/api/session", get(api::admin::handle_get_session))
        .route(
            "/api/session/refresh",
            post(api::admin::handle_refresh_session),
        )
        .route(
            "/api/auth/change-password",
            post(api::admin::handle_change_password),
        )
        .route(
            "/api/panel/change-username",
            post(api::admin::handle_change_username),
        )
        // 阶段1：Google OAuth
        .route(
            "/api/auth/google",
            get(api::admin::handle_google_oauth_authorize),
        )
        .route(
            "/api/auth/google/callback",
            get(api::admin::handle_google_oauth_callback),
        )
        .route(
            "/oauth/google",
            get(api::admin::handle_google_oauth_callback),
        )
        // LinuxDO OAuth
        .route(
            "/api/auth/linuxdo",
            get(api::admin::handle_linuxdo_oauth_authorize),
        )
        .route(
            "/api/auth/linuxdo/callback",
            get(api::admin::handle_linuxdo_oauth_callback),
        )
        .route(
            "/oauth/linuxdo",
            get(api::admin::handle_linuxdo_oauth_callback),
        )
        // OAuth 个人中心绑定：start 需登录态（verify_user），返回授权 URL 供前端整页跳；
        // 三家 callback 复用上面同一路由，由 state 命中 oauth_bind_state 判定走绑定流。
        .route(
            "/api/auth/github/bind/start",
            post(api::admin::handle_github_bind_start),
        )
        .route(
            "/api/auth/google/bind/start",
            post(api::admin::handle_google_bind_start),
        )
        .route(
            "/api/auth/linuxdo/bind/start",
            post(api::admin::handle_linuxdo_bind_start),
        )
        .route(
            "/api/auth/oauth/unbind",
            post(api::admin::handle_oauth_unbind),
        )
        // OAuth 登录回跳：callback 只发一次性 ticket，SPA 用它换回会话数据（token 不进 URL）。
        .route(
            "/api/auth/oauth/consume",
            post(api::admin::handle_oauth_consume),
        )
        // 用户管理
        .route("/api/users", get(api::admin::handle_list_users))
        .route("/api/users", post(api::admin::handle_create_user))
        .route("/api/users/check", get(api::admin::handle_check_username))
        .route("/api/users/me", get(api::admin::handle_me))
        // 用户自助与管理操作（对齐 new-api PUT /self、POST /manage）
        .route("/api/users/self", put(api::admin::handle_update_self))
        .route("/api/users/manage", post(api::admin::handle_manage_user))
        // 邀请返利（对齐 new-api /api/user/aff 与 /api/user/aff_transfer）
        .route("/api/aff", get(api::admin::handle_get_aff_code))
        .route("/api/aff_transfer", post(api::admin::handle_aff_transfer))
        // 签到（对齐 new-api GET/POST /api/user/checkin）—— 用户侧，发本站配额
        .route("/api/checkin", get(api::admin::handle_checkin_status))
        .route("/api/checkin", post(api::admin::handle_do_checkin))
        // 用户侧积分流水（签到获得 + API 消耗合并时间线，分页）
        .route("/api/user/records", get(api::admin::handle_user_records))
        .route(
            "/api/user/wallet/ledger",
            get(api::admin::wallet_ledger::handle_wallet_ledger),
        )
        .route(
            "/api/user/referral-cashback",
            get(api::admin::wallet_ledger::handle_referral_cashback),
        )
        .route(
            "/api/users/:id/quota-ledger",
            get(api::admin::wallet_ledger::handle_admin_wallet_ledger),
        )
        // 聊天会话（按用户隔离的对话记录；与 Agent 会话同套机制）
        .route(
            "/api/chat/sessions",
            get(crate::chat_session::handle_list_chat_sessions)
                .post(crate::chat_session::handle_create_chat_session),
        )
        .route(
            "/api/chat/sessions/:id",
            get(crate::chat_session::handle_get_chat_session)
                .delete(crate::chat_session::handle_delete_chat_session),
        )
        .route(
            "/api/chat/sessions/:id/rename",
            post(crate::chat_session::handle_rename_chat_session),
        )
        .route(
            "/api/chat/sessions/:id/messages",
            post(crate::chat_session::handle_append_chat_message)
                .put(crate::chat_session::handle_replace_chat_messages),
        )
        .route(
            "/api/chat/sessions/:id/fork",
            post(crate::chat_session::handle_fork_chat_session),
        )
        // 心动梦境角色卡（按用户隔离的创作数据；同 chat_session 私域模式）
        .route(
            "/api/dreamland/characters",
            get(crate::dreamland::handle_list_characters)
                .post(crate::dreamland::handle_upsert_character),
        )
        .route(
            "/api/dreamland/characters/:id",
            delete(crate::dreamland::handle_delete_character),
        )
        .route(
            "/api/dreamland/characters/:id/default",
            put(crate::dreamland::handle_set_default_character),
        )
        .route(
            "/api/users/:id/quota-adjustments",
            post(api::admin::handle_adjust_user_quota),
        )
        .route("/api/users/:id", put(api::admin::handle_update_user))
        .route("/api/users/:id", delete(api::admin::handle_delete_user))
        // 管理员强制禁用用户 2FA（对齐 new-api DELETE /api/user/:id/2fa）
        .route(
            "/api/users/:id/2fa",
            delete(api::admin::handle_admin_disable_2fa),
        )
        // 工单（用户侧 / 管理侧，对齐 v2board Ticket）
        .route("/api/tickets", get(api::admin::handle_user_list_tickets))
        .route("/api/tickets", post(api::admin::handle_user_save_ticket))
        .route(
            "/api/tickets/reply",
            post(api::admin::handle_user_reply_ticket),
        )
        .route(
            "/api/tickets/request-human",
            post(api::admin::tickets::handle_request_human),
        )
        .route(
            "/api/admin/tickets/triage-summary",
            get(api::admin::tickets::handle_ticket_triage_summary),
        )
        .route(
            "/api/tickets/archive",
            post(api::admin::handle_user_archive_ticket),
        )
        .route(
            "/api/tickets/close",
            post(api::admin::handle_user_close_ticket),
        )
        .route(
            "/api/admin/tickets",
            get(api::admin::handle_admin_list_tickets),
        )
        .route(
            "/api/admin/tickets/reply",
            post(api::admin::handle_admin_reply_ticket),
        )
        .route(
            "/api/admin/tickets/archive",
            post(api::admin::handle_admin_archive_ticket),
        )
        .route(
            "/api/admin/tickets/close",
            post(api::admin::handle_admin_close_ticket),
        )
        // 渠道管理
        .route("/api/channels", get(api::admin::handle_list_channels))
        // 用户侧可用模型聚合（对齐 new-api /api/user/models）
        .route(
            "/api/models/available",
            get(api::admin::handle_available_models),
        )
        // 公开提示词源拉取（Prompts 页一键导入社区提示词）
        .route(
            "/api/prompts/sources",
            get(api::admin::handle_prompt_sources),
        )
        .route("/api/prompts/fetch", post(api::admin::handle_prompt_fetch))
        .route(
            "/api/prompts/translate",
            post(api::admin::handle_prompt_translate),
        )
        .route("/api/channels", post(api::admin::handle_add_channel))
        .route("/api/channels/:id", put(api::admin::handle_update_channel))
        .route("/api/channels/:id", patch(api::admin::handle_patch_channel))
        .route(
            "/api/channels/:id",
            delete(api::admin::handle_delete_channel),
        )
        // 查看某把渠道 Key 的完整明文（管理员 + 审计；明文只回本次响应体）
        .route(
            "/api/channels/:id/keys/:key_id/reveal",
            post(api::admin::handle_reveal_channel_key),
        )
        // 令牌管理
        .route("/api/tokens", get(api::admin::handle_list_tokens))
        .route("/api/tokens", post(api::admin::handle_add_token))
        // 按需取回明文密钥（对齐 new-api POST /api/token/:id/key）
        .route("/api/tokens/:id/key", get(api::admin::handle_get_token_key))
        .route("/api/tokens/:id", put(api::admin::handle_update_token).patch(api::admin::handle_update_token))
        .route("/api/tokens/:id", delete(api::admin::handle_delete_token))
        .route(
            "/api/tokens/:id/reset_used",
            post(api::admin::handle_reset_token_used),
        )
        // 重置用量限额台账（对齐 Agent2API v3.6.1 POST /api/keys/{id}/reset-usage）
        .route(
            "/api/tokens/:id/reset_usage",
            post(api::admin::handle_reset_token_usage),
        )
        // 克隆 Key（对齐 Agent2API v3.7.4 POST /api/keys/{id}/clone）
        .route(
            "/api/tokens/:id/clone",
            post(api::admin::handle_clone_token),
        )
        // 定价管理
        .route("/api/pricing", get(api::admin::handle_list_pricing))
        .route("/api/pricing", post(api::admin::handle_pricing_command))
        .route(
            "/api/pricing/conflicts",
            get(api::admin::handle_list_pricing_conflicts),
        )
        .route(
            "/api/pricing/conflicts/resolve",
            post(api::admin::handle_resolve_pricing_conflict),
        )
        .route(
            "/api/pricing/conflicts/rollback",
            post(api::admin::handle_rollback_pricing_conflict),
        )
        .route(
            "/api/pricing/:id",
            delete(api::admin::handle_delete_pricing),
        )
        .route(
            "/api/pricing/estimate",
            post(api::admin::handle_cost_estimate),
        )
        .route(
            "/api/pricing/exchange-rates",
            get(api::admin::handle_get_exchange_rates),
        )
        .route(
            "/api/pricing/exchange-rates",
            put(api::admin::handle_update_exchange_rates),
        )
        .route(
            "/api/pricing/sync",
            post(api::admin::handle_trigger_price_sync),
        )
        // P1 缺失模型检测：启用渠道模型 vs 定价目录差集
        .route(
            "/api/pricing/missing-models",
            get(api::admin::handle_missing_pricing_models),
        )
        // 客户视角公开定价目录（登录用户可见：价格 + 元信息 + 汇率 + 分组倍率）
        .route(
            "/api/pricing/public",
            get(api::admin::handle_public_pricing),
        )
        // 模型广场真实性能指标（登录可见：延迟/成功率/吞吐，来自真实请求日志）
        .route(
            "/api/pricing/perf-metrics",
            get(api::admin::handle_pricing_perf_metrics),
        )
        .route(
            "/api/pricing/perf-metrics/summary",
            get(api::admin::handle_pricing_perf_summary),
        )
        // 模型广场排序设置（管理员：manual/usage/mixed + 真实用量预览）
        .route(
            "/api/pricing/model-square",
            get(api::admin::handle_get_model_square).put(api::admin::handle_put_model_square),
        )
        // 统一模型管理（渠道模型 + 账号池模型聚合视图）
        .route("/api/models/manage", get(api::admin::handle_manage_view))
        .route("/api/models/state", post(api::admin::handle_set_state))
        .route(
            "/api/models/state/batch",
            post(api::admin::handle_set_model_states_batch),
        )
        .route(
            "/api/models/auto-enable",
            post(api::admin::handle_set_auto_enable_new_models),
        )
        // 模型测试（模型管理页「测试」按钮：钉 provider+model 走真实链路）
        .route("/api/models/test", post(api::admin::handle_model_test))
        .route(
            "/api/models/test/batch",
            post(api::admin::handle_model_test_batch),
        )
        .route(
            "/api/models/test-jobs",
            get(api::admin::handle_list_model_test_jobs)
                .post(api::admin::handle_create_model_test_job),
        )
        .route(
            "/api/models/test-jobs/:id/cancel",
            post(api::admin::handle_cancel_model_test_job),
        )
        // 模型行为指纹（参考库/探针/本地评分/结果持久化，对齐 Agent2API v3.7.4）
        .route(
            "/api/models/fingerprint/status",
            get(api::admin::handle_fingerprint_status),
        )
        .route(
            "/api/models/fingerprint/refresh",
            post(api::admin::handle_fingerprint_refresh),
        )
        .route(
            "/api/models/fingerprint/challenges",
            post(api::admin::handle_fingerprint_challenges),
        )
        .route(
            "/api/models/fingerprint/analyze",
            post(api::admin::handle_fingerprint_analyze),
        )
        .route(
            "/api/models/fingerprint/records",
            get(api::admin::handle_fingerprint_records)
                .post(api::admin::handle_fingerprint_save_record),
        )
        .route(
            "/api/models/fingerprint/records/delete",
            post(api::admin::handle_fingerprint_delete_record),
        )
        .route(
            "/api/models/price",
            post(api::admin::handle_upsert_model_price),
        )
        .route(
            "/api/models/price/remove",
            post(api::admin::handle_remove_price),
        )
        .route("/api/models/alias", post(api::admin::handle_set_alias))
        .route(
            "/api/models/alias/state",
            post(api::admin::handle_set_alias_state),
        )
        .route(
            "/api/models/alias/remove",
            post(api::admin::handle_remove_alias),
        )
        .route(
            "/api/models/alias/reasoning",
            post(api::admin::handle_set_alias_reasoning),
        )
        // 批量新增别名前缀映射（`prefix+sep+target` 全局映射，整批先校验后写）
        .route(
            "/api/models/alias/prefix",
            post(api::admin::model_manage::handle_add_alias_prefix),
        )
        // 映射逐条读写（A2A `GET/POST /api/models/mappings`；映射弹窗只拉这一小块）
        .route(
            "/api/models/mappings",
            get(api::admin::model_manage::handle_list_mappings)
                .post(api::admin::model_manage::handle_upsert_mapping),
        )
        .route(
            "/api/models/mappings/remove",
            post(api::admin::model_manage::handle_remove_mapping),
        )
        .route(
            "/api/models/capabilities",
            post(api::admin::handle_set_capabilities),
        )
        .route(
            "/api/models/custom",
            post(api::admin::handle_add_custom_model),
        )
        .route(
            "/api/models/custom/remove",
            post(api::admin::handle_remove_custom_model),
        )
        // P1 模型元信息覆盖管理
        .route("/api/models/meta", get(api::admin::handle_model_meta_list))
        .route(
            "/api/models/meta/:model",
            put(api::admin::handle_model_meta_set),
        )
        .route(
            "/api/models/meta/:model",
            delete(api::admin::handle_model_meta_delete),
        )
        // 易支付配置
        .route("/api/epay/config", get(api::admin::handle_get_epay_config))
        // 用户侧充值页信息（对齐 new-api /api/user/topup/info）
        .route("/api/epay/info", get(api::admin::handle_get_epay_info))
        .route(
            "/api/epay/config",
            put(api::admin::handle_update_epay_config),
        )
        // 订单管理
        .route(
            "/api/orders",
            get(api::admin::handle_list_orders).post(api::admin::handle_create_manual_order),
        )
        .route("/api/orders/me", get(api::admin::handle_my_orders))
        .route("/api/topup", post(api::admin::handle_topup_request))
        .route("/api/orders/:id", delete(api::admin::handle_delete_order))
        // 对齐 new-api：订单详情 / 手动补单 / 充值试算
        .route("/api/orders/:id", get(api::admin::handle_get_order))
        .route(
            "/api/admin/tickets/:ticket_id/order-evidence/:trade_no",
            get(api::admin::handle_ticket_order_evidence),
        )
        .route(
            "/api/orders/:id/complete",
            post(api::admin::handle_complete_order),
        )
        .route("/api/topup/amount", post(api::admin::handle_topup_amount))
        // 日志审计
        .route(
            "/api/logs/requests",
            get(api::admin::handle_list_request_logs),
        )
        .route(
            "/api/logs/gateway-verification",
            get(api::admin::logs::handle_gateway_verification),
        )
        .route(
            "/api/logs/requests/exact",
            get(api::admin::logs::handle_exact_request_log),
        )
        .route("/api/logs/audits", get(api::admin::handle_list_audit_logs))
        .route(
            "/api/logs/requests/export",
            get(api::admin::handle_export_request_logs),
        )
        // 日志删除/清空（仅管理员）
        .route(
            "/api/logs/requests",
            delete(api::admin::handle_delete_request_logs),
        )
        .route(
            "/api/logs/requests/clear",
            delete(api::admin::handle_clear_request_logs),
        )
        .route(
            "/api/logs/audits",
            delete(api::admin::handle_delete_audit_logs),
        )
        .route(
            "/api/logs/audits/clear",
            delete(api::admin::handle_clear_audit_logs),
        )
        // 清空预览：先告诉管理员会删多少条，再让他确认
        .route(
            "/api/logs/requests/clear-preview",
            get(api::admin::handle_clear_preview),
        )
        // 在途请求（查看 + 终止）：RequestLog 只在结束后落库，
        // 这里让管理员能看到「谁在跑、跑了多久」并中断卡住的请求。
        .route("/api/logs/inflight", get(api::admin::handle_list_inflight))
        .route(
            "/api/logs/inflight/:id/terminate",
            post(api::admin::handle_terminate_inflight),
        )
        // 日志保留配置（运维设置：保留天数/容量上限/手动清理）
        .route(
            "/api/logs/retention",
            get(api::admin::handle_get_log_retention),
        )
        .route(
            "/api/logs/retention",
            put(api::admin::handle_update_log_retention),
        )
        .route("/api/logs/cleanup", post(api::admin::handle_cleanup_logs))
        // 运行日志环形缓冲（P1-1：level/category 字典 + 500 条环形 + sinceId 水位 + JSONL 导出）
        .route(
            "/api/logs/runtime",
            get(api::admin::handle_get_runtime_logs),
        )
        .route(
            "/api/logs/runtime/export",
            get(api::admin::handle_export_runtime_logs),
        )
        .route(
            "/api/logs/runtime/clear",
            post(api::admin::handle_clear_runtime_logs),
        )
        // 日聚合手动重建（逃生门：聚合数字可疑时管理员一键重算历史）
        .route(
            "/api/logs/agg/rebuild",
            post(api::admin::handle_agg_rebuild),
        )
        // 报表时区迁移（逃生门：改了 [report] timezone_offset 后重算存量聚合行，幂等）
        .route(
            "/api/logs/agg/tz-migrate",
            post(api::admin::handle_agg_tz_migrate),
        )
        // 数据看板
        .route(
            "/api/dashboard/consumption_trend",
            get(api::admin::handle_consumption_trend),
        )
        .route(
            "/api/dashboard/model_distribution",
            get(api::admin::handle_model_distribution),
        )
        .route(
            "/api/dashboard/user_ranking",
            get(api::admin::handle_user_ranking),
        )
        .route(
            "/api/dashboard/channel_health",
            get(api::admin::handle_channel_health),
        )
        // 渠道概览统计（渠道数 / 启用 / 冷却；数据源与 channel_health 不同）
        .route(
            "/api/dashboard/channel-stats",
            get(api::admin::dashboard::handle_channel_stats),
        )
        .route("/api/dashboard/realtime", get(api::admin::handle_realtime))
        .route(
            "/api/dashboard/cache_savings",
            get(api::admin::handle_cache_savings),
        )
        .route(
            "/api/dashboard/scheduler_status",
            get(api::admin::handle_scheduler_status),
        )
        // 报表扩展（Agent2API report 视角：热力图/Top来源/Token趋势/总览卡）
        .route(
            "/api/dashboard/report/heatmap",
            get(api::admin::handle_report_heatmap),
        )
        .route(
            "/api/dashboard/report/top_sources",
            get(api::admin::handle_report_top_sources),
        )
        .route(
            "/api/dashboard/report/token_trend",
            get(api::admin::handle_report_token_trend),
        )
        .route(
            "/api/dashboard/report/overview",
            get(api::admin::handle_report_overview),
        )
        .route(
            "/api/dashboard/report/models",
            get(api::admin::handle_report_models),
        )
        .route(
            "/api/dashboard/report/cache_rates",
            get(api::admin::handle_report_cache_rates),
        )
        .route(
            "/api/dashboard/report/cache_trend_24h",
            get(api::admin::handle_report_cache_trend_24h),
        )
        .route(
            "/api/dashboard/report/daily_trend",
            get(api::admin::handle_report_daily_trend),
        )
        // 设置管理
        .route("/api/settings", get(api::admin::handle_get_settings))
        .route("/api/settings", put(api::admin::handle_update_settings))
        .route(
            "/api/legal-settings",
            get(api::admin::legal::get_admin).put(api::admin::legal::put_admin),
        )
        // 面板品牌（管理员 GET/PUT；登录页另用公开 GET /api/public/branding）
        .route(
            "/api/branding",
            get(api::admin::handle_get_branding).put(api::admin::handle_update_branding),
        )
        .route(
            "/api/oauth/config",
            get(api::admin::handle_get_oauth_config),
        )
        .route(
            "/api/oauth/config",
            put(api::admin::handle_update_oauth_config),
        )
        .route("/api/limits", get(api::admin::handle_get_limits))
        .route("/api/limits", put(api::admin::handle_update_limits))
        .route(
            "/api/agent/settings",
            get(api::admin::handle_get_agent_settings)
                .put(api::admin::handle_update_agent_settings),
        )
        .route(
            "/api/chat/settings",
            get(api::admin::handle_get_chat_settings).put(api::admin::handle_update_chat_settings),
        )
        // 报表时区配置（[report] timezone_offset，整数小时 UTC 偏移，改后需调迁移端点重算历史）
        .route(
            "/api/report/settings",
            get(api::admin::handle_get_report_settings)
                .put(api::admin::handle_update_report_settings),
        )
        .route(
            "/api/gateway/settings",
            get(api::admin::handle_get_gateway_settings)
                .put(api::admin::handle_update_gateway_settings),
        )
        // 统一错误处理策略（routingErrorPolicy，对照 beta.2 /api/routing/errors）
        .route(
            "/api/routing/errors",
            get(api::admin::handle_get_error_policy).put(api::admin::handle_update_error_policy),
        )
        // 路由并发请求配置（routingParallelPolicy，对照 A2A v3.7.4 GET/PUT /api/routing/parallel）
        .route(
            "/api/routing/parallel",
            get(api::admin::handle_get_routing_parallel)
                .put(api::admin::handle_update_routing_parallel),
        )
        // 运行容量管理（runtimeCapacity，对照 beta.2 /api/plugins/capacity GET/PATCH）
        .route(
            "/api/plugins/capacity",
            get(api::admin::handle_get_runtime_capacity)
                .patch(api::admin::handle_update_runtime_capacity),
        )
        .route(
            "/api/plugins/catalog/preview",
            post(api::admin::plugin_catalog::handle_preview),
        )
        .route(
            "/api/plugins/tasks/calendar/preview",
            post(api::admin::plugin_catalog::handle_preview_task_calendar),
        )
        .route(
            "/api/plugins/accounts/pre-enrollments",
            get(api::admin::plugin_catalog::account_registry::list)
                .post(api::admin::plugin_catalog::account_registry::create),
        )
        .route(
            "/api/plugins/accounts/pre-enrollments/:id/catalog",
            get(api::admin::plugin_catalog::account_registry::catalog)
                .put(api::admin::plugin_catalog::account_registry::stage_catalog)
                .post(api::admin::plugin_catalog::account_registry::change_catalog),
        )
        .route(
            "/api/plugins/accounts/pre-enrollments/:id/catalog/refresh",
            post(api::admin::plugin_catalog::account_registry::refresh_catalog),
        )
        .route(
            "/api/plugins/accounts/pre-enrollments/:id/catalog/inspect",
            post(api::admin::plugin_catalog::account_registry::inspect_catalog),
        )
        .route(
            "/api/plugins/accounts/pre-enrollments/:id/catalog/sync",
            post(api::admin::plugin_catalog::account_registry::sync_catalog),
        )
        .route(
            "/api/plugins/accounts/pre-enrollments/:id/catalog/validate",
            post(api::admin::plugin_catalog::account_registry::validate_catalog),
        )
        .route(
            "/api/plugins/accounts/pre-enrollments/:id/revoke",
            post(api::admin::plugin_catalog::account_registry::revoke),
        )
        .route(
            "/api/plugins/provider-accounts",
            get(api::admin::plugin_catalog::provider_accounts::list)
                .post(api::admin::plugin_catalog::provider_accounts::create),
        )
        .route(
            "/api/plugins/provider-accounts/create-options",
            get(api::admin::plugin_catalog::provider_accounts::create_options),
        )
        .route(
            "/api/plugins/provider-accounts/:id/usage-schedule",
            get(api::admin::plugin_catalog::provider_accounts::usage_jobs::schedule)
                .put(api::admin::plugin_catalog::provider_accounts::usage_jobs::schedule),
        )
        .route(
            "/api/plugins/provider-accounts/usage-jobs",
            post(api::admin::plugin_catalog::provider_accounts::usage_jobs::start),
        )
        .route(
            "/api/plugins/provider-accounts/usage-jobs/:id",
            get(api::admin::plugin_catalog::provider_accounts::usage_jobs::status),
        )
        .route(
            "/api/plugins/provider-accounts/usage-jobs/:id/cancel",
            post(api::admin::plugin_catalog::provider_accounts::usage_jobs::cancel),
        )
        .route(
            "/api/plugins/provider-accounts/usage",
            get(api::admin::plugin_catalog::provider_accounts::usage),
        )
        .route(
            "/api/plugins/provider-accounts/selection",
            post(api::admin::plugin_catalog::provider_accounts::selection),
        )
        .route(
            "/api/plugins/provider-accounts/refresh-expiring",
            post(api::admin::plugin_catalog::provider_accounts::refresh_expiring),
        )
        .route(
            "/api/plugins/provider-accounts/export-files",
            post(api::admin::plugin_catalog::provider_accounts::export_files),
        )
        .route(
            "/api/plugins/provider-accounts/login-method-schema",
            get(api::admin::plugin_catalog::provider_accounts::login_method_schema),
        )
        .route(
            "/api/plugins/provider-accounts/import-batch",
            post(api::admin::plugin_catalog::provider_accounts::import_batch),
        )
        .route(
            "/api/plugins/provider-accounts/metrics",
            get(api::admin::plugin_catalog::provider_accounts::metrics),
        )
        .route(
            "/api/plugins/provider-accounts/credit-report",
            get(api::admin::plugin_catalog::provider_accounts::credit_report),
        )
        .route(
            "/api/plugins/provider-accounts/:id/rate-limits/clear",
            post(api::admin::plugin_catalog::provider_accounts::rate_limits_clear),
        )
        .route(
            "/api/plugins/provider-accounts/connections",
            get(api::admin::plugin_catalog::provider_accounts::connections),
        )
        .route(
            "/api/plugins/provider-accounts/groups",
            get(api::admin::plugin_catalog::provider_accounts::groups)
                .post(api::admin::plugin_catalog::provider_accounts::create_group),
        )
        .route(
            "/api/plugins/provider-accounts/groups/:name",
            patch(api::admin::plugin_catalog::provider_accounts::update_group)
                .delete(api::admin::plugin_catalog::provider_accounts::delete_group),
        )
        .route(
            "/api/plugins/provider-accounts/:id",
            get(api::admin::plugin_catalog::provider_accounts::get)
                .patch(api::admin::plugin_catalog::provider_accounts::update)
                .delete(api::admin::plugin_catalog::provider_accounts::remove),
        )
        .route(
            "/api/plugins/provider-accounts/:id/refresh",
            post(api::admin::plugin_catalog::provider_accounts::refresh),
        )
        .route(
            "/api/plugins/provider-accounts/:id/reveal-credentials",
            post(api::admin::plugin_catalog::provider_accounts::reveal_credentials),
        )
        .route(
            "/api/plugins/provider-accounts/reorder",
            post(api::admin::plugin_catalog::provider_accounts::reorder),
        )
        .route(
            "/api/plugins/provider-accounts/sorting",
            get(api::admin::plugin_catalog::provider_accounts::sorting_handlers::get_sorting)
                .put(api::admin::plugin_catalog::provider_accounts::sorting_handlers::save_sorting),
        )
        .route(
            "/api/plugins/provider-accounts/sorting/apply",
            post(api::admin::plugin_catalog::provider_accounts::sorting_handlers::apply_sorting),
        )
        .route(
            "/api/plugins/provider-accounts/sorting/apply-provider",
            post(api::admin::plugin_catalog::provider_accounts::sorting_handlers::apply_provider_sorting),
        )
        .route(
            "/api/plugins/provider-accounts/provider-groups",
            get(api::admin::plugin_catalog::provider_accounts::provider_groups::get)
                .put(api::admin::plugin_catalog::provider_accounts::provider_groups::put),
        )
        .route(
            "/api/plugins/provider-accounts/:id/move",
            post(api::admin::plugin_catalog::provider_accounts::sorting_handlers::move_account),
        )
        .route(
            "/api/plugins/provider-accounts/batch",
            post(api::admin::plugin_catalog::provider_accounts::batch),
        )
        .route(
            "/api/plugins/provider-accounts/batch-import",
            post(api::admin::plugin_catalog::provider_accounts::batch_import),
        )
        .route(
            "/api/plugins/provider-accounts/login-methods",
            get(api::admin::plugin_catalog::provider_accounts::login_methods_by_provider),
        )
        .route(
            "/api/plugins/provider-accounts/login-prompts",
            post(api::admin::plugin_catalog::provider_accounts::login_prompts),
        )
        .route(
            "/api/import/zcode-switch",
            get(api::admin::import_sources::scan_zcode_switch)
                .post(api::admin::import_sources::import_zcode_switch),
        )
        .route(
            "/api/import/cc-switch",
            get(api::admin::import_sources::scan_cc_switch),
        )
        .route(
            "/api/plugins/provider-accounts/:id/catalog/link",
            post(api::admin::plugin_catalog::provider_accounts::link_private_catalog),
        )
        .route(
            "/api/plugins/provider-accounts/:id/login",
            post(api::admin::plugin_catalog::provider_accounts::login),
        )
        .route(
            "/api/plugins/provider-accounts/:id/login-methods",
            get(api::admin::plugin_catalog::provider_accounts::login_methods),
        )
        .route(
            "/api/plugins/provider-accounts/:id/import",
            post(api::admin::plugin_catalog::provider_accounts::import_credential),
        )
        .route(
            "/api/plugins/provider-accounts/:id/shared-connection",
            get(api::admin::plugin_catalog::provider_accounts::shared_connection::read),
        )
        .route(
            "/api/plugins/provider-accounts/:id/usage/history",
            get(api::admin::plugin_catalog::provider_accounts::account_usage_history),
        )
        .route(
            "/api/plugins/provider-accounts/:id/usage",
            get(api::admin::plugin_catalog::provider_accounts::account_usage),
        )
        .route(
            "/api/plugins/provider-accounts/:id/rpm-policy",
            get(api::admin::plugin_catalog::provider_accounts::rpm_policy)
                .put(api::admin::plugin_catalog::provider_accounts::rpm_policy),
        )
        .route(
            "/api/plugins/provider-accounts/:id/renew",
            post(api::admin::plugin_catalog::provider_accounts::renew),
        )
        .route(
            "/api/plugins/provider-accounts/:id/revoke",
            post(api::admin::plugin_catalog::provider_accounts::revoke),
        )
        .route(
            "/api/plugins/provider-accounts/:id/disable",
            post(api::admin::plugin_catalog::provider_accounts::disable),
        )
        .route(
            "/api/plugins/provider-accounts/:id/enable",
            post(api::admin::plugin_catalog::provider_accounts::enable),
        )
        .route(
            "/api/plugins/provider-accounts/:id/sessions/:session_id/cancel",
            post(api::admin::plugin_catalog::provider_accounts::cancel_session),
        )
        .route(
            "/api/plugins/provider-accounts/:id/sessions/:session_id/step",
            post(api::admin::plugin_catalog::provider_accounts::step),
        )
        .route(
            "/api/plugins/checkins",
            get(api::admin::plugin_catalog::checkin::list),
        )
        .route(
            "/api/plugins/checkins/schedules",
            get(api::admin::plugin_catalog::checkin::platform_schedules)
                .post(api::admin::plugin_catalog::checkin::platform_schedule_create),
        )
        .route(
            "/api/plugins/checkins/schedules/:id",
            put(api::admin::plugin_catalog::checkin::platform_schedule_update)
                .delete(api::admin::plugin_catalog::checkin::platform_schedule_delete),
        )
        .route(
            "/api/plugins/checkins/schedules/:id/results",
            get(api::admin::plugin_catalog::checkin::platform_schedule_results),
        )
        .route(
            "/api/plugins/checkins/schedule-plan-overview",
            get(api::admin::plugin_catalog::checkin::schedule_plan_overview),
        )
        .route(
            "/api/plugins/checkins/settings",
            get(api::admin::plugin_catalog::checkin::settings)
                .put(api::admin::plugin_catalog::checkin::settings_update),
        )
        .route(
            "/api/plugins/checkins/records/clear",
            post(api::admin::plugin_catalog::checkin::records_clear),
        )
        .route(
            "/api/plugins/checkins/batch/preview",
            post(api::admin::plugin_catalog::checkin::batch_preview),
        )
        .route(
            "/api/plugins/checkins/batch/run",
            post(api::admin::plugin_catalog::checkin::batch_run),
        )
        .route(
            "/api/plugins/checkins/batch/start",
            post(api::admin::plugin_catalog::checkin::batch_start),
        )
        .route(
            "/api/plugins/checkins/batch/status",
            get(api::admin::plugin_catalog::checkin::batch_status),
        )
        .route(
            "/api/plugins/checkins/batch/status/:id",
            get(api::admin::plugin_catalog::checkin::batch_status_by_id),
        )
        .route(
            "/api/plugins/checkins/batch/stop",
            post(api::admin::plugin_catalog::checkin::batch_stop),
        )
        .route(
            "/api/plugins/checkins/vouchers/active",
            get(api::admin::checkin_vouchers::handle_active_checkin_voucher),
        )
        .route(
            "/api/plugins/checkins/vouchers/claim",
            post(api::admin::checkin_vouchers::handle_claim_checkin_voucher),
        )
        .route(
            "/api/plugins/checkins/accounts/:id",
            get(api::admin::plugin_catalog::checkin::detail),
        )
        .route(
            "/api/plugins/checkins/accounts/:id/run",
            post(api::admin::plugin_catalog::checkin::run),
        )
        .route(
            "/api/plugins/checkins/accounts/:id/schedule",
            put(api::admin::plugin_catalog::checkin::schedule),
        )
        .route(
            "/api/plugins/checkins/accounts/:id/calendar-window",
            get(api::admin::plugin_catalog::checkin::calendar)
                .put(api::admin::plugin_catalog::checkin::calendar),
        )
        .route(
            "/api/plugins/checkins/accounts/:id/activity-capability",
            get(api::admin::plugin_catalog::checkin::activity_capability),
        )
        .route(
            "/api/plugins/checkins/accounts/:id/capability",
            put(api::admin::plugin_catalog::checkin::capability),
        )
        .route(
            "/api/plugins/checkins/accounts/:id/participation",
            put(api::admin::plugin_catalog::checkin::participation),
        )
        .route(
            "/api/plugins/checkins/accounts/:id/verify",
            post(api::admin::plugin_catalog::checkin::verify),
        )
        .route(
            "/api/plugins/checkins/history",
            get(api::admin::plugin_catalog::checkin::history_index),
        )
        .route(
            "/api/plugins/checkins/accounts/:id/history",
            get(api::admin::plugin_catalog::checkin::history),
        )
        .route(
            "/api/task-plugins",
            get(api::admin::plugin_catalog::task_jobs::list_plugins)
                .post(api::admin::plugin_catalog::task_jobs::import_task_plugin),
        )
        .route(
            "/api/task-plugins/parse",
            post(api::admin::plugin_catalog::task_jobs::parse_script),
        )
        .route(
            "/api/task-plugins/import",
            post(api::admin::plugin_catalog::task_jobs::import_task_plugin),
        )
        .route(
            "/api/task-plugins/preview",
            post(api::admin::plugin_catalog::task_jobs::preview_script),
        )
        .route(
            "/api/plugin-captcha/pending",
            get(api::admin::plugin_catalog::task_jobs::pending_captchas),
        )
        .route(
            "/api/plugin-captcha/complete",
            post(api::admin::plugin_catalog::task_jobs::complete_captcha),
        )
        .route(
            "/api/task-plugins/:id",
            put(api::admin::plugin_catalog::task_jobs::update_task_plugin)
                .patch(api::admin::plugin_catalog::task_jobs::patch_task_plugin)
                .post(api::admin::plugin_catalog::task_jobs::patch_task_plugin)
                .delete(api::admin::plugin_catalog::task_jobs::delete_task_plugin),
        )
        .route(
            "/api/task-plugins/:id/permissions",
            post(api::admin::plugin_catalog::task_jobs::patch_task_plugin),
        )
        .route(
            "/api/task-plugins/:id/draft",
            get(api::admin::plugin_catalog::task_jobs::get_task_plugin_draft),
        )
        .route(
            "/api/task-plugins/:id/export",
            get(api::admin::plugin_catalog::task_jobs::export_task_plugin),
        )
        .route(
            "/api/task-plugins/:id/export-zip",
            get(api::admin::plugin_catalog::task_jobs::export_task_plugin_zip),
        )
        .route(
            "/api/task-plugins/:id/versions/:version/activate",
            post(api::admin::plugin_catalog::task_jobs::activate_task_plugin_version),
        )
        .route(
            "/api/task-plugins/:id/versions/:version",
            delete(api::admin::plugin_catalog::task_jobs::delete_task_plugin_version),
        )
        .route(
            "/api/task-jobs",
            get(api::admin::plugin_catalog::task_jobs::list_jobs)
                .post(api::admin::plugin_catalog::task_jobs::create_job),
        )
        .route(
            "/api/task-jobs/validate-cron",
            post(api::admin::plugin_catalog::task_jobs::validate_cron),
        )
        .route(
            "/api/task-jobs/cron-preview",
            post(api::admin::plugin_catalog::task_jobs::cron_preview),
        )
        .route(
            "/api/task-jobs/template/validate",
            post(api::admin::plugin_catalog::task_jobs::validate_job_template),
        )
        .route(
            "/api/task-jobs/:id",
            put(api::admin::plugin_catalog::task_jobs::update_job)
                .patch(api::admin::plugin_catalog::task_jobs::patch_job)
                .post(api::admin::plugin_catalog::task_jobs::patch_job)
                .delete(api::admin::plugin_catalog::task_jobs::delete_job),
        )
        .route(
            "/api/task-jobs/:id/run",
            post(api::admin::plugin_catalog::task_jobs::run_job),
        )
        .route(
            "/api/task-jobs/:id/stop",
            post(api::admin::plugin_catalog::task_jobs::stop_job),
        )
        .route(
            "/api/task-jobs/:id/action",
            post(api::admin::plugin_catalog::task_jobs::trigger_action),
        )
        .route(
            "/api/task-jobs/:id/duplicate",
            post(api::admin::plugin_catalog::task_jobs::duplicate_job),
        )
        .route(
            "/api/task-jobs/:id/runs",
            get(api::admin::plugin_catalog::task_jobs::list_runs)
                .delete(api::admin::plugin_catalog::task_jobs::clear_runs),
        )
        .route(
            "/api/plugins/account-catalog",
            get(api::admin::plugin_catalog::account_registry::unified_catalog),
        )
        .route(
            "/api/task-jobs/:id/template",
            get(api::admin::plugin_catalog::task_jobs::export_job_template),
        )
        .route(
            "/api/plugins/route-network",
            get(api::admin::plugin_catalog::account_registry::route_network),
        )
        .route(
            "/api/plugins/route-preview",
            get(api::admin::plugin_catalog::account_registry::route_preview),
        )
        .route(
            "/api/plugins/route-channels/:id/history",
            get(api::admin::plugin_catalog::account_registry::route_channel_history),
        )
        .route(
            "/api/plugins/route-channels/:id/rollback/preview",
            post(api::admin::plugin_catalog::account_registry::preview_rollback_channel),
        )
        .route(
            "/api/plugins/route-channels/:id/rollback",
            post(api::admin::plugin_catalog::account_registry::rollback_channel),
        )
        .route(
            "/api/plugins/route-channels/:id/preview",
            post(api::admin::plugin_catalog::account_registry::preview_route_channel),
        )
        .route(
            "/api/plugins/route-channels/:id",
            put(api::admin::plugin_catalog::account_registry::configure_route_channel),
        )
        .route(
            "/api/plugins/script/manifest/preview",
            post(api::admin::plugin_catalog::handle_preview_script_manifest),
        )
        .route(
            "/api/plugins/magpie/catalog",
            get(api::admin::plugin_catalog::magpie_catalog::catalog),
        )
        .route(
            "/api/plugins/magpie/catalog/refresh",
            post(api::admin::plugin_catalog::magpie_catalog::refresh),
        )
        .route(
            "/api/plugins/collectors",
            get(api::admin::plugin_catalog::local_collectors::list),
        )
        .route(
            "/api/plugins/collectors/:plugin_id/info",
            post(api::admin::plugin_catalog::local_collectors::info),
        )
        .route(
            "/api/plugins/collectors/:plugin_id/preview",
            post(api::admin::plugin_catalog::local_collectors::preview),
        )
        .route(
            "/api/plugins/collectors/:plugin_id/scan",
            post(api::admin::plugin_catalog::local_collectors::scan),
        )
        .route(
            "/api/plugins/package/inspect",
            post(api::admin::plugin_catalog::handle_inspect_package),
        )
        .route(
            "/api/plugins/package/receipts",
            get(api::admin::plugin_catalog::handle_list_package_receipts)
                .post(api::admin::plugin_catalog::handle_save_package_receipt),
        )
        .route(
            "/api/plugins/package/source-match",
            post(api::admin::plugin_catalog::handle_match_package_source),
        )
        .route(
            "/api/plugins/local-packages/preview",
            post(api::admin::plugin_catalog::local_install::preview_local_package),
        )
        .route(
            "/api/plugins/local-packages/preview-url",
            post(api::admin::plugin_catalog::local_install::preview_remote_package),
        )
        .route(
            "/api/plugins/local-packages/approve",
            post(api::admin::plugin_catalog::local_install::approve_local_package),
        )
        .route(
            "/api/plugins/compatibility",
            get(api::admin::plugin_catalog::local_install::compatibility_status),
        )
        .route(
            "/api/plugins/package/source-locks",
            get(api::admin::plugin_catalog::handle_list_source_locks)
                .post(api::admin::plugin_catalog::handle_record_source_lock),
        )
        .route(
            "/api/plugins/previews/codearts/evidence",
            get(api::admin::plugin_catalog::handle_codearts_preview_evidence),
        )
        .route(
            "/api/plugins/trials/builtin",
            post(api::admin::plugin_catalog::handle_builtin_plugin_trial),
        )
        .route(
            "/api/plugins/trials/builtin/grant",
            post(api::admin::plugin_catalog::handle_issue_builtin_trial_grant)
                .delete(api::admin::plugin_catalog::handle_revoke_builtin_trial_grant),
        )
        // 插件中心：管理员配置的 HTTPS 源、目录快照、包校验预览与安装生命周期
        .route(
            "/api/plugins/sources",
            get(api::admin::plugin_catalog::center::list_sources),
        )
        .route(
            "/api/plugins/sources/:id",
            put(api::admin::plugin_catalog::center::save_source)
                .patch(api::admin::plugin_catalog::a2a_extras::patch_source_meta)
                .delete(api::admin::plugin_catalog::center::remove_source),
        )
        .route(
            "/api/plugins/sources/:id/refresh",
            post(api::admin::plugin_catalog::center::refresh_source),
        )
        .route(
            "/api/plugins/sources/refresh",
            post(api::admin::plugin_catalog::center::refresh_all_sources),
        )
        .route(
            "/api/plugins/sources/:id/verify",
            post(api::admin::plugin_catalog::center::verify_release),
        )
        .route(
            "/api/plugins/sources/:id/upstream-task/verify",
            post(api::admin::plugin_catalog::center::verify_official_task_read_only),
        )
        .route(
            "/api/plugins/sources/:id/upstream-task/stage",
            post(api::admin::plugin_catalog::center::stage_official_task),
        )
        .route(
            "/api/plugins/sources/:id/upstream-task/approval-review",
            post(api::admin::plugin_catalog::center::review_official_task_custody),
        )
        .route(
            "/api/plugins/sources/:id/upstream-task/approve",
            post(api::admin::plugin_catalog::center::approve_official_task_custody),
        )
        .route(
            "/api/plugins/sources/:id/upstream-task/revocation-review",
            post(api::admin::plugin_catalog::center::review_official_task_revocation),
        )
        .route(
            "/api/plugins/sources/:id/upstream-task/revoke",
            post(api::admin::plugin_catalog::center::revoke_official_task_custody),
        )
        .route(
            "/api/plugins/sources/:id/upstream-task/install-review",
            post(api::admin::plugin_catalog::center::review_private_official_task_install),
        )
        .route(
            "/api/plugins/sources/:id/upstream-task/install",
            post(api::admin::plugin_catalog::center::install_official_task_privately),
        )
        .route(
            "/api/plugins/installs",
            get(api::admin::plugin_catalog::center::list_installs),
        )
        .route(
            "/api/plugins/installs/audit",
            get(api::admin::plugin_catalog::center::list_audit),
        )
        .route(
            "/api/plugins/update",
            get(api::admin::plugin_catalog::center::check_update),
        )
        .route(
            "/api/plugins/installs/:plugin_id/approve",
            post(api::admin::plugin_catalog::center::approve_install),
        )
        .route(
            "/api/plugins/installs/:plugin_id/enable",
            post(api::admin::plugin_catalog::center::enable_install),
        )
        .route(
            "/api/plugins/installs/:plugin_id/disable",
            post(api::admin::plugin_catalog::center::disable_install),
        )
        .route(
            "/api/plugins/installs/:plugin_id/upgrade",
            post(api::admin::plugin_catalog::center::upgrade_install),
        )
        .route(
            "/api/plugins/installs/:plugin_id/rollback",
            post(api::admin::plugin_catalog::center::rollback_install),
        )
        .route(
            "/api/plugins/installs/:plugin_id/uninstall",
            post(api::admin::plugin_catalog::center::uninstall_plugin),
        )
        .route(
            "/api/plugins/installs/:plugin_id/impact",
            get(api::admin::plugin_catalog::account_registry::install_impact),
        )
        .route(
            "/api/plugins/scripts/installed",
            get(api::admin::plugin_catalog::scripts::installed),
        )
        .route(
            "/api/plugins/scripts/update-check",
            post(api::admin::plugin_catalog::scripts::update_check),
        )
        .route(
            "/api/plugins/scripts/runtime",
            get(api::admin::plugin_catalog::scripts::runtime)
                .post(api::admin::plugin_catalog::scripts::runtime_save),
        )
        .route(
            "/api/plugins/scripts/runtime/test",
            post(api::admin::plugin_catalog::scripts::runtime_test),
        )
        .route(
            "/api/plugins/tasks",
            get(api::admin::plugin_catalog::plugin_tasks::list)
                .patch(api::admin::plugin_catalog::plugin_tasks::configure),
        )
        .route(
            "/api/plugins/tasks/run",
            post(api::admin::plugin_catalog::plugin_tasks::run),
        )
        // A2A 插件页完整对齐扩展接口
        .route(
            "/api/plugins/settings",
            get(api::admin::plugin_catalog::a2a_extras::get_settings)
                .patch(api::admin::plugin_catalog::a2a_extras::patch_settings),
        )
        .route(
            "/api/plugins/diagnostics",
            get(api::admin::plugin_catalog::a2a_extras::get_diagnostics),
        )
        .route(
            "/api/plugins/startup",
            get(api::admin::plugin_catalog::a2a_extras::get_startup),
        )
        .route(
            "/api/plugins/reload",
            post(api::admin::plugin_catalog::a2a_extras::reload_plugin),
        )
        .route(
            "/api/plugins/providers-state",
            get(api::admin::plugin_catalog::a2a_extras::get_providers_state),
        )
        .route(
            "/api/plugins/provider",
            post(api::admin::plugin_catalog::a2a_extras::set_provider_toggle),
        )
        .route(
            "/api/plugins/sources/meta",
            get(api::admin::plugin_catalog::a2a_extras::get_sources_meta),
        )
        .route(
            "/api/plugins/missing",
            get(api::admin::plugin_catalog::a2a_extras::get_missing_plugins),
        )
        .route(
            "/api/plugins/missing/remove-accounts",
            post(api::admin::plugin_catalog::a2a_extras::remove_missing_plugin_accounts),
        )
        .route(
            "/api/plugins/:id/export",
            get(api::admin::plugin_catalog::a2a_extras::export_plugin),
        )
        .route(
            "/api/cline/headers",
            get(api::admin::plugin_catalog::a2a_extras::get_cline_headers)
                .put(api::admin::plugin_catalog::a2a_extras::put_cline_headers),
        )
        .route(
            "/api/zcode/captcha-pool",
            get(api::admin::plugin_catalog::a2a_extras::get_captcha_pool)
                .put(api::admin::plugin_catalog::a2a_extras::put_captcha_pool),
        )
        // 网页工具调用模拟开关（webToolEmulation，对照 beta.2 /api/web-tool-emulation）
        .route(
            "/api/web-tool-emulation",
            get(api::admin::handle_get_web_tools).put(api::admin::handle_update_web_tools),
        )
        // 系统提示词规则引擎（promptRules，对照 beta.2 /api/prompt/rules + preview）
        .route(
            "/api/prompt/rules",
            get(api::admin::handle_get_prompt_rules).put(api::admin::handle_update_prompt_rules),
        )
        .route(
            "/api/prompt/rules/preview",
            post(api::admin::handle_preview_prompt_rules),
        )
        // 插件受控任务授权（pluginManagedTaskGrants，对照 beta.2）
        .route(
            "/api/plugin-task-grants",
            get(api::admin::handle_get_plugin_task_grants)
                .put(api::admin::handle_update_plugin_task_grants),
        )
        // 模型 Key 进程内权威（撤销闸状态 + 重建代）
        .route(
            "/api/model-key-source",
            get(api::admin::handle_get_model_key_source),
        )
        .route(
            "/api/model-key-source/refresh",
            post(api::admin::handle_refresh_model_key_source),
        )
        // IP 黑名单与防爆破（对照 A2A v3.7.5 /api/panel/ip-blacklist*）
        .route(
            "/api/panel/ip-blacklist",
            get(api::admin::handle_get_ip_blacklist),
        )
        .route(
            "/api/panel/ip-blacklist/settings",
            axum::routing::put(api::admin::handle_update_ip_blacklist_settings),
        )
        .route(
            "/api/panel/ip-blacklist/ban",
            post(api::admin::handle_ban_ip),
        )
        .route(
            "/api/panel/ip-blacklist/unban",
            post(api::admin::handle_unban_ip),
        )
        .route(
            "/api/panel/ip-blacklist/clear",
            post(api::admin::handle_clear_ip_blacklist),
        )
        // 额度快照只读接口开关（对照 A2A v3.7.5 /api/quota）
        .route(
            "/api/quota",
            get(api::admin::handle_get_quota_api).put(api::admin::handle_update_quota_api),
        )
        // Claude Code Auto mode 安全检查（对照 A2A GET/PUT /api/safeguards）
        .route(
            "/api/safeguards",
            get(api::admin::handle_get_safeguards).put(api::admin::handle_update_safeguards),
        )
        // 安全策略（登录失败锁定 / 登录限流阈值，对照 Agent2API「设置 → 安全」）
        .route(
            "/api/security/policy",
            get(api::admin::handle_get_security_policy)
                .put(api::admin::handle_update_security_policy),
        )
        // 余额自动查询调度策略（usageQuerySchedule，对照 beta /api/usage-schedule）
        .route(
            "/api/usage-schedule",
            get(api::admin::handle_get_usage_schedule)
                .put(api::admin::handle_update_usage_schedule),
        )
        // 定时任务（对照 Agent2API「定时任务」页：间隔型任务的开关/间隔/立即执行）
        .route(
            "/api/scheduled-tasks",
            get(api::admin::scheduled_tasks::list_handler),
        )
        .route(
            "/api/scheduled-tasks/:id",
            patch(api::admin::scheduled_tasks::configure_handler)
                .post(api::admin::scheduled_tasks::configure_handler),
        )
        .route(
            "/api/scheduled-tasks/:id/run",
            post(api::admin::scheduled_tasks::run_handler),
        )
        // 调试模式：上游原始报文（对照 Agent2API「设置 → 网关 → 调试模式」）
        .route(
            "/api/debug",
            get(api::admin::handle_get_debug).put(api::admin::handle_update_debug),
        )
        .route(
            "/api/debug/traffic",
            get(api::admin::handle_get_debug_traffic)
                .delete(api::admin::handle_clear_debug_traffic),
        )
        // models.dev 模型元数据（对照 Agent2API /api/models/metadata：开关 + 手动刷新）
        .route(
            "/api/models/metadata",
            get(api::admin::handle_get_model_metadata).put(api::admin::handle_put_model_metadata),
        )
        .route(
            "/api/models/metadata/refresh",
            post(api::admin::handle_refresh_model_metadata),
        )
        .route(
            "/api/models/refresh",
            post(api::admin::handle_refresh_models),
        )
        // 路由策略（对照 Agent2API「设置 → 路由」：策略/粘性/断路器/调度权重）
        .route(
            "/api/routing",
            get(api::admin::handle_get_routing).put(api::admin::handle_update_routing),
        )
        .route(
            "/api/routing/defaults",
            get(api::admin::handle_routing_defaults),
        )
        // 粘滞会话管理面（#38：管理员查看/解除粘滞，替代「只能等 TTL」）
        .route(
            "/api/routing/sticky",
            get(api::admin::handle_get_route_sticky),
        )
        .route(
            "/api/routing/sticky/clear",
            post(api::admin::handle_clear_route_sticky),
        )
        // 会话粘滞改绑管理面（对照 Agent2API v3.7.4 sticky/candidates + sticky/rebind）
        .route(
            "/api/routing/sticky/candidates",
            get(api::admin::handle_get_route_sticky_candidates),
        )
        .route(
            "/api/routing/sticky/rebind",
            post(api::admin::handle_rebind_route_sticky),
        )
        // 排队设置（对照 Agent2API「设置 → 排队」：queueMaxWaits / queueWaitSeconds）
        .route(
            "/api/queue",
            get(api::admin::handle_get_queue).put(api::admin::handle_update_queue),
        )
        // 路由队列预演（对照 Agent2API「设置 → 路由 → 候选队列」：只读，
        // 不推进 round_robin 游标；round_robin 下实际首挑由游标决定）
        .route("/api/routing/queue", get(api::admin::handle_routing_queue))
        // 多规则档案管理面（#40 第 2 步，契约 §5）：整份档案读写 + 单组 CRUD
        // + 判定预演（与 queue 共用同一判定序列，可指定 group_id 预演）
        // 路由组全量列表（对照 Agent2API 3.6.1 GET /api/routing/groups）
        .route(
            "/api/routing/groups",
            get(api::admin::handle_get_routing_groups),
        )
        .route(
            "/api/routing/profiles",
            get(api::admin::handle_get_routing_profiles)
                .put(api::admin::handle_put_routing_profiles),
        )
        .route(
            "/api/routing/profiles/history",
            get(api::admin::handle_get_routing_profiles_history),
        )
        .route(
            "/api/routing/profiles/restore",
            post(api::admin::handle_restore_routing_profiles),
        )
        .route(
            "/api/routing/profiles/group/:id",
            get(api::admin::handle_get_routing_group)
                .put(api::admin::handle_put_routing_group)
                .delete(api::admin::handle_delete_routing_group),
        )
        .route(
            "/api/routing/preview",
            post(api::admin::handle_routing_preview),
        )
        // 路由工作台（对照 Agent2API v3.5.0-beta.1 workspace/flow/trace/replays）
        .route(
            "/api/routing/workspace",
            get(api::admin::handle_get_routing_workspace),
        )
        .route(
            "/api/routing/flow",
            get(api::admin::handle_get_routing_flow),
        )
        .route(
            "/api/routing/trace",
            get(api::admin::handle_get_routing_trace),
        )
        .route(
            "/api/routing/trace/request",
            get(api::admin::handle_get_routing_trace_request),
        )
        // 回放列表（单条详情仍是既有 /api/routing/replay/:request_id）
        .route(
            "/api/routing/replays",
            get(api::admin::handle_get_routing_replays),
        )
        // 路由回放快照（Phase1-B：只读投影，route_replay 开关开启的请求
        // 才有完整数据；管理员鉴权，冷路径）
        .route(
            "/api/routing/replay/:request_id",
            get(api::admin::logs::handle_get_route_replay),
        )
        // 系统提示词注入（对照 Agent2API「设置 → 网关 → 系统提示词」）
        .route(
            "/api/gateway/prompt",
            get(api::admin::handle_get_gateway_prompt)
                .put(api::admin::handle_update_gateway_prompt),
        )
        // 额外脱敏请求头名单（对照 Agent2API「设置 → 网关 → 指纹脱敏」）
        .route(
            "/api/sanitize",
            get(api::admin::handle_get_sanitize).put(api::admin::handle_update_sanitize),
        )
        // 破甲控制台（请求治理总控：归一化/改写/降档/异源/技能注入）
        .route(
            "/api/purge",
            get(api::admin::handle_get_purge).put(api::admin::handle_update_purge),
        )
        // 破甲改写试跑（dry-run：不写统计、不落库）
        .route("/api/purge/preview", post(api::admin::handle_preview_purge))
        // 模型套甲总览：哪些模型套了甲、怎么套上的（破甲控制台顶部面板 + AI 运维共用）
        .route(
            "/api/purge/models/coverage",
            get(api::admin::handle_purge_coverage),
        )
        // 破甲统计导出（四档宽表 CSV：全程 / 近1h / 近24h / 上次运行）
        .route(
            "/api/purge/stats.csv",
            get(api::admin::handle_export_purge_stats),
        )
        .route(
            "/api/purge/defaults",
            get(api::admin::handle_get_purge_defaults),
        )
        .route(
            "/api/purge/stats/reset",
            post(api::admin::handle_reset_purge_stats),
        )
        // 破甲预设库：检索 / 详情 / 应用到结构化模板或技能目录
        .route(
            "/api/purge/presets",
            get(api::admin::handle_list_purge_presets),
        )
        .route(
            "/api/purge/presets/:id",
            get(api::admin::handle_get_purge_preset),
        )
        .route(
            "/api/purge/presets/:id/apply",
            post(api::admin::handle_apply_purge_preset),
        )
        // 破甲技能包导入（ZIP/TAR/TGZ 安全解压到技能目录）
        .route(
            "/api/purge/skills/import",
            post(api::admin::handle_import_purge_skills),
        )
        // 破甲技能：骨架生成（GET）与单文件写入（POST，先校验后落盘）
        .route(
            "/api/purge/skills/skeleton",
            get(api::admin::handle_get_skill_skeleton),
        )
        .route("/api/purge/skills", post(api::admin::handle_write_skill))
        // 破甲异源递进：按主模型推荐「真异源」候选（按 owned_by 判厂商，
        // 不是 provider —— 同 provider 下可能挂多家上游）
        .route(
            "/api/purge/fallback/suggest",
            get(api::admin::handle_suggest_fallback),
        )
        // 护栏（输入/输出黑名单 + 200 假答复门控；默认全关）
        .route(
            "/api/guardrail",
            get(api::admin::handle_get_guardrail).put(api::admin::handle_update_guardrail),
        )
        .route(
            "/api/guardrail/degrade/clear",
            post(api::admin::handle_clear_guardrail_degrade),
        )
        // 图片压缩与视觉兼容（对照 Agent2API /api/image-compat/settings；
        // 压缩默认开、视觉兼容默认关，保存即热生效）
        .route(
            "/api/image-compat/settings",
            get(api::admin::handle_get_image_compat_settings)
                .put(api::admin::handle_update_image_compat_settings),
        )
        // 视觉兼容规则集（对照 Agent2API /api/vision-compatibility；规则集权威 + revision CAS）
        .route(
            "/api/vision-compatibility",
            get(api::admin::handle_get_vision_compatibility)
                .put(api::admin::handle_update_vision_compatibility),
        )
        // 特殊路由（对照 Agent2API /api/models/compact-routes 与 /title-routes：
        // 压缩/标题改写配置；revision CAS，保存即热生效）
        .route(
            "/api/models/compact-routes",
            get(api::admin::handle_get_compact_routes).put(api::admin::handle_put_compact_routes),
        )
        .route(
            "/api/models/title-routes",
            get(api::admin::handle_get_title_routes).put(api::admin::handle_put_title_routes),
        )
        // 数据管理（存储概览 + 全量备份/恢复；对照 Agent2API「设置 → 数据」）
        .route("/api/storage", get(api::admin::handle_storage_overview))
        // 明文导出端点已移除（#33 安全缺口本体：全量 KV 含凭证/密钥落浏览器
        // 磁盘）；改用加密导出三件套。明文导入保留（存量旧包迁移）。
        .route("/api/backup/import", post(api::admin::handle_backup_import))
        // 加密整库备份（#33）：口令 AEAD 流式包（AIGXBAK1，Argon2id + AES-256-GCM），
        // 口令只经请求体（不落盘不进日志不进审计载荷）
        .route(
            "/api/backup/export-encrypted",
            post(api::admin::backup_crypto::handle_backup_export_encrypted),
        )
        .route(
            "/api/backup/download",
            get(api::admin::backup_crypto::handle_backup_download),
        )
        .route(
            "/api/backup/import-encrypted",
            post(api::admin::backup_crypto::handle_backup_import_encrypted),
        )
        // 云同步（WebDAV / S3 兼容；对照 Agent2API「数据 → 云同步」）：
        // 设置 / 状态 / 连通性测试 / 立即同步 / 拉取恢复。
        .route(
            "/api/admin/sync/config",
            get(api::admin::sync::handle_get_sync_config)
                .put(api::admin::sync::handle_put_sync_config),
        )
        .route(
            "/api/admin/sync/status",
            get(api::admin::sync::handle_get_sync_status),
        )
        .route(
            "/api/admin/sync/test",
            post(api::admin::sync::handle_sync_test),
        )
        .route(
            "/api/admin/sync/now",
            post(api::admin::sync::handle_sync_now),
        )
        .route(
            "/api/admin/sync/pull",
            post(api::admin::sync::handle_sync_pull),
        )
        // 数据升级（对照 Agent2API /api/upgrade + /api/upgrade/run；AIGX 原生 SQLite 无旧数据，端点保留对齐 API 面）
        .route("/api/upgrade", get(api::admin::handle_get_upgrade))
        .route("/api/upgrade/run", post(api::admin::handle_run_upgrade))
        // 通知配置
        .route(
            "/api/notify/config",
            get(api::admin::handle_get_notify_config),
        )
        .route(
            "/api/notify/config",
            put(api::admin::handle_update_notify_config),
        )
        .route(
            "/api/notify/test-telegram",
            post(api::admin::handle_test_telegram),
        )
        .route(
            "/api/notify/test-email",
            post(api::admin::handle_test_email),
        )
        .route(
            "/api/notify/test-slack",
            post(api::admin::handle_test_slack),
        )
        .route(
            "/api/notify/test-webhook",
            post(api::admin::handle_test_webhook),
        )
        .route("/api/notify/test-bark", post(api::admin::handle_test_bark))
        // 告警规则
        .route(
            "/api/alerts/rules",
            get(api::admin::handle_alert_rules_list),
        )
        .route(
            "/api/alerts/rules",
            put(api::admin::handle_alert_rules_update),
        )
        .route("/api/alerts/active", get(api::admin::handle_alerts_active))
        .route(
            "/api/alerts/resolve",
            post(api::admin::handle_alert_resolve),
        )
        .route(
            "/api/alerts/history",
            get(api::admin::handle_alerts_history),
        )
        .route("/api/alerts/test", post(api::admin::handle_alert_test))
        // 缓存管理
        .route("/api/cache/stats", get(api::admin::handle_cache_stats))
        .route("/api/cache/clear", post(api::admin::handle_cache_clear))
        // 安全监控
        .route(
            "/api/monitor/security",
            get(api::admin::handle_security_summary),
        )
        .route(
            "/api/monitor/security/events",
            get(api::admin::handle_security_events),
        )
        // 游乐场
        .route(
            "/api/playground/tts",
            post(api::admin::handle_playground_tts),
        )
        .route(
            "/api/playground/transcriptions",
            post(api::admin::handle_playground_transcriptions),
        )
        // 系统监控
        .route(
            "/api/monitor/system",
            get(api::admin::handle_monitor_system),
        )
        .route("/api/monitor/health", get(api::admin::handle_health))
        .route("/api/monitor/healthz", get(api::admin::handle_healthz))
        // 只读诊断端点套件（AI 可运维第①步：全部只读，管理面鉴权）
        .route(
            "/api/diagnostics/summary",
            get(api::admin::handle_diagnostics_summary),
        )
        .route(
            "/api/diagnostics/channels",
            get(api::admin::handle_diagnostics_channels),
        )
        .route(
            "/api/diagnostics/breakers",
            get(api::admin::handle_diagnostics_breakers),
        )
        .route(
            "/api/diagnostics/subscription-hold-evidence/:request_id",
            get(api::admin::handle_subscription_hold_evidence),
        )
        // 内嵌 MCP server（AI 可运维第②步：Streamable HTTP，JSON-RPC 2.0 单响应；
        // initialize/tools/list/tools/call 三方法 + 非高危工具白名单（名单与
        // registry::mcp_tools 同源，条数随注册表变化），管理面鉴权）
        .route("/api/mcp", post(api::admin::handle_mcp))
        // 管理面 API 自描述（OpenAPI 3.1，零依赖静态构造；管理面鉴权）
        .route("/api/openapi.json", get(api::admin::handle_openapi_v31))
        // 渠道探活
        .route(
            "/api/channels/fetch_models",
            post(api::admin::handle_fetch_channel_models),
        )
        .route(
            "/api/custom-providers/fetch-models",
            post(api::admin::handle_fetch_custom_models),
        )
        .route(
            "/api/channels/chat_test",
            post(api::admin::handle_channel_chat_test),
        )
        .route(
            "/api/channels/:id/reset-circuit",
            post(api::admin::handle_reset_channel_circuit),
        )
        .route(
            "/api/channels/:id/health-archive",
            get(api::admin::handle_channel_health_archive),
        )
        .route(
            "/api/channels/:id/test",
            post(api::admin::handle_test_channel),
        )
        .route(
            "/api/channels/:id/balance",
            get(api::admin::handle_get_channel_balance),
        )
        // IP 过滤
        .route("/api/ip/filter", get(api::admin::handle_get_ip_filter))
        .route("/api/ip/filter", put(api::admin::handle_update_ip_filter))
        .route(
            "/api/ip/whitelist",
            post(api::admin::handle_add_ip_whitelist),
        )
        .route(
            "/api/ip/blacklist",
            post(api::admin::handle_add_ip_blacklist),
        )
        .route(
            "/api/ip/whitelist/:pattern",
            delete(api::admin::handle_remove_ip_whitelist),
        )
        .route(
            "/api/ip/blacklist/:pattern",
            delete(api::admin::handle_remove_ip_blacklist),
        )
        // 价格同步配置
        .route(
            "/api/pricing/sync-config",
            get(api::admin::handle_get_price_sync_config),
        )
        .route(
            "/api/pricing/sync-config",
            put(api::admin::handle_update_price_sync_config),
        )
        .route(
            "/api/channels/:id/patch",
            patch(api::admin::handle_patch_channel),
        )
        .route(
            "/api/user/epay/notify",
            post(api::admin::handle_epay_notify).get(api::admin::handle_epay_notify),
        )
        .route(
            "/api/user/epay/return",
            post(api::admin::handle_epay_return).get(api::admin::handle_epay_return),
        )
        .route("/api/stripe/topup", post(api::admin::handle_stripe_topup))
        .route(
            "/api/user/stripe/webhook",
            post(api::admin::handle_stripe_webhook),
        )
        // OpenAPI 文档
        .route(
            "/api-docs/openapi.json",
            get(api::admin::handle_openapi_json),
        )
        .route("/swagger-ui", get(api::admin::handle_swagger_ui))
        // 模型定价
        .route("/api/prices", get(api::admin::handle_list_prices))
        .route("/api/prices", post(api::admin::legacy::handle_upsert_price))
        .route(
            "/api/prices/:model",
            put(api::admin::handle_upsert_price_by_model),
        )
        .route(
            "/api/prices/:model",
            delete(api::admin::handle_delete_price),
        )
        // 用户分组
        .route("/api/groups", get(api::admin::handle_list_groups))
        .route("/api/groups", post(api::admin::handle_create_group))
        .route("/api/groups/:name", put(api::admin::handle_update_group))
        .route("/api/groups/:name", delete(api::admin::handle_delete_group))
        // 倍率配置
        .route("/api/ratios", get(api::admin::handle_get_ratios))
        .route("/api/ratios", put(api::admin::handle_update_ratios))
        .route("/api/ratios", patch(api::admin::handle_patch_ratios))
        // 兑换码
        .route("/api/redemptions", get(api::admin::handle_list_redemptions))
        .route(
            "/api/redemptions/export",
            get(api::admin::handle_export_redemptions),
        )
        .route(
            "/api/redemptions/archive-used",
            post(api::admin::handle_archive_used_redemptions),
        )
        .route(
            "/api/redemptions/batch",
            post(api::admin::handle_batch_redemptions),
        )
        .route(
            "/api/redemptions/:id",
            delete(api::admin::handle_delete_redemption),
        )
        .route("/api/redemptions/redeem", post(api::admin::handle_redeem))
        // 套餐管理（按量套餐：模板 CRUD + 按套餐发放 API Key）
        .route("/api/plans", get(api::admin::handle_list_plans))
        .route("/api/plans", post(api::admin::handle_upsert_plan))
        .route("/api/plans/:id", delete(api::admin::handle_delete_plan))
        .route(
            "/api/plans/:id/issue",
            post(api::admin::handle_issue_plan_key),
        )
        // 订阅（#85 时长订阅：用户侧购买 + 管理端绑定/取消）
        .route(
            "/api/subscription/plans",
            get(api::admin::handle_subscription_plans),
        )
        .route(
            "/api/subscription/self",
            get(api::admin::handle_subscription_self),
        )
        .route(
            "/api/subscription/auto-renew",
            get(api::admin::handle_auto_renew_get).put(api::admin::handle_auto_renew_put),
        )
        .route(
            "/api/subscription/balance/pay",
            post(api::admin::handle_subscription_balance_pay),
        )
        .route(
            "/api/subscription/admin/bind",
            post(api::admin::handle_subscription_admin_bind),
        )
        .route(
            "/api/subscription/admin/users/:id/subscriptions",
            get(api::admin::handle_subscription_admin_list),
        )
        .route(
            "/api/subscription/admin/subscriptions/:id/cancel",
            post(api::admin::handle_subscription_admin_cancel),
        )
        // 订阅订单（管理端列表/详情 + 用户端我的订阅订单）
        .route(
            "/api/admin/subscription-orders",
            get(api::admin::handle_list_subscription_orders),
        )
        .route(
            "/api/admin/subscription-orders/:order_no",
            get(api::admin::handle_get_subscription_order),
        )
        .route(
            "/api/subscription-orders/me",
            get(api::admin::handle_my_subscription_orders),
        )
        // 限流配置
        .route(
            "/api/ratelimit/config",
            get(api::admin::handle_get_ratelimit_config),
        )
        .route(
            "/api/ratelimit/config",
            put(api::admin::handle_update_ratelimit_config),
        )
        // 令牌增强
        .route("/api/tokens/today", get(api::admin::handle_tokens_today))
        .route("/api/usage/trend", get(api::admin::handle_usage_trend))
        .route("/api/usage/models", get(api::admin::handle_usage_models))
        .route("/api/usage/summary", get(api::admin::handle_usage_summary))
        .route("/api/usage/summary", post(api::admin::handle_refresh_usage))
        // 代理池（对齐 A2A proxies：出口测试 / 系统代理快照 / 连通性设置 / Clash 池管理）
        .route(
            "/api/proxies",
            get(api::admin::proxy_pool_api::handle_proxies_list),
        )
        .route(
            "/api/proxies/system",
            get(api::admin::proxy_pool_api::handle_proxies_system),
        )
        .route(
            "/api/proxies/test",
            post(api::admin::proxy_pool_api::handle_proxies_test),
        )
        .route(
            "/api/proxies/settings",
            get(api::admin::proxy_pool_api::handle_proxies_settings_get)
                .post(api::admin::proxy_pool_api::handle_proxies_settings_save),
        )
        .route(
            "/api/proxies/pool",
            get(api::admin::proxy_pool_api::handle_proxies_pool_list)
                .post(api::admin::proxy_pool_api::handle_proxies_pool_create),
        )
        .route(
            "/api/proxies/pool/update",
            post(api::admin::proxy_pool_api::handle_proxies_pool_update),
        )
        .route(
            "/api/proxies/pool/enable",
            post(api::admin::proxy_pool_api::handle_proxies_pool_enable),
        )
        .route(
            "/api/proxies/pool/remove",
            post(api::admin::proxy_pool_api::handle_proxies_pool_remove),
        )
        .route(
            "/api/proxies/pool/test",
            post(api::admin::proxy_pool_api::handle_proxies_pool_test),
        )
        .route(
            "/api/proxies/pool/sync-clash",
            post(api::admin::proxy_pool_api::handle_proxies_pool_sync_clash),
        )
        .route(
            "/api/proxies/pool/import",
            post(api::admin::proxy_pool_api::handle_proxies_pool_import),
        )
        // 客户端识别（对照 Agent2API core/client 非插件段）：规则 CRUD +
        // 样例预览 + Top 客户端报表。识别只读请求头，不改转发行为；
        // 规则写库后原子替换进程快照，下一个请求立即生效。
        .route(
            "/api/client-id",
            get(api::admin::client_id::handle_get_client_id),
        )
        .route(
            "/api/client-id/rules",
            post(api::admin::client_id::handle_create_client_rule),
        )
        .route(
            "/api/client-id/rules/:id",
            put(api::admin::client_id::handle_update_client_rule)
                .delete(api::admin::client_id::handle_delete_client_rule),
        )
        .route(
            "/api/client-id/preview",
            post(api::admin::client_id::handle_preview_client_id),
        )
        .route(
            "/api/dashboard/report/top_clients",
            get(api::admin::client_id::handle_report_top_clients),
        )
        // 聊天助手工具回路（#34）：工具目录 + 多轮 tool-call 循环
        //（计费走 playground 同链；tools 限管理员，开关默认关）
        .route(
            "/api/assistant/tools",
            get(api::admin::assistant::handle_assistant_tools),
        )
        // 助手聊天页单工具执行（确认卡确认后调用；身份分派到注册表执行体）
        .route(
            "/api/assistant/tools/:name/execute",
            post(api::admin::assistant::handle_assistant_tool_execute),
        )
        .route(
            "/api/assistant/chat",
            post(api::admin::assistant::handle_assistant_chat),
        )
        // 助手历史会话（对齐 A2A 3.6.1 /api/assistant/sessions*）：
        // 列表/新建保存/清空走集合，单条读/删走 :id；按用户隔离。
        .route(
            "/api/assistant/sessions",
            get(api::admin::assistant_sessions::handle_list_assistant_sessions)
                .post(api::admin::assistant_sessions::handle_save_assistant_session)
                .delete(api::admin::assistant_sessions::handle_clear_assistant_sessions),
        )
        .route(
            "/api/assistant/sessions/:id",
            get(api::admin::assistant_sessions::handle_get_assistant_session)
                .delete(api::admin::assistant_sessions::handle_delete_assistant_session),
        )
        // 网络代理池（网络代理页）：CRUD / 启停 / 删除（引用检查）/ 连通性测试
        .route(
            "/api/proxy-pool",
            get(api::admin::proxy_pool_api::handle_pool_list)
                .post(api::admin::proxy_pool_api::handle_pool_create),
        )
        .route(
            "/api/proxy-pool/update",
            post(api::admin::proxy_pool_api::handle_pool_update),
        )
        .route(
            "/api/proxy-pool/enable",
            post(api::admin::proxy_pool_api::handle_pool_enable),
        )
        .route(
            "/api/proxy-pool/remove",
            post(api::admin::proxy_pool_api::handle_pool_remove),
        )
        .route(
            "/api/proxy-pool/test",
            post(api::admin::proxy_pool_api::handle_pool_test),
        )
        // Clash Verge 出口同步（读取本机 verge.yaml，镜像监听器进池）
        .route(
            "/api/proxy-pool/sync-clash",
            post(api::admin::proxy_pool_api::handle_pool_sync_clash),
        )
        // 批量导入代理（对齐 A2A ProxyBatchEditor：逐条校验 + 去重报告）
        .route(
            "/api/proxy-pool/import",
            post(api::admin::proxy_pool_api::handle_pool_import),
        )
        // 服务器自动更新（检查/应用/重启/回滚/设置）
        .route(
            "/api/update/status",
            get(api::admin::update::handle_update_status),
        )
        .route(
            "/api/update/check",
            post(api::admin::update::handle_update_check),
        )
        .route(
            "/api/update/apply",
            post(api::admin::update::handle_update_apply),
        )
        .route(
            "/api/update/restart",
            post(api::admin::update::handle_update_restart),
        )
        .route(
            "/api/update/rollback",
            post(api::admin::update::handle_update_rollback),
        )
        .route(
            "/api/update/cleanup-artifacts",
            post(api::admin::update::handle_update_cleanup_artifacts),
        )
        .route(
            "/api/update/settings",
            get(api::admin::update::handle_get_update_settings)
                .put(api::admin::update::handle_put_update_settings),
        )
        // legacy /api/keys 系列路由已于 1.0.x 删除（07 D 章-3 收敛重复端点）：前端已
        // 全量收敛到 /api/tokens（能力全：分组/额度/轮换/双角色）。此处曾注记「三个
        // handle_*_key 保留、供运维 Agent 复用」——该说法不实：工具面从未引用它们
        // （aigx_key_add/aigx_key_delete 调 handle_add_token/handle_delete_token，
        // aigx_list_keys 已无）。三个死 handler 已于批3（B3-3）清理。
        .route(
            "/api/tokens/:id/rotate",
            post(api::admin::handle_rotate_token),
        )
        // 网络层管理路由（新增 AIGX Network Layer）
        .route("/api/network/status", get(api::admin::health_check))
        .route(
            "/api/network/config/:config_id",
            put(api::admin::update_network_config),
        )
        .route("/api/network/restart", post(api::admin::restart_network));

    // 用量快照只读落盘回执，实现挂在 sqlite-kv 上；非该 feature 构建里
    // 处理器不存在，整条路由不注册（路由门禁把 SQLite 构建当基准）。
    #[cfg(feature = "sqlite-kv")]
    let admin_routes = admin_routes.route(
        "/api/plugins/provider-accounts/usage/snapshot",
        get(api::admin::plugin_catalog::provider_accounts::usage_snapshot),
    );

    // EasyPay 回调（异步通知 + 同步跳转）— 无需鉴权
    let epay_callback_routes = Router::new();

    // Stripe 回调
    let stripe_callback_routes = Router::new();

    // OpenAI 兼容 API 路由
    let openai_routes = Router::new()
        .route(
            "/v1/chat/completions",
            post(api::openai::handle_chat_completions),
        )
        .route("/v1/responses", post(api::openai::handle_responses))
        .route("/v1/completions", post(api::openai::handle_completions))
        .route("/v1/embeddings", post(api::openai::handle_embeddings))
        .route("/v1/rerank", post(api::openai::handle_rerank))
        .route(
            "/v1/images/generations",
            post(api::openai::handle_images_generations),
        )
        .route("/v1/images/quote", post(api::openai::handle_image_quote))
        .route("/v1/images/edits", post(api::openai::handle_images_edits))
        .route(
            "/v1/images/assets/:name",
            get(api::openai::handle_generated_asset),
        )
        .route(
            "/v1/audio/transcriptions",
            post(api::openai::handle_audio_transcriptions),
        )
        .route(
            "/v1/audio/translations",
            post(api::openai::handle_audio_translations),
        )
        .route("/v1/audio/speech", post(api::openai::handle_audio_speech))
        .route("/v1/models", get(api::openai::handle_list_models))
        .route("/v1/models/:model", get(api::openai::handle_get_model))
        .route("/v1/quota", get(api::admin::handle_gateway_quota))
        // 无前缀兼容：客户端 base_url 填根地址（http://host:9527）时
        // 请求 /chat/completions 等无 /v1 路径 —— new-api 同样双挂，避免 405。
        .route(
            "/chat/completions",
            post(api::openai::handle_chat_completions),
        )
        .route("/responses", post(api::openai::handle_responses))
        .route("/completions", post(api::openai::handle_completions))
        .route("/embeddings", post(api::openai::handle_embeddings))
        .route("/rerank", post(api::openai::handle_rerank))
        .route(
            "/images/generations",
            post(api::openai::handle_images_generations),
        )
        .route("/images/edits", post(api::openai::handle_images_edits))
        .route(
            "/audio/transcriptions",
            post(api::openai::handle_audio_transcriptions),
        )
        .route(
            "/audio/translations",
            post(api::openai::handle_audio_translations),
        )
        .route("/audio/speech", post(api::openai::handle_audio_speech))
        .route("/models", get(api::openai::handle_list_models))
        .route("/models/:model", get(api::openai::handle_get_model));

    // Anthropic 兼容 API 路由（同样双挂无前缀 /messages）
    let anthropic_routes = Router::new()
        .route("/v1/messages", post(api::anthropic::handle_messages))
        .route("/messages", post(api::anthropic::handle_messages))
        .route(
            "/v1/messages/count_tokens",
            post(api::anthropic::handle_count_tokens),
        )
        .route(
            "/messages/count_tokens",
            post(api::anthropic::handle_count_tokens),
        );

    Router::new()
        .merge(admin_routes)
        .merge(epay_callback_routes)
        .merge(stripe_callback_routes)
        .merge(openai_routes)
        .merge(anthropic_routes)
        .merge(crate::agent::api::router())
        // 工具服务数据面（/api/web-search/*、MCP 分发；对齐 A2A api/tool_runtime.rs）
        .merge(crate::api::tool_runtime::router())
        // 工具服务 / 维护管理面（配置、执行与记录；见 api::admin::{tools,maintenance}）
        .merge(crate::api::admin::tools::router())
        .merge(crate::api::admin::tool_image_admin::router())
        .merge(crate::api::admin::maintenance::router())
        .merge(crate::tool_services::router())
        .merge(crate::maintenance::router())
        // 本机 Agent 客户端接入（检测 / 预览 / 应用 / 回滚；对齐 A2A /api/agents*）
        .merge(crate::api::admin::agents::router())
        // A2A 兼容别名（/api/timeouts、/api/retry、/api/cors → 同一份配置）
        .merge(crate::api::admin::aliases::router())
        // 前端布局 / 图片压缩 / 助手配置（服务端权威存储）
        .merge(crate::api::admin::sidebar_layout::router())
        .merge(crate::api::admin::image_compress::router())
        .merge(crate::api::admin::assistant_config::router())
        .route("/livez", get(handle_livez))
        .route("/readyz", get(handle_readyz))
        .route("/health", get(handle_health))
        .route("/metrics", get(handle_metrics))
        .fallback_service(web::serve_static_files())
        .layer(build_cors_layer(config))
        .layer(compression_layer())
        .layer(axum::middleware::from_fn(security_headers))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            dynamic_body_limit,
        ))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            super::middleware::ip_ban_gate,
        ))
        // 最外层：每请求维护 in-flight 计数（含探针与静态资源请求）
        .layer(axum::middleware::from_fn(track_inflight))
        .with_state(state)
}
