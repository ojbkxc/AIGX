//! 订单管理 API（P0-W1 自 `admin.rs` 迁移）
//!
//! 提供充值订单的创建、查询、删除功能。

use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Json, Response},
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;

use super::super::openai::AppState;
use super::common::{error_response, verify_admin, verify_user};

// 这里需要引用主 crate 的订单相关类型
use crate::payment::order_store::{TopUpBookCheck, TopUpSettlement};
use crate::payment::subscription_order::SubscriptionOrder;
use crate::payment::{EpayConfig, ManualTopUpEvidence, TopUpOrder};
use crate::user::new_trade_no;

#[derive(Debug, Deserialize)]
pub struct TopupRequest {
    /// 充值数量（元，按 price 转换为配额）
    pub amount: i64,
    pub payment_method: String,
    #[serde(default)]
    pub expected_quote: Option<ExpectedTopupQuote>,
}

#[derive(Debug, Deserialize)]
pub struct ExpectedTopupQuote {
    pub pay_money_cents: i64,
    pub quota: i64,
}

/// F02（契约2）：实付金额 = amount × discount。
fn pay_money(epay: &EpayConfig, amount: i64) -> f64 {
    let discount = *epay
        .amount_discount
        .get(&amount.to_string())
        .filter(|d| **d > 0.0)
        .unwrap_or(&1.0);
    let money = (amount as f64) * discount;
    (money * 100.0).round() / 100.0
}

/// F02（契约2）：入账额度 = amount × price。
///
/// `epay.price` 的语义就是「1 元可购买多少额度」：生产配置 `price = 200` 表示
/// 1 元 = 200 额度。**不要再乘 200**——1.0.73 曾在 price 之外又乘了一次
/// 「1 元 = 200 额度」的换算系数，实际到账变成 `amount × price × 200`
/// （充 10 元到账 40 万额度），与充值页显示差 100 倍。
///
/// **折扣只作用于实付金额**（见 [`pay_money`]）：充 100 元打 9 折 = 实付 90 元、
/// 到账仍按 100 元面值（100 × price）。此前两边都乘 discount，等于「少付多少
/// 就少给多少」，档位越大反而到账越少，折扣形同虚设。
fn topup_quota(epay: &EpayConfig, amount: i64) -> i64 {
    ((amount as f64) * epay.quota_per_yuan() + 0.999999) as i64
}

/// 处理回调地址
fn callback_address(_state: &AppState, config: &crate::config::AppConfig) -> String {
    if !config.epay.custom_callback_address.is_empty() {
        return config.epay.custom_callback_address.clone();
    }
    config.server_address.clone()
}

/// 生成返回路径
fn make_return_path(suffix: &str) -> String {
    let base = "/wallet";
    if suffix.is_empty() {
        base.to_string()
    } else {
        format!("{base}?pay={suffix}")
    }
}

