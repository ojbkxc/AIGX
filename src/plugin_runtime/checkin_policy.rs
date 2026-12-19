//! Upstream provider check-in policy separation:
//! - Keeps upstream provider check-ins strictly separate from AIGX customer quota check-ins.
//! - Distinguishes daily check-in, macro schedule, standalone activity, and rewards.
//! - Blocks WorkBuddy International host activities from using the generic check-in endpoint.
//! - Auto check-in is admin-visible, disabled by default, and distinguishes local midnight
//!   vs rolling reset windows with explicit exclusions.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CheckinKind {
    Daily,
    MacroSchedule,
    StandaloneActivity,
    RewardClaim,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ResetWindow {
    LocalMidnight,
    RollingHours(u32),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct AutoCheckinPolicy {
    pub(crate) admin_visible: bool,
    pub(crate) enabled_by_default: bool,
    pub(crate) reset_window: ResetWindow,
    pub(crate) excluded_providers: Vec<String>,
}

impl Default for AutoCheckinPolicy {
    fn default() -> Self {
        Self {
            admin_visible: true,
            enabled_by_default: false,
            reset_window: ResetWindow::LocalMidnight,
            excluded_providers: vec!["workbuddy-intl-host-activity".to_string()],
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum CheckinRouteRefusal {
    WorkBuddyIntlHostActivityForbiddenOnGeneric,
    ProviderExcluded,
}

pub(crate) fn validate_generic_upstream_checkin(
    provider_id: &str,
    kind: CheckinKind,
    policy: &AutoCheckinPolicy,
) -> Result<(), CheckinRouteRefusal> {
    if provider_id == "workbuddy-intl" && kind == CheckinKind::StandaloneActivity {
        return Err(CheckinRouteRefusal::WorkBuddyIntlHostActivityForbiddenOnGeneric);
    }
    if policy.excluded_providers.iter().any(|p| p == provider_id) {
        return Err(CheckinRouteRefusal::ProviderExcluded);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_auto_checkin_is_admin_visible_and_disabled() {
        let policy = AutoCheckinPolicy::default();
        assert!(policy.admin_visible);
        assert!(!policy.enabled_by_default);
        assert_eq!(policy.reset_window, ResetWindow::LocalMidnight);
    }

    #[test]
    fn blocks_workbuddy_intl_host_activity_on_generic_endpoint() {
        let policy = AutoCheckinPolicy::default();
        assert_eq!(
            validate_generic_upstream_checkin(
                "workbuddy-intl",
                CheckinKind::StandaloneActivity,
                &policy
            ),
            Err(CheckinRouteRefusal::WorkBuddyIntlHostActivityForbiddenOnGeneric)
        );
        assert!(validate_generic_upstream_checkin(
            "workbuddy-cn",
            CheckinKind::Daily,
            &policy
        )
        .is_ok());
    }
}
