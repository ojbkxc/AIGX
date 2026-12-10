use axum::routing::{delete, get, patch, post, put};
use axum::Router;

use crate::api;
use crate::api::openai::AppState;
use crate::config;
use crate::web;

use super::health::{handle_health, handle_livez, handle_metrics, handle_readyz};
use super::middleware::{build_cors_layer, compression_layer, track_inflight};

pub(crate) fn build_router(state: AppState, config: &config::AppConfig) -> Router {
    // 请求体大小上限在运行期可经管理后台修改，故此处用中间件每次请求
    // 实时读配置快照（config_manager 为 tokio RwLock），不依赖启动时的
    // config 副本，保证后台改完后无需重启即生效。
    let body_limit_state = state.clone();
    let body_limit_mw = tower::ServiceBuilder::new().map_request(
        move |mut req: axum::http::Request<axum::body::Body>| {
            let limit = body_limit_state.config_manager.max_request_body_mb().max(1) * 1024 * 1024;
            req.extensions_mut()
                .insert(axum::extract::DefaultBodyLimit::max(limit));
            req
        },
    );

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
        // 签到中心（管理员替上游账号签到，与上面的用户签到是两套）
        .route(
            "/api/checkin-center",
            get(api::admin::handle_checkin_center),
        )
        .route(
            "/api/checkin-center/run",
            post(api::admin::handle_checkin_run),
        )
        .route(
            "/api/checkin-center/records",
            get(api::admin::handle_checkin_records)
                .delete(api::admin::handle_clear_checkin_records),
        )
        .route(
            "/api/checkin-center/records/mark-kept-active",
            post(api::admin::handle_mark_kept_active),
        )
        .route(
            "/api/checkin-center/settings",
            get(api::admin::handle_get_checkin_settings)
                .put(api::admin::handle_update_checkin_settings),
        )
        .route(
            "/api/checkin-center/schedules",
            get(api::admin::handle_list_checkin_schedules)
                .post(api::admin::handle_upsert_checkin_schedule),
        )
        .route(
            "/api/checkin-center/schedules/remove",
            post(api::admin::handle_remove_checkin_schedule),
        )
        .route(
            "/api/checkin-center/schedules/run",
            post(api::admin::handle_run_checkin_schedule),
        )
        // 猫猫旅行巡检：PATCH 改开关/时刻，POST 立即真跑一轮
        .route(
            "/api/checkin-center/travel",
            patch(api::admin::handle_patch_checkin_travel),
        )
        .route(
            "/api/checkin-center/travel/run",
            post(api::admin::handle_run_checkin_travel),
        )
        // 一次性 / 限时福利通道（新手礼 / 保活 / 成长任务 / 限时套餐 / UMID）
        .route(
            "/api/checkin-center/benefits",
            get(api::admin::handle_benefits_list),
        )
        .route(
            "/api/checkin-center/benefits/run",
            post(api::admin::handle_benefit_run),
        )
        .route(
            "/api/checkin-center/benefits/keepalive",
            get(api::admin::handle_get_keepalive).put(api::admin::handle_put_keepalive),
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
        .route("/api/tokens/:id", put(api::admin::handle_update_token))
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
        // 定价管理
        .route("/api/pricing", get(api::admin::handle_list_pricing))
        .route("/api/pricing", post(api::admin::handle_add_pricing))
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
        // 统一模型管理（渠道模型 + 账号池模型聚合视图）
        .route("/api/models/manage", get(api::admin::handle_manage_view))
        .route("/api/models/state", post(api::admin::handle_set_state))
        // 模型测试（模型管理页「测试」按钮：钉 provider+model 走真实链路）
        .route("/api/models/test", post(api::admin::handle_model_test))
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
        .route("/api/orders", get(api::admin::handle_list_orders))
        .route("/api/orders/me", get(api::admin::handle_my_orders))
        .route("/api/topup", post(api::admin::handle_topup_request))
        .route("/api/orders/:id", delete(api::admin::handle_delete_order))
        // 对齐 new-api：订单详情 / 手动补单 / 充值试算
        .route("/api/orders/:id", get(api::admin::handle_get_order))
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
        // 运行容量管理（runtimeCapacity，对照 beta.2 /api/plugins/capacity GET/PATCH）
        .route(
            "/api/plugins/capacity",
            get(api::admin::handle_get_runtime_capacity)
                .patch(api::admin::handle_update_runtime_capacity),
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
        // Cline 伪装头覆盖表（对照 Agent2API「设置 → 网关 → Cline 伪装头」）
        .route(
            "/api/cline-headers",
            get(api::admin::handle_get_cline_headers).put(api::admin::handle_update_cline_headers),
        )
        // ZCode 人机验证令牌池（对照 Agent2API「网关 → 验证码令牌池」）：
        // 概况/入池走同一路径，铸造节奏单开一条（参照 Agent2API 的
        // /api/zcode/captcha 与 /api/zcode/captcha-pool 两条端点）
        .route(
            "/api/zcode/captcha",
            get(api::admin::handle_get_zcode_captcha).post(api::admin::handle_push_zcode_captcha),
        )
        .route(
            "/api/zcode/captcha/config",
            get(api::admin::handle_get_zcode_captcha_config),
        )
        .route(
            "/api/zcode/captcha-pool",
            get(api::admin::handle_get_zcode_captcha_pool)
                .put(api::admin::handle_update_zcode_captcha_pool),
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
        .route("/api/groups", post(api::admin::handle_upsert_group))
        .route(
            "/api/groups/:name",
            put(api::admin::handle_upsert_group_by_name),
        )
        .route("/api/groups/:name", delete(api::admin::handle_delete_group))
        // 倍率配置
        .route("/api/ratios", get(api::admin::handle_get_ratios))
        .route("/api/ratios", put(api::admin::handle_update_ratios))
        // 兑换码
        .route("/api/redemptions", get(api::admin::handle_list_redemptions))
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
        // 账号（A2A canonical，对齐 beta.2）：GET 列表 / POST 新增（同路径合并一条 .route）
        .route(
            "/api/accounts",
            get(api::admin::accounts_query::handle_accounts_root)
                .post(api::admin::accounts_query::handle_add_account),
        )
        .route("/api/accounts/test", post(api::admin::handle_test_account))
        // 查询 / 选路 / 置顶 / 重排 / 批量 / 导入 / 签到 / 导出 / 用量 / 连接数
        .route(
            "/api/accounts/query",
            post(api::admin::accounts_query::handle_accounts_query_post),
        )
        .route(
            "/api/accounts/selection",
            post(api::admin::accounts_query::handle_accounts_selection_post),
        )
        .route(
            "/api/accounts/current",
            post(api::admin::accounts_query::handle_set_current_account),
        )
        .route(
            "/api/accounts/reorder",
            post(api::admin::accounts_query::handle_reorder_accounts),
        )
        .route(
            "/api/accounts/batch",
            post(api::admin::accounts_query::handle_batch_accounts),
        )
        .route(
            "/api/accounts/import",
            post(api::admin::accounts_query::handle_import_accounts),
        )
        .route(
            "/api/accounts/checkin",
            post(api::admin::accounts_query::handle_accounts_checkin),
        )
        .route(
            "/api/accounts/refresh",
            post(api::admin::accounts_query::handle_refresh_account),
        )
        .route(
            "/api/accounts/export",
            get(api::admin::accounts_query::handle_export_accounts),
        )
        .route(
            "/api/accounts/usage",
            get(api::admin::accounts_query::handle_accounts_usage),
        )
        .route(
            "/api/accounts/connections",
            get(api::admin::accounts_query::handle_accounts_connections),
        )
        // 用量窗口 scoped 快照（A2A canonical；GET ?ids= / POST {ids:[]}，与 /api/accounts/usage 相邻不串）
        .route(
            "/api/accounts/usage/snapshot",
            get(api::admin::account_sessions::handle_accounts_usage_snapshot)
                .post(api::admin::account_sessions::handle_usage_snapshot_scoped),
        )
        // A2A 形状账号列表（查询/分页/计数/ids + 凭证替换，对齐 beta.2）
        .route(
            "/api/accounts/list",
            get(api::admin::accounts_query::handle_accounts_list_query),
        )
        .route(
            "/api/accounts/summary",
            get(api::admin::accounts_query::handle_accounts_summary),
        )
        .route(
            "/api/accounts/ids",
            get(api::admin::accounts_query::handle_accounts_ids),
        )
        .route(
            "/api/accounts/:id/credentials/replace",
            axum::routing::put(api::admin::accounts_query::handle_replace_account_credentials),
        )
        .route(
            "/api/accounts/:id/move",
            post(api::admin::accounts_query::handle_move_account),
        )
        // 单账号：GET 详情 / PATCH 部分更新 / DELETE 删除（同路径合并一条 .route）
        .route(
            "/api/accounts/:id",
            get(api::admin::accounts_query::handle_account_detail)
                .patch(api::admin::accounts_query::handle_patch_account)
                .delete(api::admin::accounts_query::handle_delete_account),
        )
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
        // 账号型渠道账号池（账号级调度）：列表/新增/批量导入/改/删/测试/重置冷却
        .route(
            "/api/account-sessions",
            get(api::admin::account_sessions::handle_list_account_sessions)
                .post(api::admin::account_sessions::handle_create_account_session),
        )
        .route(
            "/api/account-sessions/ids",
            get(api::admin::account_sessions::handle_account_sessions_ids),
        )
        .route(
            "/api/account-sessions/batch",
            post(api::admin::account_sessions::handle_batch_account_sessions),
        )
        .route(
            "/api/account-sessions/providers",
            get(api::admin::account_sessions::handle_list_account_providers),
        )
        .route(
            "/api/account-sessions/rotation",
            get(api::admin::account_sessions::handle_get_rotation_policy)
                .put(api::admin::account_sessions::handle_set_rotation_policy),
        )
        .route(
            "/api/account-sessions/stats",
            get(api::admin::account_sessions::handle_account_session_stats),
        )
        // 各账号实时并发占用快照（连接数列 2s 轮询；静态段与 :id 同级，matchit 静态优先）
        .route(
            "/api/account-sessions/connections",
            get(api::admin::account_sessions::handle_account_session_connections),
        )
        // 登录态供应商的网页登录（服务端无头登录 + 任务表）
        .route(
            "/api/account-sessions/login/start",
            post(api::admin::account_login::handle_login_start),
        )
        .route(
            "/api/account-sessions/login/wait",
            get(api::admin::account_login::handle_login_wait),
        )
        .route(
            "/api/account-sessions/login/cancel",
            post(api::admin::account_login::handle_login_cancel),
        )
        .route(
            "/api/account-sessions/login/callback",
            post(api::admin::account_login::handle_login_callback),
        )
        .route(
            "/api/account-sessions/login/sms/send",
            post(api::admin::account_login::handle_login_sms_send),
        )
        .route(
            "/api/account-sessions/login/sms/verify",
            post(api::admin::account_login::handle_login_sms_verify),
        )
        .route(
            "/api/account-sessions/login/paste",
            post(api::admin::account_login::handle_login_paste),
        )
        // AutoClaw OAuth 登录（Zai / Google）：风控验证码配置 + 发起
        .route(
            "/api/account-sessions/login/oauth/captcha-config",
            get(api::admin::account_login::handle_login_oauth_captcha_config),
        )
        .route(
            "/api/account-sessions/login/oauth/start",
            post(api::admin::account_login::handle_login_oauth_start),
        )
        .route(
            "/api/account-sessions/bulk",
            post(api::admin::account_sessions::handle_bulk_import_account_sessions),
        )
        // 导出/导入 JSON 迁移闭环（导出具明文凭证，仅管理员）
        .route(
            "/api/account-sessions/export",
            get(api::admin::account_sessions::handle_export_account_sessions),
        )
        .route(
            "/api/account-sessions/import/json",
            post(api::admin::account_sessions::handle_import_account_sessions_json),
        )
        .route(
            "/api/account-sessions/:id",
            put(api::admin::account_sessions::handle_update_account_session)
                .patch(api::admin::account_sessions::handle_patch_account_session)
                .delete(api::admin::account_sessions::handle_delete_account_session),
        )
        .route(
            "/api/account-sessions/:id/test",
            post(api::admin::account_sessions::handle_test_account_session),
        )
        .route(
            "/api/account-sessions/:id/reset-cooldown",
            post(api::admin::account_sessions::handle_reset_account_session_cooldowns),
        )
        // 账号级余额/额度查询（qoder / autoclaw / 小浣熊 / zcode）
        .route(
            "/api/account-sessions/:id/balance",
            get(api::admin::account_sessions::handle_account_balance),
        )
        .route(
            "/api/account-sessions/:id/refresh",
            post(api::admin::account_sessions::handle_account_refresh),
        )
        // SPEC-1.0.49 §9（流 H）：组内置顶 + 整队重排（sort_order）。
        // `/order` 是固定段（单段），`:id/promote` 是两段；axum 按段数与静态
        // 优先级匹配，两者与既有 `:id` 家族不冲突。
        .route(
            "/api/account-sessions/:id/promote",
            post(api::admin::account_sessions::handle_promote_account_session),
        )
        .route(
            "/api/account-sessions/order",
            put(api::admin::account_sessions::handle_reorder_account_sessions),
        )
        // 用量窗口（Phase1-A3，对齐上游 accounts_usage.rs）：快照轮询 +
        // 手动批量/单账号查询（写回快照；有界并发 3，温路径）
        .route(
            "/api/account-sessions/usage/snapshot",
            get(api::admin::account_sessions::handle_usage_snapshot),
        )
        // 桌面端登录态导入（#23 desktop 段）：固定路径白名单只读 + 平台门
        //（仅 Windows；DPAPI 形态来源如实不支持）。安全红线见
        // api/admin/desktop_import.rs 模块头
        .route(
            "/api/account-sessions/desktop/sources",
            get(api::admin::desktop_import::handle_desktop_sources),
        )
        .route(
            "/api/account-sessions/desktop-import",
            post(api::admin::desktop_import::handle_desktop_import),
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
        .route(
            "/api/account-sessions/usage",
            post(api::admin::account_sessions::handle_usage_query),
        )
        // 账号池 A2A 对齐新增端点（T4 交付）：服务端排序 / 临期凭证批量刷新 /
        // 逐账号凭证导出 / 异步余额查询任务 / 单账号限速清零。
        // 影子路径 `/api/accounts/*` 与 A2A 上游同口径（前端按上游路径调用），
        // 主前缀仍是 `/api/account-sessions/*`（既有 33 条路由一致）。
        .route(
            "/api/account-sessions/sorting",
            get(api::admin::account_sessions::handle_get_account_sorting)
                .put(api::admin::account_sessions::handle_set_account_sorting),
        )
        .route(
            "/api/account-sessions/refresh-expiring",
            post(api::admin::account_sessions::handle_refresh_expiring),
        )
        .route(
            "/api/account-sessions/export-files",
            post(api::admin::account_sessions::handle_export_account_files),
        )
        .route(
            "/api/account-sessions/usage/start",
            post(api::admin::account_sessions::handle_usage_start),
        )
        .route(
            "/api/account-sessions/usage/cancel",
            post(api::admin::account_sessions::handle_usage_cancel),
        )
        .route(
            "/api/account-sessions/usage/states",
            get(api::admin::account_sessions::handle_usage_states),
        )
        .route(
            "/api/account-sessions/:id/rate-limits/clear",
            post(api::admin::account_sessions::handle_clear_rate_limits),
        )
        .route(
            "/api/accounts/sorting",
            get(api::admin::account_sessions::handle_get_account_sorting)
                .put(api::admin::account_sessions::handle_set_account_sorting),
        )
        .route(
            "/api/accounts/refresh-expiring",
            post(api::admin::account_sessions::handle_refresh_expiring),
        )
        .route(
            "/api/accounts/export-files",
            post(api::admin::account_sessions::handle_export_account_files),
        )
        // 上游模型目录发现（抄 Agent2API 的 provider 模型目录）
        .route(
            "/api/account-sessions/catalog/sync",
            post(api::admin::account_sessions::handle_sync_account_catalog),
        )
        .route(
            "/api/account-sessions/catalog/providers",
            get(api::admin::account_sessions::handle_catalog_providers),
        )
        // 从本机客户端（cc-switch）导入账号
        .route(
            "/api/account-sessions/import/sources",
            get(api::admin::account_sessions::handle_scan_import_sources),
        )
        .route(
            "/api/account-sessions/import",
            post(api::admin::account_sessions::handle_run_import),
        )
        // 从 Agent2API 账号库导入（SQLite 路径或记录 JSON；幂等更新）
        .route(
            "/api/account-sessions/import/agent2api",
            post(api::admin::account_sessions::handle_import_agent2api),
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
        .route(
            "/api/proxy-pool/test-account",
            post(api::admin::proxy_pool_api::handle_pool_test_account),
        )
        // Clash Verge 出口同步（读取本机 verge.yaml，镜像监听器进池）
        .route(
            "/api/proxy-pool/sync-clash",
            post(api::admin::proxy_pool_api::handle_pool_sync_clash),
        )
        // 插件管理面（对照 Agent2API /api/plugins*；内置目录 + 外置插件包）
        .route(
            "/api/plugins",
            get(api::admin::plugins::handle_list_plugins),
        )
        .route(
            "/api/plugins/install",
            post(api::admin::plugins::handle_install_plugin),
        )
        .route(
            "/api/plugins/enable",
            post(api::admin::plugins::handle_set_plugin_enabled),
        )
        .route(
            "/api/plugins/provider",
            post(api::admin::plugins::handle_set_plugin_provider_enabled),
        )
        .route(
            "/api/plugins/uninstall",
            post(api::admin::plugins::handle_uninstall_plugin),
        )
        .route(
            "/api/plugins/update",
            get(api::admin::plugins::handle_check_plugin_updates)
                .post(api::admin::plugins::handle_run_update),
        )
        .route(
            "/api/plugins/release",
            get(api::admin::plugins::handle_refresh_plugin_release),
        )
        .route(
            "/api/plugins/progress",
            get(api::admin::plugins::handle_get_plugin_progress),
        )
        // beta.2 批量生命周期（后台执行，进度经 /api/plugins/progress 轮询）
        .route(
            "/api/plugins/batch",
            post(api::admin::plugins::handle_batch_plugins),
        )
        // beta.2 受控任务审批（运维显式批准/撤销某包的 managed_task 执行权）
        .route(
            "/api/plugins/managed-task",
            post(api::admin::plugins::handle_managed_task_approval),
        )
        // 脚本插件管理面（Magpie 脚本包：一个 Bun 宿主承载全部 npm 风格脚本）
        .route(
            "/api/plugins/scripts",
            get(api::admin::script_plugins::handle_list_script_packages),
        )
        .route(
            "/api/plugins/scripts/catalog",
            get(api::admin::script_plugins::handle_script_catalog),
        )
        .route(
            "/api/plugins/scripts/refresh",
            post(api::admin::script_plugins::handle_script_refresh),
        )
        .route(
            "/api/plugins/scripts/install",
            post(api::admin::script_plugins::handle_script_install),
        )
        .route(
            "/api/plugins/scripts/enable",
            post(api::admin::script_plugins::handle_script_enable),
        )
        .route(
            "/api/plugins/scripts/uninstall",
            post(api::admin::script_plugins::handle_script_uninstall),
        )
        .route(
            "/api/plugins/scripts/options",
            post(api::admin::script_plugins::handle_script_options),
        )
        .route(
            "/api/plugins/scripts/rebuild",
            post(api::admin::script_plugins::handle_script_rebuild),
        )
        // 脚本插件 A2A 对齐补全（T1 交付）：改设置 / 改 provider 启停 /
        // 提示词清单 / 更新检查 / 目录刷新。
        .route(
            "/api/plugins/scripts/change",
            post(api::admin::script_plugins::handle_script_change),
        )
        .route(
            "/api/plugins/scripts/settings",
            post(api::admin::script_plugins::handle_script_settings),
        )
        .route(
            "/api/plugins/scripts/prompts",
            post(api::admin::script_plugins::handle_script_prompts),
        )
        .route(
            "/api/plugins/scripts/check",
            get(api::admin::script_plugins::handle_script_check),
        )
        .route(
            "/api/plugins/scripts/catalog/refresh",
            post(api::admin::script_plugins::handle_script_catalog_refresh),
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
        .route("/api/network/restart", post(api::admin::restart_network))
        .route(
            "/api/network/accounts/:account_id",
            post(api::admin::add_network_account),
        )
        .route(
            "/api/network/accounts/:account_id",
            delete(api::admin::remove_network_account),
        )
        .route(
            "/api/network/accounts",
            get(api::admin::list_network_accounts),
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
        // 签到台账 / 计划（见 api::admin::{checkin_records,checkin_schedules}）
        .merge(crate::api::admin::checkin_records::router())
        .merge(crate::api::admin::checkin_schedules::router())
        // 本机 Agent 客户端接入（检测 / 预览 / 应用 / 回滚；对齐 A2A /api/agents*）
        .merge(crate::api::admin::agents::router())
        // A2A 兼容别名（/api/timeouts、/api/retry、/api/cors → 同一份配置）
        .merge(crate::api::admin::aliases::router())
        // 前端布局 / 图片压缩 / 助手配置（服务端权威存储）
        .merge(crate::api::admin::sidebar_layout::router())
        .merge(crate::api::admin::image_compress::router())
        .merge(crate::api::admin::assistant_config::router())
        // 自定义提供商管理面（对齐 A2A 3.6.1 /api/custom-providers*）
        .merge(crate::api::admin::custom_providers::router())
        // 插件管理面子页（provider 设置 / 图标 / 主题 / UI / 登录 / 任务 / helpers）
        .merge(crate::api::admin::plugin_provider_settings::router())
        // 本机客户端启动 / 凭证切换（/api/plugins/desktop-launch/*，对齐 A2A 3.6.1）
        .merge(crate::api::admin::plugin_desktop_launch::router())
        .merge(crate::api::admin::plugin_icons::router())
        .merge(crate::api::admin::plugin_theme::router())
        .merge(crate::api::admin::plugin_ui::router())
        .merge(crate::api::admin::plugin_login::router())
        .merge(crate::api::admin::plugin_permissions::router())
        // 定时任务类插件 + 任务实例管理（对齐 A2A /api/task-plugins*、/api/task-jobs*）
        .merge(crate::api::admin::task_plugins::router())
        .merge(crate::api::admin::task_jobs::router())
        .merge(crate::api::admin::plugin_tasks::router())
        .merge(crate::api::admin::plugin_helpers::router())
        // 插件管理面新增子路由（startup / settings / reload；T2 交付）
        .merge(crate::api::admin::plugins::router())
        // AutoClaw OAuth 浏览器回调（免鉴权）
        .route(
            "/auth/callback-zai",
            get(api::admin::account_login::handle_browser_oauth_callback),
        )
        .route(
            "/auth/callback-google",
            get(api::admin::account_login::handle_browser_oauth_callback),
        )
        .route("/livez", get(handle_livez))
        .route("/readyz", get(handle_readyz))
        .route("/health", get(handle_health))
        .route("/metrics", get(handle_metrics))
        .fallback_service(web::serve_static_files())
        .layer(build_cors_layer(config))
        .layer(compression_layer())
        .layer(body_limit_mw)
        // 最外层：每请求维护 in-flight 计数（含探针与静态资源请求）
        .layer(axum::middleware::from_fn(track_inflight))
        .with_state(state)
}
