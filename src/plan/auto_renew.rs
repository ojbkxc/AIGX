//! Wallet-only renewal consent is embedded in the protected `user:` record.
//! The same atomic wallet transaction checks consent and records the debit.
use super::{subscription::calc_plan_end, Plan};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub(crate) const OP_PREFIX: &str = "autor-";

pub(crate) fn operation_id(subscription_id: &str) -> String {
    format!(
        "{OP_PREFIX}{}",
        hex::encode(Sha256::digest(subscription_id))
    )
}

#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RenewalStatus {
    Enabled,
    Disabled,
    InsufficientBalance,
    PlanChanged,
    SubscriptionChanged,
    PurchaseLimit,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct RenewalConsent {
    pub plan_id: String,
    pub plan_name: String,
    pub subscription_id: String,
    pub status: RenewalStatus,
    pub next_due_at: i64,
    pub amount_quota: i64,
    pub amount_cny: f64,
    pub terms_revision: String,
    /// Internal monotonic consent edit counter, including repeated opt-ins.
    pub revision: u64,
}

/// Reuse the manual wallet debit conversion. Renewal rejects free/invalid
/// plans and amounts that cannot be represented precisely by the web client.
pub(crate) fn wallet_charge(price: f64, rate: f64) -> Option<i64> {
    let price = price * rate;
    if !price.is_finite() || !(0.0..i64::MAX as f64).contains(&price) {
        return None;
    }
    Some(if price > 0.0 {
        (price + 0.999999) as i64
    } else {
        0
    })
}

pub(crate) fn terms(plan: &Plan, rate: f64, now: i64) -> Option<(i64, String)> {
    let pack = super::usage_pack::plan_ratio(plan);
    if !plan.is_subscription()
        || !plan.enabled
        || !plan.allow_balance_pay
        || (pack.is_none() && !plan.upgrade_group.trim().is_empty())
        || !plan.downgrade_group.trim().is_empty()
        || calc_plan_end(now, plan).ok()?.checked_sub(now)? < 3600
    {
        return None;
    }
    let amount = wallet_charge(plan.price, rate)?;
    if !(1..=9_007_199_254_740_991).contains(&amount) {
        return None;
    }
    let mut terms = serde_json::to_value(plan).ok()?;
    let terms = terms.as_object_mut()?;
    // Membership is a presentation-only label. Renewals preserve the purchased
    // label snapshot, so a catalog relabel does not rewrite financial consent.
    for key in [
        "issued_count",
        "created_at",
        "updated_at",
        "sort_order",
        "membership_tier",
    ] {
        terms.remove(key);
    }
    if let Some(ratio) = pack {
        terms.insert("usage_pack_ratio".into(), serde_json::json!(ratio));
        terms.insert("usage_pack_days".into(), serde_json::json!(30));
    }
    terms.insert("wallet_rate".into(), serde_json::json!(rate));
    let revision = hex::encode(Sha256::digest(serde_json::to_vec(terms).ok()?));
    Some((amount, revision))
}