/// POST /api/topup - 用户发起充值
pub async fn handle_topup_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<TopupRequest>,
) -> Response {
    let user = match verify_user(&state, &headers).await {
        Ok(u) => u,
        Err(e) => return e.into_response(),
    };
    let config = state.config_manager.get().await;
    let epay = crate::payment::EpayClient::new(config.epay.clone());
    if !epay.config().ready() {
        return error_response("Epay not configured", StatusCode::BAD_REQUEST).into_response();
    }
    if body.amount < epay.config().min_topup {
        return error_response("Amount below minimum", StatusCode::BAD_REQUEST).into_response();
    }
    if !epay.config().contains_pay_method(&body.payment_method) {
        return error_response("Payment method not supported", StatusCode::BAD_REQUEST)
            .into_response();
    }
    let money = pay_money(epay.config(), body.amount);
    if !money.is_finite() || money < 0.01 {
        return error_response("Invalid payment amount", StatusCode::BAD_REQUEST).into_response();
    }
    let quota = topup_quota(epay.config(), body.amount);
    if let Some(expected) = body.expected_quote {
        if expected.pay_money_cents != (money * 100.0).round() as i64 || expected.quota != quota {
            return error_response("Top-up quote changed", StatusCode::CONFLICT).into_response();
        }
    }
    let callback = callback_address(&state, &config);
    let return_url = format!("{}{}", callback, make_return_path(""));
    let notify_url = format!("{}/api/user/epay/notify", callback.trim_end_matches('/'));
    let trade_no = new_trade_no("USR", &user.id);
    let money_str = format!("{money:.2}");
    let order = TopUpOrder {
        trade_no: trade_no.clone(),
        user_id: user.id.clone(),
        amount: body.amount,
        money,
        // F02（契约2）：下单时锁定入账配额，回调直接使用
        quota,
        payment_method: body.payment_method.clone(),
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

    // Persist the pending order before the provider can accept a checkout.
    // Keep it on an ambiguous provider error so a later paid callback still
    // has the original owner, expected amount, and frozen quota to settle.
    if let Err(e) = state.order_store.insert(&order) {
        tracing::error!("Failed to create order: {e}");
        return error_response("Failed to create order", StatusCode::INTERNAL_SERVER_ERROR)
            .into_response();
    }

    // 调 EpayClient::purchase 下单（mapi.php 优先，submit.php 回退），
    // 返回已签名的提交地址 url + params——前端 Wallet 据此构造 POST 表单跳转。
    let client_ip =
        super::common::extract_client_ip(&headers).unwrap_or_else(|| "127.0.0.1".to_string());
    let purchase = epay
        .purchase(&crate::payment::PurchaseArgs {
            pay_type: body.payment_method.clone(),
            out_trade_no: trade_no.clone(),
            name: format!("AIGX Topup {}", body.amount),
            money: money_str,
            notify_url: notify_url.clone(),
            return_url: return_url.clone(),
            clientip: client_ip,
            device: crate::payment::Device::PC,
        })
        .await;
    let purchase = match purchase {
        Ok(p) => p,
        Err(e) => {
            tracing::error!("EPay purchase failed for {}: {e}", trade_no);
            return error_response(
                &format!("Failed to create payment: {e}"),
                StatusCode::BAD_GATEWAY,
            )
            .into_response();
        }
    };
    // 前端契约：data.url = 表单提交地址，其余字段为隐藏表单项
    let mut data = json!({
        "trade_no": trade_no,
        "amount": body.amount,
        "money": money,
        "quota": order.quota,
        "payment_method": body.payment_method,
        "status": "pending",
        "notify_url": notify_url,
        "return_url": return_url,
    });
    if let Some(obj) = data.as_object_mut() {
        for (k, v) in &purchase.params {
            obj.insert(k.clone(), Value::String(v.clone()));
        }
    }
    // serde_json 无对象展开语法：直接把 url 并入 data
    if let Some(obj) = data.as_object_mut() {
        obj.insert("url".into(), Value::String(purchase.url.clone()));
    }
    Json(json!({ "success": true, "data": data })).into_response()
}

/// 订单 JSON 形状（列表/详情共用）
pub(super) fn order_json(o: &TopUpOrder) -> Value {
    json!({
        "trade_no": o.trade_no,
        "user_id": o.user_id,
        "amount": o.amount,
        "money": o.money,
        "quota": o.quota,
        "payment_method": o.payment_method,
        "status": o.status,
        "create_time": o.create_time,
        "paid_time": o.paid_time,
        "archived_at": o.archived_at,
        "credited_quota": o.credited_quota,
        // Expected order money is not evidence of the amount actually received.
        "recorded_paid_amount": o.manual_evidence.as_ref()
            .filter(|evidence| o.status == "paid" && evidence.paid_cents > 0)
            .map(|evidence| evidence.paid_cents as f64 / 100.0),
        "manual_evidence": o.manual_evidence,
    })
}

/// Match current account identities without adding them to customer-facing payloads.
fn order_account(value: &mut Value, state: &AppState, user_id: &str) {
    if let Some(user) = state.user_store.get_by_id(user_id) {
        value["user_email"] = Value::String(user.email);
        value["user_username"] = Value::String(user.username);
    }
}

fn admin_order_json(state: &AppState, order: &TopUpOrder) -> Value {
    let mut value = order_json(order);
    order_account(&mut value, state, &order.user_id);
    if let Some(note) = &order.remark {
        value["remark"] = Value::String(note.clone());
    }
    value
}

#[derive(Default)]
struct OrderAccountSearch {
    account: Option<HashSet<String>>,
    keyword: HashSet<String>,
}

impl OrderAccountSearch {
    fn new(state: &AppState, account: Option<&str>, keyword: Option<&str>) -> Self {
        let account = account.unwrap_or("").trim().to_lowercase();
        let keyword = keyword.unwrap_or("").trim().to_lowercase();
        if account.is_empty() && keyword.is_empty() {
            return Self::default();
        }
        let mut result = Self {
            account: (!account.is_empty()).then(HashSet::new),
            keyword: HashSet::new(),
        };
        for user in state.user_store.list() {
            let email = user.email.to_lowercase();
            let name = user.username.to_lowercase();
            if let Some(matched) = &mut result.account {
                if email.contains(&account) || name.contains(&account) {
                    matched.insert(user.id.clone());
                }
            }
            if !keyword.is_empty() && (email.contains(&keyword) || name.contains(&keyword)) {
                result.keyword.insert(user.id);
            }
        }
        result
    }

    fn matches(&self, user_id: &str, order_matches_keyword: bool) -> bool {
        self.account
            .as_ref()
            .is_none_or(|ids| ids.contains(user_id))
            && (order_matches_keyword || self.keyword.contains(user_id))
    }
}

/// 解析 new-api 风格分页参数（p/page/page_size/ps/size 全兼容）
fn page_params(params: &std::collections::HashMap<String, String>) -> (usize, usize) {
    let page = ["p", "page"]
        .iter()
        .find_map(|k| params.get(*k).and_then(|v| v.parse::<usize>().ok()))
        .filter(|&p| p >= 1)
        .unwrap_or(1);
    let page_size = ["page_size", "ps", "size"]
        .iter()
        .find_map(|k| params.get(*k).and_then(|v| v.parse::<usize>().ok()))
        .filter(|&s| s > 0)
        .unwrap_or(10)
        .min(100);
    (page, page_size)
}

/// GET /api/orders - 管理端订单列表（分页 + 关键字搜索 + 状态筛选）。
///
/// 对齐 new-api GetAllTopUps 分页，另支持 `account` 按邮箱或用户名筛选，返回
/// `{ items, total, page, page_size }`（PageInfo 契约），同时保留
/// `data` 同值兼容旧前端。status 精确匹配 pending/paid/expired，空/缺省=全部；
/// total 为过滤后总数（前端分页不失真）。
pub async fn handle_list_orders(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<std::collections::HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let (page, page_size) = page_params(&params);
    let keyword = params.get("keyword").map(|s| s.as_str());
    let status = params.get("status").map(|s| s.as_str());
    let accounts =
        OrderAccountSearch::new(&state, params.get("account").map(String::as_str), keyword);
    let (orders, total) =
        state
            .order_store
            .list_paged_matching(keyword, status, page, page_size, |id, matched| {
                accounts.matches(id, matched)
            });
    let items: Vec<Value> = orders
        .iter()
        .map(|order| admin_order_json(&state, order))
        .collect();
    Ok(Json(json!({
        "success": true,
        "data": items,
        "items": items,
        "total": total,
        "page": page,
        "page_size": page_size,
    })))
}

/// GET /api/orders/:trade_no - 查询订单详情
pub async fn handle_get_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(trade_no): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let orders = state.order_store.clone();
    let users = state.user_store.clone();
    let inspection = tokio::task::spawn_blocking(move || orders.inspect_topup(&trade_no, &users))
        .await
        .map_err(|error| {
            tracing::error!(%error, "Order inspection worker failed");
            error_response("Failed to inspect order", StatusCode::INTERNAL_SERVER_ERROR)
        })?;
    let (order, check) =
        inspection.ok_or_else(|| error_response("Order not found", StatusCode::NOT_FOUND))?;
    let mut data = admin_order_json(&state, &order);
    data["wallet_check"] = json!(check);
    Ok(Json(json!({ "success": true, "data": data })))
}

