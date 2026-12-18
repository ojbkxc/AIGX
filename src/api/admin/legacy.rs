//! 管理端 API —— 从 `admin.rs` 迁移后遗留的 handler 归集。
//!
//! 渠道域 handler 已按域迁入 `super::channels`；本文件保留其余遗留端点
//! （用户侧 /api/user/*、告警、IP、汇率、通知测试等）。
//!
//! 迁移是 move-only：函数体逐字不变，仅调整可见性与 use 路径。

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Redirect, Response},
    Json,
};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;

use crate::config::AppConfig;
use crate::payment::order_store::TopUpSettlement;
use crate::pricing::RatioConfig;
use crate::user;
use crate::user::checkin::{CheckinError, REQUIRED_CALLS};
use crate::user_group::UserGroup;

use super::super::openai::AppState;
use super::common::{
    admin_id_from_session, error_response, extract_client_ip, record_audit, verify_admin,
    verify_user,
};
use super::dashboard::{resolve_window, DashboardQuery};
use super::pricing::{apply_price_request, price_write_status, PriceRequest};
use super::users::mask_user;

// 兼容既有 `admin::legacy::{FetchModelsRequest, ChannelChatTestRequest}` 引用
// （agent registry 写工具构造请求体时按此路径取类型）；实现已迁入 channels 域。
pub use super::channels::chat_test::ChannelChatTestRequest;
pub use super::channels::handlers::FetchModelsRequest;

/// 检查用户名/邮箱是否可用
#[derive(Debug, Deserialize)]
pub struct CheckUsernameQuery {
    pub username: String,
}

pub async fn handle_usage_summary(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;

    let today = state.usage_tracker.today_stats();
    let monthly = state.usage_tracker.monthly_stats();

    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "total_tokens": monthly.total(),
            "total_input_tokens": monthly.input,
            "total_output_tokens": monthly.output,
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

    let today = state.usage_tracker.today_stats();
    let monthly = state.usage_tracker.monthly_stats();

    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "total_tokens": monthly.total(),
            "total_input_tokens": monthly.input,
            "total_output_tokens": monthly.output,
            "local": {
                "daily_tokens": today,
                "monthly_tokens": monthly,
            }
        }
    })))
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
    let mut data = mask_user(&u);
    // Keep the legacy numeric fields; decimal strings preserve i64 values in clients.
    data["wallet_balance"] = serde_json::json!({
        "available_quota": u.remaining().to_string(),
        "reserved_quota": u.reserved_total().to_string(),
    });
    Ok(Json(serde_json::json!({ "success": true, "data": data })))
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

