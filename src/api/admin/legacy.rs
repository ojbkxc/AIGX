//! 管理端 API —— 从 `admin.rs` 迁移后遗留的 handler 归集。
//!
//! 这些 handler 在拆分过程中暂未分配到资源域模块，为保证
//! main.rs 路由引用不变而集中于此。所有实现均从原 `admin.rs`
//! 逐字搬运（仅调整 import 路径），行为与契约保持不变。
//!
//! 后续重构（如 network 层接入）可按资源域把这些 handler 逐步
//! 迁入对应子模块，本文件仅保留过渡结构。
use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Redirect, Response},
    Json,
};
use futures::{Stream, StreamExt};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;

use crate::account::CfAccount;
use crate::channel::{Channel, ChannelType};
use crate::config::AppConfig;
use crate::graphql;
use crate::pricing::RatioConfig;
use crate::user;
use crate::user::checkin::CheckinError;
use crate::user_group::UserGroup;

use super::super::openai::AppState;
use super::common::{
    admin_id_from_session, error_response, extract_client_ip, record_audit, verify_admin,
    verify_user,
};

use super::channels::mask_channel;
use super::dashboard::{resolve_window, DashboardQuery};
use super::pricing::{apply_price_request, PriceRequest};
use super::users::mask_user;

/// 账号请求（测试连接 / 探针 account-test 共用）
#[derive(Debug, Deserialize)]
pub struct AccountRequest {
    pub name: String,
    pub account_id: String,
    pub api_token: String,
}

/// 拉取渠道模型请求
#[derive(Debug, Deserialize)]
pub struct FetchModelsRequest {
    #[serde(default)]
    pub channel_type: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub channel_id: String,
    /// 拉取成功后顺带清理失效映射（缺省 true；与账号池目录同步同口径，
    /// 前端 ModelManage「获取模型」按钮消费 removed_mappings）。
    #[serde(default = "default_cleanup")]
    pub cleanup: bool,
}

fn default_cleanup() -> bool {
    true
}

/// 检查用户名/邮箱是否可用
#[derive(Debug, Deserialize)]
pub struct CheckUsernameQuery {
    pub username: String,
}

pub async fn handle_usage_summary(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;

    // ?lightweight=true：跳过 CF GraphQL 逐账号查询。仪表盘每 60s 轮询本端点，
    // 而前端 LiveCards 只消费 total_tokens/total_input_tokens/total_output_tokens
    // 三个本地字段（graphql/active_accounts 零消费），轮询时无需发起 N 次外部
    // GraphQL 请求。默认行为不变：不带参数或参数非 true 时照常查询；需要上游
    // 额度时手动刷新（POST /api/usage/summary 或 GET 不带参）。
    let lightweight = params.get("lightweight").is_some_and(|v| v == "true");

    // 性能（H5/H6）：复用 AppState 的共享 reqwest::Client，避免每次请求新建客户端。
    let http_client = state.http_client.clone();
    let mut graphql_results = Vec::new();

    if !lightweight {
        let accounts = state.account_pool.list();
        for account in &accounts {
            match graphql::query_usage_summary(account, &http_client).await {
                Ok(usage) => {
                    graphql_results.push(serde_json::json!({
                        "account_id": account.account_id,
                        "account_name": account.name,
                        "neurons": usage.neurons,
                        "requests": usage.requests,
                        "today_neurons": usage.today_neurons,
                        "today_requests": usage.today_requests,
                    }));
                }
                Err(e) => {
                    tracing::warn!("GraphQL query failed for account {}: {e}", account.name);
                }
            }
        }
    }

    let today = state.usage_tracker.today_stats();
    let monthly = state.usage_tracker.monthly_stats();

    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "total_tokens": monthly.total(),
            "total_input_tokens": monthly.input,
            "total_output_tokens": monthly.output,
            "active_accounts": graphql_results.len(),
            "graphql": graphql_results,
            "local": {
                "daily_tokens": today,
                "monthly_tokens": monthly,
            }
        }
    })))
}

/// POST /api/usage/summary - 强制刷新用量
pub async fn handle_refresh_usage(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;

    // 性能（H5/H6）：复用 AppState 的共享 reqwest::Client，避免每次请求新建客户端。
    let http_client = state.http_client.clone();
    let accounts = state.account_pool.list();
    let mut graphql_results = Vec::new();

    for account in &accounts {
        match graphql::query_usage_summary(account, &http_client).await {
            Ok(usage) => {
                graphql_results.push(serde_json::json!({
                    "account_id": account.account_id,
                    "account_name": account.name,
                    "neurons": usage.neurons,
                    "requests": usage.requests,
                    "today_neurons": usage.today_neurons,
                    "today_requests": usage.today_requests,
                }));
            }
            Err(e) => {
                tracing::warn!("GraphQL refresh failed for account {}: {e}", account.name);
            }
        }
    }

    let today = state.usage_tracker.today_stats();
    let monthly = state.usage_tracker.monthly_stats();

    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "total_tokens": monthly.total(),
            "total_input_tokens": monthly.input,
            "total_output_tokens": monthly.output,
            "active_accounts": graphql_results.len(),
            "graphql": graphql_results,
            "local": {
                "daily_tokens": today,
                "monthly_tokens": monthly,
            }
        }
    })))
}

pub async fn handle_list_accounts(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;

    let accounts = state.account_pool.list();

    let masked: Vec<Value> = accounts
        .into_iter()
        .map(|a| {
            let masked_token = if a.api_token.chars().count() > 8 {
                mask_with(&a.api_token, 4, 4, "...")
            } else {
                "****".to_string()
            };

            serde_json::json!({
                "id": a.id,
                "name": a.name,
                "account_id": a.account_id,
                "api_token": masked_token,
                "status": a.status,
                "last_error": a.last_error,
                "last_used_at": a.last_used_at,
                "created_at": a.created_at,
            })
        })
        .collect();

    Ok(Json(serde_json::json!({
        "success": true,
        "data": masked
    })))
}

/// POST /api/accounts/test - 测试账号连接
pub async fn handle_test_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AccountRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;

    let test_account = CfAccount {
        id: String::new(),
        name: body.name,
        account_id: body.account_id,
        api_token: body.api_token,
        status: "active".to_string(),
        last_error: None,
        last_used_at: None,
        created_at: 0,
    };

    match state.account_pool.test(&test_account).await {
        Ok(result) => Ok(Json(serde_json::json!({
            "success": true,
            "data": {
                "message": result.message,
                "models": result.models,
                "inference": result.inference,
                "analytics": result.analytics,
                "overall": result.success,
            }
        }))),
        Err(e) => Err(error_response(
            &format!("Account test failed: {e}"),
            StatusCode::BAD_GATEWAY,
        )),
    }
}

// ============================================================
// 设置管理
// ============================================================

/// GET /api/settings - 获取模型映射
pub async fn handle_tokens_today(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;

    let stats = state.usage_tracker.today_stats();

    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "input_tokens": stats.input,
            "output_tokens": stats.output,
            "total_tokens": stats.total(),
            "reasoning_tokens": stats.reasoning,
            "cache_read_tokens": stats.cache_read,
            "cache_write_tokens": stats.cache_write,
            "request_count": stats.requests,
            "avg_tok_per_sec": stats.avg_tok_per_sec(),
        }
    })))
}

/// GET /api/usage/trend - 近 7 日消耗趋势
pub async fn handle_usage_trend(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;

    let trend = state.usage_tracker.weekly_trend();

    Ok(Json(serde_json::json!({
        "success": true,
        "data": trend
    })))
}

/// GET /api/usage/models - 模型用量统计
pub async fn handle_usage_models(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;

    let models = state.usage_tracker.model_usage();

    Ok(Json(serde_json::json!({
        "success": true,
        "data": models
    })))
}

// ============================================================
// 用户管理 API
// ============================================================

pub async fn handle_me(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let u = verify_user(&state, &headers).await?;
    Ok(Json(
        serde_json::json!({ "success": true, "data": mask_user(&u) }),
    ))
}

// ============================================================
// 易支付配置 API
// ============================================================

/// GET /api/epay/config - 读取易支付配置（仅管理员）
/// 参照 VFaka：敏感字段 epay_key 做脱敏处理（保留前3后3，中间 ***）
pub async fn handle_get_epay_config(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let config = verify_admin(&state, &headers).await?;

    // 脱敏 epay_key：保留前3后3字符，中间用 *** 替代
    let masked_key = mask_sensitive(&config.epay.epay_key);

    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "pay_address": config.epay.pay_address,
            "epay_id": config.epay.epay_id,
            "epay_key": masked_key,
            "pay_methods": config.epay.pay_methods,
            // 生效倍率（非法值回落到默认 200），避免页面显示 0 但实际按 200 生效
            "price": config.epay.quota_per_yuan(),
            "amount_discount": config.epay.amount_discount,
            "min_topup": config.epay.min_topup,
            "custom_callback_address": config.epay.custom_callback_address,
            "amount_options": config.epay.amount_options,
            "topup_link": config.epay.topup_link,
            "server_address": config.server_address,
        }
    })))
}

/// GET /api/epay/info - 用户侧充值页信息（登录即可读）
///
/// 对齐 new-api `/api/user/topup/info`：钱包页需要的公开价格/方式/限额，
/// 不泄露商户密钥与回调地址。
pub async fn handle_get_epay_info(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _user = verify_user(&state, &headers).await?;
    let config = state.config_manager.get().await;
    // 预设档位为空时给默认档（对齐 new-api TopUpGroup amount_options）
    let amount_options = if config.epay.amount_options.is_empty() {
        vec![10, 20, 50, 100, 200, 500]
    } else {
        config.epay.amount_options.clone()
    };
    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "enabled": config.epay.ready(),
            "pay_methods": config.epay.pay_methods,
            "price": config.epay.quota_per_yuan(),
            "amount_discount": config.epay.amount_discount,
            "min_topup": config.epay.min_topup,
            "amount_options": amount_options,
            "topup_link": config.epay.topup_link,
        }
    })))
}

/// GET /api/public/quota-rate —— 公开的兑换倍率（1 元 = ? 额度）。
///
/// 前端在挂载前拉一次，让所有「额度 ↔ 元」展示（仪表盘/日志/钱包/套餐）
/// 与后台配置同口径；无需登录，只暴露一个倍率数字。
pub async fn handle_public_quota_rate(State(state): State<AppState>) -> Json<Value> {
    let config = state.config_manager.get().await;
    Json(serde_json::json!({
        "success": true,
        "data": { "quota_per_yuan": config.epay.quota_per_yuan() }
    }))
}

/// 脱敏字符串：保留前3后3字符，中间用 *** 替代
///
/// 使用 `chars()` 而非字节切片，避免多字节 UTF-8 字符（如中文）在边界处 panic。
fn mask_sensitive(s: &str) -> String {
    mask_with(s, 3, 3, "***")
}

/// 通用脱敏辅助函数：保留前 `prefix` 个字符与后 `suffix` 个字符，中间用 `mask` 替代。
///
/// 使用按字符（非字节）切片，安全处理多字节 UTF-8 字符。
/// 当字符总数 <= prefix + suffix 时，直接返回 `mask` 以避免泄露过多信息。
fn mask_with(s: &str, prefix: usize, suffix: usize, mask: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= prefix + suffix {
        return mask.to_string();
    }
    let head: String = chars[..prefix].iter().collect();
    let tail: String = chars[chars.len() - suffix..].iter().collect();
    format!("{}{}{}", head, mask, tail)
}

#[derive(Debug, Deserialize)]
pub struct UpdateEpayConfigRequest {
    pub pay_address: Option<String>,
    pub epay_id: Option<String>,
    pub epay_key: Option<String>,
    pub pay_methods: Option<Vec<String>>,
    pub price: Option<f64>,
    pub amount_discount: Option<std::collections::HashMap<String, f64>>,
    pub min_topup: Option<i64>,
    pub custom_callback_address: Option<String>,
    pub server_address: Option<String>,
    #[serde(default)]
    pub amount_options: Option<Vec<i64>>,
    #[serde(default)]
    pub topup_link: Option<String>,
}