fn ticket_order_evidence(check: TopUpBookCheck) -> Value {
    let wallet_check = match check {
        TopUpBookCheck::Matched(_) => "matched",
        TopUpBookCheck::CreditedPending(_) => "credited_pending",
        TopUpBookCheck::Mismatch(_) => "mismatch",
        TopUpBookCheck::NotRecorded => "not_recorded",
        TopUpBookCheck::Unavailable => "unavailable",
    };
    json!({ "wallet_check": wallet_check })
}

/// Administrator-only reconciliation of an exact top-up order and a ticket's persisted owner.
pub async fn handle_ticket_order_evidence(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((ticket_id, trade_no)): Path<(String, String)>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let not_found = || error_response("Order not found for ticket", StatusCode::NOT_FOUND);
    let owner = state
        .ticket_store
        .get(&ticket_id)
        .filter(|ticket| !ticket.user_id.is_empty())
        .ok_or_else(not_found)?
        .user_id;
    let orders = state.order_store.clone();
    let users = state.user_store.clone();
    let inspection = tokio::task::spawn_blocking(move || {
        orders.inspect_topup_for_owner(&trade_no, &users, Some(&owner))
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "Ticket order inspection worker failed");
        error_response("Failed to inspect order", StatusCode::INTERNAL_SERVER_ERROR)
    })?;
    let (order, check) = inspection.ok_or_else(not_found)?;
    // Fail closed if the ticket was removed or its owner changed during lookup.
    if !state
        .ticket_store
        .get(&ticket_id)
        .is_some_and(|ticket| ticket.user_id == order.user_id)
    {
        return Err(not_found());
    }
    let data = ticket_order_evidence(check);
    let body = Json(json!({ "success": true, "data": data }));
    Ok(([(header::CACHE_CONTROL, "no-store")], body).into_response())
}

