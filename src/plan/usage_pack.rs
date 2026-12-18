//! Exact deployment-specific billing identities. Names, memberships and user
//! groups are not billing identifiers. Never infer a tariff from those fields.
use super::{subscription::UserSubscription, MembershipTier};
use anyhow::{ensure, Result};
use std::sync::OnceLock;

#[derive(Default)]
struct Bindings {
    plus: String,
    pro: String,
}

static IDS: OnceLock<Bindings> = OnceLock::new();

fn bindings(plus: Option<String>, pro: Option<String>) -> Result<Bindings> {
    match (plus, pro) {
        (None, None) => Ok(Bindings::default()),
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
    match tier(&sub.plan_id)? {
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
        assert!(bindings(None, None).is_ok());
        assert!(bindings(Some("x".into()), None).is_err());
        assert!(bindings(Some("x".into()), Some("x".into())).is_err());
        assert!(bindings(Some(" x".into()), Some("y".into())).is_err());
        assert_eq!(tier("test-plus-usage"), Some(MembershipTier::Plus));
        assert_eq!(tier("test-pro-usage"), Some(MembershipTier::Pro));
        assert_eq!(tier("plus"), None);
        assert_eq!(tier(""), None);
    }
}