/// PUT /api/epay/config - 更新易支付配置（仅管理员）
pub async fn handle_update_epay_config(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<UpdateEpayConfigRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let mut config = verify_admin(&state, &headers).await?;
    if let Some(v) = body.pay_address {
        config.epay.pay_address = v;
    }
    if let Some(v) = body.epay_id {
        config.epay.epay_id = v;
    }
    // F03（契约3）：商户密钥防覆盖——前端回显时密钥以脱敏形式展示，
    // 保存时若原值未修改会带 *** 占位，空值/脱敏值均跳过更新，
    // 仅在管理员输入了新完整密钥时才覆盖。
    if let Some(v) = body.epay_key {
        let t = v.trim();
        if !t.is_empty() && !t.contains("***") {
            config.epay.epay_key = t.to_string();
        }
    }
    if let Some(v) = body.pay_methods {
        config.epay.pay_methods = v;
    }
    if let Some(v) = body.price {
        config.epay.price = v;
    }
    if let Some(v) = body.amount_discount {
        config.epay.amount_discount = v;
    }
    if let Some(v) = body.min_topup {
        config.epay.min_topup = v;
    }
    if let Some(v) = body.custom_callback_address {
        config.epay.custom_callback_address = v;
    }
    if let Some(v) = body.amount_options {
        config.epay.amount_options = v;
    }
    if let Some(v) = body.topup_link {
        config.epay.topup_link = v;
    }
    if let Some(v) = body.server_address {
        config.server_address = v;
    }
    state
        .config_manager
        .update(config.clone())
        .await
        .map_err(|e| {
            error_response(
                &format!("Failed to save config: {e}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
    Ok(Json(serde_json::json!({ "success": true, "data": null })))
}

// ============================================================
// 订单与充值 API
// ============================================================

fn callback_address(_state: &AppState, config: &AppConfig) -> String {
    if !config.epay.custom_callback_address.is_empty() {
        return config.epay.custom_callback_address.clone();
    }
    config.server_address.clone()
}

fn make_return_path(suffix: &str) -> String {
    let base = "/wallet";
    if suffix.is_empty() {
        base.to_string()
    } else {
        format!("{base}?pay={suffix}")
    }
}

/// POST /api/topup - 用户发起充值
pub async fn handle_my_orders(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let u = verify_user(&state, &headers).await?;
    let orders = state.order_store.list_by_user(&u.id);
    Ok(Json(serde_json::json!({ "success": true, "data": orders })))
}

/// GET /api/aff - 获取当前用户邀请码（对齐 new-api GetAffCode）。
///
/// 无码时自动生成 4 位随机码；`data` 直接是码字符串。
pub async fn handle_get_aff_code(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let u = verify_user(&state, &headers).await?;
    let code = state.user_store.ensure_aff_code(&u.id).map_err(|e| {
        error_response(
            &format!("生成邀请码失败: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    Ok(Json(serde_json::json!({ "success": true, "data": code })))
}

/// POST /api/aff_transfer - 邀请奖励划转到可用配额（对齐 new-api TransferAffQuota）。
///
/// new-api 按请求体 quota 部分划转；AIGX 简化为一键全额划转（quota 字段
/// 兼容接收但忽略，前端也只展示「领取」）。余额为 0 时幂等成功。
pub async fn handle_aff_transfer(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let u = verify_user(&state, &headers).await?;
    let transferred = state.user_store.transfer_aff_quota(&u.id).map_err(|e| {
        error_response(&format!("划转失败: {e}"), StatusCode::INTERNAL_SERVER_ERROR)
    })?;
    if transferred > 0 {
        tracing::info!("Aff transfer: user {} claimed {transferred} quota", u.id);
    }
    Ok(Json(serde_json::json!({
        "success": true,
        "data": { "transferred": transferred },
    })))
}

/// GET /api/checkin - 签到状态与当月记录（对齐 new-api GetCheckinStatus）。
///
/// 未启用时返回 success=false（new-api 同语义）；month 参数可查历史月份。
pub async fn handle_checkin_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let u = verify_user(&state, &headers).await?;
    let config = state.config_manager.get().await;
    let setting = &config.usage.checkin;
    if !setting.enabled {
        return Ok(Json(serde_json::json!({
            "success": false,
            "message": "签到功能未启用",
        })));
    }
    let checked_today = state
        .checkin_store
        .has_checked_today(&u.id)
        .unwrap_or(false);
    let stats = state
        .checkin_store
        .list_month(&u.id, params.get("month").map(|s| s.as_str()))
        .unwrap_or_default();
    let month_total: i64 = stats.iter().map(|c| c.quota_awarded).sum();
    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "enabled": setting.enabled,
            "min_quota": setting.min_quota,
            "max_quota": setting.max_quota,
            "checked_today": checked_today,
            "month_total": month_total,
            "count": stats.len(),
            "stats": stats,
        }
    })))
}

/// POST /api/checkin - 执行签到（对齐 new-api DoCheckin）。
///
/// 每人每日一次，随机奖励 [min_quota, max_quota] 直进可用配额；
/// 重复签到返回错误信息（new-api 用 success=false + message）。
///
/// 入账顺序：先 `add_quota` 入账成功、再落签到键——入账失败不写签到键，
/// 用户当日可重试（原先先落键后入账，入账失败留下「已签到」死键，
/// 当日再点直接被拒）。并发双击败者的冲回在 [`CheckinStore::checkin`]
/// 内部完成（原额收回后再拒绝）。
pub async fn handle_do_checkin(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let u = verify_user(&state, &headers).await?;
    let config = state.config_manager.get().await;
    let setting = config.usage.checkin.clone();
    if !setting.enabled {
        return Ok(Json(serde_json::json!({
            "success": false,
            "message": "签到功能未启用",
        })));
    }
    match state.checkin_store.checkin(&u.id, &setting, |amount| {
        state.user_store.add_quota(&u.id, amount)
    }) {
        Ok(rec) => {
            tracing::info!("Checkin: user {} awarded {} quota", u.id, rec.quota_awarded);
            Ok(Json(serde_json::json!({
                "success": true,
                "message": "签到成功",
                "data": {
                    "quota_awarded": rec.quota_awarded,
                    "checkin_date": rec.checkin_date,
                }
            })))
        }
        Err(CheckinError::AlreadyChecked) => Ok(Json(serde_json::json!({
            "success": false,
            "message": "今日已签到",
        }))),
        Err(CheckinError::AwardFailed(m)) => Err(error_response(
            &format!("签到入账失败，请稍后重试: {m}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
        Err(CheckinError::StoreFailed(m)) => Err(error_response(
            &format!("签到落库失败: {m}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
    }
}

/// GET /api/user/records — 用户侧积分流水（签到获得 + API 消耗）。
///
/// 把两条异构来源合并成一条时间线后分页：
/// - earned：`checkin_store`（用户签到奖励，按 created_at 倒序）
/// - consumed：`log_store.requests`（用户 API 调用，按 cost 扣减）
///
/// 为什么合并而不是分两个端点：用户看到的是「我的积分怎么变的」，
/// 混排才能还原一条连贯的进出账时间线。分页是对合并后的时间线做，
/// 而不是各自分页再拼（会漏掉跨页的交错顺序）。
///
/// 查询参数：
/// - `days`：只看最近 N 天（默认 30，上限 365）
/// - `offset` / `limit`：分页（默认 0 / 20，limit 上限 100）
/// - `type`：`all`（默认）/ `earned` / `consumed` 只看某一类
pub async fn handle_user_records(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let u = verify_user(&state, &headers).await?;

    let days: i64 = params
        .get("days")
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(30)
        .clamp(1, 365);
    let now = chrono::Utc::now().timestamp();
    let start_ts = now - days * 86400;

    let offset: usize = params
        .get("offset")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0);
    let limit: usize = params
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(20)
        .clamp(1, 100);
    let flow_type = params.get("type").map(|s| s.as_str()).unwrap_or("all");

    // ── earned：签到奖励 ──
    let mut earned = state.checkin_store.list_all(&u.id).unwrap_or_default();
    // 签到记录存的是 local 日期，没有精确到秒的时间戳可按窗裁；
    // created_at 是 unix 秒，用它做窗口过滤。
    earned.retain(|c| c.created_at >= start_ts);

    // ── consumed：API 调用消耗 ──
    let consumed = state
        .log_store
        .requests
        .list_by_user(&u.id, Some(start_ts), None);
    // 失败请求（cost=0）也进流水，让用户看到「这次调用没扣钱」的记录
    // —— 否则失败的调用在流水里完全消失，用户会困惑为什么没记录。

    // ── 汇总：窗口内总获得 / 总消耗 ──
    // 先算汇总再消费 Vec，避免 move 后无法再借。
    let earned_total: i64 = earned.iter().map(|c| c.quota_awarded).sum();
    let consumed_total: i64 = consumed.iter().map(|l| l.cost).sum();

    // ── 合并时间线（按 ts 倒序，最新优先）──
    enum Flow {
        Earned {
            amount: i64,
            checkin_date: String,
        },
        Consumed {
            amount: i64,
            model: String,
            channel: Option<String>,
            status: u16,
            error: Option<String>,
        },
    }
    let mut flows: Vec<(i64, Flow)> = Vec::with_capacity(earned.len() + consumed.len());
    for c in earned {
        if flow_type == "consumed" {
            continue;
        }
        flows.push((
            c.created_at,
            Flow::Earned {
                amount: c.quota_awarded,
                checkin_date: c.checkin_date,
            },
        ));
    }
    for l in consumed {
        if flow_type == "earned" {
            continue;
        }
        flows.push((
            l.created_at,
            Flow::Consumed {
                amount: l.cost,
                model: l.model.clone(),
                channel: l.channel_name.clone(),
                status: l.status_code,
                error: l.error_msg.clone(),
            },
        ));
    }
    flows.sort_by_key(|a| std::cmp::Reverse(a.0));

    let total = flows.len();
    let records: Vec<Value> = flows
        .iter()
        .skip(offset)
        .take(limit)
        .map(|(ts, f)| match f {
            Flow::Earned {
                amount,
                checkin_date,
            } => serde_json::json!({
                "ts": ts,
                "type": "earned",
                "amount": amount,
                "description": format!("每日签到（{checkin_date}）"),
                "model": null,
                "channel": null,
            }),
            Flow::Consumed {
                amount,
                model,
                channel,
                status,
                error,
            } => {
                let desc = if (200u16..300).contains(status) {
                    "API 调用".to_string()
                } else {
                    format!("API 调用失败（{status}）")
                };
                serde_json::json!({
                    "ts": ts,
                    "type": "consumed",
                    "amount": amount,
                    "description": desc,
                    "model": model,
                    "channel": channel,
                    "status": status,
                    "error": error,
                })
            }
        })
        .collect();

    // 当前余额（用户记录实时算）
    let balance = state
        .user_store
        .get_by_id(&u.id)
        .map(|u| u.remaining())
        .unwrap_or(0);

    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "records": records,
            "total": total,
            "offset": offset,
            "limit": limit,
            "earned_total": earned_total,
            "consumed_total": consumed_total,
            "balance": balance,
            "days": days,
        }
    })))
}

/// 解析易支付回调参数（支持 GET query 与 POST form）
fn collect_params(query: Option<&str>, body_bytes: &bytes::Bytes) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(q) = query {
        for pair in q.split('&') {
            let mut it = pair.splitn(2, '=');
            let k = urlencoding_decode(it.next().unwrap_or(""));
            let v = urlencoding_decode(it.next().unwrap_or(""));
            if !k.is_empty() {
                map.insert(k, v);
            }
        }
    }
    if !body_bytes.is_empty() {
        let s = String::from_utf8_lossy(body_bytes);
        for pair in s.split('&') {
            let mut it = pair.splitn(2, '=');
            let k = urlencoding_decode(it.next().unwrap_or(""));
            let v = urlencoding_decode(it.next().unwrap_or(""));
            if !k.is_empty() {
                map.insert(k, v);
            }
        }
    }
    map
}

/// 解码 application/x-www-form-urlencoded（UTF-8 感知）
///
/// B18：原实现 `b as char` 逐字节解码为 Latin-1 字符，%E4%B8%AD 这类 UTF-8
/// 多字节序列会被拆成三个独立字符导致中文参数乱码。现先把 %XX 还原为原始
/// 字节，再整体按 UTF-8 解码；非法序列回退 lossy，保证不 panic。
fn urlencoding_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else if bytes[i] == b'%' && i + 2 < bytes.len() {
            // %XX 十六进制转义还原为原始字节
            if let Ok(b) =
                u8::from_str_radix(std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or(""), 16)
            {
                out.push(b);
                i += 3;
                continue;
            }
            out.push(b'%');
            i += 1;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

/// POST/GET /api/user/epay/notify - 易支付异步通知
/// 参照 VFaka 回调实现：合并 query + body 参数，优先 body（POST 更可靠），
/// 签名验证后做金额校验（2% 容忍度），使用 order.money / price 计算配额（处理折扣）
pub async fn handle_epay_notify(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
    body: axum::body::Body,
) -> Response {
    let bytes = match axum::body::to_bytes(body, 64 * 1024).await {
        Ok(b) => b,
        Err(_) => return "fail".into_response(),
    };

    // 合并 query + body 参数，body 优先（POST form 更可靠）
    let mut params = query.clone();
    let body_params = collect_params(None, &bytes);
    for (k, v) in body_params {
        params.insert(k, v);
    }

    if params.is_empty() {
        return "fail".into_response();
    }
    let config = state.config_manager.get().await;
    let epay = crate::payment::EpayClient::new(config.epay.clone());
    // 未配置支付（epay_key 为空）时，verify 会用空密钥算签名 —— 任何人都能
    // 伪造 TRADE_SUCCESS 刷额度。入口先拒绝。
    if !config.epay.ready() {
        tracing::warn!("Epay notify: epay not configured (missing pay_address/epay_id/epay_key)");
        return "fail".into_response();
    }
    let verify = match epay.verify(&params) {
        Ok(v) => v,
        Err(_) => return "fail".into_response(),
    };
    if !verify.verify_status || verify.trade_status != "TRADE_SUCCESS" {
        tracing::warn!(
            "Epay notify: verify failed or trade not success, trade_status={}",
            verify.trade_status
        );
        return "fail".into_response();
    }

    // 提取回调金额用于校验
    let callback_money: f64 = params
        .get("money")
        .and_then(|s| s.parse().ok())
        .unwrap_or(0.0);

    if let Some(order) = state.order_store.get(&verify.out_trade_no) {
        // 金额校验：容忍度 max(订单金额 * 2%, 0.01元)，参照 VFaka
        let tolerance = (order.money * 0.02).max(0.01);
        let amount_diff = (callback_money - order.money).abs();
        if amount_diff > tolerance {
            tracing::error!(
                "Epay notify amount mismatch: trade_no={} expected={} received={} diff={}",
                order.trade_no,
                order.money,
                callback_money,
                amount_diff
            );
            return "fail".into_response();
        }

        // B01 修复：先原子完成订单（CAS pending → paid），仅当本次回调真正
        // 抢到订单时才入账。notify 与 return 并发到达时只有一方能成功，
        // 杜绝双倍入账；重复回调直接幂等跳过。
        let completed = state.order_store.complete_if_pending(&order.trade_no);
        if let Some(order) = completed {
            // F02（契约2）：优先使用下单时锁定的 quota（amount × price × discount）；
            // 旧订单（quota=0，serde default 反序列化）回退 money/price 反推
            let quota_to_add = if order.quota > 0 {
                order.quota
            } else if order.money > 0.0 && config.epay.price > 0.0 {
                (order.amount as f64 * config.epay.quota_per_yuan()).round() as i64
            } else {
                order.quota
            };
            // B01/B02：使用原子加款；失败仅告警不回滚订单状态（订单已支付，
            // 绝不能让网关重试造成二次加钱），由管理员依据告警人工补偿。
            if let Err(e) = state.user_store.add_quota(&order.user_id, quota_to_add) {
                tracing::error!(
                    "Epay notify: CRITICAL quota compensation required: order={} user={} quota={} error={}",
                    order.trade_no, order.user_id, quota_to_add, e
                );
                state.notify_service.notify_spawn(crate::notify::NotifyEvent::ChannelFailure {
                    channel_name: format!("payment/order:{}", order.trade_no),
                    error: format!("add_quota failed, manual compensation required: quota=+{quota_to_add}, err={e}"),
                });
            }
            tracing::info!(
                "Epay order completed: trade_no={} user={} amount={} money={} quota=+{}",
                order.trade_no,
                order.user_id,
                order.amount,
                order.money,
                quota_to_add
            );

            // 通知：充值成功（异步，不阻塞回调）
            let user_email = state
                .user_store
                .get_by_id(&order.user_id)
                .map(|u| u.email)
                .unwrap_or_default();
            state
                .notify_service
                .notify_spawn(crate::notify::NotifyEvent::PaymentSuccess {
                    user_email,
                    amount: order.money,
                    quota: quota_to_add,
                });
        }
    }
    "success".into_response()
}

/// POST/GET /api/user/epay/return - 易支付同步跳转
/// 参照 VFaka：签名验证 + 金额校验 + 折扣正确计算配额
pub async fn handle_epay_return(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
    body: axum::body::Body,
) -> Response {
    let bytes = axum::body::to_bytes(body, 64 * 1024)
        .await
        .unwrap_or_default();
    let mut params = query.clone();
    let body_params = collect_params(None, &bytes);
    for (k, v) in body_params {
        params.insert(k, v);
    }
    if params.is_empty() {
        return Redirect::to(&make_return_path("fail")).into_response();
    }
    let config = state.config_manager.get().await;
    let epay = crate::payment::EpayClient::new(config.epay.clone());
    // 未配置支付（epay_key 为空）时，verify 会用空密钥算签名 —— 任何人都能
    // 伪造 TRADE_SUCCESS 刷额度。入口先拒绝。
    if !config.epay.ready() {
        tracing::warn!("Epay notify: epay not configured (missing pay_address/epay_id/epay_key)");
        return "fail".into_response();
    }
    let verify = match epay.verify(&params) {
        Ok(v) => v,
        Err(_) => return Redirect::to(&make_return_path("fail")).into_response(),
    };
    if !verify.verify_status {
        return Redirect::to(&make_return_path("fail")).into_response();
    }

    // 提取回调金额
    let callback_money: f64 = params
        .get("money")
        .and_then(|s| s.parse().ok())
        .unwrap_or(0.0);

    if verify.trade_status == "TRADE_SUCCESS" {
        if let Some(order) = state.order_store.get(&verify.out_trade_no) {
            // 金额校验：容忍度 max(订单金额 * 2%, 0.01元)
            let tolerance = (order.money * 0.02).max(0.01);
            if (callback_money - order.money).abs() > tolerance {
                tracing::error!(
                    "Epay return amount mismatch: trade_no={} expected={} received={}",
                    order.trade_no,
                    order.money,
                    callback_money
                );
                return Redirect::to(&make_return_path("fail")).into_response();
            }

            // B01 修复：先原子完成订单（CAS pending → paid），仅本次抢到订单
            // 才入账，与 notify 并发时不会双倍入账。
            let completed = state.order_store.complete_if_pending(&order.trade_no);
            if let Some(order) = completed {
                // F02（契约2）：优先使用下单时锁定的 quota（amount × price × discount）；
                // 旧订单（quota=0，serde default 反序列化）回退 money/price 反推
                let quota_to_add = if order.quota > 0 {
                    order.quota
                } else if order.money > 0.0 && config.epay.price > 0.0 {
                    (order.amount as f64 * config.epay.quota_per_yuan()).round() as i64
                } else {
                    order.quota
                };
                // B01/B02：原子加款；失败仅告警（订单已支付，不回滚、不重复加钱）
                if let Err(e) = state.user_store.add_quota(&order.user_id, quota_to_add) {
                    tracing::error!(
                        "Epay return: CRITICAL quota compensation required: order={} user={} quota={} error={}",
                        order.trade_no, order.user_id, quota_to_add, e
                    );
                    state.notify_service.notify_spawn(crate::notify::NotifyEvent::ChannelFailure {
                        channel_name: format!("payment/order:{}", order.trade_no),
                        error: format!("add_quota failed, manual compensation required: quota=+{quota_to_add}, err={e}"),
                    });
                }
                tracing::info!(
                    "Epay return completed: trade_no={} user={} quota=+{}",
                    order.trade_no,
                    order.user_id,
                    quota_to_add
                );
            }
        }
        return Redirect::to(&make_return_path("success")).into_response();
    }
    Redirect::to(&make_return_path("pending")).into_response()
}

// ============================================================
// 通用渠道管理（功能 2 - 核心数据层）
// ============================================================

/// `balance_query_interval_secs` 的 PATCH **三态**语义：
/// - `None`（键不存在）= 保持原值不动；
/// - `Some(Value::Null)`（显式 `null`）= 关闭周期巡检；`0` 同样归一成关闭
///   （消费侧 `channel::balance_refresh` 的到期判定里 `None` = 不参与巡检，`0` 若原样入库
///   会被前端读成「每 0 秒查一次」）；
/// - `Some(数值)` = 定频秒数，上限 30 天（照账号侧 `usage_query_interval_secs` 同款口径，
///   防误填巨大值把「下次查询」推到永远）。
///
/// 入参用 `Option<&Value>` 而不是调用方先 `match`：三态必须**都在函数内**才谈得上都在函数内被测。
/// 这里不能"简化"成 `body.get(..).and_then(|v| v.as_u64())`——裸 `Value` 上「键不存在」与
/// 「显式 null」会塌成同一个 `None`，那样**关不掉**定频（账号侧同名三态走强类型
/// `Option<u64>` body，JSON `null` 反序列化即 `None` = 缺省保持，所以那边天然不需要这个分支）。
/// 形状照本文件 `api_key` 三态臂（已有先例，非新发明）。
///
/// 返回 `()` 而非 `Result`：非法类型（字符串/负数/对象）沿用 `api_key` 臂既有口径
/// 「忽略、不改动」，不新增 400 语义——那是行为变化，不在 #32 面。
fn apply_interval_patch(slot: &mut Option<u64>, patch: Option<&Value>) {
    match patch {
        None => {}
        Some(Value::Null) => *slot = None,
        Some(v) => {
            if let Some(secs) = v.as_u64() {
                *slot = if secs == 0 {
                    None
                } else {
                    Some(secs.min(30 * 86_400))
                };
            }
        }
    }
}

pub async fn handle_patch_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let config = verify_admin(&state, &headers).await?;
    let mut ch = state
        .channel_store
        .get(&id)
        .ok_or_else(|| error_response("Channel not found", StatusCode::NOT_FOUND))?;

    // 逐字段部分更新：仅在 JSON 中出现该 key 时更新
    if let Some(name) = body.get("name").and_then(|v| v.as_str()) {
        ch.name = name.to_string();
    }
    if let Some(channel_type) = body.get("channel_type").and_then(|v| v.as_str()) {
        ch.channel_type = ChannelType::from_str_lossy(channel_type);
    }
    // 插件渠道接管的 provider（plugin_provider 分支缺失时 PATCH 传它会静默忽略）：
    // 出现即更新（空串 = 清空，渠道会被数据面跳过）
    if let Some(pp) = body.get("plugin_provider").and_then(|v| v.as_str()) {
        ch.plugin_provider = pp.to_string();
    }
    if let Some(base_url) = body.get("base_url").and_then(|v| v.as_str()) {
        // SSRF 防护：PATCH 只改 URL 的路径同样要校验（与 PUT/新增同口径）
        if !base_url.trim().is_empty() {
            if let Err(rej) = crate::net_guard::validate_outbound_url(
                base_url,
                config.usage.allow_internal_upstream,
            ) {
                return Err(error_response(&rej.message(), StatusCode::BAD_REQUEST));
            }
        }
        ch.base_url = base_url.to_string();
    }
    // api_key 三态：缺省/空串 → 保留现有（避免脱敏值覆盖真实密钥）；
    // 显式 null → 清除密钥（无密钥渠道）；非空串 → 设置新密钥
    match body.get("api_key") {
        None => {}
        Some(Value::Null) => ch.api_key = String::new(),
        Some(v) => {
            if let Some(api_key) = v.as_str() {
                if !api_key.is_empty() {
                    ch.api_key = api_key.to_string();
                }
            }
        }
    }
    if let Some(priority) = body.get("priority").and_then(|v| v.as_i64()) {
        ch.priority = priority;
    }
    if let Some(weight) = body.get("weight").and_then(|v| v.as_u64()) {
        ch.weight = weight as u32;
    }
    if let Some(status) = body.get("status").and_then(|v| v.as_str()) {
        ch.status = status.to_string();
    }
    if let Some(models) = body.get("models").and_then(|v| v.as_array()) {
        ch.models = models
            .iter()
            .filter_map(|m| m.as_str().map(|s| s.to_string()))
            .collect();
    }
    if let Some(account_id) = body.get("account_id").and_then(|v| v.as_str()) {
        ch.account_id = account_id.to_string();
    }
    // 兼容布尔 enabled 字段：true → "enabled"，false → "disabled"
    if let Some(enabled) = body.get("enabled").and_then(|v| v.as_bool()) {
        ch.status = if enabled {
            "enabled".to_string()
        } else {
            "disabled".to_string()
        };
    }
    // 上游特判：提交了才覆盖（`{}` = 清空）；反序列化失败按「不涉及」跳过
    if let Some(quirks) = body.get("quirks") {
        if let Ok(mut parsed) =
            serde_json::from_value::<crate::channel::ChannelQuirks>(quirks.clone())
        {
            // 敏感头被脱敏成 `****` 后原样提交回来：保留原值
            for (name, value) in parsed.headers.iter_mut() {
                if value == "****" {
                    if let Some(original) = ch.quirks.headers.get(name) {
                        *value = original.clone();
                    }
                }
            }
            ch.quirks = parsed;
        }
    }
    // 余额方案：只认合法值，未知值按空（= 回落 OpenAI 计费端点）
    if let Some(scheme) = body.get("balance_scheme").and_then(|v| v.as_str()) {
        let trimmed = scheme.trim();
        ch.balance_scheme = if crate::channel::balance::SCHEMES.contains(&trimmed) {
            trimmed.to_string()
        } else {
            String::new()
        };
    }
    // #32 PR2：渠道型周期余额查询间隔。三态语义与「不能和式取值」的理由见 `apply_interval_patch`。
    // `balance_last_query_at` / `balance_last_error` 是巡检写回的**运行态**，刻意**不接受 PATCH 写入**
    // （写了等于造假：界面显示一次从未发生过的查询）。
    apply_interval_patch(
        &mut ch.balance_query_interval_secs,
        body.get("balance_query_interval_secs"),
    );

    match state.channel_store.update(&id, ch) {
        Ok(c) => Ok(Json(
            serde_json::json!({ "success": true, "data": mask_channel(&c, None) }),
        )),
        Err(e) => Err(error_response(
            &format!("Failed to patch channel: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
    }
}

pub async fn handle_test_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let ch = state
        .channel_store
        .get(&id)
        .ok_or_else(|| error_response("Channel not found", StatusCode::NOT_FOUND))?;
    let result = if ch.channel_type == crate::channel::ChannelType::Account {
        // 账号型渠道：逐号探活（走账号自己的出口 Client / 凭证）
        crate::api::admin::account_sessions::probe_channel(&state, &ch).await
    } else {
        state.channel_store.test(&ch).await
    };
    // 持久化测试结果（无论成败都记录延迟与时间，前端表格展示用）
    state.channel_store.save_test_result(&id, result.latency_ms);
    if result.success {
        state.channel_store.mark_healthy(&id);
    } else if ch.channel_type != crate::channel::ChannelType::Account {
        // 账号型渠道失败往往只是「当前无可用账号」（全部冷却/未添加），
        // 不应据此停用整条渠道——账号级冷却由账号池自行恢复
        // 排障原文（未脱敏）留调用方日志；mark_unhealthy 落库前已 sanitize。
        tracing::warn!("channel test failed for {id}: {}", result.message);
        state
            .channel_store
            .mark_unhealthy(&id, result.message.clone());
    }
    Ok(Json(serde_json::json!({ "success": true, "data": result })))
}

/// 查询渠道上游真实余额（GET /api/channels/:id/balance）。
///
/// 按渠道记录的 `balance_scheme` 分派（见 `channel::balance`）：空方案回落
/// OpenAI 计费端点（历史行为）；预置供应商卡片写入方案后可查 DeepSeek /
/// NewAPI / 智谱 / 商汤 / OpenCode 等。查询成功后写回渠道记录，前端表格即显示。
pub async fn handle_get_channel_balance(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let ch = state
        .channel_store
        .get(&id)
        .ok_or_else(|| error_response("Channel not found", StatusCode::NOT_FOUND))?;
    // 账号型渠道没有渠道级凭证，余额由账号池逐号查询
    if ch.channel_type == crate::channel::ChannelType::Account {
        return Err(error_response(
            "账号型渠道的余额请到「账号池」逐号查询",
            StatusCode::BAD_REQUEST,
        ));
    }
    match state
        .channel_store
        .query_balance(&ch, &state.http_client)
        .await
    {
        Ok(reading) => {
            // 写回历史字段：available → balance，unit 一并持久化（前端按单位渲染）
            state.channel_store.save_balance_with_unit(
                &id,
                reading.available,
                None,
                Some(&reading.unit),
            );
            Ok(Json(serde_json::json!({
                "success": true,
                "data": {
                    "balance": reading.available,
                    "credit": null,
                    "unit": reading.unit,
                    "wallets": reading.wallets,
                    "scheme": ch.balance_scheme,
                }
            })))
        }
        Err(message) => Err(error_response(&message, StatusCode::BAD_GATEWAY)),
    }
}

/// 「获取模型」的目标解析（**纯函数**，SPEC §6.4）。
///
/// body 显式值优先；空则回落存储渠道；两者都给不出 `channel_type` 时拒绝 ——
/// 不让空串流进 [`ChannelType::from_str_lossy`] 的 `_ => Cloudflare` 兜底（那正是
/// 线上「获取模型」400/68 字节事故的放大器）。`Err` 文案直接作为 400 的 message。
///
/// 抽成纯函数是为了能在单测里钉住根因回归（axum handler 不好测，见 SPEC §6.4）。
fn resolve_fetch_target(
    body_channel_type: &str,
    body_base_url: &str,
    stored: Option<&Channel>,
) -> Result<(ChannelType, String), &'static str> {
    let channel_type = if !body_channel_type.trim().is_empty() {
        ChannelType::from_str_lossy(body_channel_type)
    } else if let Some(channel) = stored {
        channel.channel_type
    } else {
        return Err("channel_type is required");
    };
    let base_url = if !body_base_url.trim().is_empty() {
        body_base_url.to_string()
    } else {
        stored
            .map(|channel| channel.base_url.clone())
            .unwrap_or_default()
    };
    Ok((channel_type, base_url))
}

/// 账号池型渠道的模型发现（「模型管理 → 获取模型」对 `channel_type = account`）。
///
/// 账号型渠道没有渠道级凭证（`base_url` / `api_key` 留空，凭证在账号上），
/// 目录端点也按家特判（[`crate::account_session::catalog::spec_for`]）——
/// 因此不能走 [`fetch_upstream_models`]。这里逐账号跑账号池那条链
/// （回源 → 旧缓存 → 静态兜底；与「账号池 → 拉取模型」**同一条**），
/// 把并集作为本次发现结果返回，由调用方写进渠道的「上游发现」快照。
///
/// **不写账号白名单**：与上游 Agent2API 对齐 —— A2A 的账号没有模型字段
/// （账号设置里写明「模型清单与映射在『模型管理』中维护」），刷新只更新目录；
/// AIGX 的账号白名单是本地扩展，写回只由「账号池 → 拉取模型」里显式勾选触发。
///
/// 修的是「模型管理 → 获取模型」对账号池渠道**恒 400** 的缺陷：修复前账号型
/// 渠道落到 `fetch_upstream_models` 的 Account 分支，直接报
/// "account channel has no channel-level credential"（生产实测 WorkBuddy /
/// Z.ai Coding 两条账号池渠道都如此）。
async fn fetch_account_channel_models(
    state: &AppState,
    ids: &[&str],
) -> Result<(String, Vec<String>), (StatusCode, Json<Value>)> {
    let sessions = &state.account_sessions;
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut models: Vec<String> = Vec::new();
    let mut enabled_accounts = 0usize;
    let mut last_error: Option<String> = None;

    for &cid in ids {
        for account in sessions.for_channel(cid) {
            if account.status != "enabled" {
                continue;
            }
            enabled_accounts += 1;
            match crate::account_session::catalog::sync_account_catalog(sessions, &account, true)
                .await
            {
                Ok(snapshot) => {
                    for entry in snapshot.models {
                        if seen.insert(entry.id.clone()) {
                            models.push(entry.id);
                        }
                    }
                }
                Err(err) => last_error = Some(err),
            }
        }
    }

    if enabled_accounts == 0 {
        return Err(error_response(
            "账号池型渠道暂无启用账号：请先到「账号池」为该供应商添加或启用账号",
            StatusCode::BAD_REQUEST,
        ));
    }
    if models.is_empty() {
        return Err(error_response(
            &format!(
                "账号池目录拉取未取到模型：{}",
                last_error.unwrap_or_else(|| "该供应商没有可用的目录端点".to_string())
            ),
            StatusCode::BAD_GATEWAY,
        ));
    }
    // 并集按字典序返回：多账号/多渠道时结果稳定，避免每次刷新顺序抖动。
    models.sort();
    Ok((String::new(), models))
}

pub async fn handle_fetch_channel_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<FetchModelsRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let config = verify_admin(&state, &headers).await?;

    // 支持逗号分隔的多渠道 ID（批量拉取）；逐个 trim 后再查/写，
    // 否则 `"ch1, ch2"` 里带空格的 ID 会静默查不到。
    let ids: Vec<&str> = body
        .channel_id
        .split(',')
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .collect();
    // 存储渠道兜底源（批量拉取取首个 id）：body 里空着的字段从这里补齐。
    let stored_channel = ids.first().and_then(|cid| state.channel_store.get(cid));

    // 密钥：body 明文优先，空则从存储渠道解码。
    let api_key = if !body.api_key.is_empty() {
        body.api_key.clone()
    } else {
        stored_channel
            .as_ref()
            .map(|ch| ch.decode_api_key())
            .unwrap_or_default()
    };
    // 类型 / 地址：body 显式值优先，空则从存储渠道兜底；两者都给不出类型则 400
    // （`resolve_fetch_target` 的单测是本事故的根因回归护栏，见 SPEC §6.4）。
    let (channel_type, base_url) =
        resolve_fetch_target(&body.channel_type, &body.base_url, stored_channel.as_ref())
            .map_err(|message| error_response(message, StatusCode::BAD_REQUEST))?;

    // SSRF 防护（#17-① 收口）：本端点接受 body 任意 base_url 且会真实发起
    // 上游请求——是六面里最后一个没盖住的入口（渠道 save 时校验过，但这里
    // 的 body.base_url 可绕过渠道存储直连任意内网地址）。与新增/更新渠道
    // 同口径：默认拒绝内网/环回/元数据，allow_internal_upstream 显式放行。
    // **兜底后的地址同样要过守卫**（不能因从存储渠道兜底就绕过 SSRF 防护）。
    if !base_url.trim().is_empty() {
        if let Err(rej) =
            crate::net_guard::validate_outbound_url(&base_url, config.usage.allow_internal_upstream)
        {
            return Err(error_response(&rej.message(), StatusCode::BAD_REQUEST));
        }
    }

    let quirks = stored_channel
        .as_ref()
        .map(|ch| ch.quirks.clone())
        .unwrap_or_default();
    // 账号池型渠道：凭证与目录端点都在账号上，走账号池那条链（见下函数文档）。
    let (url, models) = if matches!(channel_type, crate::channel::ChannelType::Account) {
        fetch_account_channel_models(&state, &ids).await?
    } else {
        fetch_upstream_models(&state, channel_type, &base_url, &api_key, &quirks).await?
    };

    for cid in &ids {
        if state.channel_store.get(cid).is_some() {
            if let Err(e) = state
                .channel_store
                .save_discovered_models(cid, models.clone())
            {
                tracing::error!("Failed to persist discovered models for channel {cid}: {e}");
            }
        }
    }

    // ── 失效映射自动清理（与账号池目录同步同一条链，三重闸门）────────
    // 1. 请求方显式允许（cleanup，缺省 true）；
    // 2. 本轮**真实回源**拿到非空目录（fetch_upstream_models 失败在前面
    //    已经 Err 返回，能走到这里就是回源成功）；
    // 3. 存活集非空（冷启动态不清）。
    // 前端 ModelManage 已消费 removed_mappings 字段，此前后端缺省 0。
    let mut removed_mappings: Vec<(String, String)> = Vec::new();
    let cleanup_ran = body.cleanup && !models.is_empty();
    if cleanup_ran {
        let fresh: std::collections::HashSet<String> = models.iter().cloned().collect();
        let alive = crate::api::admin::account_sessions::stale_mapping_alive_set(&state, &fresh);
        if !alive.is_empty() {
            match state.model_mapper.prune_stale_mappings(&alive) {
                Ok(removed) if !removed.is_empty() => {
                    tracing::info!(
                        "渠道模型拉取后自动清理失效映射：{} 条 → {:?}",
                        removed.len(),
                        removed
                            .iter()
                            .map(|(a, t)| format!("{a}→{t}"))
                            .collect::<Vec<_>>()
                    );
                    removed_mappings = removed;
                }
                Ok(_) => {}
                Err(e) => {
                    tracing::error!("失效映射清理落盘失败：{e}");
                }
            }
        }
    }

    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "url": url,
            "models": models,
            "count": models.len(),
            // 自动清理结果（前端「获取模型」弹窗展示；cleanup_ran=false 表示闸门未通过）
            "removed_mappings": removed_mappings
                .iter()
                .map(|(alias, target)| serde_json::json!({ "alias": alias, "target": target }))
                .collect::<Vec<_>>(),
            "removed_mapping_count": removed_mappings.len(),
            "cleanup_ran": cleanup_ran,
        }
    })))
}