/// Legacy DELETE route now archives without deleting the order or payment identity.
pub async fn handle_delete_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(trade_no): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    match state.order_store.archive(&trade_no) {
        Ok(true) => {
            let admin_id = super::common::admin_id_from_session(&state, &headers).await;
            super::common::record_audit(
                &state,
                &admin_id,
                "order.archive",
                &format!("order:{trade_no}"),
                None,
                None,
            );
            Ok(Json(json!({ "success": true, "data": null })))
        }
        Ok(false) => Err(error_response("Order not found", StatusCode::NOT_FOUND)),
        Err(error) => {
            tracing::error!("Could not archive top-up order {trade_no}: {error:#}");
            Err(error_response(
                "Failed to archive order",
                StatusCode::INTERNAL_SERVER_ERROR,
            ))
        }
    }
}

/// Callbacks retain their existing order validation and durable settlement boundary.
pub(super) async fn settle_topup(
    state: &AppState,
    trade_no: &str,
    quota_for: impl FnOnce(&TopUpOrder) -> anyhow::Result<i64> + Send + 'static,
) -> anyhow::Result<TopUpSettlement> {
    settle_topup_with_cashback(
        state,
        trade_no,
        None,
        (crate::payment::cashback::CashbackBasis::Ineligible, 0.0),
        quota_for,
    )
    .await
}

pub(super) async fn settle_topup_with_cashback(
    state: &AppState,
    trade_no: &str,
    evidence: Option<ManualTopUpEvidence>,
    cashback: (crate::payment::cashback::CashbackBasis, f64),
    quota_for: impl FnOnce(&TopUpOrder) -> anyhow::Result<i64> + Send + 'static,
) -> anyhow::Result<TopUpSettlement> {
    let orders = state.order_store.clone();
    let users = state.user_store.clone();
    let trade_no = trade_no.to_owned();
    tokio::task::spawn_blocking(move || {
        let (basis, quota_per_yuan) = cashback;
        let result = orders.settle_topup_with_cashback(
            &trade_no,
            evidence,
            quota_for,
            |order, quota| users.credit_topup_once(&order.user_id, &order.trade_no, quota),
            |order| {
                basis.paid_cents(order).and_then(|paid_cents| {
                    users.cashback_instruction(&order.user_id, paid_cents, quota_per_yuan)
                })
            },
        )?;
        if matches!(
            result,
            TopUpSettlement::Completed { .. } | TopUpSettlement::AlreadyPaid
        ) {
            if let Err(error) = orders.try_cashback(&trade_no, &users) {
                tracing::warn!(%error, "Referral cashback is queued for retry");
            }
        }
        Ok(result)
    })
    .await?
}

#[derive(Deserialize)]
pub struct CreateManualOrderRequest {
    user_id: String,
    amount: i64,
    request_id: String,
    remark: Option<String>,
}

