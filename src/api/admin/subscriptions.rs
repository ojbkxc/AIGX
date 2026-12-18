//! 订阅 API — 用户侧订阅（套餐列表/余额购买/我的订阅）+ 管理端绑定/取消。
//!
//! 对齐 new-api controller/subscription.go：
//! - GET  /api/subscription/plans       上架订阅套餐列表（登录用户可见）
//! - GET  /api/subscription/self        当前用户订阅列表（含过期）
//! - POST /api/subscription/balance/pay 余额购买订阅（对齐 PurchaseSubscriptionWithBalance）
//! - POST /api/subscription/admin/bind  管理员给用户绑定订阅（对齐 AdminBindSubscription）
//! - GET  /api/subscription/admin/users/:id/subscriptions 查看用户订阅
//! - POST /api/subscription/admin/subscriptions/:id/cancel 取消订阅并回退分组

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::LazyLock;

use super::super::openai::AppState;
use super::common::{
    admin_id_from_session, error_response, record_audit, verify_admin, verify_user,
};

use crate::payment::subscription_order::{period_from_duration, SubscriptionOrder};
use crate::plan::auto_renew::{wallet_charge, OP_PREFIX};
use crate::plan::subscription::{
    calc_next_reset, calc_plan_end, downgrade_user_group, effective_membership,
    PlanAdmissionBlocked, UserSubscription,
};
use crate::plan::Plan;
mod auto_renew;
pub use auto_renew::{handle_auto_renew_get, handle_auto_renew_put, run_wallet_renewals};

// Bounded process-local stripes: a single account cannot race its own
// purchase count and create. Different accounts normally proceed independently.
const PURCHASE_STRIPES: usize = 64;
static PURCHASE_LOCKS: LazyLock<[tokio::sync::Mutex<()>; PURCHASE_STRIPES]> =
    LazyLock::new(|| std::array::from_fn(|_| tokio::sync::Mutex::new(())));

pub(crate) fn purchase_lock(user_id: &str) -> &'static tokio::sync::Mutex<()> {
    let mut hash = DefaultHasher::new();
    user_id.hash(&mut hash);
    &PURCHASE_LOCKS[(hash.finish() % PURCHASE_STRIPES as u64) as usize]
}

/// 余额购买请求
#[derive(Debug, Deserialize)]
pub struct BalancePayRequest {
    pub plan_id: String,
    pub operation_id: String,
}

/// 管理端绑定请求
#[derive(Debug, Deserialize)]
pub struct AdminBindRequest {
    pub operation_id: Option<String>,
    pub user_id: String,
    pub plan_id: String,
}

/// 订阅套餐的对外 JSON 形状（用户侧购买卡片）
fn plan_json(p: &Plan) -> Value {
    let mut value = json!({
        "id": p.id,
        "name": p.name,
        "price": p.price,
        "description": p.description,
        "duration_unit": p.duration_unit,
        "duration_value": p.duration_value,
        "custom_seconds": p.custom_seconds,
        "total_amount": p.total_amount,
        "membership_tier": p.membership_tier,
        "quota_reset_period": p.quota_reset_period,
        "allow_balance_pay": p.allow_balance_pay,
        "allow_wallet_overflow": p.allow_wallet_overflow,
        "upgrade_group": p.upgrade_group,
        "sort_order": p.sort_order,
        "billing_mode": p.billing_mode,
        "block_same_plan_overlap": p.block_same_plan_overlap,
    });
    if let Some(ratio) = crate::plan::usage_pack::plan_ratio(p) {
        value["duration_unit"] = json!("day");
        value["duration_value"] = json!(30);
        value["usage_pack_ratio"] = json!(ratio);
    }
    value
}

/// 订阅实例的对外 JSON 形状（附加套餐快照展示字段）
fn sub_json(s: &UserSubscription, plan: Option<&Plan>) -> Value {
    let mut v = serde_json::to_value(s).unwrap_or(Value::Null);
    if let Some(obj) = v.as_object_mut() {
        if let Some(p) = plan {
            obj.insert("plan_name".into(), json!(p.name));
            obj.insert("plan_price".into(), json!(p.price));
        }
    }
    v
}