/// 拉取上游模型列表（按渠道类型走对应协议）。
///
/// 抽自 `handle_fetch_channel_models` 供 `handle_available_models` 懒加载复用：
/// 当渠道 `models` 与 `discovered_models` 均为空时，聊天页 /api/models/available
/// 会调此函数主动发现上游模型，写回 `discovered_models` 缓存，避免"留空=全部"
/// 渠道在聊天页一个模型都拉不到。
///
/// 返回 `(url, models)` 或 `Err(error_response)`。
pub async fn fetch_upstream_models(
    state: &AppState,
    channel_type: ChannelType,
    base_url: &str,
    api_key: &str,
    quirks: &crate::channel::ChannelQuirks,
) -> Result<(String, Vec<String>), (StatusCode, Json<Value>)> {
    // 复用 AppState 共享 http_client，避免每次新建 Client（连接池复用 + 减少开销）
    let client = state.http_client.clone();
    let (url, models) = match channel_type {
        crate::channel::ChannelType::OpenaiCompatible => {
            let raw_base = base_url.trim().trim_end_matches('/');
            if raw_base.is_empty() {
                return Err(error_response(
                    "base_url is required",
                    StatusCode::BAD_REQUEST,
                ));
            }
            // 与数据面（bridge::openai）同规则归一化：裸 host 自动补 /v1，
            // 否则 cf-ai-gw 这类 SPA 站点 /models 命中 fallback 返回 200 HTML，
            // 永远走不到 404 回退，模型拉取误报"non-JSON response"。
            let base = crate::bridge::openai::normalize_base_url(raw_base.to_string());
            let mut url = quirks.append_suffix(&format!("{base}/models"));
            let mut req = quirks.apply_headers(client.get(&url).bearer_auth(api_key));
            // 部分上游（如 OpenRouter /api 前缀）要求额外 /v1，若 /models 404 再试
            let resp = req.send().await;
            let resp = match resp {
                Ok(r) if r.status().as_u16() == 404 => {
                    url = quirks.append_suffix(&format!("{raw_base}/v1/models"));
                    req = quirks.apply_headers(client.get(&url).bearer_auth(api_key));
                    req.send().await.map_err(|e| {
                        error_response(&format!("Request failed: {e}"), StatusCode::BAD_GATEWAY)
                    })?
                }
                Ok(r) => r,
                Err(e) => {
                    return Err(error_response(
                        &format!("Request failed: {e}"),
                        StatusCode::BAD_GATEWAY,
                    ));
                }
            };
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            if status == 401 || status == 403 {
                return Err(error_response(
                    &format!("Auth failed: HTTP {status} (invalid api key?)"),
                    StatusCode::BAD_REQUEST,
                ));
            }
            if !(200..300).contains(&status) {
                return Err(error_response(
                    &format!("Upstream returned HTTP {status}"),
                    StatusCode::BAD_GATEWAY,
                ));
            }
            let json: serde_json::Value = serde_json::from_str(&text).map_err(|_| {
                error_response(
                    "Upstream returned non-JSON response",
                    StatusCode::BAD_GATEWAY,
                )
            })?;
            let models: Vec<String> = json
                .get("data")
                .and_then(|d| d.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| m.get("id").and_then(|i| i.as_str()).map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            (url, models)
        }
        crate::channel::ChannelType::Anthropic => {
            let base = base_url.trim().trim_end_matches('/');
            if base.is_empty() {
                return Err(error_response(
                    "base_url is required",
                    StatusCode::BAD_REQUEST,
                ));
            }
            let url = quirks.append_suffix(&format!("{base}/v1/models"));
            let resp = quirks
                .apply_headers(
                    client
                        .get(&url)
                        .header("x-api-key", api_key)
                        .header("anthropic-version", "2023-06-01"),
                )
                .send()
                .await
                .map_err(|e| {
                    error_response(&format!("Request failed: {e}"), StatusCode::BAD_GATEWAY)
                })?;
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            if status == 401 || status == 403 {
                return Err(error_response(
                    &format!("Auth failed: HTTP {status} (invalid api key?)"),
                    StatusCode::BAD_REQUEST,
                ));
            }
            if !(200..300).contains(&status) {
                return Err(error_response(
                    &format!("Upstream returned HTTP {status}"),
                    StatusCode::BAD_GATEWAY,
                ));
            }
            let json: serde_json::Value = serde_json::from_str(&text).map_err(|_| {
                error_response(
                    "Upstream returned non-JSON response",
                    StatusCode::BAD_GATEWAY,
                )
            })?;
            let models: Vec<String> = json
                .get("data")
                .and_then(|d| d.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| m.get("id").and_then(|i| i.as_str()).map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            (url, models)
        }
        crate::channel::ChannelType::Cloudflare => {
            // Cloudflare 渠道：走 cf-ai-gw Worker（Binding 架构）
            let worker_url = if !base_url.trim().is_empty() {
                base_url.trim().trim_end_matches('/').to_string()
            } else {
                state
                    .config_manager
                    .get()
                    .await
                    .cf_binding_url
                    .trim()
                    .trim_end_matches('/')
                    .to_string()
            };
            let url = format!("{worker_url}/v1/models");
            let mut req = client.get(&url);
            if !api_key.is_empty() {
                req = req.bearer_auth(api_key);
            }
            let resp = req.send().await.map_err(|e| {
                error_response(&format!("Request failed: {e}"), StatusCode::BAD_GATEWAY)
            })?;
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            if status == 401 || status == 403 {
                return Err(error_response(
                    &format!("Auth failed: HTTP {status} (invalid api key?)"),
                    StatusCode::BAD_REQUEST,
                ));
            }
            if !(200..300).contains(&status) {
                return Err(error_response(
                    &format!("Upstream returned HTTP {status}"),
                    StatusCode::BAD_GATEWAY,
                ));
            }
            let json: serde_json::Value = serde_json::from_str(&text).map_err(|_| {
                error_response(
                    "Upstream returned non-JSON response",
                    StatusCode::BAD_GATEWAY,
                )
            })?;
            let models: Vec<String> = json
                .get("data")
                .and_then(|d| d.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| m.get("id").and_then(|i| i.as_str()).map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            (url, models)
        }
        crate::channel::ChannelType::Gemini => {
            // Google Gemini 模型发现：GET {base_url}/models，用 x-goog-api-key 鉴权
            // 响应格式：{models: [{name: "models/gemini-pro", ...}]}
            let base = base_url.trim().trim_end_matches('/');
            let base = if base.is_empty() {
                "https://generativelanguage.googleapis.com/v1beta"
            } else {
                base
            };
            let url = format!("{base}/models");
            let resp = client
                .get(&url)
                .header("x-goog-api-key", api_key)
                .send()
                .await
                .map_err(|e| {
                    error_response(&format!("Request failed: {e}"), StatusCode::BAD_GATEWAY)
                })?;
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            if status == 401 || status == 403 {
                return Err(error_response(
                    &format!("Auth failed: HTTP {status} (invalid api key?)"),
                    StatusCode::BAD_REQUEST,
                ));
            }
            if !(200..300).contains(&status) {
                return Err(error_response(
                    &format!("Upstream returned HTTP {status}"),
                    StatusCode::BAD_GATEWAY,
                ));
            }
            let json: serde_json::Value = serde_json::from_str(&text).map_err(|_| {
                error_response(
                    "Upstream returned non-JSON response",
                    StatusCode::BAD_GATEWAY,
                )
            })?;
            // Gemini 响应：{models: [{name: "models/gemini-pro", ...}]}
            // 提取 name 字段并去掉 "models/" 前缀
            let models: Vec<String> = json
                .get("models")
                .and_then(|d| d.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| {
                            m.get("name")
                                .and_then(|i| i.as_str())
                                .map(|s| s.strip_prefix("models/").unwrap_or(s).to_string())
                        })
                        .collect()
                })
                .unwrap_or_default();
            (url, models)
        }
        crate::channel::ChannelType::Vertex => {
            // Vertex AI：服务账号 JSON → OAuth，再列 publisher models。
            // 端点：GET {api_base}/publishers/google/models?pageSize=100
            // 响应：{publisherModels: [{name: "publishers/google/models/gemini-2.5-flash", ...}]}
            let creds =
                crate::bridge::vertex_auth::parse_service_account(api_key).map_err(|e| {
                    error_response(&format!("Vertex 渠道：{e}"), StatusCode::BAD_REQUEST)
                })?;
            let project = if quirks.vertex_project.trim().is_empty() {
                creds.project_id.trim().to_string()
            } else {
                quirks.vertex_project.trim().to_string()
            };
            if project.is_empty() {
                return Err(error_response(
                    "Vertex 渠道需要 Project ID（表单或服务账号 JSON 的 project_id）",
                    StatusCode::BAD_REQUEST,
                ));
            }
            let token = crate::bridge::vertex_auth::access_token(&creds, &client)
                .await
                .map_err(|e| error_response(&e, StatusCode::BAD_GATEWAY))?;
            let base =
                crate::bridge::vertex_auth::api_base(base_url, &project, &quirks.vertex_location);
            let url = format!("{base}/publishers/google/models?pageSize=100");
            let resp = client
                .get(&url)
                .bearer_auth(&token)
                .header("x-goog-user-project", &project)
                .send()
                .await
                .map_err(|e| {
                    error_response(&format!("Request failed: {e}"), StatusCode::BAD_GATEWAY)
                })?;
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            if status == 401 || status == 403 {
                return Err(error_response(
                    &format!("Auth failed: HTTP {status} (invalid service account / project?)"),
                    StatusCode::BAD_REQUEST,
                ));
            }
            if !(200..300).contains(&status) {
                return Err(error_response(
                    &format!("Upstream returned HTTP {status}"),
                    StatusCode::BAD_GATEWAY,
                ));
            }
            let json: serde_json::Value = serde_json::from_str(&text).map_err(|_| {
                error_response(
                    "Upstream returned non-JSON response",
                    StatusCode::BAD_GATEWAY,
                )
            })?;
            let models: Vec<String> = json
                .get("publisherModels")
                .and_then(|d| d.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| {
                            m.get("name").and_then(|n| n.as_str()).map(|s| {
                                s.rsplit_once("/models/")
                                    .map(|(_, model)| model.to_string())
                                    .unwrap_or_else(|| s.to_string())
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            (url, models)
        }
        crate::channel::ChannelType::Zai => {
            // 智谱 AI（Z.AI）模型发现：智谱 AI 无公开 models 列表端点，
            // 返回常见 GLM 模型作为候选列表（管理员可手动调整）。
            let base = base_url.trim().trim_end_matches('/');
            let base = if base.is_empty() {
                "https://api.z.ai/api/v2"
            } else {
                base
            };
            let url = format!("{base}/models");
            // 智谱 AI 常见模型列表（无上游 API 可拉取，硬编码候选）
            let models: Vec<String> = vec![
                "glm-4-plus".to_string(),
                "glm-4-flash".to_string(),
                "glm-4-long".to_string(),
                "glm-4-air".to_string(),
                "glm-4-airx".to_string(),
                "glm-5".to_string(),
            ];
            (url, models)
        }
        crate::channel::ChannelType::Account => {
            // 账号型渠道无渠道级凭证：模型由渠道显式声明，逐号发现走账号测试端点
            return Err(error_response(
                "account channel has no channel-level credential; declare models instead",
                StatusCode::BAD_REQUEST,
            ));
        }
        crate::channel::ChannelType::Plugin => {
            // 插件渠道的模型发现经插件 RPC（models.list），渠道级直拉不适用：
            // 模型需管理员显式声明
            return Err(error_response(
                "plugin channel has no channel-level model discovery; declare models instead",
                StatusCode::BAD_REQUEST,
            ));
        }
    };
    Ok((url, models))
}

// ── 渠道对话调试（Chat Tester）────────────────────────────────────────
// 在渠道管理页直接向某个渠道发起对话，验证上游能否正常出字。
// 与 /v1/chat/completions 走完整鉴权/计费链路不同，这里仅校验管理员，
// 并让前端自由选择协议（openai / anthropic）、模型与消息历史。

pub async fn handle_list_prices(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let prices = state.pricing_store.list_prices();
    Ok(Json(serde_json::json!({ "success": true, "data": prices })))
}

/// legacy 写入口的共享实现（POST `/api/prices` 与 PUT `/api/prices/:model`）：
/// 走 `apply_price_request`（canonical 归一 / 数值校验 / official 三态 /
/// listed 与 created_at 保留），与主入口 `/api/pricing`、`/api/models/price`
/// 同逻辑（审计 PP-03：此前直接 `body.to_model_price` 后落盘，四类防护全绕过）。
async fn legacy_upsert_price(
    state: AppState,
    headers: HeaderMap,
    body: PriceRequest,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    // 改动前快照（审计 PP-08）。
    let before = state
        .pricing_store
        .get_price(&body.model_name)
        .and_then(|p| serde_json::to_value(p).ok());
    let price = apply_price_request(&state.pricing_store, &body)
        .map_err(|msg| error_response(&msg, StatusCode::BAD_REQUEST))?;
    match state.pricing_store.upsert_price(price) {
        Ok(p) => {
            let admin_id = admin_id_from_session(&state, &headers).await;
            record_audit(
                &state,
                &admin_id,
                "price.upsert",
                &p.model_name,
                before,
                serde_json::to_value(&p).ok(),
            );
            Ok(Json(serde_json::json!({ "success": true, "data": p })))
        }
        Err(e) => Err(error_response(
            &format!("Failed to save price: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
    }
}

pub async fn handle_upsert_price(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<PriceRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    legacy_upsert_price(state, headers, body).await
}

pub async fn handle_upsert_price_by_model(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(model): Path<String>,
    Json(mut body): Json<PriceRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    body.model_name = model;
    legacy_upsert_price(state, headers, body).await
}

pub async fn handle_delete_price(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(model): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    // 与主入口同口径：大小写不敏感定位实际存储键后再精确删除
    // （`get_price` 不区分大小写、`delete_price` 精确删除）。
    let canonical = state
        .pricing_store
        .get_price(&model)
        .map(|p| p.model_name)
        .unwrap_or(model);
    let before = state
        .pricing_store
        .get_price(&canonical)
        .and_then(|p| serde_json::to_value(p).ok());
    match state.pricing_store.delete_price(&canonical) {
        Ok(_) => {
            let admin_id = admin_id_from_session(&state, &headers).await;
            record_audit(&state, &admin_id, "price.remove", &canonical, before, None);
            Ok(Json(serde_json::json!({ "success": true, "data": null })))
        }
        Err(e) => Err(error_response(
            &format!("Failed to delete price: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
    }
}

pub async fn handle_get_ratios(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let ratios = state.pricing_store.get_ratios();
    Ok(Json(serde_json::json!({ "success": true, "data": ratios })))
}

pub async fn handle_update_ratios(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<RatioConfig>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    // 审计（PP-08）：倍率变更直接影响实付价，留 before/after 快照。
    let before = serde_json::to_value(state.pricing_store.get_ratios()).ok();
    match state.pricing_store.update_ratios(body) {
        Ok(r) => {
            let admin_id = admin_id_from_session(&state, &headers).await;
            record_audit(
                &state,
                &admin_id,
                "ratio.update",
                "ratio_config",
                before,
                serde_json::to_value(&r).ok(),
            );
            Ok(Json(serde_json::json!({ "success": true, "data": r })))
        }
        Err(e) => Err(error_response(
            &format!("Failed to update ratios: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
    }
}

// ============================================================
// 用户分组管理（功能 2 - 核心数据层）
// ============================================================

#[derive(Debug, Deserialize)]
pub struct GroupRequest {
    pub name: String,
    #[serde(default = "default_group_ratio")]
    pub ratio: f64,
    #[serde(default)]
    pub allowed_models: Option<Vec<String>>,
    #[serde(default)]
    pub description: String,
}

fn default_group_ratio() -> f64 {
    1.0
}

impl GroupRequest {
    fn to_user_group(&self) -> UserGroup {
        let now = chrono::Utc::now().timestamp();
        UserGroup {
            name: self.name.clone(),
            ratio: self.ratio,
            allowed_models: self.allowed_models.clone(),
            description: self.description.clone(),
            created_at: now,
            updated_at: now,
        }
    }
}

pub async fn handle_list_groups(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let groups = state.user_group_store.list();
    Ok(Json(serde_json::json!({ "success": true, "data": groups })))
}

pub async fn handle_upsert_group(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<GroupRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let group = body.to_user_group();
    match state.user_group_store.upsert(group) {
        Ok(g) => Ok(Json(serde_json::json!({ "success": true, "data": g }))),
        Err(e) => Err(error_response(
            &format!("Failed to save group: {e}"),
            StatusCode::BAD_REQUEST,
        )),
    }
}

pub async fn handle_upsert_group_by_name(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
    Json(mut body): Json<GroupRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    body.name = name;
    let group = body.to_user_group();
    match state.user_group_store.upsert(group) {
        Ok(g) => Ok(Json(serde_json::json!({ "success": true, "data": g }))),
        Err(e) => Err(error_response(
            &format!("Failed to save group: {e}"),
            StatusCode::BAD_REQUEST,
        )),
    }
}

pub async fn handle_delete_group(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    match state.user_group_store.remove(&name) {
        Ok(_) => Ok(Json(serde_json::json!({ "success": true, "data": null }))),
        Err(e) => Err(error_response(
            &format!("Failed to delete group: {e}"),
            StatusCode::BAD_REQUEST,
        )),
    }
}

// ============================================================
// 日志与审计 API（功能 1）
// ============================================================

pub async fn handle_get_ratelimit_config(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let cfg = state.rate_limiter.config();
    Ok(Json(serde_json::json!({ "success": true, "data": cfg })))
}

pub async fn handle_update_ratelimit_config(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<crate::ratelimit::RateLimitConfig>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    match state.rate_limiter.update_config(body) {
        Ok(cfg) => {
            let admin_id = admin_id_from_session(&state, &headers).await;
            record_audit(
                &state,
                &admin_id,
                "update",
                "ratelimit:config",
                None,
                Some(serde_json::json!(cfg.clone())),
            );
            Ok(Json(serde_json::json!({ "success": true, "data": cfg })))
        }
        Err(e) => Err(error_response(
            &format!("Failed to update ratelimit config: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
    }
}

// ============================================================
// 数据看板增强 API（功能 4）
// ============================================================

/// 用户消费 Top 榜（管理员视角）。
///
/// - 默认 30 天，1–365 天（原「最大 90」为双夹 bug，已统一）。
/// - 聚合闸门开启时读按天聚合（与明细规模脱钩）；否则回退全量现算。
/// - `__other__` 长尾组（超出 by_user cap 的用户并组，无单一身份）不进
///   Top 榜——与现口径一致：cap 之外用户单体消费极低，本就无法进前 20。
pub async fn handle_user_ranking(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DashboardQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let (from, to, from_ts) = resolve_window(q.days, q.start.as_deref(), q.end.as_deref());
    let to_ts_end = super::dashboard::date_start_ts(&to) + 86_400 - 1;
    let ranking: Vec<(String, u64, i64, u64)> = if state.log_store.daily.agg_available() {
        let rows = state.log_store.daily.load_range(&from, &to);
        // merge_users 已按 cost 降序（user_ranking 现主排口径）。
        crate::log::daily_agg::merge_users(&rows)
            .into_iter()
            .filter(|u| u.id != crate::log::daily_agg::OTHER)
            .map(|u| (u.id, u.count, u.cost, u.tokens))
            .collect()
    } else {
        let logs = state.log_store.requests.list_all();
        let mut by_user: HashMap<String, (u64, i64, u64)> = HashMap::new();
        for l in &logs {
            if l.created_at < from_ts || l.created_at > to_ts_end {
                continue;
            }
            if let Some(uid) = &l.user_id {
                let entry = by_user.entry(uid.clone()).or_insert((0, 0, 0));
                entry.0 += 1;
                entry.1 += l.cost;
                entry.2 += l.input_tokens + l.output_tokens;
            }
        }
        let mut ranking: Vec<(String, u64, i64, u64)> = by_user
            .into_iter()
            .map(|(uid, (count, cost, tokens))| (uid, count, cost, tokens))
            .collect();
        ranking.sort_by_key(|b| std::cmp::Reverse(b.2));
        ranking
    };
    let data: Vec<Value> = ranking
        .into_iter()
        .take(20)
        .map(|(uid, count, cost, tokens)| {
            let email = state
                .user_store
                .get_by_id(&uid)
                .map(|u| u.email)
                .unwrap_or_else(|| uid.clone());
            serde_json::json!({ "user_id": uid, "email": email, "count": count, "cost": cost, "tokens": tokens })
        })
        .collect();
    Ok(Json(serde_json::json!({ "success": true, "data": data })))
}

pub async fn handle_channel_health(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DashboardQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let (from, to, from_ts) = resolve_window(q.days, q.start.as_deref(), q.end.as_deref());
    let to_ts_end = super::dashboard::date_start_ts(&to) + 86_400 - 1;
    let channels = state.channel_store.list();
    let mut by_channel: HashMap<String, (u64, u64, u64)> = HashMap::new();
    if state.log_store.daily.agg_available() {
        let rows = state.log_store.daily.load_range(&from, &to);
        for c in crate::log::daily_agg::merge_channels(&rows) {
            // channel_id=None 的流量归 __other__，无法 join 渠道表——跳过
            //（与现口径一致：现算路径本就只统计 Some(channel_id)）。
            if c.id == crate::log::daily_agg::OTHER {
                continue;
            }
            by_channel.insert(c.id, (c.count, c.successful, c.latency_sum));
        }
    } else {
        let logs = state.log_store.requests.list_all();
        for l in &logs {
            if l.created_at < from_ts || l.created_at > to_ts_end {
                continue;
            }
            if let Some(cid) = &l.channel_id {
                let entry = by_channel.entry(cid.clone()).or_insert((0, 0, 0));
                entry.0 += 1;
                if l.status_code < 400 {
                    entry.1 += 1;
                }
                entry.2 += l.latency_ms;
            }
        }
    }
    // 批次6：补充断路器状态与健康追踪快照（巡检同款信号源）
    let cb = state.channel_store.circuit_breaker();
    let data: Vec<Value> = channels
        .iter()
        .map(|ch| {
            let (total, success, total_latency) =
                by_channel.get(&ch.id).copied().unwrap_or((0, 0, 0));
            let success_rate = if total > 0 {
                (success as f64 / total as f64) * 100.0
            } else {
                0.0
            };
            let avg_latency = total_latency.checked_div(total).unwrap_or(0);
            let breaker = cb.get_state(&ch.id);
            let health = state
                .channel_store
                .health_tracker()
                .get_health(&ch.id)
                .map(|h| {
                    serde_json::json!({
                        "error_rate": h.overall_error_rate,
                        "avg_latency_ms": h.overall_avg_latency_ms,
                        "auth_ok": h.auth_ok,
                        "last_error": h.last_error,
                    })
                })
                .unwrap_or(serde_json::Value::Null);
            serde_json::json!({
                "id": ch.id,
                "name": ch.name,
                "status": ch.status,
                "last_error": ch.last_error,
                "total_requests": total,
                "success_rate": success_rate,
                "avg_latency_ms": avg_latency,
                "circuit_breaker": breaker,
                "health": health,
            })
        })
        .collect();
    Ok(Json(serde_json::json!({ "success": true, "data": data })))
}

/// POST /api/channels/:id/reset-circuit - 手动重置渠道断路器（管理面用）
pub async fn handle_reset_channel_circuit(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    if state.channel_store.get(&id).is_none() {
        return Err(error_response("Channel not found", StatusCode::NOT_FOUND));
    }
    state.channel_store.circuit_breaker().reset(&id);
    // 一并重置健康追踪状态，让渠道恢复后重新统计
    state.channel_store.health_tracker().reset(&id);
    Ok(Json(serde_json::json!({
        "success": true,
        "data": { "message": "Circuit breaker reset" }
    })))
}

pub async fn handle_realtime(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let now = chrono::Utc::now().timestamp();
    let window_secs = 5 * 60;
    let start = now - window_secs;
    // 键区间读近 5 分钟（含两端）：原实现 `list_all()` 全键枚举 + 全量
    // 反序列化，只为筛出窗口内的几十/几百条 —— 保留量 10 万时是纯浪费。
    let (recent, _sampled) = state
        .log_store
        .requests
        .list_window(start, now, usize::MAX)
        .map_err(|e| {
            error_response(
                &format!("读取实时窗口失败: {e}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
    let total = recent.len() as u64;
    let errors = recent.iter().filter(|l| l.status_code >= 400).count() as u64;
    let total_latency: u64 = recent.iter().map(|l| l.latency_ms).sum();
    let avg_latency = total_latency.checked_div(total).unwrap_or(0);
    let qps = total as f64 / window_secs as f64;
    let error_rate = if total > 0 {
        (errors as f64 / total as f64) * 100.0
    } else {
        0.0
    };
    // 近 5 分钟窗口内的去重活跃用户 / 渠道计数（仪表盘「活跃用户/活跃渠道」卡
    // 的真实口径——此前前端拿用户 Top 榜长度冒充，榜长度与活跃数是两回事）
    let active_users = recent
        .iter()
        .filter_map(|l| l.user_id.as_deref())
        .collect::<std::collections::HashSet<_>>()
        .len() as u64;
    let active_channels = recent
        .iter()
        .filter_map(|l| l.channel_id.as_deref())
        .collect::<std::collections::HashSet<_>>()
        .len() as u64;
    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "window_secs": window_secs,
            "total_requests": total,
            "qps": qps,
            "avg_latency_ms": avg_latency,
            "error_rate": error_rate,
            "errors": errors,
            "active_users": active_users,
            "active_channels": active_channels,
        }
    })))
}

// ============================================================
// 通知系统 API（Telegram + SMTP）
// ============================================================

/// GET /api/notify/config - 获取通知配置（敏感字段脱敏）
pub async fn handle_alert_rules_list(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    let rules = state.alert_evaluator.lock().rules().to_vec();
    Ok(Json(serde_json::json!({ "success": true, "data": rules })))
}

#[derive(Debug, Deserialize)]
pub struct UpdateAlertRulesRequest {
    /// 全量替换规则集
    pub rules: Vec<crate::notify::alert::AlertRule>,
}

/// PUT /api/alerts/rules - 更新告警规则集（全量替换 + 持久化）
pub async fn handle_alert_rules_update(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<UpdateAlertRulesRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    if body.rules.is_empty() {
        return Err(error_response(
            "规则集不能为空（如需禁用请设置 enabled=false）",
            StatusCode::BAD_REQUEST,
        ));
    }
    let count = body.rules.len();
    {
        let mut ev = state.alert_evaluator.lock();
        ev.set_rules(body.rules);
        ev.persist_rules(&state.alert_store);
    }
    Ok(Json(serde_json::json!({
        "success": true,
        "data": { "updated": count }
    })))
}

/// GET /api/alerts/active - 当前活跃告警（静默期跟踪表）
pub async fn handle_alerts_active(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    let alerts = state.alert_evaluator.lock().active_alerts();
    Ok(Json(serde_json::json!({ "success": true, "data": alerts })))
}

#[derive(Debug, Deserialize)]
pub struct ResolveAlertRequest {
    /// 活跃告警 id（GET /api/alerts/active 返回）
    pub id: String,
}

/// POST /api/alerts/resolve - 标记活跃告警已处理（移入历史并记 resolved_at）
pub async fn handle_alert_resolve(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ResolveAlertRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    match state.alert_evaluator.lock().resolve_by_id(&body.id) {
        Some(a) => Ok(Json(serde_json::json!({
            "success": true,
            "data": { "resolved": a.id, "message": a.message }
        }))),
        None => Err(crate::api::admin::common::error_response(
            "未找到该活跃告警（可能已被解决或不存在）",
            StatusCode::NOT_FOUND,
        )),
    }
}

/// GET /api/alerts/history - 告警触发历史（最新在前，环形 500 条）
#[derive(Debug, Deserialize)]
pub struct AlertHistoryQuery {
    /// 限制返回条数（默认 100，上限 500）
    pub limit: Option<usize>,
}

pub async fn handle_alerts_history(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<AlertHistoryQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    let limit = q
        .limit
        .unwrap_or(100)
        .min(crate::notify::alert::ALERT_HISTORY_LIMIT);
    let history: Vec<_> = state
        .alert_evaluator
        .lock()
        .history()
        .iter()
        .take(limit)
        .cloned()
        .collect();
    Ok(Json(serde_json::json!({
        "success": true,
        "data": { "total": history.len(), "items": history }
    })))
}

#[derive(Debug, Deserialize)]
pub struct AlertTestRequest {
    /// 模拟的告警类型 kind（如 "memory_high"）
    pub kind: Option<String>,
    /// 模拟的当前值
    pub value: Option<u64>,
}

/// POST /api/alerts/test - 手动触发一条测试告警（走完整分发链路）
pub async fn handle_alert_test(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<AlertTestRequest>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    let (Json(b),) = match body {
        Some(j) => (j,),
        None => (Json(AlertTestRequest {
            kind: None,
            value: None,
        }),),
    };
    let kind = match b.kind.as_deref() {
        Some("channel_failure") => crate::notify::alert::AlertKind::ChannelFailure {
            channel_id: "test-channel".into(),
        },
        Some("channel_high_latency") => crate::notify::alert::AlertKind::ChannelHighLatency {
            channel_id: "test-channel".into(),
        },
        Some("channel_quota_low") => crate::notify::alert::AlertKind::ChannelQuotaLow {
            channel_id: "test-channel".into(),
        },
        Some("memory_high") | None => crate::notify::alert::AlertKind::MemoryHigh,
        Some("queue_backlog") => crate::notify::alert::AlertKind::QueueBacklog,
        Some("user_quota_exhausted") => crate::notify::alert::AlertKind::UserQuotaExhausted {
            user_id: "test-user".into(),
        },
        Some("abnormal_traffic") => crate::notify::alert::AlertKind::AbnormalTraffic,
        Some("cost_anomaly") => crate::notify::alert::AlertKind::CostAnomaly,
        Some(other) => {
            return Err(error_response(
                &format!("未知告警类型: {other}"),
                StatusCode::BAD_REQUEST,
            ));
        }
    };
    let value = b.value.unwrap_or(99);
    let alert = {
        let mut ev = state.alert_evaluator.lock();
        let alert = ev.evaluate(&kind, value);
        if alert.is_some() {
            ev.persist_history(&state.alert_store);
        }
        alert
    };
    match alert {
        Some(a) => {
            // 走完整分发（Telegram/Email/Slack/Webhook）
            let level_str = a.level.as_str();
            state
                .notify_service
                .notify_spawn(crate::notify::NotifyEvent::AlertTriggered {
                    level: level_str.to_string(),
                    message: a.message.clone(),
                });
            let cfg = state.notify_service.get_config().await;
            if cfg.slack_ready() {
                let _ = state.notify_service.send_slack(level_str, &a.message).await;
            }
            if cfg.webhook_ready() {
                let payload = serde_json::json!({
                    "source": "aigx",
                    "event": "test",
                    "level": level_str,
                    "message": a.message,
                    "triggered_at": chrono::Utc::now().to_rfc3339(),
                });
                let _ = state.notify_service.send_webhook(&payload).await;
            }
            Ok(Json(serde_json::json!({
                "success": true,
                "data": { "triggered": true, "message": a.message }
            })))
        }
        None => Ok(Json(serde_json::json!({
            "success": true,
            "data": { "triggered": false, "message": "低于阈值或处于静默期，未触发" }
        }))),
    }
}
pub async fn handle_stripe_topup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let user = match verify_user(&state, &headers).await {
        Ok(u) => u,
        Err(e) => return e.into_response(),
    };
    let stripe = &state.stripe_client;
    if !stripe.config().ready() {
        return error_response("Stripe is not configured", StatusCode::BAD_REQUEST).into_response();
    }
    let amount = body.get("amount").and_then(|v| v.as_i64()).unwrap_or(0);
    // 上限 clamp：amount_cents = amount * 100 有 i64 溢出风险（> 9.2×10^16
    // 美元即溢出，溢出后金额可能变负引发计费错乱）；正常充值不会到这个量级，
    // 直接拒绝即可
    if amount <= 0 || amount > 10_000_000 {
        return error_response(
            "amount must be positive and reasonable",
            StatusCode::BAD_REQUEST,
        )
        .into_response();
    }
    let config = state.config_manager.get().await;
    let callback = callback_address(&state, &config);
    let success_url = if !stripe.config().success_url.is_empty() {
        stripe.config().success_url.clone()
    } else {
        format!("{}{}", callback, "/api/user/stripe/return")
    };
    let cancel_url = if !stripe.config().cancel_url.is_empty() {
        stripe.config().cancel_url.clone()
    } else {
        format!("{}{}", callback, "/api/user/stripe/cancel")
    };
    let trade_no = user::new_trade_no("STP", &user.id);
    let amount_cents = amount * 100;
    // 配额换算与 Epay 对齐：quota = amount × epay.price（充值倍率）。
    // 原实现写死 1 美元 = 10000 单位，与 Epay 的 1 元 = price 单位口径
    // 不一致，两个支付渠道充值等值金额入账配额不同。
    // 配额单位是「额度」：再 ×200（1 元 = 200 额度）。
    let quota = (amount as f64 * config.epay.quota_per_yuan()).round() as i64;

    let order = crate::payment::TopUpOrder {
        trade_no: trade_no.clone(),
        user_id: user.id.clone(),
        amount,
        money: amount as f64,
        quota,
        payment_method: "stripe".into(),
        status: "pending".into(),
        create_time: chrono::Utc::now().timestamp(),
        paid_time: None,
    };
    if let Err(e) = state.order_store.insert(&order) {
        tracing::error!("Failed to create stripe order: {e}");
        return error_response("Failed to create order", StatusCode::INTERNAL_SERVER_ERROR)
            .into_response();
    }
    let params = crate::payment::stripe::CheckoutParams {
        trade_no: trade_no.clone(),
        user_id: user.id.clone(),
        amount_cents,
        quota,
        success_url,
        cancel_url,
    };
    match stripe.create_checkout_session(params).await {
        Ok(session) => Json(serde_json::json!({
            "success": true,
            "session_id": session.id,
            "url": session.url,
            "trade_no": trade_no,
        }))
        .into_response(),
        Err(e) => {
            tracing::error!("Stripe checkout failed: {e}");
            error_response(&e.to_string(), StatusCode::BAD_GATEWAY).into_response()
        }
    }
}

/// POST /api/user/stripe/webhook — Stripe Webhook 回调
pub async fn handle_stripe_webhook(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let stripe = &state.stripe_client;
    if !stripe.config().webhook_ready() {
        return error_response("Stripe webhook is not configured", StatusCode::BAD_REQUEST)
            .into_response();
    }
    let sig_header = match headers
        .get("stripe-signature")
        .and_then(|v| v.to_str().ok())
    {
        Some(s) => s.to_string(),
        None => {
            return error_response("Missing stripe-signature header", StatusCode::BAD_REQUEST)
                .into_response()
        }
    };
    let event = match stripe.verify_webhook(&body, &sig_header) {
        Ok(e) => e,
        Err(e) => {
            tracing::warn!("Stripe webhook verification failed: {e}");
            return error_response("Invalid webhook signature", StatusCode::BAD_REQUEST)
                .into_response();
        }
    };
    // Only process checkout.session.completed
    if event.event_type != "checkout.session.completed" {
        return Json(serde_json::json!({"received": true})).into_response();
    }
    let obj = &event.data.object;
    if !obj.is_paid() {
        return Json(serde_json::json!({"received": true, "status": "unpaid"})).into_response();
    }
    let trade_no = match obj.trade_no() {
        Some(t) => t,
        None => {
            return error_response("No trade_no in event", StatusCode::BAD_REQUEST).into_response()
        }
    };
    // Atomically complete the order and credit quota
    match state.order_store.complete_if_pending(&trade_no) {
        Some(order) => {
            if let Err(e) = state.user_store.add_quota(&order.user_id, order.quota) {
                tracing::error!("Failed to add quota for order {}: {e}", trade_no);
                // S2：入账失败必须把订单放回 pending。否则回调重放时
                // `complete_if_pending` 因状态已是 paid 返回 None，订单将永久
                // 不入账。reopen 成功后等待 Stripe 重试即可补单。
                if let Err(reopen_err) = state.order_store.reopen(&trade_no) {
                    tracing::error!(
                        "Failed to reopen order {} after add_quota failure: {reopen_err}",
                        trade_no
                    );
                }
                return error_response("Failed to add quota", StatusCode::INTERNAL_SERVER_ERROR)
                    .into_response();
            }
            tracing::info!(
                "Stripe payment completed: order={}, user={}, quota={}",
                trade_no,
                order.user_id,
                order.quota
            );
            state
                .notify_service
                .notify_spawn(crate::notify::NotifyEvent::PaymentSuccess {
                    user_email: order.user_id.clone(),
                    amount: order.amount as f64,
                    quota: order.quota,
                });
            Json(serde_json::json!({"received": true, "completed": true})).into_response()
        }
        None => {
            // Already processed or doesn't exist ? idempotent success
            Json(serde_json::json!({"received": true, "already_processed": true})).into_response()
        }
    }
}

// ────────────────────────────────────────────────────────────────

/// GET /api-docs/openapi.json — OpenAPI 文档（需要管理员会话）
///
/// S4：原先匿名可读。改为 `verify_admin` 鉴权，避免向未认证访客暴露
/// 全部管理/数据面接口清单与参数结构。若存在对外集成方依赖匿名读取，
/// 需按报告说明回退或另设公开只读端点。
pub async fn handle_openapi_json(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let version = env!("CARGO_PKG_VERSION");
    Ok(Json(serde_json::json!({
        "openapi": "3.0.3",
        "info": {
            "title": "AIGX API",
            "description": "AIGX — OpenAI-compatible AI gateway with multi-account Cloudflare Workers AI and Epay support",
            "version": version,
            "contact": {
                "name": "AIGX Team",
                "url": "https://github.com/AIGX"
            }
        },
        "servers": [{ "url": "/", "description": "Current server" }],
        "components": {
            "securitySchemes": {
                "bearerAuth": {
                    "type": "http",
                    "scheme": "bearer",
                    "bearerFormat": "JWT",
                    "description": "Session token via Authorization: Bearer {token}"
                }
            },
            "schemas": {
                "ErrorResponse": {
                    "type": "object",
                    "properties": {
                        "success": { "type": "boolean", "example": false },
                        "error": { "type": "string" }
                    }
                },
                "LoginRequest": {
                    "type": "object",
                    "required": ["email", "password"],
                    "properties": {
                        "email": { "type": "string" },
                        "password": { "type": "string" }
                    }
                },
                "RegisterRequest": {
                    "type": "object",
                    "required": ["email", "password"],
                    "properties": {
                        "email": { "type": "string" },
                        "password": { "type": "string" },
                        "username": { "type": "string" }
                    }
                },
                "ChatCompletionRequest": {
                    "type": "object",
                    "required": ["model", "messages"],
                    "properties": {
                        "model": { "type": "string" },
                        "messages": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "role": { "type": "string", "enum": ["system", "user", "assistant"] },
                                    "content": { "type": "string" }
                                }
                            }
                        },
                        "temperature": { "type": "number" },
                        "max_tokens": { "type": "integer" },
                        "stream": { "type": "boolean", "default": false }
                    }
                }
            }
        },
        "paths": {
            "/api/auth/login": {
                "post": {
                    "tags": ["Authentication"],
                    "summary": "用户登录",
                    "requestBody": { "required": true, "content": { "application/json": { "schema": { "$ref": "#/components/schemas/LoginRequest" } } } },
                    "responses": { "200": { "description": "登录成功" }, "401": { "description": "认证失败" } }
                }
            },
            "/api/auth/register": {
                "post": {
                    "tags": ["Authentication"],
                    "summary": "用户注册",
                    "requestBody": { "required": true, "content": { "application/json": { "schema": { "$ref": "#/components/schemas/RegisterRequest" } } } },
                    "responses": { "200": { "description": "注册成功" }, "409": { "description": "用户名已存在" } }
                }
            },
            "/api/auth/forgot-password": {
                "post": {
                    "tags": ["Authentication"],
                    "summary": "忘记密码，生成重置 token",
                    "responses": { "200": { "description": "重置 token 已生成" } }
                }
            },
            "/api/auth/reset-password": {
                "post": {
                    "tags": ["Authentication"],
                    "summary": "重置密码",
                    "responses": { "200": { "description": "重置成功" }, "400": { "description": "无效 token" } }
                }
            },
            "/api/auth/google": {
                "get": { "tags": ["Authentication"], "summary": "Google OAuth 授权跳转", "responses": { "302": { "description": "重定向到 Google" } } }
            },
            "/api/auth/google/callback": {
                "get": { "tags": ["Authentication"], "summary": "Google OAuth 回调", "responses": { "200": { "description": "登录成功" } } }
            },
            "/api/cache/stats": {
                "get": { "tags": ["Cache"], "summary": "查看缓存统计", "security": [{"bearerAuth": []}], "responses": { "200": { "description": "缓存统计" } } }
            },
            "/api/cache/clear": {
                "post": { "tags": ["Cache"], "summary": "清空缓存", "security": [{"bearerAuth": []}], "responses": { "200": { "description": "缓存已清空" } } }
            },
            "/api/monitor/security": {
                "get": { "tags": ["Security"], "summary": "安全汇总", "security": [{"bearerAuth": []}], "responses": { "200": { "description": "安全评分与汇总" } } }
            },
            "/api/monitor/security/events": {
                "get": { "tags": ["Security"], "summary": "安全事件列表", "security": [{"bearerAuth": []}], "responses": { "200": { "description": "分页风险事件" } } }
            },
            "/api/tokens": {
                "get": { "tags": ["Token"], "summary": "列出令牌", "security": [{"bearerAuth": []}], "responses": { "200": { "description": "令牌列表" } } },
                "post": { "tags": ["Token"], "summary": "创建令牌", "security": [{"bearerAuth": []}], "responses": { "200": { "description": "令牌已创建" } } }
            },
            "/api/tokens/:id/rotate": {
                "post": { "tags": ["Token"], "summary": "轮换令牌", "security": [{"bearerAuth": []}], "responses": { "200": { "description": "新令牌" } } }
            },
            "/api/playground/chat": {
                "post": { "tags": ["Playground"], "summary": "Playground 聊天测试", "security": [{"bearerAuth": []}], "responses": { "200": { "description": "聊天响应" } } }
            },
            "/api/users/check": {
                "get": { "tags": ["User"], "summary": "检查用户名/邮箱是否可用", "responses": { "200": { "description": "可用性结果" } } }
            },
            "/v1/chat/completions": {
                "post": {
                    "tags": ["LLM API"],
                    "summary": "Chat completions (OpenAI 兼容)",
                    "requestBody": { "required": true, "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ChatCompletionRequest" } } } },
                    "responses": { "200": { "description": "Chat completion 响应" }, "401": { "description": "未授权" }, "429": { "description": "限流" } }
                }
            },
            "/health": {
                "get": { "tags": ["System"], "summary": "健康检查", "responses": { "200": { "description": "服务健康" } } }
            }
        }
    })))
}

/// GET /swagger-ui — Swagger UI HTML 页面（需要管理员会话）
///
/// S4：与 `/api-docs/openapi.json` 同口径加鉴权，避免匿名访客发现
/// 管理面接口。公开集成场景见 openapi 注释中的回退说明。
pub async fn handle_swagger_ui(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(resp) = verify_admin(&state, &headers).await {
        return resp.into_response();
    }
    let html = r#"<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>AIGX API Documentation</title>
    <link rel="stylesheet" type="text/css" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css">
    <style>
        html { box-sizing: border-box; overflow: -moz-scrollbars-vertical; overflow-y: scroll; }
        *, *:before, *:after { box-sizing: inherit; }
        body { margin: 0; padding: 0; background: #fafafa; }
    </style>
</head>
<body>
    <div id="swagger-ui"></div>
    <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
    <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-standalone-preset.js"></script>
    <script>
        window.onload = function() {
            const ui = SwaggerUIBundle({
                url: "/api-docs/openapi.json",
                dom_id: '#swagger-ui',
                presets: [
                    SwaggerUIBundle.presets.apis,
                    SwaggerUIStandalonePreset
                ],
                layout: "StandaloneLayout",
                deepLinking: true,
                displayOperationId: false,
                defaultModelsExpandDepth: 1,
                defaultModelExpandDepth: 1,
                docExpansion: "list",
                syntaxHighlight: {
                    activate: true,
                    theme: "monokai"
                }
            });
            window.ui = ui;
        };
    </script>
</body>
</html>"#;
    axum::response::Html(html).into_response()
}

// ── 功能 6：令牌轮换 ────────────────────────────────────────────────
//
// 参照 burncloud `api/token.rs::rotate_token`。
// AIGX 的 `ApiKeyStore::update` 已处理 key 变更后的 hash_map 重算，
// 故在此 handler 内直接生成新 key 并通过 update 写入，保留 name/group/quota 等设置。

/// POST /api/tokens/:id/rotate — 轮换 API token
///
/// 生成新 key，旧 key 立即失效（hash_map 移除旧 hash），保留配额/分组等设置。
/// 新 key 仅在此响应中返回一次（与 burncloud 行为一致）。
pub async fn handle_rotate_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    // 权限对齐 tokens.rs 的新模型：登录用户可轮换自己的令牌，管理员可轮换任意
    let user = verify_user(&state, &headers).await?;
    if !user.is_admin()
        && !state
            .api_key_store
            .list()
            .iter()
            .any(|k| k.id == id && k.user_id.as_deref() == Some(user.id.as_str()))
    {
        return Err(error_response("Token not found", StatusCode::NOT_FOUND));
    }
    let new_key = format!("sk-{}", uuid::Uuid::new_v4().to_string().replace('-', ""));
    match state.api_key_store.update(&id, |k| {
        k.key = new_key.clone();
    }) {
        Ok(k) => {
            tracing::info!(token_id = %id, "API token rotated");
            Ok(Json(serde_json::json!({
                "success": true,
                "data": {
                    "id": k.id,
                    "key": k.key,
                    "rotated_at": k.updated_at,
                    "message": "Token rotated; old key invalidated"
                }
            })))
        }
        Err(e) => Err(error_response(
            &format!("Failed to rotate token: {e}"),
            StatusCode::NOT_FOUND,
        )),
    }
}

// ── 功能 7：Playground ──────────────────────────────────────────────
//
// 参照 burncloud `api/token.rs::playground_chat`。
// burncloud 用 data_plane.oneshot 走内部路由；AIGX 无此设施，
// 改为复用 `channel_store` 选渠道 + `http_client` 直连上游
//（与既有 `handle_channel_chat_test` 同源，但 playground 固定非流式 OpenAI 协议，
// 且 channel_id 可选——缺省时选第一个启用渠道）。

/// GET /api/users/check — 检查用户名/邮箱是否可用（注册页调用）。
///
/// S3：该端点匿名可调且直接返回账号是否存在，可被批量枚举。这里复用
/// 登录限流器做 IP 级限流（20 次/分钟）；响应形状保持 `success/data.available`
/// 不变，超限时返回既有错误形状的 429。
pub async fn handle_check_username(
    State(state): State<AppState>,
    headers: HeaderMap,
    connect: Option<axum::extract::ConnectInfo<std::net::SocketAddr>>,
    Query(params): Query<CheckUsernameQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    // 来源 IP：没读到就是空（不写 `unknown` 这个假值）；空串作为限流桶键与旧
    // `unknown` 桶是同一个键，行为不变。
    let client_ip = extract_client_ip(&headers)
        .or_else(|| connect.map(|c| c.0.ip().to_string()))
        .unwrap_or_default();
    let rate_key = format!("username-check:{client_ip}");
    let attempts = state.login_limiter.get(&rate_key).await.unwrap_or(0);
    if attempts >= 20 {
        return Err(error_response(
            "Too many requests, please try again later",
            StatusCode::TOO_MANY_REQUESTS,
        ));
    }
    state.login_limiter.insert(rate_key, attempts + 1).await;

    let name = params.username.trim();
    if name.is_empty() {
        return Err(error_response(
            "username cannot be empty",
            StatusCode::BAD_REQUEST,
        ));
    }
    // 同时检查 username 与 email 两个维度
    let exists = state.user_store.get_by_username(name).is_some()
        || state.user_store.get_by_email(name).is_some();
    Ok(Json(serde_json::json!({
        "success": true,
        "data": { "available": !exists }
    })))
}

// ============================================================
// 批次3/4 补齐：IP 过滤 + 价格同步 + 汇率管理 API
// （此前前端已调用这些端点但后端未实现，属前后端契约断裂）
// ============================================================

/// GET /api/ip/filter - 获取全局 IP 过滤配置
pub async fn handle_get_ip_filter(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    let filter = state.ip_filter.get();
    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "enabled": filter.enabled,
            "whitelist": filter.whitelist,
            "blacklist": filter.blacklist,
        }
    })))
}

#[derive(Debug, Deserialize)]
pub struct UpdateIpFilterRequest {
    pub enabled: Option<bool>,
}

/// PUT /api/ip/filter - 更新 IP 过滤开关
pub async fn handle_update_ip_filter(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<UpdateIpFilterRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    if let Some(enabled) = body.enabled {
        state.ip_filter.set_enabled(enabled).map_err(|e| {
            error_response(
                &format!("Failed to update IP filter: {e}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
    }
    Ok(Json(serde_json::json!({ "success": true, "data": null })))
}

#[derive(Debug, Deserialize)]
pub struct AddIpRuleRequest {
    pub pattern: String,
    #[serde(default)]
    pub note: String,
}

/// POST /api/ip/whitelist - 添加白名单规则
pub async fn handle_add_ip_whitelist(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AddIpRuleRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    if body.pattern.trim().is_empty() {
        return Err(error_response(
            "pattern is required",
            StatusCode::BAD_REQUEST,
        ));
    }
    state
        .ip_filter
        .add_whitelist(body.pattern.trim(), body.note.trim())
        .map_err(|e| {
            error_response(
                &format!("Failed to add whitelist: {e}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
    Ok(Json(serde_json::json!({ "success": true, "data": null })))
}

/// POST /api/ip/blacklist - 添加黑名单规则
pub async fn handle_add_ip_blacklist(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AddIpRuleRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    if body.pattern.trim().is_empty() {
        return Err(error_response(
            "pattern is required",
            StatusCode::BAD_REQUEST,
        ));
    }
    state
        .ip_filter
        .add_blacklist(body.pattern.trim(), body.note.trim())
        .map_err(|e| {
            error_response(
                &format!("Failed to add blacklist: {e}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
    Ok(Json(serde_json::json!({ "success": true, "data": null })))
}

/// DELETE /api/ip/whitelist/:pattern - 移除白名单规则
pub async fn handle_remove_ip_whitelist(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(pattern): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    state.ip_filter.remove_whitelist(&pattern).map_err(|e| {
        error_response(
            &format!("Failed to remove whitelist: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    Ok(Json(serde_json::json!({ "success": true, "data": null })))
}

/// DELETE /api/ip/blacklist/:pattern - 移除黑名单规则
pub async fn handle_remove_ip_blacklist(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(pattern): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    state.ip_filter.remove_blacklist(&pattern).map_err(|e| {
        error_response(
            &format!("Failed to remove blacklist: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    Ok(Json(serde_json::json!({ "success": true, "data": null })))
}

/// GET /api/pricing/sync-config - 获取价格同步配置
pub async fn handle_get_price_sync_config(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    let svc = state.price_sync.lock().await;
    let cfg = svc.config();
    let last_sync = svc.last_remote_sync().map(|t| t.to_rfc3339());
    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "enabled": cfg.remote_sync_enabled,
            "sync_url": cfg.remote_url,
            "sync_url_fallback": cfg.remote_url_fallback,
            "interval_secs": cfg.remote_sync_interval_secs,
            "last_sync": last_sync,
        }
    })))
}

/// PUT /api/pricing/sync-config - 更新价格同步配置
#[derive(Debug, Deserialize)]
pub struct UpdatePriceSyncConfigRequest {
    pub enabled: Option<bool>,
    pub sync_url: Option<String>,
    pub sync_url_fallback: Option<String>,
    pub interval_secs: Option<u64>,
}

pub async fn handle_update_price_sync_config(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<UpdatePriceSyncConfigRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    let mut svc = state.price_sync.lock().await;
    if let Some(v) = body.enabled {
        svc.set_remote_sync_enabled(v);
    }
    if let Some(v) = body.sync_url {
        if !v.trim().is_empty() {
            svc.set_remote_url(v);
        }
    }
    if let Some(v) = body.sync_url_fallback {
        svc.set_remote_url_fallback(Some(v));
    }
    if let Some(v) = body.interval_secs {
        svc.set_remote_sync_interval(v);
    }
    Ok(Json(serde_json::json!({ "success": true, "data": null })))
}

/// POST /api/pricing/sync - 手动触发价格同步
pub async fn handle_trigger_price_sync(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    // tokio::sync::Mutex 可跨 await 持锁（MutexGuard 是 Send），
    // 直接调用 sync_all(true).await
    let result = state
        .price_sync
        .lock()
        .await
        .sync_all(true)
        .await
        .map_err(|e| {
            error_response(
                &format!("Price sync failed: {e}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "models_synced": result.models_synced,
            "errors": result.errors,
            "source": result.source,
        }
    })))
}

/// GET /api/pricing/exchange-rates - 获取全部汇率（扁平对象：{CNY: 7.2, ...}）
///
/// 返回**受支持币种全集**（未配置的给 0，前端按「空 = 未配置」渲染）。
/// 旧实现只回显「存过的币种」：生产从未写过汇率时，页面只有 USD 一行、
/// 没有任何可编辑输入框，等于没法配置任何汇率。
///
/// 顶层 `configured` 与 `data` 平级：`{CNY: true/false, ...}`，区分「显式
/// 配置」与「7.3 兜底」（审计 PP-10）。`data` 的形状保持旧契约不变 ——
/// 未配置的 CNY 仍回 7.3，消费方判断「是否配过」必须看 `configured`。
pub async fn handle_get_exchange_rates(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    use crate::pricing::exchange_rate::{Currency, SUPPORTED_CURRENCIES};
    let mut map = serde_json::Map::new();
    let mut configured = serde_json::Map::new();
    for cur in SUPPORTED_CURRENCIES {
        let code = cur.code();
        if cur == Currency::Usd {
            map.insert(code.to_string(), serde_json::json!(1.0));
            configured.insert(code.to_string(), serde_json::json!(true));
            continue;
        }
        // 直接汇率优先，其次取反向汇率的倒数（1 CNY = x USD ⇒ 1 USD = 1/x CNY）。
        // 未配置时：CNY 兜底为进程级展示汇率 7.3（`usd_to_cny_rate()`），其余币种给 0。
        let direct = state.exchange_rate.get_rate(Currency::Usd, cur);
        let reverse = state
            .exchange_rate
            .get_rate(cur, Currency::Usd)
            .filter(|r| *r > 0.0)
            .map(|r| 1.0 / r);
        let is_configured = direct.is_some() || reverse.is_some();
        let rate = direct.or(reverse).unwrap_or_else(|| {
            if cur == Currency::Cny {
                crate::pricing::exchange_rate::usd_to_cny_rate()
            } else {
                0.0
            }
        });
        map.insert(code.to_string(), serde_json::json!(rate));
        configured.insert(code.to_string(), serde_json::json!(is_configured));
    }
    Ok(Json(
        serde_json::json!({ "success": true, "data": map, "configured": configured }),
    ))
}

/// PUT /api/pricing/exchange-rates - 更新汇率（扁平对象：{CNY: 7.2, ...}）
pub async fn handle_update_exchange_rates(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<HashMap<String, f64>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    for (currency, rate) in &body {
        if currency == "USD" {
            continue; // USD 是基准，忽略
        }
        if rate <= &0.0 {
            return Err(error_response(
                "rate must be positive",
                StatusCode::BAD_REQUEST,
            ));
        }
        let cur: crate::pricing::exchange_rate::Currency =
            currency
                .parse()
                .map_err(|e: crate::pricing::exchange_rate::CurrencyParseError| {
                    error_response(&format!("invalid currency: {e}"), StatusCode::BAD_REQUEST)
                })?;
        // 存储 USD -> 该币种 的汇率（1 USD = rate 币种）
        state
            .exchange_rate
            .set_rate_persisted(crate::pricing::exchange_rate::Currency::Usd, cur, *rate)
            .map_err(|e| {
                error_response(
                    &format!("Failed to persist rate: {e}"),
                    StatusCode::INTERNAL_SERVER_ERROR,
                )
            })?;
    }
    // 立即生效：把 USD→CNY 同步进计费快照（无需重启）。
    state.exchange_rate.sync_billing_rate();
    Ok(Json(serde_json::json!({ "success": true, "data": null })))
}

// ============================================================
// 渠道对话调试 + 通知测试端点（补充：前端仍在调用）
// ============================================================

#[derive(Debug, Clone, Deserialize)]
pub struct ChannelChatTestRequest {
    /// 渠道 ID；Playground（不绑定渠道）传空字符串，由后端按候选链逐个尝试
    ///（priority 降序，失败切下一个直到成功）。
    #[serde(default)]
    pub channel_id: String,
    /// 协议：openai（/v1/chat/completions）或 anthropic（/v1/messages）
    #[serde(default = "default_chat_protocol")]
    pub protocol: String,
    /// 要发送的用户消息。
    /// 接受字符串或 OpenAI content blocks 数组（多模态：
    /// image_url / video_url / audio_url / text 块）。
    pub message: Value,
    /// 对话历史（role/content），用于多轮调试
    #[serde(default)]
    pub history: Vec<Value>,
    /// 目标模型（默认取渠道 models[0]；Playground 下取启用渠道首个模型）
    #[serde(default)]
    pub model: String,
    /// 是否流式返回（默认 true；流式时以 SSE 原样透传，前端解析增量）
    #[serde(default = "default_true")]
    pub stream: bool,
    /// 采样参数（缺省 = 不发送；与「游乐园」参数面板一致）
    #[serde(default)]
    pub temperature: Option<f64>,
    #[serde(default)]
    pub top_p: Option<f64>,
    #[serde(default)]
    pub max_tokens: Option<u32>,
    #[serde(default)]
    pub frequency_penalty: Option<f64>,
    #[serde(default)]
    pub presence_penalty: Option<f64>,
    /// 深度思考强度：off/low/medium/high（off/缺省 = 不发送）
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    /// 系统提示词。前端 `Chat.tsx` / `ChatDebugger` 早已发送该字段，但此前本结构
    /// 无此键且无 `#[serde(flatten)]`，serde 静默丢弃 ⇒ 用户配的系统提示词永远
    /// 到不了上游。此处显式收下，由 `chat_test_attempt_once` 按协议注入：
    /// OpenAI/账号池拼到 messages 头，Anthropic 塞顶层 `system` 字段。
    #[serde(default)]
    pub system_prompt: Option<String>,
}

fn default_chat_protocol() -> String {
    "openai".to_string()
}

/// 在 messages 头部拼一条 system 消息（OpenAI / 账号池协议用）。
///
/// 系统提示词必须排在历史与当前轮之前。`system` 为 None / 空白时原样返回
/// 一份克隆（调用方通常持有 `&[Value]`，统一返回 owned Vec 便于直接喂给
/// payload 构造）。Anthropic 协议**不要**用它 —— 那边 system 是顶层字段。
fn with_system_message(messages: &[Value], system: Option<&str>) -> Vec<Value> {
    let sys = system.map(str::trim).filter(|s| !s.is_empty());
    match sys {
        Some(text) => {
            let mut out = Vec::with_capacity(messages.len() + 1);
            out.push(serde_json::json!({ "role": "system", "content": text }));
            out.extend_from_slice(messages);
            out
        }
        None => messages.to_vec(),
    }
}

/// B-09：Anthropic 出站体的 system 注入（顶层 `system` 字段，不是 messages 头）。
///
/// 抽成纯函数供单测钉住「三路出站 payload 真含 system」；空/空白视为未设置。
fn apply_anthropic_system(mut payload: Value, system: Option<&str>) -> Value {
    if let Some(text) = system.map(str::trim).filter(|s| !s.is_empty()) {
        payload["system"] = Value::String(text.to_string());
    }
    payload
}

/// B-09：账号池/原生 bridge 的入参消息形状（role/content 归一化）。
///
/// 抽出来供单测断言「system 消息经 parse_messages 后首条是 Role::System」，
/// 避免测试复刻与真实路径漂移。
fn bridge_messages_from_values(messages: &[Value]) -> Vec<Value> {
    messages
        .iter()
        .map(|m| {
            serde_json::json!({
                "role": m.get("role").and_then(|r| r.as_str()).unwrap_or("user"),
                "content": m.get("content").cloned().unwrap_or(Value::String(String::new())),
            })
        })
        .collect()
}

/// B-03：普通用户分组白名单闸（纯函数，供单测钉住「空 model 不再绕过」）。
///
/// 返回 `Err((状态码, 中文消息))` 表示拒绝。管理员由调用方在外部豁免（不进此函数）。
/// - 空 model → 400（无法确定目标模型）；
/// - 不在分组白名单 → 403。
///
/// 未定价模型的 403 需要 `AppState`（`ensure_model_priced`），留在 handler 内。
fn group_model_gate(
    model: &str,
    allows_model: impl FnOnce(&str) -> bool,
) -> Result<(), (StatusCode, String)> {
    if model.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            "无法确定目标模型：请指定 model，或为渠道配置模型清单".to_string(),
        ));
    }
    if !allows_model(model) {
        return Err((
            StatusCode::FORBIDDEN,
            format!("模型 '{model}' 不在当前分组允许范围内"),
        ));
    }
    Ok(())
}

/// B-04：流式守卫的终态裁决（纯函数，供单测钉住「停止/断流是否扣费」）。
///
/// - 出错帧（`errored`）：502，不扣（上游已失败，没有可计费的完整产出）。
/// - 正常走完（`completed`）：200，扣。
/// - 客户端在流结束前中止（未 completed 且未 errored）：有产出则按「已消费
///   部分」扣、200（避免白嫖）；无任何产出（首帧前中止）则不扣、记 499。
///
/// 返回 `(status_code, charge, error_msg)`。
fn stream_guard_outcome(
    completed: bool,
    errored: bool,
    produced: bool,
) -> (u16, bool, Option<&'static str>) {
    if errored {
        (502, false, Some("upstream stream error"))
    } else if completed || produced {
        // 正常走完，或客户端中止前已有产出（已消费部分不白嫖）→ 200 扣费
        (200, true, None)
    } else {
        (499, false, Some("client closed before first event"))
    }
}

///
/// - 账号池渠道：始终走 AccountBridge（与账号池链路同源）。
/// - 请求是 openai 协议、但渠道是 Anthropic/Gemini/Zai 原生协议：走该渠道的
///   原生 Bridge，出站原生端点、回前端 OpenAI chunk（聊天页恒 openai，靠这条
///   兜底才能用只挂在原生渠道上的模型）。
/// - 显式 `protocol:"anthropic"`：保持原样透传，不改变协议语义。
fn should_use_channel_bridge(channel_type: ChannelType, is_anthropic: bool) -> bool {
    if channel_type == ChannelType::Account {
        return true;
    }
    let native_protocol_channel = matches!(
        channel_type,
        ChannelType::Anthropic | ChannelType::Gemini | ChannelType::Zai
    );
    !is_anthropic && native_protocol_channel
}

/// B-06（非流式）：把 Anthropic `/v1/messages` 非流式响应归一化为 OpenAI 友好形状。
///
/// 聊天页恒流式（走上面的流归一化器）；此函数供 chat_test 显式 `protocol:anthropic`
/// 的**非流式**调试路径使用，把 text/thinking/tool_use/usage 全部摊平成前端能直接
/// 展示的字段（usage 同时保留原始 input/output_tokens，另补 prompt/completion/total）。
fn normalize_anthropic_response(json: &Value) -> Value {
    let blocks = json
        .get("content")
        .and_then(|c| c.as_array())
        .cloned()
        .unwrap_or_default();
    let mut content = String::new();
    let mut reasoning = String::new();
    let mut tool_calls: Vec<Value> = Vec::new();
    for b in &blocks {
        match b.get("type").and_then(|t| t.as_str()) {
            Some("text") => {
                if let Some(t) = b.get("text").and_then(|t| t.as_str()) {
                    content.push_str(t);
                }
            }
            Some("thinking") => {
                if let Some(t) = b.get("thinking").and_then(|t| t.as_str()) {
                    reasoning.push_str(t);
                }
            }
            Some("tool_use") => {
                tool_calls.push(serde_json::json!({
                    "id": b.get("id"),
                    "type": "function",
                    "function": {
                        "name": b.get("name"),
                        "arguments": b.get("input").map(|i| i.to_string()).unwrap_or_else(|| "{}".to_string()),
                    },
                }));
            }
            _ => {}
        }
    }
    let mut usage = json.get("usage").cloned().unwrap_or(Value::Null);
    if let (Some(u), Some(inp), Some(out)) = (
        usage.as_object_mut(),
        json.pointer("/usage/input_tokens").and_then(|v| v.as_u64()),
        json.pointer("/usage/output_tokens")
            .and_then(|v| v.as_u64()),
    ) {
        u.insert("prompt_tokens".to_string(), serde_json::json!(inp));
        u.insert("completion_tokens".to_string(), serde_json::json!(out));
        u.insert("total_tokens".to_string(), serde_json::json!(inp + out));
    }
    let mut data = serde_json::json!({
        "content": content,
        "model": json.get("model"),
        "usage": usage,
    });
    if !reasoning.is_empty() {
        data["reasoning"] = Value::String(reasoning);
    }
    if !tool_calls.is_empty() {
        data["tool_calls"] = Value::Array(tool_calls);
    }
    data
}

fn default_true() -> bool {
    true
}

/// 归一化思考强度：off/空/未知 → None；low/medium/high 原样。
fn reasoning_effort_level(raw: &Option<String>) -> Option<&'static str> {
    match raw
        .as_deref()
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("low") => Some("low"),
        Some("medium") => Some("medium"),
        Some("high") => Some("high"),
        _ => None,
    }
}

/// 聊天页按次计费：每次请求扣固定额度（用户要求 1 次请求 = 2 额度）。
///
/// 与 playground 计费同序：订阅池优先 + 钱包兜底；管理员豁免
/// （调试渠道是管理职责）。仅在收到上游成功响应后调用。
const CHAT_TEST_QUOTA_PER_REQUEST: i64 = 2;

fn charge_chat_test_request(state: &AppState, user_id: &str) {
    if state.user_store.get_by_id(user_id).is_none() {
        return;
    }
    let mut remaining = CHAT_TEST_QUOTA_PER_REQUEST;
    let now = chrono::Utc::now().timestamp();
    for sub in state.subscription_store.find_active(user_id, now) {
        if remaining <= 0 {
            break;
        }
        let pool = if sub.amount_total > 0 {
            sub.amount_total - sub.amount_used
        } else {
            remaining
        };
        let take = pool.min(remaining);
        if take > 0 && state.subscription_store.try_charge(&sub.id, take) {
            remaining -= take;
        }
    }
    if remaining > 0 && !state.user_store.try_charge(user_id, remaining) {
        tracing::warn!("chat_test charge failed for user {user_id} (insufficient quota)");
    }
}

/// B-02：发起上游前的配额预检（纯函数，供单测钉住口径）。
///
/// 与 [`charge_chat_test_request`] 的扣费口径**同源**：订阅池先承接，余量
/// 走钱包。`sub_pools` 为每个活跃订阅的 `(amount_total, amount_used)`；
/// `amount_total == 0` 视为不限量池（与扣费函数一致，直接放行）。
///
/// 注意：这是「预检」不是「预留」——预检与真正扣费之间仍有并发窗口，
/// 但它挡住了「余额为 0 仍可无限对话」的欠费漏洞（原实现只在成功后才
/// 尝试扣费，失败仅 warn，请求照样成功）。
fn chat_test_quota_sufficient(
    wallet_remaining: i64,
    sub_pools: impl IntoIterator<Item = (i64, i64)>,
) -> bool {
    let mut avail = 0i64;
    for (total, used) in sub_pools {
        if total > 0 {
            avail = avail.saturating_add((total - used).max(0));
        } else {
            // 0 额度上限 = 不限量池（与扣费函数同口径）
            return true;
        }
    }
    avail.saturating_add(wallet_remaining) >= CHAT_TEST_QUOTA_PER_REQUEST
}

/// OpenAI 协议 chat_test 出站请求体（抽纯函数供单测钉住注入行为）。
///
/// #21/F1：流式必须带 `stream_options.include_usage=true`——OpenAI 兼容
/// 上游只在收到该字段时才发 usage 终帧，透传链路此前恒缺，导致前端
/// extractUsage 拿不到数字、记账只能用文本估算兜底。注入先例背书：
/// 数据面 chat.rs 对客户端 stream_options 原样并入、
/// bridge/session/codearts.rs 无条件注入长期在跑未见 400 事故；
/// 个别不识别的老上游（老 vLLM/自建网关）由调用侧 400 兜底单次重试。
#[allow(clippy::too_many_arguments)] // 参数即请求体字段，平铺比再包一层结构体直白
fn build_openai_chat_test_payload(
    upstream: &str,
    messages: Vec<Value>,
    stream: bool,
    temperature: Option<f64>,
    top_p: Option<f64>,
    max_tokens: Option<u32>,
    frequency_penalty: Option<f64>,
    presence_penalty: Option<f64>,
    reasoning: Option<&'static str>,
) -> Value {
    let mut payload = serde_json::json!({
        "model": upstream,
        "messages": messages,
        "stream": stream,
    });
    // 采样参数（原本前端发了但后端未落地，导致参数面板形同虚设）
    if let Some(v) = temperature {
        payload["temperature"] = serde_json::json!(v);
    }
    if let Some(v) = top_p {
        payload["top_p"] = serde_json::json!(v);
    }
    if let Some(v) = max_tokens {
        payload["max_tokens"] = serde_json::json!(v);
    }
    if let Some(v) = frequency_penalty {
        payload["frequency_penalty"] = serde_json::json!(v);
    }
    if let Some(v) = presence_penalty {
        payload["presence_penalty"] = serde_json::json!(v);
    }
    // 深度思考：OpenAI 兼容上游统一用 reasoning_effort
    if let Some(effort) = reasoning {
        payload["reasoning_effort"] = serde_json::json!(effort);
    }
    if stream {
        payload["stream_options"] = serde_json::json!({ "include_usage": true });
    }
    payload
}

// ── chat_test 的候选 failover（与数据面 B06 同一判据）────────────────────
//
// 改造前：按 priority 只挑**一个**渠道，失败即把错误原样回给用户 —— 同一个上游
// 故障，`/v1/chat/completions` 会切到下一个候选成功，AI 运维页直接报错。
// 现在：候选全量、priority 降序（同优先级保持渠道表顺序，不引入随机）逐个尝试，
// 失败切下一个直到成功；全败时把「试过哪些渠道、各自什么错」聚合成一条错误给
// 前端，逐次明细同时落进请求日志（`attempt_details`），调试面能看到完整链路。
//
// 复用的数据面判据（不写第二份）：
// - 换不换渠道：[`crate::api::openai::resolve::is_retryable_bridge_error`]
//   —— 裸 reqwest 的 HTTP 状态/传输/解码失败先映射成 `BridgeError` 再问它；
// - 冷却/断路器：只读判定（`is_in_cooldown` / `get_state`），不抢半开租约、
//   不改渠道健康状态（一次调试探针不该改写生产选路）；
// - 尝试明细：字段与 `crate::log::AttemptDetail` 同口径。

/// 单次尝试的失败摘要上限（与数据面 `AttemptDetail.error` 的 300 字符口径一致）。
const CHAT_TEST_ATTEMPT_ERROR_CHARS: usize = 300;
/// 聚合错误里每条渠道错误的展示上限（一条错误要能在一屏里读完）。
const CHAT_TEST_AGGREGATE_ERROR_CHARS: usize = 200;

/// 截断到 `max` 个字符（按字符不按字节，避免切碎 UTF-8）。
fn truncate_chars(text: String, max: usize) -> String {
    if text.chars().count() <= max {
        return text;
    }
    let mut out: String = text.chars().take(max).collect();
    out.push('…');
    out
}

/// 一次 chat_test 尝试的失败。
///
/// `retryable` 是**唯一**的「换不换下一个渠道」判据，构造时一律经
/// [`crate::api::openai::resolve::is_retryable_bridge_error`] 得出 —— 4xx 客户端
/// 错误（上下文超限、参数错误、模型不存在）不换渠道，5xx/401/403/429/超时/传输
/// 错误才切下一个。
struct ChatTestAttemptError {
    /// 上游 HTTP 状态（`None` = 传输层失败/无状态码）
    status: Option<u16>,
    /// 回给前端与日志的错误摘要
    message: String,
    /// 是否值得换下一个渠道（判据见上）
    retryable: bool,
}

impl ChatTestAttemptError {
    /// 裸 HTTP 非 2xx：先映射成 `BridgeError::UpstreamStatus` 再问数据面同一判据。
    fn from_http_status(status: u16, message: String) -> Self {
        let probe = crate::bridge::BridgeError::upstream_status(status, message.clone());
        Self {
            status: Some(status),
            message: truncate_chars(message, CHAT_TEST_ATTEMPT_ERROR_CHARS),
            retryable: crate::api::openai::resolve::is_retryable_bridge_error(&probe),
        }
    }

    /// 传输层失败（连接/超时/发送失败）：对应 `BridgeError::Transport`，可切下一个。
    fn from_transport(message: String) -> Self {
        let probe = crate::bridge::BridgeError::Transport(message.clone());
        Self {
            status: None,
            message: truncate_chars(message, CHAT_TEST_ATTEMPT_ERROR_CHARS),
            retryable: crate::api::openai::resolve::is_retryable_bridge_error(&probe),
        }
    }

    /// 上游 2xx 但正文不可解析：对应 `BridgeError::UpstreamDecode`。
    fn from_decode(message: String) -> Self {
        let probe = crate::bridge::BridgeError::UpstreamDecode(message.clone());
        Self {
            status: None,
            message: truncate_chars(message, CHAT_TEST_ATTEMPT_ERROR_CHARS),
            retryable: crate::api::openai::resolve::is_retryable_bridge_error(&probe),
        }
    }

    /// 账号池链路原生 `BridgeError`（401/403/429/5xx/超时分类已是数据面口径）。
    fn from_bridge(error: &crate::bridge::BridgeError, message: String) -> Self {
        Self {
            status: Some(error.http_status()),
            message: truncate_chars(message, CHAT_TEST_ATTEMPT_ERROR_CHARS),
            retryable: crate::api::openai::resolve::is_retryable_bridge_error(error),
        }
    }
}

/// chat_test 的调度留痕（与数据面 `RequestLog` 同字段，AI 运维调试面据此看链路）。
#[derive(Debug, Clone, Default)]
struct ChatTestTrace {
    /// 候选渠道 id（按尝试顺序）
    candidate_channels: Vec<String>,
    /// 被跳过的渠道及原因（冷却/断路器/限速）
    filtered_channels: Vec<crate::log::FilteredChannel>,
    /// 逐次尝试明细（成功轮也占一条）
    attempt_details: Vec<crate::log::AttemptDetail>,
    /// 实际服务的那一个渠道
    selected_channel: Option<String>,
}

impl ChatTestTrace {
    /// 真实上游调用次数（含重试；为空时按 1 计——与改造前的固定值同口径）。
    fn attempts(&self) -> u32 {
        std::cmp::max(1, self.attempt_details.len() as u32)
    }

    /// 派生「含本轮成功轮」的快照：给流式守卫/非流式落账用。
    fn with_success(&self, detail: &crate::log::AttemptDetail, channel_id: &str) -> Self {
        let mut next = self.clone();
        next.selected_channel = Some(channel_id.to_string());
        next.attempt_details.push(detail.clone());
        next
    }
}

/// 一次尝试的上下文（渠道相关的派生量在进入尝试前就定好，明细与落账都用它）。
#[derive(Clone)]
struct ChatTestAttemptContext {
    /// 本次尝试的序号（1 起）
    index: u32,
    /// 请求口径的模型名（记账/回显用，跨渠道不变）
    model: String,
    /// 本轮渠道映射后的上游真实模型名（每轮按该轮渠道重算）
    upstream: String,
    /// 本轮开始时刻（unix 秒）
    started_at: i64,
    /// 渠道供应商标识（`AttemptDetail.provider`）
    provider: String,
    /// 明细提示（全部渠道都在冷却时的「最后手段」标记）
    notice: Option<String>,
    /// 之前各轮明细 + 候选/过滤快照（成功轮落账与流式守卫要用完整链路）
    trace: ChatTestTrace,
}

impl ChatTestAttemptContext {
    /// 构造一条 `AttemptDetail`（成功轮 `error=None`）。
    fn detail(
        &self,
        channel: &Channel,
        status: Option<u16>,
        error: Option<String>,
        finished_at: Option<i64>,
    ) -> crate::log::AttemptDetail {
        crate::log::AttemptDetail {
            response_at: None,
            index: self.index,
            channel_id: channel.id.clone(),
            channel_name: channel.name.clone(),
            provider: self.provider.clone(),
            account: String::new(),
            model: self.upstream.clone(),
            sticky_hit: false,
            started_at: self.started_at,
            finished_at,
            status,
            error,
            notice: self.notice.clone(),
        }
    }
}

/// 非流式成功轮待落的账（链路完整后由调用方写一条请求日志）。
struct ChatTestSuccessLog {
    channel_id: String,
    channel_name: String,
    model: String,
    usage_json: Value,
    accumulated_text: Option<String>,
    request_body: Value,
    upstream_url: String,
}

/// 一次成功的尝试。
struct ChatTestSuccess {
    /// 可直接回给前端的响应（流式轮已包好保活与记账守卫）
    response: Response,
    /// 本轮成功明细（调用方并入链路）
    detail: crate::log::AttemptDetail,
    /// 非流式轮：待写日志；流式轮为 `None`（守卫在流结束时落账）
    log: Option<ChatTestSuccessLog>,
}

/// failover 的最终结论。
struct ChatTestFailover {
    /// 成功的尝试（`None` = 全败）
    success: Option<ChatTestSuccess>,
    /// 完整尝试链（成功时含成功轮）
    trace: ChatTestTrace,
    /// 全败时的聚合错误文案
    error: Option<String>,
}

/// 注入式尝试的 future（`'static`：调用方把需要的状态克隆进去）。
#[allow(clippy::type_complexity)] // 别名就是为了把这一长串收成一处
type ChatTestAttemptFut = std::pin::Pin<
    Box<dyn std::future::Future<Output = Result<ChatTestSuccess, ChatTestAttemptError>> + Send>,
>;

/// 把一次尝试的 future 装箱成 [`ChatTestAttemptFut`]。
///
/// 独立成函数而不是在闭包里 `let fut: ChatTestAttemptFut = Box::pin(…); fut`：
/// 后者正好是 `clippy::let_and_return`（本仓 CI 用 `-D warnings`，那条会直接判红）。
fn boxed_attempt<F>(fut: F) -> ChatTestAttemptFut
where
    F: std::future::Future<Output = Result<ChatTestSuccess, ChatTestAttemptError>> + Send + 'static,
{
    Box::pin(fut)
}

/// 逐候选尝试，直到成功 —— failover 的驱动（尝试本体由 `attempt` 注入，便于单测）。
///
/// 语义与数据面 `/v1/chat/completions` 的 failover 循环一致：不论候选有几个，
/// 每个渠道**最多打一次**；某轮失败且 `retryable` 才切下一个，不可重试立即收手
/// （换一家大概率同样失败）。
///
/// 不额外套时间预算：等待上限由「候选数 × 单次 120s 超时」天然界定。数据面的
/// 90s 总预算在调试入口会把「第一个慢渠道超时」直接判成终态、根本走不到切换，
/// 与「直到能成功」冲突。
async fn chat_test_failover<A>(
    candidates: Vec<(Channel, Option<String>)>,
    model: &str,
    trace: ChatTestTrace,
    provider_of: impl Fn(&str) -> Option<String>,
    mut attempt: A,
) -> ChatTestFailover
where
    A: FnMut(Channel, ChatTestAttemptContext) -> ChatTestAttemptFut,
{
    let mut chain = trace;
    let mut last_error: Option<String> = None;
    for (idx, (ch, notice)) in candidates.into_iter().enumerate() {
        let index = (idx + 1) as u32;
        // 渠道级模型映射：每轮按该轮渠道重算（不跨模型——候选都声明了同一个模型，
        // 只有上游真名可能不同）
        let upstream = ch
            .resolve_channel_mapping(model)
            .unwrap_or_else(|| model.to_string());
        let ctx = ChatTestAttemptContext {
            index,
            model: model.to_string(),
            upstream,
            started_at: chrono::Utc::now().timestamp(),
            provider: provider_of(&ch.id).unwrap_or_default(),
            notice,
            trace: chain.clone(),
        };
        // 失败轮明细复用同一上下文（尝试内部只负责状态位）
        let detail_ctx = ctx.clone();
        match attempt(ch.clone(), ctx).await {
            Ok(success) => {
                chain.selected_channel = Some(ch.id.clone());
                chain.attempt_details.push(success.detail.clone());
                return ChatTestFailover {
                    success: Some(success),
                    trace: chain,
                    error: None,
                };
            }
            Err(err) => {
                let finished_at = chrono::Utc::now().timestamp();
                let detail = detail_ctx.detail(
                    &ch,
                    err.status,
                    Some(err.message.clone()),
                    Some(finished_at),
                );
                chain.attempt_details.push(detail);
                let retryable = err.retryable;
                last_error = Some(err.message);
                if !retryable {
                    break;
                }
            }
        }
    }
    let error = Some(chat_test_aggregate_error(
        &chain.attempt_details,
        last_error,
    ));
    ChatTestFailover {
        success: None,
        trace: chain,
        error,
    }
}

/// 全败时的聚合错误文案：**试过哪些渠道、各自什么错**。
///
/// 单渠道（指定 `channel_id`、或模型只被一个渠道声明）时与改造前逐字相同
/// （直接回那一条上游错误）；多渠道时逐条列出，便于用户判断该找哪一家。
fn chat_test_aggregate_error(
    attempts: &[crate::log::AttemptDetail],
    last_error: Option<String>,
) -> String {
    if attempts.is_empty() {
        return last_error.unwrap_or_else(|| "所有候选渠道均失败".to_string());
    }
    if attempts.len() == 1 {
        return attempts[0]
            .error
            .clone()
            .unwrap_or_else(|| last_error.unwrap_or_else(|| "所有候选渠道均失败".to_string()));
    }
    let mut out = format!("所有 {} 个候选渠道均失败：", attempts.len());
    for (i, a) in attempts.iter().enumerate() {
        if i > 0 {
            out.push('；');
        }
        out.push_str(&format!(
            "{}. {}（{}）→ {}",
            i + 1,
            a.channel_name,
            a.channel_id,
            truncate_chars(
                a.error.clone().unwrap_or_default(),
                CHAT_TEST_AGGREGATE_ERROR_CHARS
            )
        ));
    }
    out
}

/// 单渠道尝试（原 handler 的协议分支逐字搬入，失败改成返回 `Err`）。
///
/// 三种链路各自把失败映射成 [`ChatTestAttemptError`]：
/// - 账号型渠道：`AccountBridge` 原生 `BridgeError`；
/// - OpenAI 透传：状态码/传输/解码三类失败；
/// - Anthropic 透传：同上。
///
/// 流式轮在这里就把保活与记账守卫包好（守卫持有截至本轮的完整尝试链），
/// 因此流式只在「建流」阶段可切渠道 —— 已开始推流后字节已发给前端，无法回滚
/// （与数据面一致：数据面也只 failover 到建立流为止）。
#[allow(clippy::too_many_arguments)]
async fn chat_test_attempt_once(
    state: AppState,
    user: crate::user::User,
    body: ChannelChatTestRequest,
    messages: Vec<Value>,
    client: reqwest::Client,
    ch: Channel,
    ctx: ChatTestAttemptContext,
    request_start: std::time::Instant,
) -> Result<ChatTestSuccess, ChatTestAttemptError> {
    let model = ctx.model.clone();
    let stream = body.stream;
    let protocol = body.protocol.to_lowercase();
    let is_anthropic = protocol == "anthropic";

    // B-01：聊天页请求体 `protocol` 恒为 `openai`（`Chat.tsx` 硬编码），而此前
    // 后端只按「请求里的 protocol」选协议、完全无视 `ch.channel_type`。于是命中
    // Anthropic/Gemini/Zai 原生渠道时，会把 OpenAI 请求发到 `{base}/chat/completions`
    //（原生上游没有该端点）→ 必失败。这里改为：**请求仍是 openai 协议、但渠道是
    // 原生协议**时，走渠道自己的 Bridge 归一化（与账号池路径同源），出站用各家的
    // 原生端点，返回给前端的仍是 OpenAI chunk 方言（前端零改动）。
    //
    // 显式 `protocol:"anthropic"`（ChatDebugger 选 anthropic 调试）保持原样透传，
    // 不改其协议语义。
    let use_bridge = should_use_channel_bridge(ch.channel_type, is_anthropic);

    // 系统提示词：OpenAI / 账号池两路拼到 messages 头；Anthropic 走顶层 `system`。
    // 空/空白视为未设置（不注入空 system，避免部分上游把空 system 当异常）。
    let system_prompt: Option<String> = body
        .system_prompt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    // OpenAI/账号池用的 messages（含 system 头）；Anthropic 分支改用原始 messages
    // + 顶层 system 字段，故此处只在非 Anthropic 时生效。
    let messages_with_system: Vec<Value> = if is_anthropic {
        messages.clone()
    } else {
        with_system_message(&messages, system_prompt.as_deref())
    };

    let api_key = ch.decode_api_key();

    // 构造上游 URL
    let base = if is_anthropic {
        // Anthropic：base_url 通常不含 /v1（上游根就是 api.anthropic.com）
        ch.base_url.trim().trim_end_matches('/').to_string()
    } else {
        // OpenAI 兼容：归一化补 /v1（与 bridge::openai::normalize_base_url 一致）
        crate::bridge::openai::normalize_base_url(ch.base_url.trim().to_string())
    };

    // 账号型渠道 + 原生协议渠道（Anthropic/Gemini/Zai）统一走 Bridge 归一化：
    // 账号池选号复用各家原生 bridge；原生协议渠道直接用渠道级 base_url 构造
    // 对应 Bridge（B-01）。两者出站都用原生端点，返回统一成 OpenAI chunk。
    if use_bridge {
        let account_msgs = bridge_messages_from_values(&messages_with_system);
        let parsed = crate::api::openai::parse_messages(Some(&Value::Array(account_msgs)))
            .unwrap_or_default();
        let chat_req = crate::bridge::ChatFormat {
            model: ctx.upstream.clone(),
            messages: parsed,
            tools: None,
            max_tokens: body.max_tokens,
            temperature: body.temperature,
            top_p: body.top_p,
            stream,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: reasoning_effort_level(&body.reasoning_effort).map(String::from),
            web_search_options: None,
            extra: None,
        };
        let bridge_ctx =
            crate::bridge::BridgeContext::new(uuid::Uuid::new_v4().to_string(), model.clone());
        // B-07：账号池/原生渠道的 OpenAI 兼容 bridge 在未收到 include_usage 时
        // 上游不发 usage 终帧，导致尾帧只能自报估算。OpenAI 兼容 bridge 的
        // 流式入口（chat_stream_impl）已统一注入 include_usage（见 bridge/openai.rs），
        // 这里无需额外塞 extra。
        let bridge: std::sync::Arc<dyn crate::bridge::Bridge> = if ch.channel_type
            == ChannelType::Account
        {
            std::sync::Arc::new(
                crate::bridge::account::AccountBridge::new(
                    ch.id.clone(),
                    state.account_sessions.clone(),
                )
                .with_rules(state.model_rules.clone())
                .with_plugin_disabled(state.provider_gates.clone()),
            )
        } else {
            match crate::api::openai::resolve::build_channel_bridge_at(&state, &ch, &ch.base_url) {
                Some(b) => b,
                None => {
                    return Err(ChatTestAttemptError::from_transport(format!(
                        "渠道 '{}' 不支持原生协议归一化",
                        ch.name
                    )))
                }
            }
        };
        // 记账用请求体快照（与既有透传路径口径一致：含 model + messages；
        // 带上 system 头以反映真实发往上游的消息序列）
        let payload_for_log = serde_json::json!({
            "model": ctx.upstream.clone(),
            "messages": messages_with_system,
        });
        let account_url = if ch.channel_type == ChannelType::Account {
            format!("account://{}", ch.id)
        } else {
            ch.base_url.clone()
        };
        if stream {
            let s = match bridge.chat_stream(&chat_req, &bridge_ctx).await {
                Ok(s) => s,
                Err(e) => {
                    return Err(ChatTestAttemptError::from_bridge(
                        &e,
                        format!("账号池不可用：{e}"),
                    ))
                }
            };
            let detail = ctx.detail(&ch, Some(200), None, Some(chrono::Utc::now().timestamp()));
            let body_stream = account_chat_test_stream(
                s,
                state.clone(),
                user.clone(),
                ch.id.clone(),
                ch.name.clone(),
                model.clone(),
                payload_for_log.clone(),
                account_url.clone(),
                request_start,
                // #21/B：提示 token 估算（与数据面 / 499 同款口径），仅在
                // 上游未回 usage 时用于合成尾帧与记账
                crate::token_estimate::count_chat_prompt(&model, &chat_req) as u64,
                // 守卫持有截至本轮（含本轮成功）的完整链路，落账时一并写入
                ctx.trace.with_success(&detail, &ch.id),
            );
            // 保活：长思考模型调试时上游长时间无输出，空闲期注入 ": keepalive"
            // 注释行（SSE 规范要求解析器忽略注释行，与数据面 /v1/responses 同法），
            // 防前端/反代在响应完成前断流。
            let keepalive_stream = crate::sse::KeepaliveStream::new(
                body_stream,
                crate::bridge::SSE_KEEPALIVE_INTERVAL,
            );
            let mut response = Body::from_stream(keepalive_stream).into_response();
            for (name, value) in [
                ("Content-Type", "text/event-stream; charset=utf-8"),
                ("Cache-Control", "no-cache"),
            ] {
                if let Ok(v) = axum::http::HeaderValue::from_str(value) {
                    response.headers_mut().insert(name, v);
                }
            }
            return Ok(ChatTestSuccess {
                response,
                detail,
                log: None,
            });
        }
        return match bridge.chat(&chat_req, &bridge_ctx).await {
            Ok(resp) => {
                let content = resp.message.content_str().to_string();
                let usage_json = serde_json::json!({
                    "usage": {
                        "prompt_tokens": resp.usage.prompt_tokens,
                        "completion_tokens": resp.usage.completion_tokens,
                        "total_tokens": resp.usage.total_tokens,
                    }
                });
                let detail = ctx.detail(&ch, Some(200), None, Some(chrono::Utc::now().timestamp()));
                let response = Json(serde_json::json!({
                    "success": true,
                    "data": { "content": content, "model": model, "usage": usage_json.get("usage") }
                }))
                .into_response();
                Ok(ChatTestSuccess {
                    response,
                    detail,
                    log: Some(ChatTestSuccessLog {
                        channel_id: ch.id.clone(),
                        channel_name: ch.name.clone(),
                        model: model.clone(),
                        usage_json,
                        accumulated_text: Some(content),
                        request_body: payload_for_log,
                        upstream_url: account_url,
                    }),
                })
            }
            Err(e) => Err(ChatTestAttemptError::from_bridge(
                &e,
                format!("账号池不可用：{e}"),
            )),
        };
    }

    // ── OpenAI 协议 ──
    if !is_anthropic {
        let url = ch.quirks.append_suffix(&format!("{base}/chat/completions"));
        let mut payload = build_openai_chat_test_payload(
            &ctx.upstream,
            messages_with_system.clone(),
            stream,
            body.temperature,
            body.top_p,
            body.max_tokens,
            body.frequency_penalty,
            body.presence_penalty,
            reasoning_effort_level(&body.reasoning_effort),
        );
        let build_req = |p: &Value| {
            let mut r = client.post(&url).json(p);
            if !api_key.is_empty() {
                r = r.bearer_auth(&api_key);
            }
            // 渠道级静态头（预置供应商的客户端伪装头等）
            ch.quirks.apply_headers(r)
        };
        let sent = build_req(&payload).send().await;
        // #21/A 400 兜底：个别 OpenAI 兼容上游（老 vLLM/自建网关）不识别
        // stream_options 直接 400 → 去掉该字段单次重试（成本一次往返，
        // 不新增渠道能力位开关）。重试也发不出去则保留原 400 走统一失败分支。
        let sent = match sent {
            Ok(resp) if stream && resp.status() == reqwest::StatusCode::BAD_REQUEST => {
                let mut stripped = payload.clone();
                if let Some(obj) = stripped.as_object_mut() {
                    obj.remove("stream_options");
                }
                match build_req(&stripped).send().await {
                    Ok(retry) => {
                        tracing::warn!(
                            "chat_test 上游 400（疑似不识别 stream_options），去字段重试一次: ch={}",
                            ch.id
                        );
                        payload = stripped;
                        Ok(retry)
                    }
                    Err(e) => {
                        tracing::warn!(
                            "chat_test stream_options 重试发送失败: {e}，保留原 400 响应"
                        );
                        Ok(resp)
                    }
                }
            }
            other => other,
        };
        let resp = match sent {
            Ok(resp) => resp,
            Err(e) => {
                return Err(ChatTestAttemptError::from_transport(format!(
                    "Request failed: {e}"
                )))
            }
        };
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(ChatTestAttemptError::from_http_status(
                status.as_u16(),
                format!("Upstream HTTP {status}: {text}"),
            ));
        }
        if stream {
            // 流式：上游 SSE 字节流原样透传。
            // 不能再包一层 Sse::Event —— 那会产出 data: data: {...}
            // 嵌套帧，前端按 OpenAI SSE 解析时全部丢弃，表现为无回复。
            let detail = ctx.detail(
                &ch,
                Some(status.as_u16()),
                None,
                Some(chrono::Utc::now().timestamp()),
            );
            let upstream_headers = [
                ("Content-Type", "text/event-stream; charset=utf-8"),
                ("Cache-Control", "no-cache"),
            ];
            // 保活：透传流空闲期注入 ": keepalive" 注释行（与 responses 同法）
            let logged = chat_test_logged_stream(
                resp.bytes_stream(),
                state.clone(),
                user.clone(),
                ch.id.clone(),
                ch.name.clone(),
                model.clone(),
                payload.clone(),
                url.clone(),
                request_start,
                ctx.trace.with_success(&detail, &ch.id),
            );
            let keepalive_stream =
                crate::sse::KeepaliveStream::new(logged, crate::bridge::SSE_KEEPALIVE_INTERVAL);
            let mut response = Body::from_stream(keepalive_stream).into_response();
            for (name, value) in upstream_headers {
                if let Ok(value) = axum::http::HeaderValue::from_str(value) {
                    response.headers_mut().insert(name, value);
                }
            }
            return Ok(ChatTestSuccess {
                response,
                detail,
                log: None,
            });
        }
        return match resp.json::<Value>().await {
            Ok(json) => {
                let content = json
                    .get("choices")
                    .and_then(|c| c.get(0))
                    .and_then(|c| c.get("message"))
                    .and_then(|m| m.get("content"))
                    .and_then(|c| c.as_str())
                    .unwrap_or("")
                    .to_string();
                let detail = ctx.detail(
                    &ch,
                    Some(status.as_u16()),
                    None,
                    Some(chrono::Utc::now().timestamp()),
                );
                let response = Json(serde_json::json!({
                    "success": true,
                    "data": { "content": content, "model": model, "usage": json.get("usage") }
                }))
                .into_response();
                Ok(ChatTestSuccess {
                    response,
                    detail,
                    log: Some(ChatTestSuccessLog {
                        channel_id: ch.id.clone(),
                        channel_name: ch.name.clone(),
                        model: model.clone(),
                        usage_json: json,
                        accumulated_text: None,
                        request_body: payload,
                        upstream_url: url,
                    }),
                })
            }
            Err(e) => Err(ChatTestAttemptError::from_decode(format!(
                "Upstream returned non-JSON: {e}"
            ))),
        };
    }

    // ── Anthropic 协议 ──
    let url = ch.quirks.append_suffix(&format!("{base}/v1/messages"));
    let mut payload = serde_json::json!({
        "model": ctx.upstream.clone(),
        "max_tokens": body.max_tokens.unwrap_or(1024),
        "messages": messages,
    });
    // Anthropic 的系统提示词是**顶层 `system` 字段**（不是 messages 里的 role=system，
    // 那会被上游拒绝）。空/空白已在上面归一为 None，此处只在 Some 时写入。
    payload = apply_anthropic_system(payload, system_prompt.as_deref());
    if let Some(v) = body.temperature {
        payload["temperature"] = serde_json::json!(v);
    }
    if let Some(v) = body.top_p {
        payload["top_p"] = serde_json::json!(v);
    }
    // 深度思考（Anthropic）：thinking.enabled + budget_tokens，且 max_tokens 必须更大
    if let Some(effort) = reasoning_effort_level(&body.reasoning_effort) {
        let budget: u64 = match effort {
            "high" => 4096,
            "medium" => 2048,
            _ => 1024,
        };
        payload["thinking"] = serde_json::json!({ "type": "enabled", "budget_tokens": budget });
        let need = budget + 1;
        if payload["max_tokens"].as_u64().unwrap_or(0) < need {
            payload["max_tokens"] = serde_json::json!(need);
        }
    }
    if stream {
        payload["stream"] = serde_json::json!(true);
    }
    let mut req = client.post(&url).json(&payload);
    if !api_key.is_empty() {
        req = req.header("x-api-key", &api_key);
    }
    req = req.header("anthropic-version", "2023-06-01");
    req = ch.quirks.apply_headers(req);
    let resp = match req.send().await {
        Ok(resp) => resp,
        Err(e) => {
            return Err(ChatTestAttemptError::from_transport(format!(
                "Request failed: {e}"
            )))
        }
    };
    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(ChatTestAttemptError::from_http_status(
            status.as_u16(),
            format!("Upstream HTTP {status}: {text}"),
        ));
    }
    if stream {
        let detail = ctx.detail(
            &ch,
            Some(status.as_u16()),
            None,
            Some(chrono::Utc::now().timestamp()),
        );
        let upstream_headers = [
            ("Content-Type", "text/event-stream; charset=utf-8"),
            ("Cache-Control", "no-cache"),
        ];
        // B-06：显式 anthropic 透传路径经归一化器转成 OpenAI chunk（usage/
        // thinking/tool_use 不再丢）。归一化后的流是 OpenAI 形状，正好喂给
        // chat_test_logged_stream 的嗅探与记账。
        let normalized = anthropic_normalize_stream(
            resp.bytes_stream(),
            format!("msg_{}", uuid::Uuid::new_v4()),
            model.clone(),
        );
        // 保活：透传流空闲期注入 ": keepalive" 注释行（与 responses 同法）
        let logged = chat_test_logged_stream(
            normalized,
            state.clone(),
            user.clone(),
            ch.id.clone(),
            ch.name.clone(),
            model.clone(),
            payload.clone(),
            url.clone(),
            request_start,
            ctx.trace.with_success(&detail, &ch.id),
        );
        let keepalive_stream =
            crate::sse::KeepaliveStream::new(logged, crate::bridge::SSE_KEEPALIVE_INTERVAL);
        let mut response = Body::from_stream(keepalive_stream).into_response();
        for (name, value) in upstream_headers {
            if let Ok(v) = axum::http::HeaderValue::from_str(value) {
                response.headers_mut().insert(name, v);
            }
        }
        return Ok(ChatTestSuccess {
            response,
            detail,
            log: None,
        });
    }
    match resp.json::<Value>().await {
        Ok(json) => {
            // B-06（非流式）：usage/thinking/tool_use 归一化（见函数注释）。
            let data = normalize_anthropic_response(&json);
            let detail = ctx.detail(
                &ch,
                Some(status.as_u16()),
                None,
                Some(chrono::Utc::now().timestamp()),
            );
            let response = Json(serde_json::json!({
                "success": true,
                "data": data
            }))
            .into_response();
            Ok(ChatTestSuccess {
                response,
                detail,
                log: Some(ChatTestSuccessLog {
                    channel_id: ch.id.clone(),
                    channel_name: ch.name.clone(),
                    model: model.clone(),
                    usage_json: json,
                    accumulated_text: None,
                    request_body: payload,
                    upstream_url: url,
                }),
            })
        }
        Err(e) => Err(ChatTestAttemptError::from_decode(format!(
            "Upstream returned non-JSON: {e}"
        ))),
    }
}

/// 渠道对话调试入口（原 admin.rs 逐字搬运 + 候选 failover）。
pub async fn handle_channel_chat_test(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ChannelChatTestRequest>,
) -> Response {
    // 权限对齐 new-api：Playground 是用户/管理员共用的调试沙盒。
    // 登录用户即可对话，但普通用户不得指定 channel_id（防止探测他人渠道），
    // 只能走「自动选择启用渠道」路径。
    let user = match verify_user(&state, &headers).await {
        Ok(u) => u,
        Err(e) => return e.into_response(),
    };
    let request_start = std::time::Instant::now();
    if !user.is_admin() && !body.channel_id.trim().is_empty() {
        return error_response(
            "Only administrators can target a specific channel",
            StatusCode::FORBIDDEN,
        )
        .into_response();
    }

    // Playground 不绑定渠道：按用户指定的 model 路由到**声明了该模型**的启用渠道
    //（优先级降序逐个尝试，失败切下一个直到成功）。不再「选优先级最高的渠道后
    // 透传任意模型」—— 那会把 A 渠道的模型名发给 B 渠道（B 上游可能静默用别的
    // 模型兜底，日志渠道/模型错位，且无从追溯真实上游模型）。
    // model 为空时保留旧行为：选优先级最高的启用渠道，再取其 models[0]。
    let requested_model = body.model.trim().to_string();

    // 分组模型白名单（与数据面 / Playground 同口径）：普通用户按次扣 2 配额
    // 打上游，若不校验白名单，受限分组用户能用低价在这里调用高价模型。
    if !user.is_admin()
        && !requested_model.is_empty()
        && !state
            .user_group_store
            .allows_model(&user.group, &requested_model)
    {
        return error_response(
            &format!("模型 '{requested_model}' 不在当前分组允许范围内"),
            StatusCode::FORBIDDEN,
        )
        .into_response();
    }

    // ── 候选渠道 ──
    // 指定 channel_id = 管理员明确点某个渠道调试：**不 failover**（只打这一个，
    // 否则「调试这个渠道」的语义就没了）。
    let explicit_channel = !body.channel_id.trim().is_empty();
    let mut notice: Option<String> = None;
    // 逐渠道 notice（渠道已禁用 / 冷却中 / 断路器打开）：这些要如实写进每轮的
    // `AttemptDetail.notice`，否则日志里看不出「这条尝试打的是被禁用的渠道」。
    let mut notices: HashMap<String, String> = HashMap::new();
    let (mut candidates, filtered) = if explicit_channel {
        match state.channel_store.get(&body.channel_id) {
            Some(c) => (vec![c], Vec::new()),
            None => {
                return error_response("Channel not found", StatusCode::NOT_FOUND).into_response()
            }
        }
    } else {
        // 候选链 = 全部渠道（含 disabled）：健康 → 冷却/断路器/限流 → 已禁用。
        // 调试入口不是生产流量，要的是「这个模型到底能不能用」，所以不继承
        // 生产选路的健康门槛（disabled 那批只排最后，仍然会试）。
        let (picks, excluded) =
            crate::api::openai::resolve::chat_test_candidates(&state, &requested_model);
        if picks.len() > 1 {
            let degraded = picks.iter().filter(|p| p.tier > 0).count();
            if degraded > 0 {
                notice = Some(format!(
                    "候选 {} 个渠道：健康 {} 个，另有 {} 个冷却/断开/已禁用，仍会依次尝试",
                    picks.len(),
                    picks.len() - degraded,
                    degraded
                ));
            }
        }
        let mut chain: Vec<Channel> = Vec::with_capacity(picks.len());
        for pick in picks {
            if let Some(n) = pick.notice.clone() {
                notices.insert(pick.channel.id.clone(), n);
            }
            chain.push(pick.channel);
        }
        (chain, excluded)
    };

    if candidates.is_empty() {
        return error_response(
            &format!(
                "No channel declares model '{requested_model}' \
                 (candidate pool covers every channel, disabled included)"
            ),
            StatusCode::BAD_REQUEST,
        )
        .into_response();
    }

    // 指定渠道调试：校验模型属于该渠道（models 非空 = 白名单；空 = 全部，
    // 以发现快照兜底），防止把别的渠道的模型名透传给本渠道上游。
    if explicit_channel && !requested_model.is_empty() {
        let ch = &candidates[0];
        let declared = ch.supports_model(&requested_model)
            || ch
                .effective_models()
                .iter()
                .any(|m| m.eq_ignore_ascii_case(&requested_model));
        if !declared {
            return error_response(
                &format!(
                    "Model '{requested_model}' is not declared by channel '{}' \
                     (check channel models or clear the selection)",
                    ch.name
                ),
                StatusCode::BAD_REQUEST,
            )
            .into_response();
        }
    }

    // 确定目标模型：渠道未配置模型时使用第一个启用渠道声明的模型，
    // 再无则透传空字符串（不再硬编码 glm-4.7-flash 兜底）。
    let model = if !requested_model.is_empty() {
        requested_model.clone()
    } else if let Some(m) = candidates[0].models.first() {
        m.clone()
    } else {
        state
            .channel_store
            .list()
            .into_iter()
            .filter(|c| c.is_enabled())
            .find_map(|c| c.models.into_iter().find(|m| !m.is_empty()))
            .unwrap_or_default()
    };

    // 模型是「推断」出来的（请求没带 model）时，候选必须都声明同一个模型：
    // 否则跨渠道换模型 = 悄悄用别的模型兜底。推断不出候选就只试首个（旧行为）。
    if requested_model.is_empty() {
        let narrowed: Vec<Channel> = candidates
            .iter()
            .filter(|c| c.auto_pick_supports(&model))
            .cloned()
            .collect();
        if narrowed.is_empty() {
            candidates.truncate(1);
        } else {
            candidates = narrowed;
        }
    }

    // B-03：空 model 绕过分组白名单的口子 —— 请求没带 model 时也要对**推断出的**
    // 模型做白名单校验（原实现只在 requested_model 非空时校验，`model:""` 可直接
    // 被路由到任意渠道的 models[0]）。管理员豁免（调试职责）。
    if !user.is_admin() {
        if let Err((status, msg)) = group_model_gate(&model, |m| {
            state.user_group_store.allows_model(&user.group, m)
        }) {
            return error_response(&msg, status).into_response();
        }
        // B-03：与数据面同口径 —— 未定价模型 403（model_not_priced）。
        // 管理员调试豁免（要能探活尚未定价的新模型）；普通用户按次扣 2 额度，
        // 未定价模型 cost=0 等于白嫖上游。
        if let Err((status, Json(err))) = crate::api::openai::ensure_model_priced(&state, &model) {
            return (status, Json(err)).into_response();
        }
    }

    // B-02：配额预检。原实现只在**上游成功之后**尝试扣费，且扣费失败仅 warn，
    // 余额为 0 的用户可以无限免费对话（上游 token 真实消耗）。这里在发起上游
    // 前先按与扣费同口径的「订阅池 + 钱包」估算可用额度，不足 2 直接 402。
    if !user.is_admin() {
        let fresh = state
            .user_store
            .get_by_id(&user.id)
            .unwrap_or_else(|| user.clone());
        let now = chrono::Utc::now().timestamp();
        let pools: Vec<(i64, i64)> = state
            .subscription_store
            .find_active(&user.id, now)
            .into_iter()
            .map(|s| (s.amount_total, s.amount_used))
            .collect();
        if !chat_test_quota_sufficient(fresh.remaining(), pools) {
            return error_response(
                &format!(
                    "配额不足：本次对话需要 {CHAT_TEST_QUOTA_PER_REQUEST} 额度，请充值或开通订阅"
                ),
                StatusCode::PAYMENT_REQUIRED,
            )
            .into_response();
        }
    }

    // 调度留痕在候选定型（含上面的模型收窄）后再建，`candidate_channels` 才是
    // 真正会按顺序尝试的那份名单。
    let trace = ChatTestTrace {
        candidate_channels: candidates.iter().map(|c| c.id.clone()).collect(),
        filtered_channels: filtered,
        ..Default::default()
    };

    // B-10：非流式请求也要登记在途（流式在两条 stream 包装里各自登记）。
    // 生命周期 = 本 handler；drop 即注销。聊天页恒流式，此项主要让管理面
    // 「在途请求」能看见非流式调试请求。
    let _nonstream_inflight = if !body.stream {
        let source = if user.is_admin() {
            "admin_chat_test"
        } else {
            "user_chat"
        };
        let (_id, guard) = state.inflight.begin_with_source(
            model.clone(),
            false,
            Some(user.id.clone()),
            None,
            source,
        );
        Some(guard)
    } else {
        None
    };

    // 构建消息列表：history + 当前消息（多模态时 content 为块数组）
    let mut messages: Vec<Value> = body.history.clone();
    messages.push(serde_json::json!({ "role": "user", "content": body.message.clone() }));

    let client = match reqwest::Client::builder()
        // 强制 HTTP/1.1：防 h2 PING 帧掩蔽读超时检测（同共享 client，见 main.rs）
        .http1_only()
        .timeout(std::time::Duration::from_secs(120))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return error_response(
                &format!("HTTP client error: {e}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
            .into_response()
        }
    };

    // 供应商标识反查（与请求日志 provider 列同一把刀）：先克隆一份给只读闭包，
    // 避免与下面 `move` 进尝试闭包的 `state` 冲突。
    let provider_state = state.clone();
    let global_notice = notice;
    let candidates: Vec<(Channel, Option<String>)> = candidates
        .into_iter()
        .map(|ch| {
            let per = notices.remove(&ch.id);
            (ch, per.or_else(|| global_notice.clone()))
        })
        .collect();
    let failover = chat_test_failover(
        candidates,
        &model,
        trace,
        |cid: &str| crate::api::openai::resolve::provider_of_channel_id(&provider_state, cid),
        {
            let state = state.clone();
            let user = user.clone();
            let body = body.clone();
            let messages = messages.clone();
            let client = client.clone();
            move |ch: Channel, ctx: ChatTestAttemptContext| -> ChatTestAttemptFut {
                let state = state.clone();
                let user = user.clone();
                let body = body.clone();
                let messages = messages.clone();
                let client = client.clone();
                boxed_attempt(chat_test_attempt_once(
                    state,
                    user,
                    body,
                    messages,
                    client,
                    ch,
                    ctx,
                    request_start,
                ))
            }
        },
    )
    .await;

    let latency_ms = request_start.elapsed().as_millis() as u64;
    if let Some(success) = failover.success {
        // 成功轮：非流式的账在这里落（流式由守卫在流结束时落）；渠道/模型/供应商
        // 一律记**实际成功的那个**渠道，不是第一个尝试的。
        if let Some(log) = success.log {
            record_chat_test_usage(
                &state,
                &user,
                &log.channel_id,
                &log.channel_name,
                &log.model,
                &log.usage_json,
                log.accumulated_text.as_deref(),
                &log.request_body,
                &log.upstream_url,
                latency_ms,
                &failover.trace,
                200,
                true,
                None,
            );
        }
        return success.response;
    }

    // 全败：一条请求日志 + 聚合错误（逐渠道原因同时进 attempt_details）。
    let mut error = failover
        .error
        .unwrap_or_else(|| "所有候选渠道均失败".to_string());
    // 「试了几个、跳过几个、各是什么状态」必须说清楚。
    //
    // 调试入口的候选链只排除「models 白名单明确不含该模型」的渠道，其余（含
    // disabled、冷却中）都会真的被试一次。用户看到失败时要能回答「还有没有没试的」：
    // 线上曾经的形态是 39 个渠道只试 1 个却只回一条 502，用户只能猜。
    {
        let tried = failover.trace.attempt_details.len();
        let skipped = failover.trace.filtered_channels.len();
        let mut tail = format!(
            "（本次共尝试 {tried} 个渠道，候选链 {} 个",
            failover.trace.candidate_channels.len()
        );
        if skipped == 0 {
            tail.push_str("；没有任何渠道被排除在候选之外");
        } else {
            tail.push_str(&format!("；另有 {skipped} 个渠道未进候选："));
            for (i, f) in failover.trace.filtered_channels.iter().enumerate() {
                if i > 0 {
                    tail.push('；');
                }
                tail.push_str(&format!("{} — {}", f.channel_id, f.reason));
            }
        }
        tail.push('）');
        error.push_str(&tail);
    }
    let last = failover.trace.attempt_details.last();
    let (channel_id, channel_name) = last
        .map(|a| (a.channel_id.clone(), a.channel_name.clone()))
        .unwrap_or_default();
    record_chat_test_failure(
        &state,
        &user,
        &channel_id,
        &channel_name,
        &model,
        last.and_then(|a| a.status).unwrap_or(502),
        &error,
        latency_ms,
        &failover.trace,
    );
    // 结构化附带逐渠道明细（前端只读 `error` 字符串；`attempts` 供调试面展示链路）
    let filtered: Vec<Value> = failover
        .trace
        .filtered_channels
        .iter()
        .map(|f| {
            serde_json::json!({
                "channelId": f.channel_id,
                "reason": f.reason,
            })
        })
        .collect();
    let attempts: Vec<Value> = failover
        .trace
        .attempt_details
        .iter()
        .map(|a| {
            serde_json::json!({
                "channelId": a.channel_id,
                "channelName": a.channel_name,
                "status": a.status,
                "error": a.error,
                // 渠道状态标记（已禁用 / 冷却中 / 断路器打开），让「这条尝试打的是
                // 一个管理员关掉的渠道」在日志与响应里都看得出来
                "notice": a.notice,
            })
        })
        .collect();
    (
        StatusCode::BAD_GATEWAY,
        Json(serde_json::json!({
            "success": false,
            "error": error,
            "attempts": attempts,
            "filtered": filtered,
            "candidateCount": failover.trace.candidate_channels.len(),
            "triedCount": failover.trace.attempt_details.len(),
        })),
    )
        .into_response()
}

/// #21/B：账号池归一化流尾部合成的 usage 收尾帧（`[DONE]` 前最后一帧）。
///
/// 抽成纯函数便于行为测试钉死形状：OpenAI `chat.completion.chunk` 口径、
/// `choices` 为空数组（不再带正文）、顶层 `usage` 带三个数字；
/// `estimated=true` 时额外挂同名标记供前端画「估算」角标，上游真值时不写该键。
/// 返回完整字节串（尾帧 + `[DONE]`），前端两条流式链路的解析入口一致。
fn usage_tail_frame(id: &str, model: &str, usage: &Value, estimated: bool) -> String {
    let mut frame = serde_json::json!({
        "id": id,
        "object": "chat.completion.chunk",
        "created": chrono::Utc::now().timestamp(),
        "model": model,
        "choices": [],
        "usage": usage,
    });
    if estimated {
        frame["estimated"] = serde_json::json!(true);
    }
    format!("data: {}\n\ndata: [DONE]\n\n", frame)
}

/// #21/B：流尾 usage 的取值规则 —— **上游真值优先，缺失才自报估算**。
///
/// 账号池归一化链路的 usage 只能由后端合成：bridge 若已从上游解析到真值
/// （`ChatChunk.usage`，OpenAI include_usage 终帧 / Anthropic message_delta），
/// 原样采用且不标记；否则按「提示估算 + 输出文本估算」自报并置
/// `estimated=true`，同一数字回写给记账守卫，保证展示与扣费是同一口径。
fn resolve_tail_usage(
    upstream_usage: Option<Value>,
    prompt_tokens_est: u64,
    model: &str,
    output: &str,
) -> (Value, bool) {
    if let Some(u) = upstream_usage {
        return (u, false);
    }
    let completion = crate::token_estimate::count_text(model, output) as u64;
    (
        serde_json::json!({
            "prompt_tokens": prompt_tokens_est,
            "completion_tokens": completion,
            "total_tokens": prompt_tokens_est + completion,
        }),
        true,
    )
}

/// #38/P1：流尾「到底发哪些字节」的决策，从 `done` 闭包里抽成纯函数。
///
/// 抽函数的唯一目的是**让「错误帧后不补 usage 尾帧」这条不变量可测**：原先它
/// 是 `futures::stream::once(async move { … })` 闭包里的 inline 判断，闭包宿主
/// 还要构造吃 `AppState` 的守卫，按本仓「带测的先例全是纯函数」的路子没法直接测。
///
/// 返回 `(待发字节, 需要回写 usage_slot 的值)`。**语义与搬动前逐字节一致**，
/// 「是否发帧」这个可观测形状一个都没改（⇒ 前端桩与 e2e 零跟进）：
/// - `errored == true` ⇒ 恰为 `data: [DONE]\n\n`，**不含 usage 帧**，也不回写。
///   错误帧自己已经带 `[DONE]` 收尾；再挂一帧估算 usage，前端会在错误气泡后面
///   显示莫名数字（前端不在 `[DONE]` 停，也不替后端兜底）——这是**显示假数字**，
///   比数字失真严重，所以这条必须由单测钉住。
/// - 否则走 [`resolve_tail_usage`]：上游真值 → `estimated` 键不写、不回写
///   （slot 里已经是真值）；估算 → 尾帧带 `estimated: true`，并把**同一份数字**
///   作为第二返回值交回调用方写 slot，保证展示与扣费同口径。
fn usage_tail_bytes(
    errored: bool,
    upstream_usage: Option<Value>,
    prompt_tokens_est: u64,
    model: &str,
    output: &str,
    frame_id: &str,
) -> (String, Option<Value>) {
    if errored {
        return ("data: [DONE]\n\n".to_string(), None);
    }
    let (usage, estimated) = resolve_tail_usage(upstream_usage, prompt_tokens_est, model, output);
    let frame = usage_tail_frame(frame_id, model, &usage, estimated);
    // 只有估算分支需要回写：真值本来就在 slot 里，重复写一次是多余的。
    (frame, if estimated { Some(usage) } else { None })
}

/// #38 遗留口子 2：把「记账守卫喂给 [`record_chat_test_usage`] 的那份 JSON」抽成纯函数。
///
/// 原先这段决策 inline 在 `AccountStreamGuard::drop` 里，而 `drop` 要拿 `AppState`
/// 和各 store 才能记账，与本仓「带测的全是纯函数」的先例相悖
/// ⇒ P2(b) 落的那条「断线时不再传 `Value::Null`」**当时没有单测**，钉住的只是它调用的
/// [`resolve_tail_usage`]。抽出来之后守卫臂只剩一行胶水，**形状**可以被单测钉住。
///
/// 语义**逐字节照搬搬动前**（一个分支都不改）：slot 有值 ⇒ 原样采用（上游真值、或正常收尾时
/// `usage_tail_bytes` 回写的估算，都在 slot 里，估算入参不参与）；slot 空（客户端断连，
/// `done` 闭包根本没执行）⇒ 用调用方给的 `prompt_tokens_est` 合成同一份估算。
/// 两支都带 `choices[0].message.content = 正文`，所以日志 debug 快照的可排查性不降。
fn tail_account_usage_json(
    slot: Option<Value>,
    prompt_tokens_est: u64,
    model: &str,
    output: &str,
) -> Value {
    // `unwrap_or_else`（惰性）：slot 有值时连估算都不该跑。
    let usage =
        slot.unwrap_or_else(|| resolve_tail_usage(None, prompt_tokens_est, model, output).0);
    serde_json::json!({
        "usage": usage,
        "choices": [{ "message": { "content": output } }],
    })
}

/// B-08：上游流中途出错时合成的标准 SSE 错误帧（`event: error` + `[DONE]`）。
///
/// 两条流包装（账号池归一化流、透传流）共用同一形状，前端解析后以错误气泡收尾。
fn sse_error_frame(e: &dyn std::fmt::Display) -> String {
    let safe_msg = crate::error_translate::sanitize_error_message(&e.to_string());
    let err_data = serde_json::json!({
        "error": { "message": safe_msg, "type": "upstream_error", "code": "upstream_error" }
    })
    .to_string();
    format!("event: error\ndata: {err_data}\n\ndata: [DONE]\n\n")
}

/// 账号池 chat_test 流式包装：把 AccountBridge 的归一化 `ChatChunk` 序列化为
/// OpenAI SSE 帧（与数据面 /v1/chat/completions 的 wire 形状一致，前端
/// `parseSseFrame` 按 choices[0].delta 解析），并在流结束/drop 时记账。
///
/// 与 `chat_test_logged_stream` 的区别：那边透传上游原始字节流，这边是
/// bridge 归一化块（账号池的各家私有协议已在 bridge 内转成 OpenAI 方言）。
#[allow(clippy::too_many_arguments)]
fn account_chat_test_stream(
    inner: crate::bridge::ChatChunkStream,
    state: AppState,
    user: crate::user::User,
    channel_id: String,
    channel_name: String,
    model: String,
    request_body: Value,
    upstream_url: String,
    request_start: std::time::Instant,
    // #21/B：调用方用 `count_chat_prompt`（与数据面 / 499 同款口径）算好的
    // 提示 token 估算值，仅在流尾没有上游真 usage 时兜底合成 usage 帧。
    prompt_tokens_est: u64,
    // 截至本轮（含本轮成功）的完整尝试链：流结束时随记账一并写进请求日志，
    // AI 运维的调试面因此能看到「试过哪些渠道、各自什么错」。
    trace: ChatTestTrace,
) -> impl Stream<Item = Result<bytes::Bytes, std::convert::Infallible>> {
    // P1：登记在途请求 —— 在参数被 move 进 `AccountStreamGuard` 之前先登记。
    // 来源标记区分普通用户聊天（user_chat）与管理员渠道调试（admin_chat_test）。
    // guard 随流存活（移进 GuardedStream），流结束/断连即注销。
    let source = if user.is_admin() {
        "admin_chat_test"
    } else {
        "user_chat"
    };
    let (_inflight_id, inflight_guard) =
        state
            .inflight
            .begin_with_source(model.clone(), true, Some(user.id.clone()), None, source);
    inflight_guard.set_channel(
        &state.inflight,
        Some(channel_id.clone()),
        Some(channel_name.clone()),
    );
    let cancel_signal = inflight_guard.cancel_signal();

    // 输出文本累积（估算 completion tokens；含 reasoning）
    let acc = std::sync::Arc::new(parking_lot::Mutex::new(String::new()));
    let acc_for_map = acc.clone();
    // #21/B：bridge 归一化块的 usage 字段（OpenAI include_usage 终帧 /
    // Anthropic message_delta 已在 bridge 内解析成 UsageStats）。有真值时
    // 流尾直接用真值（estimated=false），没有才自报估算。
    let usage_slot = std::sync::Arc::new(parking_lot::Mutex::new(Option::<Value>::None));
    let usage_for_map = usage_slot.clone();
    let model_for_tail = model.clone();
    let acc_for_tail = acc.clone();
    let usage_for_tail = usage_slot.clone();
    // 出错帧自带 `[DONE]` 收尾，此时不再补 usage 尾帧（避免错误气泡后面挂估算数字）
    let errored = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let errored_for_map = errored.clone();
    let errored_for_tail = errored.clone();
    let errored_for_guard = errored;
    // B-04：流是否**正常走完**（尾帧闭包被执行）。客户端 abort → 整个流被 drop、
    // `done` 不执行 ⇒ completed=false，守卫据此区分「正常结束」与「中途断开」。
    let completed = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let completed_for_done = completed.clone();
    let completed_for_guard = completed.clone();

    let mapped = inner.map(
        move |chunk_result| -> Result<bytes::Bytes, std::convert::Infallible> {
            match chunk_result {
                Ok(chunk) => {
                    // #21/B：上游真 usage 优先留存（bridge 已归一化为 UsageStats）
                    if let Some(stats) = &chunk.usage {
                        *usage_for_map.lock() = Some(serde_json::json!({
                            "prompt_tokens": stats.prompt_tokens,
                            "completion_tokens": stats.completion_tokens,
                            "total_tokens": stats.total_tokens,
                        }));
                    }
                    let mut delta = serde_json::json!({
                        "content": chunk.delta.content.clone().unwrap_or_default(),
                    });
                    if let Some(reasoning) = &chunk.delta.reasoning {
                        crate::token_estimate::push_capped(&mut acc_for_map.lock(), reasoning);
                        delta["reasoning_content"] = Value::String(reasoning.clone());
                    }
                    if let Some(text) = &chunk.delta.content {
                        crate::token_estimate::push_capped(&mut acc_for_map.lock(), text);
                    }
                    // 工具调用增量：原样透传（与数据面口径一致），前端会忽略
                    // tool_calls 帧（只渲染 content/reasoning），但保留可调试性。
                    if let Some(tool_calls) = &chunk.delta.tool_calls {
                        delta["tool_calls"] = Value::Array(
                            tool_calls
                                .iter()
                                .map(|tc| {
                                    serde_json::json!({
                                        "index": tc.index,
                                        "id": tc.id,
                                        "type": "function",
                                        "function": {
                                            "name": tc.function_name,
                                            "arguments": tc.arguments,
                                        },
                                    })
                                })
                                .collect(),
                        );
                    }
                    let finish = chunk.finish_reason.map(|fr| match fr {
                        crate::bridge::FinishReason::Stop => "stop",
                        crate::bridge::FinishReason::Length => "length",
                        crate::bridge::FinishReason::ContentFilter => "content_filter",
                        crate::bridge::FinishReason::ToolCalls => "tool_calls",
                    });
                    let sse_data = serde_json::json!({
                        "id": chunk.id,
                        "object": "chat.completion.chunk",
                        "created": chrono::Utc::now().timestamp(),
                        "model": chunk.model,
                        "choices": [{ "index": 0, "delta": delta, "finish_reason": finish }],
                    })
                    .to_string();
                    Ok(bytes::Bytes::from(format!("data: {sse_data}\n\n")))
                }
                Err(e) => {
                    // 与数据面同款标准 SSE 错误帧：前端解析后以错误气泡收尾
                    tracing::warn!("account chat_test stream error: {e}");
                    errored_for_map.store(true, std::sync::atomic::Ordering::Relaxed);
                    Ok(bytes::Bytes::from(sse_error_frame(&e)))
                }
            }
        },
    );

    // Drop 守卫：流消费完/客户端断连时兜底记账（与 ChatTestLogGuard 同款语义）
    struct AccountStreamGuard {
        state: AppState,
        user: crate::user::User,
        channel_id: String,
        channel_name: String,
        model: String,
        request_body: Value,
        upstream_url: String,
        request_start: std::time::Instant,
        acc: std::sync::Arc<parking_lot::Mutex<String>>,
        usage_slot: std::sync::Arc<parking_lot::Mutex<Option<Value>>>,
        // #38/P2(b)：调用方用 count_chat_prompt 算好的 prompt 估算值。
        // 客户端断连时 done 闭包根本不执行、slot 留空，守卫必须还能给出
        // 与数据面同口径的 prompt 数字（原先这里只能传 Null → 记 0）。
        prompt_tokens_est: u64,
        trace: ChatTestTrace,
        fired: std::sync::atomic::AtomicBool,
        // B-04：正常走完 / 出错 / 客户端中途断开 的判据。
        completed: std::sync::Arc<std::sync::atomic::AtomicBool>,
        errored: std::sync::Arc<std::sync::atomic::AtomicBool>,
    }
    impl std::ops::Drop for AccountStreamGuard {
        fn drop(&mut self) {
            if self.fired.swap(true, std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            let output = self.acc.lock().clone();
            // #21/B + #38/P2(b)：展示与扣费同源，取值/形状的规则全在
            // `tail_account_usage_json`（纯函数、有单测钉住「断线时不再传 Null」）。
            // 这里只剩「取共享状态 → 调它 → 记账」的胶水。
            let usage_json = tail_account_usage_json(
                self.usage_slot.lock().clone(),
                self.prompt_tokens_est,
                &self.model,
                &output,
            );
            // B-04：无产出且未正常结束 = 客户端在首帧前中止 → 不扣费、记 499；
            // 有产出（含推理）或正常走完 → 扣费。出错帧 → 502。
            let completed = self.completed.load(std::sync::atomic::Ordering::SeqCst);
            let errored = self.errored.load(std::sync::atomic::Ordering::SeqCst);
            let produced = !output.trim().is_empty();
            let (status_code, charge, error_msg) =
                stream_guard_outcome(completed, errored, produced);
            record_chat_test_usage(
                &self.state,
                &self.user,
                &self.channel_id,
                &self.channel_name,
                &self.model,
                &usage_json,
                Some(&output),
                &self.request_body,
                &self.upstream_url,
                self.request_start.elapsed().as_millis() as u64,
                &self.trace,
                status_code,
                charge,
                error_msg,
            );
        }
    }
    let guard = AccountStreamGuard {
        state,
        user,
        channel_id,
        channel_name,
        model,
        request_body,
        upstream_url,
        request_start,
        acc: acc.clone(),
        usage_slot: usage_slot.clone(),
        prompt_tokens_est,
        trace,
        fired: std::sync::atomic::AtomicBool::new(false),
        completed: completed_for_guard,
        errored: errored_for_guard,
    };

    let done = futures::stream::once(async move {
        // B-04：尾帧闭包只在流被正常消费到末尾时执行（客户端 abort 时整个流被
        // drop，闭包永不运行）——这里就是「正常完成」的唯一信号。
        completed_for_done.store(true, std::sync::atomic::Ordering::SeqCst);
        // #38/P1：发不发尾帧、发什么内容的决策已抽进 usage_tail_bytes（纯函数、
        // 有单测钉形状），这里只剩「取共享状态 → 调它 → 回写」的胶水。
        // errored 分支同样会先 clone 一次 slot/acc 并生成 frame_id：两者都无
        // 副作用（只读取锁、uuid 不外泄），实际发出的字节与搬动前逐字节一致。
        let (tail, writeback) = usage_tail_bytes(
            errored_for_tail.load(std::sync::atomic::Ordering::Relaxed),
            usage_for_tail.lock().clone(),
            prompt_tokens_est,
            &model_for_tail,
            &acc_for_tail.lock().clone(),
            &format!("chatcmpl-{}", uuid::Uuid::new_v4()),
        );
        if let Some(usage) = writeback {
            // 估算分支回写，记账守卫吃同一口径（展示 = 扣费，不分裂）
            *usage_for_tail.lock() = Some(usage);
        }
        Ok::<_, std::convert::Infallible>(bytes::Bytes::from(tail))
    });
    // 先记成功：chat_test 记账以 drop 守卫为准，这里只做包装
    crate::api::openai::GuardedStream {
        inner: Box::pin(mapped.chain(done)),
        _guard: guard,
        // 管理员「终止在途请求」时立刻收尾下游流
        cancel: Some(cancel_signal),
        _inflight: Some(inflight_guard),
        // 管理面渠道测试不占用网关 Key 用量额度
        _usage_lease: None,
    }
}

/// chat_test 记账：落请求日志 + usage 统计 + Prometheus 指标。
///
/// 管理员测试自己的渠道是管理职责（不扣费），普通用户聊天按次扣费
/// （见 charge_chat_test_request）。token 优先取上游 usage 块；
/// 缺失时按累积文本估算。两侧都落 RequestLog——`log_body` 开启时
/// 快照含请求正文与响应正文，日志详情可回放整次对话。
#[allow(clippy::too_many_arguments)]
fn record_chat_test_usage(
    state: &AppState,
    user: &crate::user::User,
    channel_id: &str,
    channel_name: &str,
    model: &str,
    usage_json: &Value,
    accumulated_text: Option<&str>,
    request_body: &Value,
    upstream_url: &str,
    latency_ms: u64,
    trace: &ChatTestTrace,
    // B-04：流式守卫按「是否正常完成 / 是否有产出」决定终态码与是否扣费；
    // 非流式成功固定 (200, true, None)。
    status_code: u16,
    charge: bool,
    error_msg: Option<&str>,
) {
    let (p, c) = super::playground::extract_usage_tokens(usage_json);
    // usage 缺失（部分流式/小模型）：按估算文本兜底
    let output_text = accumulated_text.unwrap_or("");
    let c = if c == 0 && !output_text.is_empty() {
        crate::token_estimate::count_text(model, output_text) as u64
    } else {
        c
    };

    // 普通用户按次计费（1 次 = 2 额度，订阅池优先 + 钱包兜底）；管理员豁免。
    // B-04：客户端在首帧前中止 / 无任何产出时不扣费（`charge=false`）。
    if charge && !user.is_admin() {
        charge_chat_test_request(state, &user.id);
    }
    // 两侧都落日志（可追溯）；log_body 开启时挂正文快照（流式 = 累积文本）
    let debug = crate::log::LogDebugSnapshot::new(
        Some(request_body.to_string()),
        Some(if usage_json.is_null() {
            output_text.to_string()
        } else {
            usage_json.to_string()
        }),
        Some(upstream_url.to_string()),
    );
    let group = user.group.clone();
    let cost = state
        .pricing_store
        .calculate_cost_quoted(model, p, c, &group)
        .unwrap_or(0);
    let log = crate::log::RequestLog {
        purge_applied: false,
        special_route: None,
        id: uuid::Uuid::new_v4().to_string(),
        user_id: Some(user.id.clone()),
        key_id: Some("chat_test".to_string()),
        channel_id: Some(channel_id.to_string()),
        channel_name: Some(channel_name.to_string()),
        // 供应商（与数据面同口径）：按 channel_id 反查；渠道已删 → None。
        provider: crate::api::openai::resolve::provider_of_channel_id(state, channel_id),
        model: model.to_string(),
        origin_model: Some(model.to_string()),
        input_tokens: p,
        output_tokens: c,
        cost: if user.is_admin() { 0 } else { cost },
        channel_cost: cost,
        latency_ms,
        status_code,
        error_msg: error_msg.map(str::to_string),
        ip: None,
        client_name: crate::api::client_id::SELF_CLIENT.to_string(),
        client_version: String::new(),
        request_id: None,
        created_at: chrono::Utc::now().timestamp(),
        candidate_channels: trace.candidate_channels.clone(),
        cache_hit: false,
        conversation: None,
        filtered_channels: trace.filtered_channels.clone(),
        selected_channel: trace.selected_channel.clone(),
        debug,
        first_response_ms: None,
        attempts: trace.attempts(),
        sensitive_hits: Vec::new(),
        phase: String::new(),
        route_config: None,
        route_truncated: 0,
        attempt_details: trace.attempt_details.clone(),
        attempt_details_truncated: 0,
        account_skips: Vec::new(),
    };
    if let Err(e) = state.log_store.requests.add(log) {
        tracing::warn!("chat_test request log write failed: {e}");
    }
    // 全局 usage 统计与 Prometheus 指标（管理员也累计——上游消耗真实发生）
    state.usage_tracker.accumulate(p, c, 0, 0, 0, 0.0);
    crate::metrics::global().record_request(model, channel_id, "ok", latency_ms);
    crate::metrics::global().record_tokens(model, "prompt", p);
    crate::metrics::global().record_tokens(model, "completion", c);
}

/// chat_test 失败也落日志（不计费、不进 usage 统计）——
/// 用量日志页需能看到渠道调试的失败请求与上游错误原因。
#[allow(clippy::too_many_arguments)]
fn record_chat_test_failure(
    state: &AppState,
    user: &crate::user::User,
    channel_id: &str,
    channel_name: &str,
    model: &str,
    status_code: u16,
    upstream_error: &str,
    latency_ms: u64,
    trace: &ChatTestTrace,
) {
    let log = crate::log::RequestLog {
        purge_applied: false,
        special_route: None,
        id: uuid::Uuid::new_v4().to_string(),
        user_id: Some(user.id.clone()),
        key_id: Some("chat_test".to_string()),
        channel_id: Some(channel_id.to_string()),
        channel_name: Some(channel_name.to_string()),
        // 供应商（与数据面同口径）：按 channel_id 反查；渠道已删 → None。
        provider: crate::api::openai::resolve::provider_of_channel_id(state, channel_id),
        model: model.to_string(),
        origin_model: Some(model.to_string()),
        input_tokens: 0,
        output_tokens: 0,
        cost: 0,
        channel_cost: 0,
        latency_ms,
        status_code,
        error_msg: Some(upstream_error.chars().take(500).collect()),
        ip: None,
        client_name: crate::api::client_id::SELF_CLIENT.to_string(),
        client_version: String::new(),
        request_id: None,
        created_at: chrono::Utc::now().timestamp(),
        candidate_channels: trace.candidate_channels.clone(),
        cache_hit: false,
        conversation: None,
        filtered_channels: trace.filtered_channels.clone(),
        selected_channel: None,
        debug: None,
        first_response_ms: None,
        attempts: trace.attempts(),
        sensitive_hits: Vec::new(),
        phase: String::new(),
        route_config: None,
        route_truncated: 0,
        attempt_details: trace.attempt_details.clone(),
        attempt_details_truncated: 0,
        account_skips: Vec::new(),
    };
    if let Err(e) = state.log_store.requests.add(log) {
        tracing::warn!("chat_test failure log write failed: {e}");
    }
}

/// 从 SSE 帧里取 OpenAI 口径的 usage 终帧内容（顶层 `usage`）。
///
/// 只认 `prompt_tokens`/`completion_tokens` 命名 —— Anthropic `message_delta`
/// 的 usage 是 `input_tokens`/`output_tokens`，`extract_usage_tokens` 读不到，
/// 若当上游真值会把计费打成 0，故此处刻意不收（维持原按文本估算口径）。
fn openai_stream_usage(frame: &Value) -> Option<Value> {
    frame
        .get("usage")
        .filter(|u| u.get("prompt_tokens").is_some() || u.get("completion_tokens").is_some())
        .cloned()
}

/// B-06：把 Anthropic 原生 SSE 字节流归一化为 OpenAI `chat.completion.chunk` SSE。
///
/// 仅用于 chat_test 的**显式 `protocol:anthropic` 透传路径**（聊天页经 B-01 已走
/// bridge，不走这里）。此前该路径原样转发 Anthropic 原生字节，前端只认
/// `delta.text`，usage / thinking / tool_use 全丢。现在经
/// [`crate::bridge::anthropic::AnthropicSseNormalizer`]（与 AnthropicBridge 流式
/// 同一份解析逻辑）归一化，输出 OpenAI chunk；上游错误/结束都补标准帧。
///
/// 返回的流 Item 类型与输入一致（`Result<Bytes, E>`），可直接喂给
/// [`chat_test_logged_stream`]（其嗅探的是 OpenAI 形状，正好匹配归一化输出）。
fn anthropic_normalize_stream<S, E>(
    mut inner: S,
    id: String,
    model: String,
) -> impl Stream<Item = Result<bytes::Bytes, E>>
where
    S: Stream<Item = Result<bytes::Bytes, E>> + Unpin,
    E: std::fmt::Display,
{
    use futures::StreamExt;
    let mut decoder = crate::sse::SseDecoder::new();
    let mut normalizer = crate::bridge::anthropic::AnthropicSseNormalizer::new(&id, &model);
    let mut out_buf = std::collections::VecDeque::<bytes::Bytes>::new();
    let mut finished = false;

    futures::stream::poll_fn(move |cx| {
        loop {
            // 先吐已生成的归一化字节
            if let Some(b) = out_buf.pop_front() {
                return std::task::Poll::Ready(Some(Ok(b)));
            }
            if finished {
                return std::task::Poll::Ready(None);
            }
            match inner.poll_next_unpin(cx) {
                std::task::Poll::Ready(Some(Ok(chunk))) => {
                    let mut produced = String::new();
                    for ev in decoder.feed(chunk.as_ref()) {
                        match ev {
                            crate::sse::SseEvent::Data(payload) => {
                                produced.push_str(&normalizer.feed(&payload));
                            }
                            crate::sse::SseEvent::Done => {
                                produced.push_str(&normalizer.finish());
                            }
                            crate::sse::SseEvent::Error(msg) => {
                                produced.push_str(&sse_error_frame(&msg));
                            }
                        }
                    }
                    if !produced.is_empty() {
                        out_buf.push_back(bytes::Bytes::from(produced));
                    }
                    // 继续循环（可能有积压/也可能要拉下一块）
                }
                std::task::Poll::Ready(Some(Err(e))) => {
                    // 上游中途断流：与其它链路同款合成错误帧，然后结束。
                    let frame = sse_error_frame(&e);
                    finished = true;
                    out_buf.push_back(bytes::Bytes::from(frame));
                    return std::task::Poll::Ready(out_buf.pop_front().map(Ok));
                }
                std::task::Poll::Ready(None) => {
                    // 流结束：补解析尾帧 + 收尾 [DONE]。
                    let mut produced = String::new();
                    match decoder.finish() {
                        Some(crate::sse::SseEvent::Data(payload)) => {
                            produced.push_str(&normalizer.feed(&payload));
                        }
                        Some(crate::sse::SseEvent::Error(msg)) => {
                            produced.push_str(&sse_error_frame(&msg));
                        }
                        _ => {}
                    }
                    produced.push_str(&normalizer.finish());
                    finished = true;
                    if !produced.is_empty() {
                        out_buf.push_back(bytes::Bytes::from(produced));
                    }
                    // 回到循环顶部吐出，或 None
                }
                std::task::Poll::Pending => return std::task::Poll::Pending,
            }
        }
    })
}

/// chat_test 流式透传包装流：边转发边累积 SSE 增量，流结束（正常或断连
/// drop）时估算 token 并落日志。
///
/// 复用数据面 [`crate::api::openai::GuardedStream`] + Drop 守卫语义：
/// 客户端断连时 hyper 中途 drop 响应体流，守卫随流 drop 兜底记账，
/// 不漏记、不重记（原子标志互斥）。
#[allow(clippy::too_many_arguments)]
fn chat_test_logged_stream<S, E>(
    inner: S,
    state: AppState,
    user: crate::user::User,
    channel_id: String,
    channel_name: String,
    model: String,
    request_body: Value,
    upstream_url: String,
    request_start: std::time::Instant,
    // 截至本轮（含本轮成功）的完整尝试链：流结束时随记账一并写进请求日志
    trace: ChatTestTrace,
) -> impl Stream<Item = Result<bytes::Bytes, E>>
where
    S: Stream<Item = Result<bytes::Bytes, E>> + Unpin,
    // B-08：透传中途上游断流时，把 Err 转成标准 SSE 错误帧（需要 Display）。
    E: std::fmt::Display,
{
    // P1：登记在途请求 —— 在参数被 move 进 `ChatTestLogGuard` 之前先登记。
    // 来源标记区分普通用户聊天（user_chat）与管理员渠道调试（admin_chat_test）。
    // guard 随流存活（移进 GuardedStream），流结束/断连即注销。
    let source = if user.is_admin() {
        "admin_chat_test"
    } else {
        "user_chat"
    };
    let (_inflight_id, inflight_guard) =
        state
            .inflight
            .begin_with_source(model.clone(), true, Some(user.id.clone()), None, source);
    inflight_guard.set_channel(
        &state.inflight,
        Some(channel_id.clone()),
        Some(channel_name.clone()),
    );
    let cancel_signal = inflight_guard.cancel_signal();

    // SSE 行缓冲：跨 chunk 拼接完整的 data: {...} 帧
    let buf = std::sync::Arc::new(parking_lot::Mutex::new(String::new()));
    // 输出文本累积（估算 completion tokens 用）
    let acc = std::sync::Arc::new(parking_lot::Mutex::new(String::new()));
    let acc_for_map = acc.clone();
    // #21/A★：嗅探透传流的 OpenAI usage 终帧（注入 stream_options 后上游
    // 才会发）。记账此前恒传 Null 只能文本估算；嗅到真值后喂计费，数字
    // 同时变准。仅收 prompt_tokens/completion_tokens 形状——Anthropic
    // message_delta 的 usage 是 input/output_tokens 命名，extract 不消费，
    // 维持原估算口径不动。
    let usage_slot = std::sync::Arc::new(parking_lot::Mutex::new(Option::<Value>::None));
    let usage_for_map = usage_slot.clone();
    // B-04：正常走完 / 中途出错 / 客户端 abort 的判据（同账号池守卫语义）。
    let completed = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let completed_for_tail = completed.clone();
    let completed_for_guard = completed.clone();
    let errored = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let errored_for_map = errored.clone();
    let errored_for_guard = errored;

    let mapped = inner.map(move |item| match item {
        Ok(chunk) => {
            // 解析 SSE 帧：逐行提取 data: {...} 中的增量文本
            let text = String::from_utf8_lossy(&chunk);
            let mut b = buf.lock();
            b.push_str(&text);
            let rest = b.clone();
            b.clear();
            let mut leftover = String::new();
            for line in rest.split_inclusive('\n') {
                if line.ends_with('\n') {
                    let line = line.trim_end_matches(['\n', '\r']);
                    if let Some(data) = line.strip_prefix("data:") {
                        let data = data.trim();
                        if data == "[DONE]" || data.is_empty() {
                            continue;
                        }
                        if let Ok(v) = serde_json::from_str::<Value>(data) {
                            // OpenAI 增量：choices[0].delta.content
                            if let Some(t) = v
                                .pointer("/choices/0/delta/content")
                                .and_then(|c| c.as_str())
                            {
                                crate::token_estimate::push_capped(&mut acc_for_map.lock(), t);
                            }
                            // Anthropic 增量：delta.text
                            if let Some(t) = v.pointer("/delta/text").and_then(|c| c.as_str()) {
                                crate::token_estimate::push_capped(&mut acc_for_map.lock(), t);
                            }
                            // usage 终帧（顶层 usage，OpenAI include_usage 口径）
                            if let Some(u) = openai_stream_usage(&v) {
                                *usage_for_map.lock() = Some(u);
                            }
                        }
                    }
                } else {
                    // 半行（无换行符结尾）留存到下一轮拼接
                    leftover.push_str(line);
                }
            }
            *b = leftover;
            Ok(chunk)
        }
        Err(e) => {
            // B-08：透传链路此前把上游 bytes_stream 的 Err 直接透传，axum 连接
            // 中止、前端只看到无 [DONE] 的截断正文。这里与账号池链路同款，合成
            // 一条标准 SSE 错误帧 + [DONE]，前端以错误气泡收尾。
            tracing::warn!("chat_test passthrough stream error: {e}");
            errored_for_map.store(true, std::sync::atomic::Ordering::Relaxed);
            Ok(bytes::Bytes::from(sse_error_frame(&e)))
        }
    });
    // B-04：尾流只在正常消费到末尾时执行（客户端 abort → 整个流 drop，不执行）。
    // 用 poll_fn 包一层：内层返回 `Ready(None)` 时置 completed，再原样结束；
    // 不发任何额外字节，也不改变 Item 类型。
    let mapped = {
        let mut inner = Box::pin(mapped);
        let mut done = false;
        futures::stream::poll_fn(move |cx| match inner.as_mut().poll_next(cx) {
            std::task::Poll::Ready(Some(item)) => std::task::Poll::Ready(Some(item)),
            std::task::Poll::Ready(None) => {
                if !done {
                    done = true;
                    completed_for_tail.store(true, std::sync::atomic::Ordering::SeqCst);
                }
                std::task::Poll::Ready(None)
            }
            std::task::Poll::Pending => std::task::Poll::Pending,
        })
    };

    // Drop 守卫：流被 drop（正常结束消费完 / 客户端断连）时兜底记账
    struct ChatTestLogGuard {
        state: AppState,
        user: crate::user::User,
        channel_id: String,
        channel_name: String,
        model: String,
        request_body: Value,
        upstream_url: String,
        request_start: std::time::Instant,
        acc: std::sync::Arc<parking_lot::Mutex<String>>,
        usage_slot: std::sync::Arc<parking_lot::Mutex<Option<Value>>>,
        trace: ChatTestTrace,
        fired: std::sync::atomic::AtomicBool,
        completed: std::sync::Arc<std::sync::atomic::AtomicBool>,
        errored: std::sync::Arc<std::sync::atomic::AtomicBool>,
    }
    impl std::ops::Drop for ChatTestLogGuard {
        fn drop(&mut self) {
            if self.fired.swap(true, std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            let output = self.acc.lock().clone();
            // 嗅到真 usage → 包装成完整响应形状（extract 读 /usage；日志
            // 快照同时保留累积文本）；没嗅到则维持 Null → 文本估算兜底。
            //
            // #38/P2 裁决 **(b)**：透传链路**不做** prompt 估算兜底（与上面
            // AccountStreamGuard 里补齐的账号池链路刻意不同）：
            // - 这条流透传的是上游**已经发出去的字节**，手上没有可直接复用的
            //   请求体口径；账号池那边能算是因为调用方本来就给了
            //   `count_chat_prompt(model, chat_req)`。
            // - 两个调用方支路（OpenAI 协议透传与 Anthropic 协议透传，
            //   见各自 handler 里 `chat_test_logged_stream(` 的调用点，**都是流式透传**）
            //   里 Anthropic 支的 usage 命名是 `input_tokens`/`output_tokens`，
            //   `openai_stream_usage` 刻意不收（收了会把计费打成 0）；要给它估
            //   prompt 就得**复刻它自己的消息序列化** ⇒ #31 同型的「复刻与真实
            //   请求体漂移」假口径风险：**一个错数比一个诚实的 0 更有害**。
            // 因此**断线（或没嗅到终帧）时日志里的 token 数仅供参考**：
            // prompt 记 0、completion 由累积文本估算。扣费不受影响——chat_test
            // 按次收费（2 额度），不看 token；记账仍在本守卫里落日志，界面没数字
            // ≠ 没落账。真要补这一口径属新需求，先过 lead（另立任务）。
            let usage_json = match self.usage_slot.lock().clone() {
                Some(u) => serde_json::json!({
                    "usage": u,
                    "choices": [{ "message": { "content": output } }],
                }),
                None => Value::Null,
            };
            // B-04：无产出且未正常结束 = 首帧前中止 → 不扣费、记 499；出错 → 502。
            let completed = self.completed.load(std::sync::atomic::Ordering::SeqCst);
            let errored = self.errored.load(std::sync::atomic::Ordering::SeqCst);
            let produced = !output.trim().is_empty();
            let (status_code, charge, error_msg) =
                stream_guard_outcome(completed, errored, produced);
            record_chat_test_usage(
                &self.state,
                &self.user,
                &self.channel_id,
                &self.channel_name,
                &self.model,
                &usage_json,
                Some(&output),
                &self.request_body,
                &self.upstream_url,
                self.request_start.elapsed().as_millis() as u64,
                &self.trace,
                status_code,
                charge,
                error_msg,
            );
        }
    }
    let guard = ChatTestLogGuard {
        state,
        user,
        channel_id,
        channel_name,
        model,
        request_body,
        upstream_url,
        request_start,
        acc: acc.clone(),
        usage_slot,
        trace,
        fired: std::sync::atomic::AtomicBool::new(false),
        completed: completed_for_guard,
        errored: errored_for_guard,
    };

    crate::api::openai::GuardedStream {
        inner: Box::pin(mapped),
        _guard: guard,
        // 管理员「终止在途请求」时立刻收尾下游流
        cancel: Some(cancel_signal),
        _inflight: Some(inflight_guard),
        // 管理面渠道测试/Playground 不占用网关 Key 用量额度
        _usage_lease: None,
    }
}

/// POST /api/notify/test-telegram - 测试 Telegram 通知
pub async fn handle_test_telegram(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    let cfg = state.notify_service.get_config().await;
    if !cfg.telegram_ready() {
        return Err(error_response(
            "Telegram bot_token 或 chat_id 未配置",
            StatusCode::BAD_REQUEST,
        ));
    }
    let text = "<b>🔔 AIGX 测试通知</b>\n\nTelegram 通知配置成功！";
    match state.notify_service.send_telegram(text).await {
        Ok(_) => Ok(Json(
            serde_json::json!({ "success": true, "data": "Telegram 测试消息已发送" }),
        )),
        Err(e) => Err(error_response(
            &format!("发送失败: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
    }
}

#[derive(Debug, Deserialize)]
pub struct TestEmailRequest {
    pub to: String,
}

/// POST /api/notify/test-email - 测试邮件（body: {to}）
pub async fn handle_test_email(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<TestEmailRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    let cfg = state.notify_service.get_config().await;
    if !cfg.smtp_ready() {
        return Err(error_response(
            "SMTP host/port 未配置",
            StatusCode::BAD_REQUEST,
        ));
    }
    if body.to.is_empty() {
        return Err(error_response("收件邮箱不能为空", StatusCode::BAD_REQUEST));
    }
    let subject = "AIGX 测试邮件";
    let body_text = "这是一封来自 AIGX 的测试邮件。如果您收到此邮件，说明 SMTP 配置正确。";
    match state
        .notify_service
        .send_email(&body.to, subject, body_text)
        .await
    {
        Ok(_) => Ok(Json(
            serde_json::json!({ "success": true, "data": format!("测试邮件已发送至 {}", body.to) }),
        )),
        Err(e) => Err(error_response(
            &format!("发送失败: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
    }
}

/// POST /api/notify/test-slack - 测试 Slack Webhook
pub async fn handle_test_slack(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    let cfg = state.notify_service.get_config().await;
    if !cfg.slack_ready() {
        return Err(error_response(
            "Slack Webhook URL 未配置",
            StatusCode::BAD_REQUEST,
        ));
    }
    match state
        .notify_service
        .send_slack("info", "🔔 AIGX 测试告警 - Slack 通知配置成功！")
        .await
    {
        Ok(_) => Ok(Json(
            serde_json::json!({ "success": true, "data": "Slack 测试消息已发送" }),
        )),
        Err(e) => Err(error_response(
            &format!("发送失败: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
    }
}

/// POST /api/notify/test-bark - 测试 Bark 推送
///
/// workaround：路由（main.rs）与导出（admin/mod.rs）因并行的「Agent 客户端接入」
/// 改动占用这两个文件而暂缓入库，handler 先标 `dead_code` 让 CI 的
/// `clippy -D warnings` 通过；该两处补提交后本属性即可删除。
#[allow(dead_code)]
pub async fn handle_test_bark(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    let cfg = state.notify_service.get_config().await;
    if !cfg.bark_ready() {
        return Err(error_response(
            "Bark 服务地址或 Device Key 未配置",
            StatusCode::BAD_REQUEST,
        ));
    }
    match state
        .notify_service
        .send_bark("AIGX 测试通知", "🔔 Bark 通知配置成功！")
        .await
    {
        Ok(_) => Ok(Json(
            serde_json::json!({ "success": true, "data": "Bark 测试消息已发送" }),
        )),
        Err(e) => Err(error_response(
            &format!("发送失败: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
    }
}

#[derive(Debug, Deserialize)]
pub struct TestWebhookRequest {
    /// 可选：自定义测试载荷内容（默认 "AIGX 测试告警"）
    pub message: Option<String>,
}

/// POST /api/notify/test-webhook - 测试通用 Webhook
pub async fn handle_test_webhook(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<TestWebhookRequest>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    let cfg = state.notify_service.get_config().await;
    if !cfg.webhook_ready() {
        return Err(error_response(
            "Webhook URL 未配置",
            StatusCode::BAD_REQUEST,
        ));
    }
    let message = body
        .and_then(|Json(b)| b.message)
        .unwrap_or_else(|| "AIGX 测试告警".to_string());
    let payload = serde_json::json!({
        "source": "aigx",
        "event": "test",
        "message": message,
        "triggered_at": chrono::Utc::now().to_rfc3339(),
    });
    match state.notify_service.send_webhook(&payload).await {
        Ok(_) => Ok(Json(
            serde_json::json!({ "success": true, "data": "Webhook 测试消息已发送" }),
        )),
        Err(e) => Err(error_response(
            &format!("发送失败: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// P0：`with_system_message` —— system_prompt 有值时插到 messages 头，
    /// 且排在 history 之前；None / 空白不注入（不产生空 system 消息）。
    #[test]
    fn with_system_message_prepends_only_non_empty() {
        let history = vec![
            serde_json::json!({ "role": "user", "content": "q1" }),
            serde_json::json!({ "role": "assistant", "content": "a1" }),
            serde_json::json!({ "role": "user", "content": "q2" }),
        ];
        let out = with_system_message(&history, Some("  你是网关助手 "));
        assert_eq!(out.len(), 4);
        assert_eq!(out[0]["role"], "system");
        assert_eq!(out[0]["content"], "你是网关助手");
        // 历史顺序不被打乱
        assert_eq!(out[1]["role"], "user");
        assert_eq!(out[3]["content"], "q2");

        // None / 空白 → 原样返回，长度不变
        assert_eq!(with_system_message(&history, None).len(), 3);
        assert_eq!(with_system_message(&history, Some("   ")).len(), 3);
        assert_eq!(with_system_message(&history, Some("")).len(), 3);
    }

    /// B-09：三路出站 payload 都要真含 system（此前只有纯函数单测）。
    #[test]
    fn system_prompt_reaches_all_three_outbound_payloads() {
        let history = vec![serde_json::json!({ "role": "user", "content": "q" })];

        // ① OpenAI / 账号池：system 在 messages 头
        let msgs = with_system_message(&history, Some("sys"));
        let openai = build_openai_chat_test_payload(
            "m",
            msgs.clone(),
            false,
            None,
            None,
            None,
            None,
            None,
            None,
        );
        assert_eq!(openai["messages"][0]["role"], serde_json::json!("system"));
        assert_eq!(openai["messages"][0]["content"], serde_json::json!("sys"));

        // ② 账号池/原生 bridge：归一化后 parse 出首条 Role::System
        let bridged = bridge_messages_from_values(&msgs);
        let parsed = crate::api::openai::parse_messages(Some(&Value::Array(bridged)))
            .expect("messages 应可解析");
        assert!(
            matches!(
                parsed.first().map(|m| m.role),
                Some(crate::bridge::Role::System)
            ),
            "bridge 入参首条必须是 system"
        );

        // ③ Anthropic：顶层 system 字段（不是 messages 头）
        let anthropic = apply_anthropic_system(
            serde_json::json!({ "model": "m", "messages": history }),
            Some("sys"),
        );
        assert_eq!(anthropic["system"], serde_json::json!("sys"));
        // 空白不注入
        let blank = apply_anthropic_system(serde_json::json!({}), Some("   "));
        assert!(blank.get("system").is_none());
    }

    /// B-01：协议按渠道类型兜底 —— openai 协议 + 原生协议渠道必须走 bridge，
    /// 显式 anthropic 协议仍原样透传，普通 openai 兼容渠道直连。
    #[test]
    fn should_use_bridge_by_channel_type() {
        // 账号池：始终走 bridge
        assert!(should_use_channel_bridge(ChannelType::Account, false));
        assert!(should_use_channel_bridge(ChannelType::Account, true));
        // openai 协议 + 原生协议渠道 → 走 bridge（B-01 的核心）
        assert!(should_use_channel_bridge(ChannelType::Anthropic, false));
        assert!(should_use_channel_bridge(ChannelType::Gemini, false));
        assert!(should_use_channel_bridge(ChannelType::Zai, false));
        // 显式 anthropic 协议 → 原样透传（不走 bridge）
        assert!(!should_use_channel_bridge(ChannelType::Anthropic, true));
        // openai 兼容渠道 → 直连透传
        assert!(!should_use_channel_bridge(
            ChannelType::OpenaiCompatible,
            false
        ));
    }

    /// B-04：流式守卫终态裁决 —— 首帧前中止不扣费 + 499；有产出扣费；出错 502。
    #[test]
    fn stream_guard_outcome_decides_charge_and_status() {
        // 首帧前中止（未完成、未出错、无产出）→ 499，不扣
        assert_eq!(
            stream_guard_outcome(false, false, false),
            (499, false, Some("client closed before first event"))
        );
        // 有产出但未正常收尾（客户端中途 abort）→ 已消费，扣费 200
        assert_eq!(stream_guard_outcome(false, false, true), (200, true, None));
        // 正常走完 → 200 扣费
        assert_eq!(stream_guard_outcome(true, false, false), (200, true, None));
        assert_eq!(stream_guard_outcome(true, false, true), (200, true, None));
        // 出错 → 502 不扣
        assert_eq!(
            stream_guard_outcome(false, true, true),
            (502, false, Some("upstream stream error"))
        );
    }

    /// B-08：透传/账号池流中途出错时合成标准 SSE 错误帧（含 [DONE]）。
    #[test]
    fn sse_error_frame_has_event_and_done() {
        let frame = sse_error_frame(&"upstream boom");
        assert!(frame.starts_with("event: error\n"), "帧: {frame}");
        assert!(frame.contains("\"error\""), "帧: {frame}");
        assert!(frame.ends_with("data: [DONE]\n\n"), "帧: {frame}");
        // data 行是合法 JSON（取第一段 data: 后到空行前）
        let data_line = frame
            .lines()
            .find(|l| l.starts_with("data: {"))
            .and_then(|l| l.strip_prefix("data: "))
            .expect("应含 data JSON 行");
        let v: Value = serde_json::from_str(data_line).expect("错误帧 data 必须是合法 JSON");
        assert!(v.pointer("/error/message").is_some());
    }

    /// B-03：空 model 必须 400（不再绕过白名单）；不在白名单 403。
    #[test]
    fn group_model_gate_rejects_empty_and_disallowed() {
        // 空 model → 400
        let err = group_model_gate("", |_| true).unwrap_err();
        assert_eq!(err.0, StatusCode::BAD_REQUEST);
        // 不在白名单 → 403
        let err = group_model_gate("gpt-4o", |m| m == "allowed").unwrap_err();
        assert_eq!(err.0, StatusCode::FORBIDDEN);
        // 白名单内 → 放行
        assert!(group_model_gate("gpt-4o", |m| m == "gpt-4o").is_ok());
    }

    /// B-06（非流式）：Anthropic 响应归一化 —— text/thinking/tool_use/usage。
    #[test]
    fn normalize_anthropic_response_flattens_fields() {
        let json = serde_json::json!({
            "model": "claude-x",
            "content": [
                {"type":"thinking","thinking":"想"},
                {"type":"text","text":"你好"},
                {"type":"tool_use","id":"t1","name":"search","input":{"q":1}}
            ],
            "usage": {"input_tokens": 11, "output_tokens": 7}
        });
        let d = normalize_anthropic_response(&json);
        assert_eq!(d["content"], "你好");
        assert_eq!(d["reasoning"], "想");
        assert_eq!(d["tool_calls"][0]["function"]["name"], "search");
        assert_eq!(d["tool_calls"][0]["function"]["arguments"], "{\"q\":1}");
        assert_eq!(d["usage"]["prompt_tokens"], 11);
        assert_eq!(d["usage"]["completion_tokens"], 7);
        assert_eq!(d["usage"]["total_tokens"], 18);
        // 原始字段保留
        assert_eq!(d["usage"]["input_tokens"], 11);
    }

    /// B-02：配额预检口径与扣费一致 —— 订阅池先承接、余量走钱包；
    /// total==0 视为不限量池。
    #[test]
    fn chat_test_quota_sufficient_matches_charge_semantics() {
        // 钱包够 2
        assert!(chat_test_quota_sufficient(2, std::iter::empty()));
        assert!(chat_test_quota_sufficient(5, vec![]));
        // 钱包不足、订阅池够
        assert!(chat_test_quota_sufficient(0, vec![(10, 8)])); // 余 2
        assert!(chat_test_quota_sufficient(0, vec![(10, 9), (5, 0)])); // 1 + 5
                                                                       // 都不足
        assert!(!chat_test_quota_sufficient(1, vec![(10, 10)])); // 1 + 0
        assert!(!chat_test_quota_sufficient(0, vec![]));
        // total==0 = 不限量池（与 charge 一致）
        assert!(chat_test_quota_sufficient(0, vec![(0, 0)]));
        // 已用超总额不得算负
        assert!(!chat_test_quota_sufficient(1, vec![(5, 99)]));
    }

    /// 造一个最小 `Channel`（failover 单测用；id/优先级可按需区分）。
    fn failover_channel(id: &str, priority: i64) -> Channel {
        serde_json::from_value(serde_json::json!({
            "id": id,
            "name": format!("渠道 {id}"),
            "channel_type": "openai_compatible",
            "base_url": "https://upstream.example.com",
            "api_key": "sk-test",
            "priority": priority,
            "status": "enabled",
            "models": ["deepseek-chat"],
        }))
        .expect("测试渠道构造")
    }

    /// 造一次「上游已受理」的成功尝试（响应体在单测里无需真发）。
    fn failover_success(ctx: &ChatTestAttemptContext, channel_id: &str) -> ChatTestSuccess {
        ChatTestSuccess {
            response: StatusCode::OK.into_response(),
            detail: ctx.detail(
                &failover_channel(channel_id, 0),
                Some(200),
                None,
                Some(ctx.started_at),
            ),
            log: None,
        }
    }

    /// ★本单主修：**第一个渠道失败、第二个成功** —— 断言最终成功，且
    /// `attempt_details` 恰好两条（失败轮 + 成功轮）。
    ///
    /// 改造前 chat_test 只挑一个渠道（`max_by_key`），第一个失败就整条请求失败
    /// （`success=None`、attempt_details 也只有一条）—— 所以这三条断言都能区分新旧。
    #[tokio::test]
    async fn chat_test_failover_switches_to_next_channel_until_success() {
        let candidates = vec![
            (failover_channel("ch-a", 30), None),
            (failover_channel("ch-b", 10), None),
        ];
        let mut tried: Vec<String> = Vec::new();
        let failover = chat_test_failover(
            candidates,
            "deepseek-chat",
            ChatTestTrace::default(),
            |_id: &str| None::<String>,
            |ch: Channel, ctx: ChatTestAttemptContext| -> ChatTestAttemptFut {
                tried.push(ch.id.clone());
                boxed_attempt(async move {
                    if ch.id == "ch-a" {
                        // 502 = 上游可恢复错误 → 必须切下一个
                        Err(ChatTestAttemptError::from_http_status(
                            502,
                            "Upstream HTTP 502: bad gateway".to_string(),
                        ))
                    } else {
                        Ok(failover_success(&ctx, &ch.id))
                    }
                })
            },
        )
        .await;

        assert!(failover.success.is_some(), "第二个渠道成功 → 整体必须成功");
        assert_eq!(tried, vec!["ch-a", "ch-b"], "必须按 priority 降序逐个尝试");
        assert_eq!(
            failover.trace.attempt_details.len(),
            2,
            "失败轮 + 成功轮各一条明细"
        );
        assert_eq!(failover.trace.attempt_details[0].channel_id, "ch-a");
        assert_eq!(failover.trace.attempt_details[0].status, Some(502));
        assert!(failover.trace.attempt_details[0].error.is_some());
        assert_eq!(failover.trace.attempt_details[1].channel_id, "ch-b");
        assert!(failover.trace.attempt_details[1].error.is_none());
        assert_eq!(
            failover.trace.selected_channel.as_deref(),
            Some("ch-b"),
            "日志/回显渠道必须是实际成功的那个，不是第一个尝试的"
        );
        assert_eq!(failover.trace.attempts(), 2);
    }

    /// 4xx 客户端错误**不换渠道**（判据与数据面同一把刀）：
    /// 上游回 400 时立即收手，只留一条明细。
    #[tokio::test]
    async fn chat_test_failover_stops_on_client_error() {
        let candidates = vec![
            (failover_channel("ch-a", 30), None),
            (failover_channel("ch-b", 10), None),
        ];
        let mut tried = 0usize;
        let failover = chat_test_failover(
            candidates,
            "deepseek-chat",
            ChatTestTrace::default(),
            |_id: &str| None::<String>,
            |_ch: Channel, _ctx: ChatTestAttemptContext| -> ChatTestAttemptFut {
                tried += 1;
                boxed_attempt(async move {
                    Err(ChatTestAttemptError::from_http_status(
                        400,
                        "Upstream HTTP 400: invalid request".to_string(),
                    ))
                })
            },
        )
        .await;

        assert!(failover.success.is_none());
        assert_eq!(tried, 1, "400 属客户端错误，不得继续换渠道");
        assert_eq!(failover.trace.attempt_details.len(), 1);
    }

    /// 全败时的聚合错误必须**列出试过的每个渠道与各自原因**（单渠道时保持旧文案）。
    #[tokio::test]
    async fn chat_test_failover_aggregates_every_attempt() {
        let candidates = vec![
            (failover_channel("ch-a", 30), None),
            (failover_channel("ch-b", 10), None),
        ];
        let failover = chat_test_failover(
            candidates,
            "deepseek-chat",
            ChatTestTrace::default(),
            |_id: &str| None::<String>,
            |ch: Channel, _ctx: ChatTestAttemptContext| -> ChatTestAttemptFut {
                boxed_attempt(async move {
                    Err(ChatTestAttemptError::from_http_status(
                        503,
                        format!("Upstream HTTP 503: {}", ch.id),
                    ))
                })
            },
        )
        .await;

        assert!(failover.success.is_none());
        assert_eq!(failover.trace.attempt_details.len(), 2);
        let error = failover.error.expect("全败必须有错误文案");
        assert!(error.contains("所有 2 个候选渠道均失败"), "{error}");
        assert!(error.contains("ch-a") && error.contains("ch-b"), "{error}");
        assert!(error.contains("503"), "各自原因必须逐条列出: {error}");
    }

    /// ★本次口径：**disabled 渠道也要试**（调试入口不继承生产健康门槛）。
    ///
    /// 用户在 AI 运维点「发送」，要的是「这个模型到底能不能用」；某渠道 disabled
    /// 可能只是管理员临时关的。旧实现的 `is_enabled()` 过滤会把 39 个渠道砍到 4 个，
    /// `glm-4.7-flash` 更是只剩 1 个候选 —— 用户看到 `attempts=1` 就以为
    /// failover 没生效。这条断言钉住「禁用的渠道真的会被尝试」且 notice 如实标注。
    #[tokio::test]
    async fn chat_test_failover_tries_disabled_channel_with_notice() {
        let mut disabled = failover_channel("ch-off", 99);
        disabled.status = "disabled".to_string();
        let candidates = vec![
            (failover_channel("ch-enabled", 10), None),
            (
                disabled,
                Some(
                    "渠道已禁用（管理员已关闭）；调试入口仍按最后手段尝试，不改其状态".to_string(),
                ),
            ),
        ];
        let mut tried: Vec<String> = Vec::new();
        let failover = chat_test_failover(
            candidates,
            "deepseek-chat",
            ChatTestTrace::default(),
            |_id: &str| None::<String>,
            |ch: Channel, ctx: ChatTestAttemptContext| -> ChatTestAttemptFut {
                tried.push(ch.id.clone());
                let notice = ctx.notice.clone();
                boxed_attempt(async move {
                    if ch.id == "ch-off" {
                        // disabled 渠道也会被真实上游拒绝 —— 失败必须带 notice 留痕
                        assert!(
                            notice.as_deref().is_some_and(|n| n.contains("已禁用")),
                            "disabled 渠道的尝试必须带「已禁用」notice：{notice:?}"
                        );
                        Ok(failover_success(&ctx, &ch.id))
                    } else {
                        Err(ChatTestAttemptError::from_http_status(
                            502,
                            "Upstream HTTP 502: bad gateway".to_string(),
                        ))
                    }
                })
            },
        )
        .await;

        assert_eq!(
            tried,
            vec!["ch-enabled", "ch-off"],
            "健康渠道先试，disabled 的排后面但**必须真的被试过**"
        );
        assert!(failover.success.is_some(), "disabled 渠道也能救活这次请求");
        assert_eq!(failover.trace.attempt_details.len(), 2);
        assert!(
            failover.trace.attempt_details[1]
                .notice
                .as_deref()
                .is_some_and(|n| n.contains("已禁用")),
            "落库的 AttemptDetail 必须带「已禁用」标注"
        );
    }

    /// 造一个最小可用的 `Channel`（只为 `resolve_fetch_target` 单测）。
    fn test_channel(channel_type: ChannelType, base_url: &str) -> Channel {
        Channel {
            id: "ch-test".to_string(),
            name: "测试渠道".to_string(),
            channel_type,
            base_url: base_url.to_string(),
            backup_base_urls: Vec::new(),
            api_key: String::new(),
            priority: 0,
            weight: 1,
            status: "enabled".to_string(),
            models: Vec::new(),
            model_mapping: HashMap::new(),
            cost_pricing: HashMap::new(),
            account_id: String::new(),
            plugin_provider: String::new(),
            response_time: None,
            test_time: None,
            balance: None,
            credit: None,
            quirks: Default::default(),
            balance_scheme: String::new(),
            balance_unit: String::new(),
            balance_query_interval_secs: None,
            balance_last_query_at: None,
            balance_last_error: None,
            last_error: None,
            last_used_at: None,
            discovered_models: Vec::new(),
            created_at: 1,
            updated_at: 1,
        }
    }

    /// SPEC §6.4 护栏①：body 的 type/base_url 都空 + stored 存在 → 取存储值。
    /// **这条就是「获取模型」400 事故的根因回归护栏。**
    #[test]
    fn resolve_fetch_target_falls_back_to_stored_channel() {
        let stored = test_channel(ChannelType::Anthropic, "https://stored.example.com");
        let (channel_type, base_url) =
            resolve_fetch_target("", "", Some(&stored)).expect("应从存储渠道兜底");
        assert_eq!(channel_type, ChannelType::Anthropic);
        assert_eq!(base_url, "https://stored.example.com");
    }

    /// SPEC §6.4 护栏②：都空 + stored 为 None → Err（边界闸，不再落 Cloudflare）。
    #[test]
    fn resolve_fetch_target_rejects_missing_channel_type() {
        assert_eq!(
            resolve_fetch_target("", "", None).err(),
            Some("channel_type is required")
        );
        // 空 body 类型、给了 base_url，但无 stored 类型来源 → 仍拒绝
        assert!(resolve_fetch_target("", "https://x.example.com", None).is_err());
    }

    /// SPEC §6.4 护栏③（**方向性**）：body 显式给值 → body 优先，不得被存储值
    /// 覆盖。body 与 stored 用**不同**的 type/url，写反了这两条断言就会失败。
    #[test]
    fn resolve_fetch_target_prefers_body_over_stored() {
        let stored = test_channel(ChannelType::Anthropic, "https://stored.example.com");
        let (channel_type, base_url) = resolve_fetch_target(
            "openai_compatible",
            "https://body.example.com",
            Some(&stored),
        )
        .expect("body 显式值应被采纳");
        // 若实现改成“存储优先”，这里会变成 Anthropic / stored.example.com
        assert_eq!(channel_type, ChannelType::OpenaiCompatible);
        assert_eq!(base_url, "https://body.example.com");
    }

    fn one_message() -> Vec<Value> {
        vec![serde_json::json!({ "role": "user", "content": "你好" })]
    }

    fn frame_of(bytes_str: &str) -> Value {
        let first = bytes_str
            .split("\n\n")
            .next()
            .and_then(|l| l.strip_prefix("data: "))
            .unwrap_or_else(|| panic!("非法 SSE 帧: {bytes_str:?}"));
        serde_json::from_str(first).unwrap_or_else(|e| panic!("帧不是合法 JSON: {e}"))
    }

    /// #21/A：流式必须注入 stream_options.include_usage，非流式不带（否则上游 400）
    #[test]
    fn stream_payload_injects_include_usage_only_when_streaming() {
        let streaming = build_openai_chat_test_payload(
            "gpt-4o",
            one_message(),
            true,
            None,
            None,
            None,
            None,
            None,
            None,
        );
        assert_eq!(
            streaming["stream_options"]["include_usage"],
            serde_json::json!(true)
        );
        assert_eq!(streaming["model"], serde_json::json!("gpt-4o"));
        assert_eq!(streaming["stream"], serde_json::json!(true));

        let non_streaming = build_openai_chat_test_payload(
            "gpt-4o",
            one_message(),
            false,
            None,
            None,
            None,
            None,
            None,
            None,
        );
        assert!(
            non_streaming.get("stream_options").is_none(),
            "非流式带 stream_options 会被上游拒绝"
        );
    }

    /// 采样参数/推理档位：有值才落字段，无值不得出现 null（上游会当非法参数）
    #[test]
    fn payload_keeps_absent_sampling_params_out_of_body() {
        let full = build_openai_chat_test_payload(
            "m",
            one_message(),
            false,
            Some(0.7),
            Some(0.9),
            Some(128),
            Some(-1.0),
            Some(0.5),
            Some("high"),
        );
        assert_eq!(full["temperature"], serde_json::json!(0.7));
        assert_eq!(full["top_p"], serde_json::json!(0.9));
        assert_eq!(full["max_tokens"], serde_json::json!(128));
        assert_eq!(full["frequency_penalty"], serde_json::json!(-1.0));
        assert_eq!(full["presence_penalty"], serde_json::json!(0.5));
        assert_eq!(full["reasoning_effort"], serde_json::json!("high"));

        let bare = build_openai_chat_test_payload(
            "m",
            one_message(),
            true,
            None,
            None,
            None,
            None,
            None,
            None,
        );
        for key in [
            "temperature",
            "top_p",
            "max_tokens",
            "frequency_penalty",
            "presence_penalty",
            "reasoning_effort",
        ] {
            assert!(bare.get(key).is_none(), "{key} 无值时不应出现在请求体");
        }
    }

    /// #21/B：账号池归一化链路尾帧形状 —— 上游真值不带 estimated，自报估算必须带
    #[test]
    fn usage_tail_frame_shape_and_estimated_marker() {
        let usage = serde_json::json!({
            "prompt_tokens": 10,
            "completion_tokens": 5,
            "total_tokens": 15,
        });

        let estimated = usage_tail_frame("chatcmpl-test", "deepseek-chat", &usage, true);
        let mut parts = estimated.split("\n\n");
        let first = parts.next().unwrap();
        assert!(first.starts_with("data: {"), "首段应为 usage 尾帧: {first}");
        assert_eq!(
            parts.next().unwrap(),
            "data: [DONE]",
            "尾帧必须在 [DONE] 之前"
        );
        let frame = frame_of(&estimated);
        assert_eq!(frame["id"], serde_json::json!("chatcmpl-test"));
        assert_eq!(frame["object"], serde_json::json!("chat.completion.chunk"));
        assert_eq!(frame["model"], serde_json::json!("deepseek-chat"));
        assert!(frame["created"].is_number());
        // 收尾帧不再带正文增量
        assert_eq!(frame["choices"].as_array().unwrap().len(), 0);
        assert_eq!(frame["usage"]["prompt_tokens"], serde_json::json!(10));
        assert_eq!(frame["usage"]["total_tokens"], serde_json::json!(15));
        assert_eq!(frame["estimated"], serde_json::json!(true));

        let real = usage_tail_frame("chatcmpl-test", "deepseek-chat", &usage, false);
        assert!(
            frame_of(&real).get("estimated").is_none(),
            "上游真值不得标 estimated"
        );
    }

    /// 透传链路的 usage 嗅探口径：只收 OpenAI 命名（prompt/completion_tokens），
    /// Anthropic 的 input/output_tokens 维持原估算兜底，不误当上游真值
    #[test]
    fn passthrough_usage_sniff_accepts_only_openai_named_usage() {
        let openai = serde_json::json!({
            "choices": [],
            "usage": { "prompt_tokens": 3, "completion_tokens": 4, "total_tokens": 7 },
        });
        assert_eq!(
            openai_stream_usage(&openai),
            Some(serde_json::json!({
                "prompt_tokens": 3, "completion_tokens": 4, "total_tokens": 7
            }))
        );

        let anthropic = serde_json::json!({
            "type": "message_delta",
            "usage": { "input_tokens": 3, "output_tokens": 4 },
        });
        assert_eq!(openai_stream_usage(&anthropic), None);

        // 增量帧没有 usage，也不能误取
        let plain = serde_json::json!({
            "choices": [{ "index": 0, "delta": { "content": "你好" } }],
        });
        assert_eq!(openai_stream_usage(&plain), None);
    }

    /// #21/B：尾帧取值优先级 —— 上游真值覆盖估算；估算分支的口径必须是
    /// 「调用方给的 prompt 估算 + count_text(输出文本)」，且 estimated=true
    #[test]
    fn tail_usage_prefers_upstream_and_estimates_otherwise() {
        let real = serde_json::json!({
            "prompt_tokens": 999, "completion_tokens": 111, "total_tokens": 1110
        });
        let (usage, estimated) = resolve_tail_usage(Some(real.clone()), 1, "gpt-4o", "任意输出");
        assert_eq!(usage, real);
        assert!(!estimated, "上游真值不得标 estimated");

        let output = "这是一段模型输出文本，用来验证估算口径。";
        let (usage, estimated) = resolve_tail_usage(None, 120, "gpt-4o", output);
        assert!(estimated);
        let expect_completion = crate::token_estimate::count_text("gpt-4o", output) as u64;
        assert_ne!(expect_completion, 0);
        assert_eq!(usage["prompt_tokens"], serde_json::json!(120));
        assert_eq!(
            usage["completion_tokens"],
            serde_json::json!(expect_completion)
        );
        assert_eq!(
            usage["total_tokens"],
            serde_json::json!(120 + expect_completion)
        );

        // 空输出（尚未收到增量即收尾）：估算 0，但字段齐备，前端不会拿到 null
        let (usage, _) = resolve_tail_usage(None, 5, "gpt-4o", "");
        assert_eq!(usage["completion_tokens"], serde_json::json!(0));
    }

    /// #38/P1：`done` 闭包的字节级决策（抽成 `usage_tail_bytes` 后才可测）。
    /// 一支测试同时钉三件事：①错误后**只**发 `[DONE]`（不发 usage 帧、不回写）
    /// ②上游真值不带 `estimated` 且不重复回写 ③估算支带回写的必须与前端看到的同一份。
    #[test]
    fn tail_bytes_errored_emits_done_only() {
        // ① 错误帧之后：恰为 `data: [DONE]\n\n`，一字节都不能多。
        //    前端不在 `[DONE]` 处停、也不替后端兜底，多挂一帧 usage 就是让界面
        //    在错误气泡后面显示**假数字** —— 这条不变量此前前后端双裸。
        let (tail, writeback) = usage_tail_bytes(
            true,
            Some(serde_json::json!({
                "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2
            })),
            120,
            "gpt-4o",
            "半截输出",
            "chatcmpl-err",
        );
        assert_eq!(tail, "data: [DONE]\n\n");
        assert!(!tail.contains("usage"), "错误收尾不得带 usage 帧: {tail}");
        assert!(writeback.is_none(), "错误分支不得回写 slot");

        // ② 上游真值：帧内不标 estimated，且不回写（slot 里本来就是真值）
        let real = serde_json::json!({
            "prompt_tokens": 9, "completion_tokens": 4, "total_tokens": 13
        });
        let (tail, writeback) = usage_tail_bytes(
            false,
            Some(real.clone()),
            120,
            "gpt-4o",
            "输出",
            "chatcmpl-real",
        );
        let frame = frame_of(&tail);
        assert_eq!(frame["usage"], real);
        assert!(
            frame.get("estimated").is_none(),
            "上游真值不得标 estimated: {frame}"
        );
        assert_eq!(writeback, None, "真值分支不该重复回写");

        // ③ 估算支：标 estimated，且回写值必须与发出去的那帧完全同一份
        //    （展示 = 扣费，两处不能各有算法）
        let output = "这是一段用于验证估算口径的输出文本";
        let (tail, writeback) =
            usage_tail_bytes(false, None, 120, "gpt-4o", output, "chatcmpl-est");
        let frame = frame_of(&tail);
        assert_eq!(frame["estimated"], serde_json::json!(true));
        let completion = crate::token_estimate::count_text("gpt-4o", output) as u64;
        assert_ne!(completion, 0);
        assert_eq!(frame["usage"]["prompt_tokens"], serde_json::json!(120));
        assert_eq!(
            frame["usage"]["completion_tokens"],
            serde_json::json!(completion)
        );
        let written = writeback.expect("估算分支必须回写 slot");
        assert_eq!(
            written, frame["usage"],
            "回写值必须与前端看到的那份一致（不分裂口径）"
        );
    }

    // ==== #32 PR2：渠道余额定频间隔的 PATCH 三态 ====

    /// 三态之「缺省」：请求体不带该键时，无论原值是设过还是关着，都不得改动。
    /// 钉的是 PATCH 的部分更新契约——改个渠道名不能顺手把定频关掉（也不能凭空打开）。
    #[test]
    fn interval_patch_absent_key_keeps_current_value() {
        let mut on = Some(600);
        apply_interval_patch(&mut on, None);
        assert_eq!(on, Some(600), "缺省键不得改动已设的间隔");

        let mut off = None;
        apply_interval_patch(&mut off, None);
        assert_eq!(off, None, "缺省键不得凭空打开定频");
    }

    /// 三态之「关闭」：显式 `null` 与 `0` 都要能把**已设的值**关掉。
    /// 这条就是 #32 的真实缺口：若写成 `body.get(..).and_then(as_u64)`，
    /// `null` 会被读成「缺省」⇒ 前端点「关闭」永远关不掉周期巡检。
    /// `0` 归一成关闭而非原样入库，否则界面把它读成「每 0 秒查一次」。
    #[test]
    fn interval_patch_null_and_zero_close_an_existing_interval() {
        for patch in [serde_json::Value::Null, serde_json::json!(0)] {
            let mut slot = Some(600);
            apply_interval_patch(&mut slot, Some(&patch));
            assert_eq!(slot, None, "关闭态必须落 None: {patch}");
        }
    }

    /// 三态之「设值」：正常值原样写入、超过 30 天夹到上限；
    /// 非法类型（字符串/负数/小数/对象/数组）一律忽略不改动——沿用本文件 `api_key`
    /// 三态臂的既有口径，不新增 400 语义（那属行为变化，不在 #32 面）。
    #[test]
    fn interval_patch_number_sets_and_ignores_bad_types() {
        let mut slot = None;
        apply_interval_patch(&mut slot, Some(&serde_json::json!(3600)));
        assert_eq!(slot, Some(3600));

        apply_interval_patch(&mut slot, Some(&serde_json::json!(30 * 86_400 + 999)));
        assert_eq!(slot, Some(30 * 86_400), "必须夹到 30 天上限");

        apply_interval_patch(&mut slot, Some(&serde_json::json!(u64::MAX)));
        assert_eq!(slot, Some(30 * 86_400), "极大值不得把下次查询推到永远");

        for bad in [
            serde_json::json!("3600"),
            serde_json::json!(-1),
            serde_json::json!(1.5),
            serde_json::json!({ "secs": 60 }),
            serde_json::json!([60]),
        ] {
            apply_interval_patch(&mut slot, Some(&bad));
            assert_eq!(slot, Some(30 * 86_400), "非法类型不得改动原值: {bad}");
        }
    }

    /// 三态里最易塌缩的一对差异，钉成单点断言：同一份原值 `Some(600)`，
    /// 「不带键」与「显式 null」必须得出**不同**结果。
    /// 谁将来把三态"简化"成和式取值，这条先红（`interval_patch` 的函数文档写了为什么）。
    #[test]
    fn interval_patch_distinguishes_absent_from_explicit_null() {
        let mut kept = Some(600);
        apply_interval_patch(&mut kept, None);
        let mut closed = Some(600);
        apply_interval_patch(&mut closed, Some(&serde_json::Value::Null));
        assert_eq!(kept, Some(600), "不带键 ⇒ 保持");
        assert_eq!(closed, None, "显式 null ⇒ 关闭");
        assert_ne!(kept, closed, "两个状态塌成同一个就没法关定频了");
    }

    /// #38 遗留口子 2：记账守卫那条臂**不再传 `Value::Null`**，并且与前端看到的
    /// 尾帧是同一份数字。`AccountStreamGuard::drop` 本身要吃 `AppState` 没法单测，
    /// 钉它调用的纯函数 `tail_account_usage_json` 是唯一可行姿势（lead 2026-11-09 批准）。
    #[test]
    fn account_usage_json_synthesizes_prompt_when_slot_empty() {
        let model = "gpt-4o";
        let output = "这是一段用于验证守卫臂的输出文本";
        let completion = crate::token_estimate::count_text(model, output) as u64;
        assert_ne!(
            completion, 0,
            "夹具文本必须能估出非零 completion，否则下面断言是空的"
        );

        // ① 断线臂（slot 空）：prompt 用调用方估算、completion 用文本估算，
        //    且**与前端会看到的那帧 usage 同一份数字** —— 展示 = 扣费，不许两处各有算法。
        //    （P2(b) 之前这里退化成 Null ⇒ extract_usage_tokens 给 (0, 估算)，
        //      报表里 prompt 消耗被系统性低估；这条断言就是那个修复的钉子。）
        let from_guard = tail_account_usage_json(None, 120, model, output);
        let (tail, writeback) = usage_tail_bytes(false, None, 120, model, output, "chatcmpl-arm");
        let frame = frame_of(&tail);
        assert_eq!(
            from_guard["usage"], frame["usage"],
            "守卫合成值必须与尾帧一致：{from_guard} vs {frame}"
        );
        let written = writeback.expect("估算分支必须回写 slot");
        assert_eq!(
            from_guard["usage"], written,
            "回写值与守卫合成值必须同一份（正常收尾与断线两条路都汇到同一口径）"
        );
        assert_eq!(from_guard["usage"]["prompt_tokens"], serde_json::json!(120));
        assert_eq!(
            from_guard["usage"]["completion_tokens"],
            serde_json::json!(completion)
        );
        assert_eq!(
            from_guard["usage"]["total_tokens"],
            serde_json::json!(120 + completion)
        );

        // ② 正文仍在快照里：`record_chat_test_usage` 的 `usage_json.is_null()` 分支
        //    从此不再走，这是**有意的形状变化**（数据面 499 与账号池正常收尾早就是这个形状），
        //    但可排查性不许因此下降。
        assert_eq!(
            from_guard["choices"][0]["message"]["content"],
            serde_json::json!(output)
        );

        // ③ slot 有值（上游真值 / 正常收尾回写）⇒ 原样采用，估算入参完全不起作用。
        let real = serde_json::json!({
            "prompt_tokens": 7, "completion_tokens": 3, "total_tokens": 10
        });
        let kept = tail_account_usage_json(Some(real.clone()), 999, model, output);
        assert_eq!(kept["usage"], real, "slot 有值时估算入参不得掺进去");
        assert_eq!(
            kept["choices"][0]["message"]["content"],
            serde_json::json!(output)
        );
    }

    /// PP-03：legacy `/api/prices` 三个写入口必须走共享合并逻辑（不得再
    /// 直接 `to_model_price` 后落盘，绕过 canonical / validate / official
    /// 三态 / listed 保留）；写路径同时要有审计（PP-08）。
    ///
    /// 针尖用 `concat!` 拆写：`include_str!("legacy.rs")` 会把本测试源码读入，
    /// 写全会恒真（负向断言则恒假）。
    #[test]
    fn legacy_price_writes_use_shared_merge_and_audit() {
        const SRC: &str = include_str!("legacy.rs");
        assert!(
            SRC.contains(concat!("apply_price_", "request(")),
            "legacy 写入口必须走共享 apply_price_request"
        );
        assert!(
            !SRC.contains(concat!("to_model_", "price()")),
            "legacy 写入口不得绕过共享合并直接构造落盘条目"
        );
        for action in [
            concat!("price.", "upsert"),
            concat!("price.", "remove"),
            concat!("ratio.", "update"),
        ] {
            assert!(
                SRC.contains(action),
                "legacy 写入口缺少审计动作：`{action}`"
            );
        }
    }
}