fn manual_order(body: &CreateManualOrderRequest, epay: &EpayConfig) -> Option<TopUpOrder> {
    let request_id = uuid::Uuid::parse_str(&body.request_id).ok()?;
    if !(1..=1_000_000).contains(&body.amount) || request_id.is_nil() {
        return None;
    }
    let quota = topup_quota(epay, body.amount);
    if quota <= 0 || quota > 9_007_199_254_740_991 {
        return None;
    }
    Some(TopUpOrder {
        trade_no: format!("MANUAL-{}", request_id.simple()),
        user_id: body.user_id.trim().into(),
        amount: body.amount,
        money: body.amount as f64,
        quota,
        payment_method: crate::payment::MANUAL_TOPUP_METHOD.into(),
        status: "pending".into(),
        create_time: chrono::Utc::now().timestamp(),
        paid_time: None,
        archived_at: None,
        credited_quota: None,
        manual_evidence: None,
        pending_cashback: None,
        pending_settlement: None,
        remark: body
            .remark
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
    })
}

/// POST /api/orders - record a pending manual top-up. No wallet credit here.
pub async fn handle_create_manual_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CreateManualOrderRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let config = verify_admin(&state, &headers).await?;
    if body
        .remark
        .as_deref()
        .is_some_and(|note| note.trim().chars().count() > 500)
    {
        return Err(error_response(
            "Order note must be 500 characters or fewer",
            StatusCode::BAD_REQUEST,
        ));
    }
    let order = manual_order(&body, &config.epay).ok_or_else(|| {
        error_response(
            "Amount must be 1–1000000 whole yuan and produce a valid quota",
            StatusCode::BAD_REQUEST,
        )
    })?;
    if order.user_id.is_empty() || state.user_store.get_by_id(&order.user_id).is_none() {
        return Err(error_response("User not found", StatusCode::NOT_FOUND));
    }
    let store = state.order_store.clone();
    let (order, created) = tokio::task::spawn_blocking(move || match store.insert(&order) {
        Ok(()) => Ok((order, true)),
        Err(error) => match store.get(&order.trade_no) {
            Some(existing)
                if existing.user_id == order.user_id
                    && existing.amount == order.amount
                    && existing.remark == order.remark
                    && existing.payment_method == crate::payment::MANUAL_TOPUP_METHOD =>
            {
                Ok((existing, false))
            }
            Some(_) => Err(error_response(
                "Request ID already belongs to another order",
                StatusCode::CONFLICT,
            )),
            None => {
                tracing::error!("Failed to create a manual top-up: {error:#}");
                Err(error_response(
                    "Failed to create order",
                    StatusCode::INTERNAL_SERVER_ERROR,
                ))
            }
        },
    })
    .await
    .map_err(|_| error_response("Failed to create order", StatusCode::INTERNAL_SERVER_ERROR))??;
    if created {
        let admin_id = super::common::admin_id_from_session(&state, &headers).await;
        super::common::record_audit(
            &state,
            &admin_id,
            "order.create_manual",
            &format!("order:{}", order.trade_no),
            None,
            Some(json!({ "user_id": order.user_id, "amount": order.amount,
                "ip": super::common::extract_client_ip(&headers) })),
        );
    }
    Ok(Json(
        json!({ "success": true, "data": admin_order_json(&state, &order) }),
    ))
}

#[derive(Deserialize)]
pub struct CompleteOrderRequest {
    reference: Option<String>,
    reason: Option<String>,
    paid_cents: i64,
}

impl CompleteOrderRequest {
    fn evidence(self, admin_id: String, order: &TopUpOrder) -> Option<ManualTopUpEvidence> {
        let reference = self
            .reference
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let reason = self
            .reason
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        if reference.is_some_and(|value| {
            !(3..=128).contains(&value.len())
                || value.to_ascii_lowercase().starts_with("internal-order:")
                || !value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-_./:".contains(&byte))
        }) || reason
            .is_some_and(|value| value.chars().count() > 300 || value.chars().any(char::is_control))
            || !(1..=9_007_199_254_740_991).contains(&self.paid_cents)
        {
            return None;
        }
        let previous = order.manual_evidence.as_ref();
        Some(ManualTopUpEvidence {
            reference: reference
                .map(str::to_owned)
                .or_else(|| previous.map(|evidence| evidence.reference.clone()))
                .unwrap_or_else(|| format!("internal-order:{}", order.trade_no)),
            reason: reason
                .map(str::to_owned)
                .or_else(|| previous.map(|evidence| evidence.reason.clone()))
                .unwrap_or_else(|| "Administrator confirmed receipt".into()),
            paid_cents: self.paid_cents,
            admin_id,
        })
    }
}