/// GET /api/subscription/plans — 上架的订阅套餐（登录用户可见）。
pub async fn handle_subscription_plans(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _user = verify_user(&state, &headers).await?;
    let plans = state.plan_store.list_subscription_enabled();
    let items: Vec<Value> = plans.iter().map(plan_json).collect();
    Ok(Json(json!({ "success": true, "data": items })))
}

/// GET /api/subscription/self — 当前用户全部订阅（含过期/取消）。
pub async fn handle_subscription_self(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;
    let (subs, reserved) = state.subscription_store.list_with_reserved_quota(&user.id);
    let items: Vec<Value> = subs
        .iter()
        .map(|s| {
            let mut item = sub_json(s, state.plan_store.get(&s.plan_id).as_ref());
            if let (Some(object), Some(amount)) = (item.as_object_mut(), reserved.get(&s.id)) {
                object.insert("amount_reserved".into(), json!(amount));
            }
            item
        })
        .collect();
    let membership = effective_membership(&subs, chrono::Utc::now().timestamp());
    Ok(Json(
        json!({ "success": true, "data": items, "membership_tier": membership }),
    ))
}

/// POST /api/subscription/balance/pay — 余额购买订阅。
///
/// 对齐 new-api PurchaseSubscriptionWithBalance：
/// 校验（enabled / allow_balance_pay / max_purchase_per_user）→ 元转配额
/// （price × epay.price 向上取整，AIGX 口径无 QuotaPerUnit）→ 扣余额 →
/// 建订阅快照（到期时间/重置锚点/分组升级）。
pub async fn handle_subscription_balance_pay(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<BalancePayRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;
    if body.operation_id.is_empty()
        || body.operation_id.starts_with(OP_PREFIX)
        || body.operation_id.len() > 128
        || !body
            .operation_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        return Err(error_response("购买操作编号无效", StatusCode::BAD_REQUEST));
    }
    let config = state.config_manager.get().await;
    let _purchase = purchase_lock(&user.id).lock().await;
    let (existing, another_pending) = state
        .user_store
        .balance_purchase(&user.id, &body.operation_id);
    if let Some(existing) = existing {
        if existing.plan.id != body.plan_id {
            return Err(error_response(
                "该操作编号属于另一个套餐",
                StatusCode::CONFLICT,
            ));
        }
        return fulfill_balance_purchase(&state, &body.operation_id, existing).await;
    }
    if another_pending {
        return Err(error_response(
            "还有未完成的订阅购买，请用原操作编号继续",
            StatusCode::CONFLICT,
        ));
    }
    if state
        .redemption_store
        .has_pending_subscription_claim(&user.id)
    {
        return Err(error_response(
            "还有未完成的订阅兑换，请先重试原兑换码",
            StatusCode::CONFLICT,
        ));
    }
    let plan = state
        .plan_store
        .get(&body.plan_id)
        .ok_or_else(|| error_response("套餐不存在", StatusCode::NOT_FOUND))?;
    if !plan.is_subscription() {
        return Err(error_response(
            "该套餐不是订阅套餐",
            StatusCode::BAD_REQUEST,
        ));
    }
    if !plan.enabled {
        return Err(error_response("套餐未上架", StatusCode::BAD_REQUEST));
    }
    if !plan.allow_balance_pay {
        return Err(error_response(
            "该套餐不允许使用余额兑换",
            StatusCode::BAD_REQUEST,
        ));
    }
    if plan.max_purchase_per_user > 0 {
        let count = state.subscription_store.count_by_plan(&user.id, &plan.id);
        if count >= plan.max_purchase_per_user {
            return Err(error_response(
                "已达到该套餐购买上限",
                StatusCode::BAD_REQUEST,
            ));
        }
    }

    let required_quota = wallet_charge(plan.price, config.epay.quota_per_yuan())
        .ok_or_else(|| error_response("套餐金额配置无效", StatusCode::BAD_REQUEST))?;

    let now = chrono::Utc::now().timestamp();
    state
        .subscription_store
        .ensure_new_plan_admissible(&user.id, &plan, now)
        .map_err(|error| {
            let status = match error.downcast_ref::<PlanAdmissionBlocked>() {
                Some(PlanAdmissionBlocked::InUse | PlanAdmissionBlocked::Unsettled) => {
                    StatusCode::BAD_REQUEST
                }
                _ => StatusCode::SERVICE_UNAVAILABLE,
            };
            error_response(&error.to_string(), status)
        })?;
    // 订单类型：该用户此前无该套餐的活跃订阅 → new，否则 renew。
    // （在创建新订阅之前判定，避免把刚建的这条算进去。）
    let had_active_same_plan = state
        .subscription_store
        .find_active(&user.id, now)
        .iter()
        .any(|s| s.plan_id == plan.id);
    let order_type = if had_active_same_plan { "renew" } else { "new" };

    let pending = build_wallet_purchase(plan, &user.id, now, order_type)
        .map_err(|_| error_response("套餐时长配置无效", StatusCode::BAD_REQUEST))?;
    let users = state.user_store.clone();
    let user_id = user.id.clone();
    let operation_id = body.operation_id.clone();
    let committed = tokio::task::spawn_blocking(move || {
        users.begin_durable_balance_purchase(&user_id, &operation_id, required_quota, pending)
    })
    .await;
    match committed {
        Ok(Ok(Some(purchase))) => {
            fulfill_balance_purchase(&state, &body.operation_id, purchase).await
        }
        Ok(Ok(None)) => Err(error_response("余额不足", StatusCode::BAD_REQUEST)),
        _ => Err(balance_purchase_retry()),
    }
}