/// GET /api/orders/me - 当前用户充值订单（按时间倒序，可选分页）。
pub async fn handle_my_orders(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<super::orders::MyOrdersQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let u = verify_user(&state, &headers).await?;
    let (orders, total) = if let Some((page, size)) = query.pagination() {
        state
            .order_store
            .list_paged_by_user(&u.id, None, page, size)
    } else {
        let orders = state.order_store.list_by_user(&u.id);
        let total = orders.len();
        (orders, total)
    };
    let public_orders: Vec<_> = orders
        .iter()
        .map(|order| {
            let mut value = super::orders::order_json(order);
            if let Some(fields) = value.as_object_mut() {
                fields.remove("manual_evidence");
                fields.remove("archived_at");
            }
            value
        })
        .collect();
    Ok(query.response(public_orders, total))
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

/// Both the read-only shortcut and the actual claim use the same server-local
/// date, owner, and successful terminal request predicate. Cap progress at the
/// threshold, since this is qualification, not an analytics counter.
fn completed_checkin_calls(
    state: &AppState,
    user_id: &str,
    now: &chrono::DateTime<chrono::Local>,
) -> usize {
    let day = now.date_naive();
    let start = day
        .and_hms_opt(0, 0, 0)
        .and_then(|midnight| midnight.and_local_timezone(chrono::Local).earliest())
        .map_or_else(
            || now.timestamp() - 2 * 86400,
            |midnight| midnight.timestamp(),
        );
    state
        .log_store
        .requests
        .list_by_user(user_id, Some(start), Some(now.timestamp()))
        .iter()
        .filter(|log| {
            log.user_id.as_deref() == Some(user_id)
                && log.phase.is_empty()
                && (200..300).contains(&log.status_code)
                && log.error_msg.is_none()
                && chrono::DateTime::from_timestamp(log.created_at, 0)
                    .is_some_and(|at| at.with_timezone(&chrono::Local).date_naive() == day)
        })
        .take(REQUIRED_CALLS)
        .count()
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
    let checked = state.checkin_store.has_checked_today(&u.id);
    let checked_today = checked.as_ref().copied().unwrap_or(false);
    let stats = state
        .checkin_store
        .list_month(&u.id, params.get("month").map(|s| s.as_str()))
        .unwrap_or_default();
    let month_total: i64 = stats.iter().map(|c| c.quota_awarded).sum();
    let (min_quota, max_quota) = setting.reward_range();
    let mut data = serde_json::json!({
        "enabled": setting.enabled,
        "min_quota": min_quota,
        "max_quota": max_quota,
        "required_calls": REQUIRED_CALLS,
        "checked_today": checked_today,
        "month_total": month_total,
        "count": stats.len(),
        "stats": stats,
    });
    // Only an explicit shortcut read scans the user's bounded local-day logs.
    // A failed storage read is unknown, never positive eligibility.
    if params.get("eligibility").is_some_and(|flag| flag == "1") {
        match checked {
            Ok(true) => data["eligible"] = Value::Bool(false),
            Ok(false) => {
                let state = state.clone();
                let user_id = u.id;
                if let Ok(completed) = tokio::task::spawn_blocking(move || {
                    completed_checkin_calls(&state, &user_id, &chrono::Local::now())
                })
                .await
                {
                    data["completed_calls"] = serde_json::json!(completed);
                    data["eligible"] = Value::Bool(completed >= REQUIRED_CALLS);
                }
            }
            Err(_) => {}
        }
    }
    Ok(Json(serde_json::json!({ "success": true, "data": data })))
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
    let qualify = |now: &chrono::DateTime<chrono::Local>| {
        let completed = completed_checkin_calls(&state, &u.id, now);
        if completed < REQUIRED_CALLS {
            return Err(CheckinError::InsufficientCalls(completed));
        }
        Ok(())
    };
    match state
        .checkin_store
        .checkin(&u.id, &setting, qualify, |amount| {
            state
                .user_store
                .add_quota_with_kind(&u.id, amount, crate::user::wallet::WalletEventKind::Checkin)
                .map(|_| ())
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
        Err(CheckinError::InsufficientCalls(completed)) => Ok(Json(serde_json::json!({
            "success": false,
            "message": format!("今日已成功调用 {completed} 次，还差 {} 次即可签到。", REQUIRED_CALLS - completed),
            "data": {
                "code": "insufficient_daily_calls",
                "completed_calls": completed,
                "required_calls": REQUIRED_CALLS,
            }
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
/// - `offset` / `limit`：分页（默认 0 / 20，limit 上限 100）；`page` / `size` 为兼容别名
/// - `type`：`all`（默认）/ `earned` / `consumed` 只看某一类
fn parse_user_records_query(params: &HashMap<String, String>) -> (i64, usize, usize, &'static str) {
    let days = params
        .get("days")
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(30)
        .clamp(1, 365);
    let limit = params
        .get("limit")
        .or_else(|| params.get("size"))
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(20)
        .clamp(1, 100);
    let offset = params
        .get("offset")
        .and_then(|s| s.parse::<usize>().ok())
        .or_else(|| {
            params
                .get("page")
                .and_then(|s| s.parse::<usize>().ok())
                .map(|page| page.saturating_sub(1).saturating_mul(limit))
        })
        .unwrap_or(0);
    let flow_type = match params
        .get("type")
        .map(|s| s.trim().to_ascii_lowercase())
        .as_deref()
    {
        Some("earned") => "earned",
        Some("consumed") => "consumed",
        _ => "all",
    };
    (days, offset, limit, flow_type)
}

pub async fn handle_user_records(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let u = verify_user(&state, &headers).await?;

    let (days, offset, limit, flow_type) = parse_user_records_query(&params);
    let now = chrono::Utc::now().timestamp();
    let start_ts = now - days * 86400;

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

/// Existing Epay tolerance and legacy quota formula are unchanged. Both
/// callbacks share the same settlement/notification path.
async fn settle_epay_topup(
    state: &AppState,
    config: &AppConfig,
    trade_no: &str,
    settlement: &HashMap<String, String>,
) -> anyhow::Result<TopUpSettlement> {
    let Some(order) = state.order_store.get(trade_no) else {
        return Ok(TopUpSettlement::NotPending);
    };
    let callback_money = settlement
        .get("money")
        .and_then(|money| money.parse::<f64>().ok());
    let tolerance = (order.money * 0.02).max(0.01);
    if !callback_money.is_some_and(|money| {
        money.is_finite() && order.money.is_finite() && (money - order.money).abs() <= tolerance
    }) {
        tracing::warn!("Epay callback amount invalid or mismatched for order {trade_no}");
        return Ok(TopUpSettlement::NotPending);
    }

    let price = config.epay.price;
    let quota_per_yuan = config.epay.quota_per_yuan();
    use crate::payment::cashback::{parse_cny_cents, CashbackBasis};
    let basis = if settlement.get("pid") == Some(&config.epay.epay_id)
        && settlement.get("type") == Some(&order.payment_method)
        && settlement
            .get("currency")
            .is_none_or(|currency| currency.eq_ignore_ascii_case("cny"))
    {
        settlement
            .get("money")
            .and_then(|amount| parse_cny_cents(amount))
            .map_or(CashbackBasis::Ineligible, CashbackBasis::Epay)
    } else {
        CashbackBasis::Ineligible
    };
    let settled = super::orders::settle_topup_with_cashback(
        state,
        trade_no,
        None,
        (basis, quota_per_yuan),
        move |order| {
            Ok(if order.quota > 0 {
                order.quota
            } else if order.money > 0.0 && price > 0.0 {
                (order.amount as f64 * quota_per_yuan).round() as i64
            } else {
                order.quota
            })
        },
    )
    .await?;
    if let TopUpSettlement::Completed {
        order,
        credited_quota,
    } = &settled
    {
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
                quota: *credited_quota,
            });
        tracing::info!("Epay top-up settled: order={trade_no} quota={credited_quota}");
    }
    Ok(settled)
}

/// POST/GET /api/user/epay/notify - 易支付异步通知
/// 参照 VFaka 回调实现：合并 query + body 参数，优先 body（POST 更可靠），
/// 验签并校验金额后，只有订单已持久化为 paid 才确认给支付网关。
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

    match settle_epay_topup(&state, &config, &verify.out_trade_no, &params).await {
        Ok(TopUpSettlement::Completed { .. } | TopUpSettlement::AlreadyPaid) => {
            "success".into_response()
        }
        Ok(TopUpSettlement::NotPending | TopUpSettlement::EvidenceConflict) => {
            "fail".into_response()
        }
        Err(error) => {
            tracing::error!(
                "Epay top-up settlement failed for {}: {error:#}",
                verify.out_trade_no
            );
            // Do not acknowledge an order whose wallet/paid state did not commit.
            "fail".into_response()
        }
    }
}

/// POST/GET /api/user/epay/return - 易支付同步跳转
/// 使用与异步通知同一结算路径；尚未持久化完成时不得展示成功。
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

    if verify.trade_status != "TRADE_SUCCESS" {
        return Redirect::to(&make_return_path("pending")).into_response();
    }
    let outcome = match settle_epay_topup(&state, &config, &verify.out_trade_no, &params).await {
        Ok(TopUpSettlement::Completed { .. } | TopUpSettlement::AlreadyPaid) => "success",
        Ok(TopUpSettlement::NotPending | TopUpSettlement::EvidenceConflict) => "fail",
        Err(error) => {
            tracing::error!(
                "Epay return settlement failed for {}: {error:#}",
                verify.out_trade_no
            );
            "pending"
        }
    };
    Redirect::to(&make_return_path(outcome)).into_response()
}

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
    let (before, price) = apply_price_request(&state.pricing_store, &body)?;
    let admin_id = admin_id_from_session(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        "price.upsert",
        &price.model_name,
        before.and_then(|p| serde_json::to_value(p).ok()),
        serde_json::to_value(&price).ok(),
    );
    Ok(Json(serde_json::json!({ "success": true, "data": price })))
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
    match state.pricing_store.delete_price(&model) {
        Ok(removed) => {
            let canonical = removed.as_ref().map_or(model.trim(), |p| &p.model_name);
            let before = removed.as_ref().and_then(|p| serde_json::to_value(p).ok());
            let admin_id = admin_id_from_session(&state, &headers).await;
            record_audit(&state, &admin_id, "price.remove", canonical, before, None);
            Ok(Json(serde_json::json!({ "success": true, "data": null })))
        }
        Err(e) => Err(error_response(
            &format!("Failed to delete price: {e}"),
            price_write_status(&e),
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
    // P2-13：倍率直接乘进计费，写入口必须先校验（有限非负）。非法值 400
    // 且不落盘（update_ratios 内部再兜一层，防其它调用点绕过）。
    if let Err(msg) = body.validate() {
        return Err(error_response(
            &format!("Invalid ratio config: {msg}"),
            StatusCode::BAD_REQUEST,
        ));
    }
    // 审计（PP-08）：倍率变更直接影响实付价，留 before/after 快照。
    match state.pricing_store.update_ratios(body) {
        Ok((before, r)) => {
            let admin_id = admin_id_from_session(&state, &headers).await;
            record_audit(
                &state,
                &admin_id,
                "ratio.update",
                "ratio_config",
                serde_json::to_value(before).ok(),
                serde_json::to_value(&r).ok(),
            );
            Ok(Json(serde_json::json!({ "success": true, "data": r })))
        }
        Err(e) => Err(error_response(
            &format!("Failed to update ratios: {e}"),
            price_write_status(&e),
        )),
    }
}

/// Apply only changed keys, atomically rejecting a stale expected value.
pub async fn handle_patch_ratios(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(patch): Json<crate::pricing::RatioPatch>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    patch
        .validate()
        .map_err(|message| error_response(&message, StatusCode::BAD_REQUEST))?;
    match state.pricing_store.patch_ratios(&patch) {
        Ok(Some((before, after))) => {
            let admin_id = admin_id_from_session(&state, &headers).await;
            record_audit(
                &state,
                &admin_id,
                "ratio.update",
                "ratio_config",
                serde_json::to_value(before).ok(),
                serde_json::to_value(&after).ok(),
            );
            Ok(Json(serde_json::json!({ "success": true, "data": after })))
        }
        Ok(None) => Err(error_response(
            "倍率已被其他操作修改，本次未保存。请重新读取后再调整。",
            StatusCode::CONFLICT,
        )),
        Err(e) => Err(error_response(
            &format!("Failed to patch ratios: {e}"),
            price_write_status(&e),
        )),
    }
}

// ============================================================
// 用户分组管理（功能 2 - 核心数据层）
// ============================================================

#[derive(Debug, Clone, Deserialize)]
pub struct GroupRequest {
    #[serde(default)]
    pub gpt_access: Option<bool>,
    #[serde(default)]
    pub purge_enabled: Option<bool>,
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
            purge_enabled: self.purge_enabled.unwrap_or(true),
            gpt_access: self.gpt_access,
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

pub async fn handle_create_group(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<GroupRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let enabled = body.purge_enabled;
    group_write_response(state.user_group_store.create(body.to_user_group(), enabled))
}

pub async fn handle_update_group(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
    Json(body): Json<GroupRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let enabled = body.purge_enabled;
    group_write_response(
        state
            .user_group_store
            .update(&name, body.to_user_group(), enabled),
    )
}

fn group_write_response(
    result: Result<UserGroup, crate::user_group::GroupWriteError>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    use crate::user_group::GroupWriteError::*;
    match result {
        Ok(group) => Ok(Json(serde_json::json!({ "success": true, "data": group }))),
        Err(InvalidName) => Err(error_response(
            "Group ID cannot be empty",
            StatusCode::BAD_REQUEST,
        )),
        Err(NameMismatch) => Err(error_response(
            "Group ID cannot be changed",
            StatusCode::BAD_REQUEST,
        )),
        Err(AlreadyExists) => Err(error_response(
            "Group ID already exists",
            StatusCode::CONFLICT,
        )),
        Err(NotFound) => Err(error_response(
            "Group no longer exists",
            StatusCode::NOT_FOUND,
        )),
        Err(Storage(error)) => {
            tracing::error!(%error, "Failed to persist user group");
            Err(error_response(
                "Failed to save group",
                StatusCode::INTERNAL_SERVER_ERROR,
            ))
        }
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

pub async fn handle_realtime(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let now = chrono::Utc::now().timestamp();
    let window_secs = 5 * 60;
    let start = now - window_secs;
    let summary = state
        .log_store
        .requests
        .realtime_window_summary(start, now)
        .map_err(|e| {
            error_response(
                &format!("读取实时窗口失败: {e}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
    let qps = summary.total as f64 / window_secs as f64;
    let error_rate = if summary.total > 0 {
        (summary.errors as f64 / summary.total as f64) * 100.0
    } else {
        0.0
    };
    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "window_secs": window_secs,
            "total_requests": summary.total,
            "qps": qps,
            "avg_latency_ms": summary.avg_latency_ms,
            "error_rate": error_rate,
            "errors": summary.errors,
            "active_users": summary.active_users,
            "active_channels": summary.active_channels,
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
    if !stripe.config().webhook_ready() {
        return error_response(
            "Stripe checkout and payment notification must both be configured",
            StatusCode::BAD_REQUEST,
        )
        .into_response();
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
        archived_at: None,
        credited_quota: None,
        manual_evidence: None,
        pending_cashback: None,
        pending_settlement: None,
        remark: None,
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
    // Delayed payment methods first complete Checkout as unpaid. The paid
    // follow-up event uses the same guarded, idempotent settlement path.
    if !event.is_checkout_payment_event() {
        return Json(serde_json::json!({"received": true})).into_response();
    }
    let obj = event.data.object;
    if !obj.is_paid() {
        return Json(serde_json::json!({"received": true, "status": "unpaid"})).into_response();
    }
    let trade_no = match obj.trade_no() {
        Some(t) => t,
        None => {
            return error_response("No trade_no in event", StatusCode::BAD_REQUEST).into_response()
        }
    };
    let valid = state
        .order_store
        .get(&trade_no)
        .is_some_and(|order| obj.matches_topup(&order));
    if !valid {
        tracing::warn!("Stripe paid event did not match a Checkout order: {trade_no}");
        return error_response("Stripe session does not match order", StatusCode::CONFLICT)
            .into_response();
    }
    match super::orders::settle_topup(&state, &trade_no, move |order| {
        anyhow::ensure!(
            obj.matches_topup(order),
            "Stripe session no longer matches order"
        );
        Ok(order.quota)
    })
    .await
    {
        Ok(TopUpSettlement::Completed {
            order,
            credited_quota,
        }) => {
            tracing::info!(
                "Stripe payment completed: order={}, user={}, quota={}",
                trade_no,
                order.user_id,
                credited_quota
            );
            state
                .notify_service
                .notify_spawn(crate::notify::NotifyEvent::PaymentSuccess {
                    user_email: state
                        .user_store
                        .get_by_id(&order.user_id)
                        .map(|user| user.email)
                        .unwrap_or_default(),
                    amount: order.amount as f64,
                    quota: credited_quota,
                });
            Json(serde_json::json!({"received": true, "completed": true})).into_response()
        }
        Ok(TopUpSettlement::AlreadyPaid) => {
            Json(serde_json::json!({"received": true, "already_processed": true})).into_response()
        }
        Ok(TopUpSettlement::NotPending | TopUpSettlement::EvidenceConflict) => {
            error_response("Order not found or not pending", StatusCode::CONFLICT).into_response()
        }
        Err(error) => {
            tracing::error!("Stripe top-up settlement failed for {trade_no}: {error:#}");
            error_response("Failed to settle order", StatusCode::INTERNAL_SERVER_ERROR)
                .into_response()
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
            "description": "AIGX — OpenAI-compatible AI gateway with multi-channel routing and Epay support",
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
    let pattern = body.pattern.trim();
    if pattern.is_empty() {
        return Err(error_response(
            "pattern is required",
            StatusCode::BAD_REQUEST,
        ));
    }
    crate::ip::validate_pattern(pattern)
        .map_err(|message| error_response(message, StatusCode::BAD_REQUEST))?;
    state
        .ip_filter
        .add_whitelist(pattern, body.note.trim())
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
    let pattern = body.pattern.trim();
    if pattern.is_empty() {
        return Err(error_response(
            "pattern is required",
            StatusCode::BAD_REQUEST,
        ));
    }
    crate::ip::validate_pattern(pattern)
        .map_err(|message| error_response(message, StatusCode::BAD_REQUEST))?;
    state
        .ip_filter
        .add_blacklist(pattern, body.note.trim())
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

    #[test]
    fn user_records_query_accepts_offset_limit_and_page_size_aliases() {
        use std::collections::HashMap;

        let params = |pairs: &[(&str, &str)]| {
            pairs
                .iter()
                .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
                .collect::<HashMap<String, String>>()
        };
        assert_eq!(
            super::parse_user_records_query(&params(&[])),
            (30, 0, 20, "all")
        );
        assert_eq!(
            super::parse_user_records_query(&params(&[
                ("offset", "40"),
                ("limit", "500"),
                ("type", " EARNED "),
                ("days", "0"),
            ])),
            (1, 40, 100, "earned")
        );
        assert_eq!(
            super::parse_user_records_query(&params(&[
                ("page", "3"),
                ("size", "15"),
                ("type", "consumed"),
            ])),
            (30, 30, 15, "consumed")
        );
        assert_eq!(
            super::parse_user_records_query(&params(&[
                ("offset", "7"),
                ("page", "3"),
                ("limit", "5"),
                ("size", "50"),
                ("type", "unknown"),
            ])),
            (30, 7, 5, "all")
        );
    }
}