/// POST /api/orders/:trade_no/complete - reconcile independently verified payment.
pub async fn handle_complete_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(trade_no): Path<String>,
    Json(body): Json<CompleteOrderRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let config = verify_admin(&state, &headers).await?;
    let admin_id = super::common::admin_id_from_session(&state, &headers).await;
    let current = state
        .order_store
        .get(&trade_no)
        .ok_or_else(|| error_response("Order not found", StatusCode::NOT_FOUND))?;
    let evidence = body.evidence(admin_id.clone(), &current).ok_or_else(|| {
        error_response(
            "A positive amount in cents is required; optional evidence must be valid",
            StatusCode::BAD_REQUEST,
        )
    })?;
    match settle_topup_with_cashback(
        &state,
        &trade_no,
        Some(evidence),
        (
            crate::payment::cashback::CashbackBasis::DocumentedManual,
            config.epay.quota_per_yuan(),
        ),
        |order| Ok(order.quota),
    )
    .await
    {
        Ok(TopUpSettlement::Completed { order, credited_quota }) => {
            super::common::record_audit(
                &state,
                &admin_id,
                "order.complete",
                &format!("order:{trade_no}"),
                None,
                Some(json!({ "user_id": order.user_id, "quota": credited_quota,
                    "ip": super::common::extract_client_ip(&headers) })),
            );
            Ok(Json(json!({ "success": true, "data": admin_order_json(&state, &order) })))
        }
        Ok(TopUpSettlement::AlreadyPaid) => {
            let order = state.order_store.get(&trade_no).ok_or_else(|| {
                error_response("Order not found", StatusCode::NOT_FOUND)
            })?;
            Ok(Json(json!({ "success": true, "data": admin_order_json(&state, &order), "already_paid": true })))
        }
        Ok(TopUpSettlement::NotPending) => Err(error_response(
            "Order is not pending",
            StatusCode::CONFLICT,
        )),
        Ok(TopUpSettlement::EvidenceConflict) => Err(error_response(
            "Payment details do not match the order, conflict with reserved evidence, or the reference is already in use",
            StatusCode::CONFLICT,
        )),
        Err(error) => {
            tracing::error!("Manual completion failed for top-up {trade_no}: {error:#}");
            Err(error_response("Failed to settle order", StatusCode::INTERNAL_SERVER_ERROR))
        }
    }
}

/// POST /api/topup/amount - 充值试算（对齐 new-api RequestAmount）。
///
/// 前端充值页实时显示「支付金额/到账配额」：amount × discount 折后
/// pay_money，配额按下单锁定的 topup_quota 公式。Epay 未配置时 400。
#[derive(Debug, Deserialize)]
#[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
pub struct AmountRequest {
    pub amount: i64,
    #[serde(default)]
    pub payment_method: String,
}

pub async fn handle_topup_amount(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AmountRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _user = verify_user(&state, &headers).await?;
    let config = state.config_manager.get().await;
    let epay = crate::payment::EpayClient::new(config.epay.clone());
    if !epay.config().ready() {
        return Err(error_response(
            "Epay not configured",
            StatusCode::BAD_REQUEST,
        ));
    }
    if body.amount < epay.config().min_topup {
        return Err(error_response(
            "Amount below minimum",
            StatusCode::BAD_REQUEST,
        ));
    }
    let pay_money = pay_money(epay.config(), body.amount);
    if pay_money < 0.01 {
        return Err(error_response("Amount too low", StatusCode::BAD_REQUEST));
    }
    let quota = topup_quota(epay.config(), body.amount);
    Ok(Json(json!({
        "success": true,
        "data": {
            "amount": body.amount,
            "pay_money": (pay_money * 100.0).round() / 100.0,
            "quota": quota,
        }
    })))
}

/// 订阅订单 JSON 形状（列表/详情共用）。
fn subscription_order_json(o: &SubscriptionOrder) -> Value {
    json!({
        "order_no": o.order_no,
        "user_id": o.user_id,
        "order_type": o.order_type,
        "plan_id": o.plan_id,
        "plan_name": o.plan_name,
        "period": o.period,
        "amount": o.amount,
        "status": o.status,
        "create_time": o.create_time,
        "paid_time": o.paid_time,
    })
}