fn subscription_snapshot(
    plan: &Plan,
    user_id: &str,
    now: i64,
    source: &str,
) -> anyhow::Result<UserSubscription> {
    let end_time = calc_plan_end(now, plan)?;
    let next_reset = calc_next_reset(now, plan, end_time);
    let upgrade_group = plan.upgrade_group.trim().to_string();
    Ok(UserSubscription {
        id: uuid::Uuid::new_v4().to_string(),
        user_id: user_id.to_owned(),
        plan_id: plan.id.clone(),
        amount_total: plan.total_amount,
        membership_tier: plan.membership_tier,
        amount_used: 0,
        start_time: now,
        end_time,
        status: "active".into(),
        source: source.into(),
        last_reset_time: if next_reset > 0 { now } else { 0 },
        next_reset_time: next_reset,
        upgrade_group,
        prev_user_group: String::new(),
        pack_group_revision: None,
        downgrade_group: plan.downgrade_group.trim().to_string(),
        allow_wallet_overflow: plan.allow_wallet_overflow,
        billing_mode: plan.billing_mode.clone(),
        created_at: now,
        updated_at: now,
    })
}

/// A gift never creates a payment or debits the wallet. The subscription ID
/// itself is the receipt. Caller holds the same per-user lock as purchases.
fn grant_locked(
    state: &AppState,
    user_id: &str,
    plan: &Plan,
    id: String,
    source: &str,
) -> anyhow::Result<UserSubscription> {
    let now = chrono::Utc::now().timestamp();
    let user = state
        .user_store
        .get_by_id(user_id)
        .ok_or_else(|| anyhow::anyhow!("user not found"))?;
    let saved = if let Some(saved) = state.subscription_store.get(&id) {
        saved
    } else {
        let mut sub = subscription_snapshot(plan, user_id, now, source)?;
        sub.id = id;
        if sub.usage_pack_tier().is_some() {
            sub.pack_group_revision = Some(user.manual_group_revision());
        } else if !sub.upgrade_group.is_empty() {
            if user.group != sub.upgrade_group {
                sub.prev_user_group = user.group.clone();
            } else if sub.prev_user_group.trim().is_empty() {
                sub.prev_user_group = user
                    .manual_group_baseline()
                    .filter(|baseline| !baseline.is_empty())
                    .unwrap_or(user.group.as_str())
                    .to_owned();
            }
        }
        state.subscription_store.get_or_create_purchase(sub)?
    };
    anyhow::ensure!(
        saved.user_id == user_id && saved.plan_id == plan.id && saved.source == source,
        "grant operation mismatch"
    );
    if saved.usage_pack_tier().is_some() {
        state
            .subscription_store
            .activate_usage_pack_group(&state.user_store, &saved, now)?;
    } else if saved.is_active_at(now)
        && !saved.upgrade_group.is_empty()
        && user.group == saved.prev_user_group
    {
        state.user_store.update(user_id, |u| {
            if u.group == saved.prev_user_group {
                u.group.clone_from(&saved.upgrade_group);
            }
        })?;
    }
    Ok(saved)
}

