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
}