/// GET /api/admin/subscription-orders - 管理端订阅订单列表（分页 + 筛选）。
///
/// 查询参数：`page`/`page_size`/`account`/`keyword`/`order_type`/`status`。
/// 返回与 `/api/orders` 同形：`{ success, data, items, total, page, page_size }`。
pub async fn handle_list_subscription_orders(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<std::collections::HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let (page, page_size) = page_params(&params);
    let keyword = params.get("keyword").map(|s| s.as_str());
    let order_type = params.get("order_type").map(|s| s.as_str());
    let status = params.get("status").map(|s| s.as_str());
    let accounts =
        OrderAccountSearch::new(&state, params.get("account").map(String::as_str), keyword);
    let (orders, total) = state.subscription_order_store.list_paged_matching(
        keyword,
        order_type,
        status,
        page,
        page_size,
        |id, matched| accounts.matches(id, matched),
    );
    let items: Vec<Value> = orders
        .iter()
        .map(|order| {
            let mut value = subscription_order_json(order);
            order_account(&mut value, &state, &order.user_id);
            value
        })
        .collect();
    Ok(Json(json!({
        "success": true,
        "data": items,
        "items": items,
        "total": total,
        "page": page,
        "page_size": page_size,
    })))
}

/// GET /api/admin/subscription-orders/:order_no - 订阅订单详情。
pub async fn handle_get_subscription_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(order_no): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    if let Some(order) = state.subscription_order_store.get(&order_no) {
        let mut value = subscription_order_json(&order);
        order_account(&mut value, &state, &order.user_id);
        Ok(Json(json!({
            "success": true,
            "data": value,
        })))
    } else {
        Err(error_response(
            "Subscription order not found",
            StatusCode::NOT_FOUND,
        ))
    }
}

/// 参数不传时保留旧客户端的完整列表响应。页码与每页条数均从 1 开始。
#[derive(Debug, Default, Deserialize)]
pub struct MyOrdersQuery {
    page: Option<usize>,
    page_size: Option<usize>,
}

impl MyOrdersQuery {
    pub(super) fn pagination(&self) -> Option<(usize, usize)> {
        (self.page.is_some() || self.page_size.is_some()).then(|| {
            (
                self.page.unwrap_or(1).max(1),
                self.page_size.unwrap_or(20).clamp(1, 200),
            )
        })
    }

    pub(super) fn response(&self, data: Vec<Value>, total: usize) -> Json<Value> {
        if let Some((page, size)) = self.pagination() {
            Json(
                json!({ "success": true, "data": data, "total": total, "page": page, "size": size }),
            )
        } else {
            Json(json!({ "success": true, "data": data }))
        }
    }
}