/// The redemption blocking worker keeps the account lock from claim to posting.
pub(super) fn grant_claimed_voucher(
    state: &AppState,
    user_id: &str,
    plan: &Plan,
    id: &str,
) -> anyhow::Result<()> {
    grant_locked(state, user_id, plan, format!("voucher-{id}"), "redemption")?;
    Ok(())
}

fn build_wallet_purchase(
    plan: Plan,
    user_id: &str,
    now: i64,
    order_type: &str,
) -> anyhow::Result<crate::user::BalancePurchase> {
    let sub = subscription_snapshot(&plan, user_id, now, "balance")?;
    let order_no = crate::user::new_trade_no("SUB", user_id);
    let order = SubscriptionOrder {
        order_no,
        user_id: user_id.to_owned(),
        order_type: order_type.to_string(),
        plan_id: plan.id.clone(),
        plan_name: plan.name.clone(),
        period: if crate::plan::usage_pack::plan_ratio(&plan).is_some() {
            period_from_duration("day", 30)
        } else {
            period_from_duration(&plan.duration_unit, plan.duration_value)
        },
        amount: plan.price,
        status: "paid".into(),
        create_time: now,
        paid_time: Some(now),
    };
    Ok(crate::user::BalancePurchase {
        plan,
        subscription: sub,
        order,
        completed: false,
    })
}

fn balance_purchase_retry() -> (StatusCode, Json<Value>) {
    error_response(
        "暂时无法确认购买状态，请使用原操作编号重试",
        StatusCode::INTERNAL_SERVER_ERROR,
    )
}

async fn fulfill_balance_purchase(
    state: &AppState,
    operation_id: &str,
    purchase: crate::user::BalancePurchase,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let operation_id = operation_id.to_owned();
    let users = state.user_store.clone();
    let orders = state.subscription_order_store.clone();
    let subscriptions = state.subscription_store.clone();
    tokio::task::spawn_blocking(move || {
        if !purchase.completed {
            // Stable IDs make each downstream stage resumable. Never replace an
            // existing entitlement's usage/cancellation state during a replay.
            let order = orders.get_or_create_purchase(purchase.order.clone())?;
            anyhow::ensure!(
                order.user_id == purchase.order.user_id && order.plan_id == purchase.plan.id,
                "purchase order does not match its debit receipt"
            );
            let sub = subscriptions.get_or_create_purchase(purchase.subscription.clone())?;
            anyhow::ensure!(
                sub.user_id == purchase.order.user_id && sub.plan_id == purchase.plan.id,
                "subscription does not match its debit receipt"
            );
            subscriptions.activate_usage_pack_group(
                &users,
                &sub,
                chrono::Utc::now().timestamp(),
            )?;
            users.complete_durable_balance_purchase(&purchase.order.user_id, &operation_id)?;
        }
        Ok::<_, anyhow::Error>(Json(json!({
            "success": true,
            "operation_id": operation_id,
            "data": sub_json(&purchase.subscription, Some(&purchase.plan)),
        })))
    })
    .await
    .map_err(|_| balance_purchase_retry())?
    .map_err(|error| {
        tracing::error!(%error, "Subscription purchase needs recovery");
        balance_purchase_retry()
    })
}

