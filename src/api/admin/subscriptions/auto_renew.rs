//! Explicit owner-only opt-in and wallet-only scheduler. An already committed
//! debit is always provisioned; disabling only stops future debits.
use super::{build_wallet_purchase, fulfill_balance_purchase, purchase_lock};
use crate::api::admin::common::{error_response, verify_user};
use crate::api::openai::AppState;
use crate::plan::auto_renew::{operation_id, terms, RenewalConsent, RenewalStatus};
use crate::plan::subscription::UserSubscription;
use axum::{
    extract::State,
    http::{header, HeaderMap, StatusCode},
    response::Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

type Response = Result<(HeaderMap, Json<Value>), (StatusCode, Json<Value>)>;

fn respond(value: Value) -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    Ok((headers, Json(value)))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AutoRenewRequest {
    enabled: bool,
    subscription_id: Option<String>,
    amount_quota: Option<i64>,
    amount_cny: Option<f64>,
    terms_revision: Option<String>,
    replaces: Option<Replacement>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Replacement {
    subscription_id: String,
    consent_revision: String,
}

fn replacement_matches(
    old: Option<&RenewalConsent>,
    new_id: &str,
    expected: Option<&Replacement>,
) -> bool {
    let replaced = old.filter(|consent| {
        consent.status == RenewalStatus::Enabled && consent.subscription_id != new_id
    });
    match (replaced, expected) {
        (None, None) => true,
        (Some(old), Some(expected)) => {
            old.subscription_id == expected.subscription_id
                && old.revision.to_string() == expected.consent_revision
        }
        _ => false,
    }
}

fn latest_same_plan(state: &AppState, sub: &UserSubscription) -> bool {
    // If multiple same-plan cycles overlap or were created in the same
    // second, selection is ambiguous. Do not charge in that situation.
    !state
        .subscription_store
        .list_by_user(&sub.user_id)
        .iter()
        .any(|other| {
            other.id != sub.id
                && other.plan_id == sub.plan_id
                && (other.created_at >= sub.created_at
                    || other.end_time > sub.start_time && other.end_time > sub.end_time)
        })
}

fn paid_cycle(state: &AppState, sub: &UserSubscription) -> bool {
    sub.source == "balance"
        && (sub.upgrade_group.is_empty()
            || (sub.usage_pack_tier().is_some() && sub.pack_group_revision.is_some()))
        && sub.downgrade_group.is_empty()
        && sub.prev_user_group.is_empty()
        && latest_same_plan(state, sub)
        && state
            .user_store
            .has_paid_subscription(&sub.user_id, &sub.id)
}

fn quote(state: &AppState, sub: &UserSubscription, now: i64, rate: f64) -> Option<RenewalConsent> {
    if !sub.is_active_at(now) || !paid_cycle(state, sub) {
        return None;
    }
    let plan = state.plan_store.get(&sub.plan_id)?;
    if plan.max_purchase_per_user > 0
        && state
            .subscription_store
            .count_by_plan(&sub.user_id, &plan.id)
            >= plan.max_purchase_per_user
    {
        return None;
    }
    let (amount_quota, terms_revision) = terms(&plan, rate, now)?;
    Some(RenewalConsent {
        plan_id: plan.id,
        plan_name: plan.name,
        subscription_id: sub.id.clone(),
        status: RenewalStatus::Enabled,
        next_due_at: sub.end_time,
        amount_quota,
        amount_cny: plan.price,
        terms_revision,
        revision: 0,
    })
}

fn view(consent: RenewalConsent) -> Value {
    json!({
        "plan_id": consent.plan_id, "plan_name": consent.plan_name,
        "subscription_id": consent.subscription_id, "next_due_at": consent.next_due_at,
        "amount_quota": consent.amount_quota, "amount_cny": consent.amount_cny,
        "consent_revision": consent.revision.to_string(),
        "status": consent.status, "enabled": consent.status == RenewalStatus::Enabled,
    })
}

pub async fn handle_auto_renew_get(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let user = verify_user(&state, &headers).await?;
    let _guard = purchase_lock(&user.id).lock().await;
    let rate = state.config_manager.get().await.epay.quota_per_yuan();
    let now = chrono::Utc::now().timestamp();
    let quotes: Vec<_> = state.subscription_store.find_active(&user.id, now).iter()
        .filter_map(|sub| quote(&state, sub, now, rate))
        .map(|q| json!({
            "plan_id": q.plan_id, "plan_name": q.plan_name, "subscription_id": q.subscription_id,
            "next_due_at": q.next_due_at, "amount_quota": q.amount_quota, "amount_cny": q.amount_cny,
            "terms_revision": q.terms_revision,
        })).collect();
    respond(json!({
        "success": true, "data": state.user_store.renewal_consent(&user.id).map(view), "quotes": quotes,
    }))
}

pub async fn handle_auto_renew_put(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AutoRenewRequest>,
) -> Response {
    let user = verify_user(&state, &headers).await?;
    let _guard = purchase_lock(&user.id).lock().await;
    let old = state.user_store.renewal_consent(&user.id);
    let config = state.config_manager.renewal_read().await;
    let next = if body.enabled {
        let id = body
            .subscription_id
            .as_deref()
            .ok_or_else(|| error_response("请选择订阅", StatusCode::BAD_REQUEST))?;
        let sub = state
            .subscription_store
            .get(id)
            .filter(|sub| sub.user_id == user.id)
            .ok_or_else(|| error_response("订阅不存在", StatusCode::NOT_FOUND))?;
        let preview = quote(
            &state,
            &sub,
            chrono::Utc::now().timestamp(),
            config.epay.quota_per_yuan(),
        )
        .ok_or_else(|| error_response("该订阅不支持余额自动续费", StatusCode::CONFLICT))?;
        if body.amount_quota != Some(preview.amount_quota)
            || body.amount_cny != Some(preview.amount_cny)
            || body.terms_revision.as_deref() != Some(preview.terms_revision.as_str())
        {
            return Err(error_response(
                "续费报价已变化，请重新确认",
                StatusCode::CONFLICT,
            ));
        }
        if !replacement_matches(old.as_ref(), id, body.replaces.as_ref()) {
            return Err(error_response(
                "当前自动续费设置已变化，请刷新后重新确认",
                StatusCode::CONFLICT,
            ));
        }
        preview
    } else if let Some(mut consent) = old.clone() {
        if consent.status == RenewalStatus::Disabled {
            return respond(json!({"success": true, "data": view(consent)}));
        }
        consent.status = RenewalStatus::Disabled;
        consent
    } else {
        return respond(json!({"success": true, "data": null}));
    };
    let committed = state
        .user_store
        .edit_renewal(&user.id, old.as_ref(), next)
        .map_err(|_| error_response("暂时无法保存续费设置", StatusCode::CONFLICT))?;
    respond(json!({"success": true, "data": view(committed)}))
}

fn suspend(
    state: &AppState,
    id: &str,
    consent: &RenewalConsent,
    status: RenewalStatus,
) -> anyhow::Result<bool> {
    let mut next = consent.clone();
    next.status = status;
    state.user_store.edit_renewal(id, Some(consent), next)?;
    Ok(true)
}

enum Decision {
    Suspend(RenewalStatus),
    Purchase(Box<crate::user::BalancePurchase>),
    Defer,
}

async fn renew_one(state: &AppState, id: &str, now: i64) -> anyhow::Result<bool> {
    let _guard = purchase_lock(id).lock().await;
    let Some(consent) = state.user_store.renewal_consent(id) else {
        return Ok(false);
    };
    let op = operation_id(&consent.subscription_id);
    let (receipt, another_pending) = state.user_store.balance_purchase(id, &op);
    if let Some(receipt) = receipt {
        if !receipt.completed {
            let _ = fulfill_balance_purchase(state, &op, receipt)
                .await
                .map_err(|_| anyhow::anyhow!("renewal receipt needs provisioning"))?;
            return Ok(true);
        }
        // A completed matching receipt must already have advanced this cursor.
        return Ok(false);
    }
    if consent.status != RenewalStatus::Enabled
        || consent.next_due_at > now
        || another_pending
        || state.redemption_store.has_pending_subscription_claim(id)
    {
        return Ok(false);
    }
    let Some(sub) = state.subscription_store.get(&consent.subscription_id) else {
        return suspend(state, id, &consent, RenewalStatus::SubscriptionChanged);
    };
    if sub.user_id != id
        || sub.plan_id != consent.plan_id
        || sub.end_time != consent.next_due_at
        || !matches!(sub.status.as_str(), "active" | "expired")
        || !paid_cycle(state, &sub)
    {
        return suspend(state, id, &consent, RenewalStatus::SubscriptionChanged);
    }
    let config = state.config_manager.renewal_read().await;
    let rate = config.epay.quota_per_yuan();
    let owned_state = state.clone();
    let owned_id = id.to_owned();
    let owned_consent = consent.clone();
    let decision = tokio::task::spawn_blocking(move || -> anyhow::Result<Decision> {
        owned_state
            .plan_store
            .with_current(&owned_consent.plan_id, |plan| {
                let Some(plan) = plan else {
                    return Ok(Decision::Suspend(RenewalStatus::PlanChanged));
                };
                if terms(plan, rate, now)
                    != Some((
                        owned_consent.amount_quota,
                        owned_consent.terms_revision.clone(),
                    ))
                    || plan.price != owned_consent.amount_cny
                {
                    return Ok(Decision::Suspend(RenewalStatus::PlanChanged));
                }
                if plan.max_purchase_per_user > 0
                    && owned_state
                        .subscription_store
                        .count_by_plan(&owned_id, &plan.id)
                        >= plan.max_purchase_per_user
                {
                    return Ok(Decision::Suspend(RenewalStatus::PurchaseLimit));
                }
                if !owned_state.user_store.is_active_user(&owned_id) {
                    return Ok(Decision::Suspend(RenewalStatus::SubscriptionChanged));
                }
                if owned_state
                    .subscription_store
                    .ensure_new_plan_admissible(&owned_id, plan, now)
                    .is_err()
                {
                    return Ok(Decision::Defer);
                }
                // Start at the current time, never at the missed period's expiry.
                // New manual purchases use today's label; this agreement keeps
                // the immutable label on the purchased subscription cycle.
                let mut purchase_plan = plan.clone();
                purchase_plan.membership_tier = sub.membership_tier;
                let mut pending = build_wallet_purchase(purchase_plan, &owned_id, now, "renew")?;
                // A renewal must not take back a group manually changed after purchase.
                pending.subscription.pack_group_revision = sub.pack_group_revision;
                match owned_state.user_store.begin_durable_renewal(
                    &owned_id,
                    &owned_consent,
                    pending,
                )? {
                    Some(receipt) => Ok(Decision::Purchase(Box::new(receipt))),
                    None => Ok(Decision::Suspend(RenewalStatus::InsufficientBalance)),
                }
            })
    })
    .await??;
    drop(config);
    match decision {
        Decision::Defer => Ok(false),
        Decision::Suspend(status) => suspend(state, id, &consent, status),
        Decision::Purchase(receipt) => {
            let _ = fulfill_balance_purchase(state, &op, *receipt)
                .await
                .map_err(|_| anyhow::anyhow!("renewal receipt needs provisioning"))?;
            Ok(true)
        }
    }
}

pub async fn run_wallet_renewals(state: &AppState) -> u64 {
    let now = chrono::Utc::now().timestamp();
    let mut actions = 0;
    for id in state.user_store.due_renewal_users(now) {
        match renew_one(state, &id, now).await {
            Ok(changed) => actions += u64::from(changed),
            Err(error) => tracing::warn!(%error, "wallet renewal deferred"),
        }
    }
    actions
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plan::auto_renew::RenewalStatus;

    fn consent(status: RenewalStatus, subscription_id: &str, revision: u64) -> RenewalConsent {
        RenewalConsent {
            plan_id: "plan".into(),
            plan_name: "Plan".into(),
            subscription_id: subscription_id.into(),
            status,
            next_due_at: 100,
            amount_quota: 10,
            amount_cny: 1.0,
            terms_revision: "v1".into(),
            revision,
        }
    }

    fn replacement(subscription_id: &str, consent_revision: &str) -> Replacement {
        Replacement {
            subscription_id: subscription_id.into(),
            consent_revision: consent_revision.into(),
        }
    }

    #[test]
    fn replacement_confirmation_required_only_when_changing_enabled_target() {
        let enabled = consent(RenewalStatus::Enabled, "sub-a", 2);
        let disabled = consent(RenewalStatus::Disabled, "sub-a", 2);
        let matching = replacement("sub-a", "2");

        assert!(replacement_matches(None, "sub-a", None));
        assert!(!replacement_matches(None, "sub-a", Some(&matching)));
        assert!(replacement_matches(Some(&disabled), "sub-a", None));
        assert!(!replacement_matches(
            Some(&disabled),
            "sub-a",
            Some(&matching)
        ));

        // Same enabled target does not need replacement confirmation.
        assert!(replacement_matches(Some(&enabled), "sub-a", None));
        assert!(!replacement_matches(
            Some(&enabled),
            "sub-a",
            Some(&matching)
        ));

        // Switching the enabled target needs the old subscription and its
        // current consent revision.
        assert!(!replacement_matches(Some(&enabled), "sub-b", None));
        assert!(replacement_matches(
            Some(&enabled),
            "sub-b",
            Some(&matching)
        ));
        assert!(!replacement_matches(
            Some(&enabled),
            "sub-b",
            Some(&replacement("sub-a", "1"))
        ));
        assert!(!replacement_matches(
            Some(&enabled),
            "sub-b",
            Some(&replacement("sub-x", "2"))
        ));

        // Suspended consents are not active authorizations to replace.
        let suspended = consent(RenewalStatus::InsufficientBalance, "sub-a", 2);
        assert!(replacement_matches(Some(&suspended), "sub-b", None));
        assert!(!replacement_matches(
            Some(&suspended),
            "sub-b",
            Some(&matching)
        ));
    }
}