/// GET /api/subscription-orders/me - 当前用户订阅订单（按时间倒序，可选分页）。
pub async fn handle_my_subscription_orders(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<MyOrdersQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;
    let (orders, total) = if let Some((page, size)) = query.pagination() {
        state
            .subscription_order_store
            .list_paged_by_user(&user.id, None, None, None, page, size)
    } else {
        let orders = state.subscription_order_store.list_by_user(&user.id);
        let total = orders.len();
        (orders, total)
    };
    let items = orders.iter().map(subscription_order_json).collect();
    Ok(query.response(items, total))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn my_order_pages_keep_the_legacy_array_and_bound_page_size() {
        let legacy = MyOrdersQuery::default();
        assert_eq!(legacy.pagination(), None);
        assert_eq!(
            legacy.response(vec![json!("mine")], 1).0,
            json!({ "success": true, "data": ["mine"] })
        );
        let requested = MyOrdersQuery {
            page: Some(0),
            page_size: Some(usize::MAX),
        };
        assert_eq!(requested.pagination(), Some((1, 200)));
        assert_eq!(
            requested.response(vec![], 23).0,
            json!({ "success": true, "data": [], "total": 23, "page": 1, "size": 200 })
        );
    }

    fn epay() -> EpayConfig {
        EpayConfig {
            price: 200.0,
            amount_discount: HashMap::from([("100".to_string(), 0.9)]),
            min_topup: 1,
            ..Default::default()
        }
    }

    #[test]
    fn recorded_amount_does_not_fall_back_to_the_order_price() {
        let mut order = manual_order(
            &CreateManualOrderRequest {
                user_id: "owner".into(),
                amount: 7,
                request_id: "54da210a-e75b-46c1-bc45-c50a9d5b7ad9".into(),
                remark: None,
            },
            &epay(),
        )
        .unwrap();
        order.status = "paid".into();
        order.credited_quota = Some(1_400);
        assert_eq!(order_json(&order)["money"], json!(7.0));
        assert!(order_json(&order)["recorded_paid_amount"].is_null());
        order.manual_evidence = Some(ManualTopUpEvidence {
            reference: "receipt-for-test".into(),
            reason: "test recorded amount only".into(),
            paid_cents: 698,
            admin_id: "admin".into(),
        });
        assert_eq!(order_json(&order)["recorded_paid_amount"], json!(6.98));
        order.status = "pending".into();
        assert!(order_json(&order)["recorded_paid_amount"].is_null());
    }

    #[test]
    fn quota_is_amount_times_price_once() {
        // price = 200（1 元 = 200 额度）：充 10 元 → 2000 额度 = ¥10。
        // 回归 1.0.73 的重复换算：曾得出 10 × 200 × 200 = 400000。
        assert_eq!(topup_quota(&epay(), 10), 2000);
        assert_eq!(topup_quota(&epay(), 1), 200);
        assert_eq!(topup_quota(&epay(), 100), 20_000);
    }

    #[test]
    fn discount_applies_to_paid_money_not_quota() {
        // 充 100 打 9 折：实付 90，到账仍按面值 100 × 200。
        assert_eq!(pay_money(&epay(), 100), 90.0);
        assert_eq!(topup_quota(&epay(), 100), 20_000);
        // 无折扣档位：实付=面值。
        assert_eq!(pay_money(&epay(), 10), 10.0);
    }

    #[test]
    fn zero_or_negative_discount_is_ignored() {
        let mut cfg = epay();
        cfg.amount_discount.insert("10".into(), 0.0);
        cfg.amount_discount.insert("20".into(), -0.5);
        assert_eq!(pay_money(&cfg, 10), 10.0);
        assert_eq!(pay_money(&cfg, 20), 20.0);
    }
}

#[cfg(test)]
mod manual_order_tests {
    use super::*;

    #[test]
    fn ticket_order_evidence_only_returns_wallet_comparison_status() {
        for (check, label) in [
            (TopUpBookCheck::Matched(105), "matched"),
            (TopUpBookCheck::CreditedPending(105), "credited_pending"),
            (TopUpBookCheck::Mismatch(107), "mismatch"),
            (TopUpBookCheck::NotRecorded, "not_recorded"),
            (TopUpBookCheck::Unavailable, "unavailable"),
        ] {
            assert_eq!(
                ticket_order_evidence(check),
                json!({ "wallet_check": label })
            );
        }
    }

    #[test]
    fn manual_order_is_pending_and_requires_positive_whole_yuan() {
        let payload = |amount| {
            json!({
                "user_id": "fixture-user",
                "request_id": "88675315-238d-4406-85d6-b96ce4f6e901",
                "amount": amount,
            })
        };
        assert!(serde_json::from_value::<CreateManualOrderRequest>(payload(json!(10.01))).is_err());
        let invalid = serde_json::from_value(payload(json!(0))).unwrap();
        assert!(manual_order(&invalid, &EpayConfig::default()).is_none());
        let body = serde_json::from_value(payload(json!(10))).unwrap();
        let order = manual_order(&body, &EpayConfig::default()).unwrap();
        assert_eq!(order.status, "pending");
        assert_eq!(order.money, 10.0);
        assert_eq!(order.user_id, "fixture-user");
        assert_eq!(order.payment_method, "manual");
        assert!(order.credited_quota.is_none());
        let evidence = serde_json::from_value::<CompleteOrderRequest>(json!({"paid_cents": 1000}))
            .unwrap()
            .evidence("fixture-admin".into(), &order)
            .unwrap();
        assert_eq!(evidence.paid_cents, 1000);
        assert!(evidence.reference.starts_with("internal-order:"));
        assert!(serde_json::from_value::<CompleteOrderRequest>(json!({})).is_err());
    }
}