/// POST /api/subscription/admin/bind — 管理员给用户绑定订阅（对齐 AdminBindSubscription）。
pub async fn handle_subscription_admin_bind(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AdminBindRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let plan = state
        .plan_store
        .get(&body.plan_id)
        .ok_or_else(|| error_response("套餐不存在", StatusCode::NOT_FOUND))?;
    if !plan.is_subscription() {
        return Err(error_response(
            "该套餐不是订阅套餐",
            StatusCode::BAD_REQUEST,
        ));
    }
    let user = state
        .user_store
        .get_by_id(&body.user_id)
        .ok_or_else(|| error_response("用户不存在", StatusCode::NOT_FOUND))?;

    let _purchase = purchase_lock(&user.id).lock().await;
    let pending = || {
        state.user_store.has_pending_balance_purchase(&user.id)
            || state
                .redemption_store
                .has_pending_subscription_claim(&user.id)
    };
    if let Some(operation) = body.operation_id {
        let uuid = uuid::Uuid::parse_str(&operation)
            .map_err(|_| error_response("Invalid operation ID", StatusCode::BAD_REQUEST))?;
        let id = format!("gift-{uuid}");
        let replayed = state.subscription_store.get(&id).is_some();
        if !replayed && pending() {
            return Err(subscription_grant_pending());
        }
        if !replayed {
            check_new_admin_grant(&state, &user.id, &plan, chrono::Utc::now().timestamp())?;
        }
        let sub = grant_locked(&state, &user.id, &plan, id, "admin")
            .map_err(|_| error_response("Subscription grant unavailable", StatusCode::CONFLICT))?;
        if !replayed {
            let admin = admin_id_from_session(&state, &headers).await;
            record_audit(
                &state,
                &admin,
                "subscription.bind",
                &format!("usersub:{}", sub.id),
                None,
                Some(json!({ "user_id": user.id, "plan_id": plan.id })),
            );
        }
        return Ok(Json(
            json!({ "success": true, "data": sub_json(&sub, Some(&plan)), "replayed": replayed }),
        ));
    }
    if pending() {
        return Err(subscription_grant_pending());
    }
    let now = chrono::Utc::now().timestamp();
    check_new_admin_grant(&state, &user.id, &plan, now)?;
    let mut sub = subscription_snapshot(&plan, &user.id, now, "admin")
        .map_err(|e| error_response(&format!("套餐时长配置无效: {e}"), StatusCode::BAD_REQUEST))?;

    let result = if sub.usage_pack_tier().is_some() {
        grant_locked(&state, &user.id, &plan, sub.id, "admin")
    } else {
        if !sub.upgrade_group.is_empty() && user.group != sub.upgrade_group {
            sub.prev_user_group = user.group.clone();
            state
                .user_store
                .update(&user.id, |u| u.group.clone_from(&sub.upgrade_group))
                .map_err(|e| {
                    error_response(
                        &format!("分组升级失败: {e}"),
                        StatusCode::INTERNAL_SERVER_ERROR,
                    )
                })?;
        } else if !sub.upgrade_group.is_empty() && sub.prev_user_group.trim().is_empty() {
            sub.prev_user_group = user
                .manual_group_baseline()
                .filter(|baseline| !baseline.is_empty())
                .unwrap_or(user.group.as_str())
                .to_owned();
        }
        state.subscription_store.create(sub)
    };

    match result {
        Ok(created) => {
            let admin_id = admin_id_from_session(&state, &headers).await;
            record_audit(
                &state,
                &admin_id,
                "subscription.bind",
                &format!("usersub:{}", created.id),
                None,
                Some(json!({ "user_id": user.id, "plan_id": plan.id })),
            );
            Ok(Json(json!({
                "success": true,
                "data": sub_json(&created, Some(&plan)),
            })))
        }
        Err(e) => Err(error_response(
            &format!("订阅绑定失败: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
    }
}

fn subscription_grant_pending() -> (StatusCode, Json<Value>) {
    error_response(
        "该账号有未完成的订阅操作，请先恢复原操作",
        StatusCode::CONFLICT,
    )
}

fn check_new_admin_grant(
    state: &AppState,
    user_id: &str,
    plan: &Plan,
    now: i64,
) -> Result<(), (StatusCode, Json<Value>)> {
    state
        .subscription_store
        .ensure_new_plan_admissible(user_id, plan, now)
        .map_err(|error| error_response(&error.to_string(), StatusCode::CONFLICT))
}

/// GET /api/subscription/admin/users/:id/subscriptions — 查看指定用户的订阅。
pub async fn handle_subscription_admin_list(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(user_id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    if state.user_store.get_by_id(&user_id).is_none() {
        return Err(error_response("用户不存在", StatusCode::NOT_FOUND));
    }
    let subs = state.subscription_store.list_by_user(&user_id);
    let items: Vec<Value> = subs
        .iter()
        .map(|s| sub_json(s, state.plan_store.get(&s.plan_id).as_ref()))
        .collect();
    Ok(Json(json!({ "success": true, "data": items })))
}

/// POST /api/subscription/admin/subscriptions/:id/cancel — 取消订阅
/// 并立即回退分组（对齐 AdminInvalidateUserSubscription）。
pub async fn handle_subscription_admin_cancel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let sub = state
        .subscription_store
        .get(&id)
        .ok_or_else(|| error_response("订阅不存在", StatusCode::NOT_FOUND))?;

    let _purchase = purchase_lock(&sub.user_id).lock().await;
    let now = chrono::Utc::now().timestamp();
    let cancelled = state.subscription_store.cancel(&id, now).map_err(|e| {
        error_response(&format!("取消失败: {e}"), StatusCode::INTERNAL_SERVER_ERROR)
    })?;
    // 分组回退（best-effort，失败不阻断取消结果）
    if let Err(e) = downgrade_user_group(
        &state.user_store,
        &state.subscription_store,
        &cancelled,
        now,
    ) {
        tracing::error!("subscription cancel group downgrade failed for {id}: {e}");
    }

    let admin_id = admin_id_from_session(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        "subscription.cancel",
        &format!("usersub:{id}"),
        Some(json!({ "status": sub.status, "end_time": sub.end_time })),
        Some(json!({ "status": "cancelled", "end_time": now })),
    );
    Ok(Json(json!({
        "success": true,
        "data": sub_json(&cancelled, state.plan_store.get(&cancelled.plan_id).as_ref()),
    })))
}

#[cfg(test)]
mod purchase_tests {
    use super::{build_wallet_purchase, plan_json, purchase_lock, subscription_snapshot};
    use crate::plan::subscription::calc_plan_end;
    use crate::plan::Plan;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn usage_pack_snapshots_are_independent_thirty_day_terms_and_count_card_is_unchanged() {
        let plan = |id: &str, unit: &str, value: i64, mode: &str| -> Plan {
            serde_json::from_value(serde_json::json!({
                "id": id, "name": id, "price": 1.0, "plan_type": "subscription",
                "duration_unit": unit, "duration_value": value, "total_amount": 1000,
                "quota_reset_period": "never", "billing_mode": mode, "created_at": 0
            }))
            .unwrap()
        };
        // 2024-01-15 UTC: a calendar month is 31 days, not a forced 30.
        let now = 1_705_276_800_i64;
        for (id, ratio) in [("test-plus-usage", 0.85), ("test-pro-usage", 0.7225)] {
            let pack = plan(id, "month", 1, "token");
            let shown = plan_json(&pack);
            assert_eq!(shown["duration_unit"], "day");
            assert_eq!(shown["duration_value"], 30);
            assert_eq!(shown["usage_pack_ratio"], serde_json::json!(ratio));
            let first = subscription_snapshot(&pack, "u1", now, "balance").unwrap();
            let later = subscription_snapshot(&pack, "u1", now + 3_600, "balance").unwrap();
            assert!(first.usage_pack_tier().is_some());
            assert_eq!(first.end_time - first.start_time, 30 * 86_400);
            assert_eq!(later.start_time - first.start_time, 3_600);
            assert_eq!(later.end_time - later.start_time, 30 * 86_400);
            assert_ne!(first.id, later.id, "tier switches never merge pack rows");
            let purchase = build_wallet_purchase(pack, "u1", now, "new").unwrap();
            assert_eq!(purchase.order.period, "30天");
            assert_eq!(purchase.subscription.end_time - now, 30 * 86_400);
        }
        let count = plan("test-plus-usage", "month", 1, "count");
        let shown = plan_json(&count);
        assert_eq!(shown["duration_unit"], "month");
        assert_eq!(shown["duration_value"], 1);
        assert!(shown.get("usage_pack_ratio").is_none());
        let sub = subscription_snapshot(&count, "u1", now, "balance").unwrap();
        assert!(sub.usage_pack_tier().is_none());
        assert_eq!(sub.end_time, calc_plan_end(now, &count).unwrap());
        assert_ne!(
            sub.end_time - sub.start_time,
            30 * 86_400,
            "old monthly count card keeps its existing calendar duration"
        );
        let purchase = build_wallet_purchase(count, "u1", now, "new").unwrap();
        assert_eq!(purchase.order.period, "月");
    }

    #[tokio::test]
    async fn one_account_cannot_use_the_last_purchase_slot_twice() {
        let purchases = AtomicUsize::new(0);
        let attempt = || async {
            let _guard = purchase_lock("last-slot-test-account").lock().await;
            let count = purchases.load(Ordering::Relaxed);
            // Simulate work between deciding the count and recording a purchase.
            tokio::task::yield_now().await;
            if count == 0 {
                purchases.fetch_add(1, Ordering::Relaxed);
                true
            } else {
                false
            }
        };
        let (first, second) = tokio::join!(attempt(), attempt());
        assert_ne!(first, second);
        assert_eq!(purchases.load(Ordering::Relaxed), 1);
    }
}
