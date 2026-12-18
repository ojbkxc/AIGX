//! Exact deployment-specific billing identities. Names, memberships and user
//! groups are not billing identifiers. Never infer a tariff from those fields.
use super::{subscription::UserSubscription, MembershipTier};
use anyhow::{ensure, Result};
use std::sync::OnceLock;

struct Bindings {
    plus: String,
    pro: String,
}

static IDS: OnceLock<Bindings> = OnceLock::new();

fn bindings(plus: Option<String>, pro: Option<String>) -> Result<Bindings> {
    match (plus, pro) {
        // Exact catalog identifiers for the two fixed 30-day products.
        // Other installations can bind their own pair explicitly.
        (None, None) => Ok(Bindings {
            plus: "dfc49572-2e3b-4d9f-a675-f26d7737739b".into(),
            pro: "fc31c292-c7bc-4190-bad6-7cd8aaf17a9d".into(),
        }),
        (Some(plus), Some(pro)) => {
            ensure!(
                plus != pro
                    && [&plus, &pro].iter().all(|id| !id.is_empty()
                        && id.trim() == id.as_str()
                        && !id.contains(char::is_control)),
                "usage pack IDs must be distinct, nonempty, exact plan IDs"
            );
            Ok(Bindings { plus, pro })
        }
        _ => anyhow::bail!("configure both usage pack IDs or neither"),
    }
}

pub(crate) fn initialize() -> Result<()> {
    let read = |key| {
        std::env::var_os(key)
            .map(|value| {
                value
                    .into_string()
                    .map_err(|_| anyhow::anyhow!("invalid usage plan ID"))
            })
            .transpose()
    };
    let ids = bindings(
        read("AIGX_PLUS_USAGE_PLAN_ID")?,
        read("AIGX_PRO_USAGE_PLAN_ID")?,
    )?;
    IDS.set(ids)
        .map_err(|_| anyhow::anyhow!("billing identities already initialized"))
}

pub(crate) fn tier(plan_id: &str) -> Option<MembershipTier> {
    #[cfg(test)]
    let ids = IDS.get_or_init(|| Bindings {
        plus: "test-plus-usage".into(),
        pro: "test-pro-usage".into(),
    });
    #[cfg(not(test))]
    let ids = IDS.get()?;
    if plan_id.is_empty() {
        None
    } else if plan_id == ids.plus {
        Some(MembershipTier::Plus)
    } else if plan_id == ids.pro {
        Some(MembershipTier::Pro)
    } else {
        None
    }
}

pub(crate) fn ratio(sub: &UserSubscription) -> Option<f64> {
    if sub.amount_total <= 0
        || !matches!(sub.billing_mode.as_str(), "" | "token")
        || sub.next_reset_time != 0
    {
        return None;
    }
    rate(&sub.plan_id)
}

pub(crate) fn plan_ratio(plan: &super::Plan) -> Option<f64> {
    if !plan.is_subscription()
        || plan.total_amount <= 0
        || plan.quota_reset_period != "never"
        || !matches!(plan.billing_mode.as_str(), "" | "token")
    {
        return None;
    }
    rate(&plan.id)
}

fn rate(id: &str) -> Option<f64> {
    match tier(id)? {
        MembershipTier::Plus => Some(0.85),
        MembershipTier::Pro => Some(0.7225),
        MembershipTier::Default => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn incomplete_or_ambiguous_bindings_are_refused() {
        let defaults = bindings(None, None).unwrap();
        assert_eq!(defaults.plus, "dfc49572-2e3b-4d9f-a675-f26d7737739b");
        assert_eq!(defaults.pro, "fc31c292-c7bc-4190-bad6-7cd8aaf17a9d");
        assert_ne!(defaults.plus, defaults.pro);
        for id in [defaults.plus, defaults.pro] {
            assert_ne!(id, "0be4b15d-7729-451f-ad5d-706a5dfa4ff8");
        }
        assert!(bindings(Some("x".into()), None).is_err());
        assert!(bindings(Some("x".into()), Some("x".into())).is_err());
        assert!(bindings(Some(" x".into()), Some("y".into())).is_err());
        assert_eq!(tier("test-plus-usage"), Some(MembershipTier::Plus));
        assert_eq!(tier("test-pro-usage"), Some(MembershipTier::Pro));
        assert_eq!(tier("plus"), None);
        assert_eq!(tier(""), None);
    }

    #[test]
    fn only_token_usage_packs_match_exact_ids_and_modes() {
        let sub = |plan_id: &str, billing_mode: &str, reset: i64, total: i64| {
            serde_json::from_value::<UserSubscription>(serde_json::json!({
                "id": format!("{plan_id}-{billing_mode}-{reset}-{total}"),
                "user_id": "buyer",
                "plan_id": plan_id,
                "amount_total": total,
                "start_time": 1,
                "end_time": 100,
                "created_at": 1,
                "billing_mode": billing_mode,
                "next_reset_time": reset
            }))
            .unwrap()
        };
        assert_eq!(ratio(&sub("test-plus-usage", "", 0, 100)), Some(0.85));
        assert_eq!(ratio(&sub("test-pro-usage", "token", 0, 100)), Some(0.7225));
        assert_eq!(ratio(&sub("test-plus-usage", "count", 0, 100)), None);
        assert_eq!(ratio(&sub("test-pro-usage", "", 10, 100)), None);
        assert_eq!(ratio(&sub("test-plus-usage", "", 0, 0)), None);
        assert_eq!(ratio(&sub("other-plan", "", 0, 100)), None);

        let plan = |id: &str, billing_mode: &str, reset: &str, total: i64, kind: &str| {
            serde_json::from_value::<super::super::Plan>(serde_json::json!({
                "id": id,
                "name": id,
                "plan_type": kind,
                "total_amount": total,
                "quota_reset_period": reset,
                "billing_mode": billing_mode,
                "created_at": 0
            }))
            .unwrap()
        };
        assert_eq!(
            plan_ratio(&plan("test-plus-usage", "", "never", 100, "subscription")),
            Some(0.85)
        );
        assert_eq!(
            plan_ratio(&plan(
                "test-pro-usage",
                "token",
                "never",
                100,
                "subscription"
            )),
            Some(0.7225)
        );
        assert_eq!(
            plan_ratio(&plan(
                "test-plus-usage",
                "count",
                "never",
                100,
                "subscription"
            )),
            None
        );
        assert_eq!(
            plan_ratio(&plan("test-plus-usage", "", "daily", 100, "subscription")),
            None
        );
        assert_eq!(
            plan_ratio(&plan("test-plus-usage", "", "never", 0, "subscription")),
            None
        );
        assert_eq!(
            plan_ratio(&plan("test-plus-usage", "", "never", 100, "once")),
            None
        );
    }
}
