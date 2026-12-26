//! Read-only groups of actual, independently configurable account plans.
//! Platform intent and account settings are separate; matching settings do
//! not establish ownership. Nothing in this projection applies or runs plans.
use super::{directory, enabled, AppState};
use crate::plugin_package::{
    account_registry::Registry,
    checkin::{self, calendar_window::Calendar, PlanView},
    checkin_platform::{self, PlatformSchedule},
    checkin_settings,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
struct Window {
    start_minute: u16,
    end_minute: u16,
}

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
struct GroupKey {
    kind: &'static str,
    cron: Option<String>,
    timezone: Option<String>,
    auto_enabled: Option<bool>,
    window: Option<Window>,
}

impl GroupKey {
    fn unavailable(kind: &'static str) -> Self {
        Self {
            kind,
            cron: None,
            timezone: None,
            auto_enabled: None,
            window: None,
        }
    }

    fn observed(plan: Option<&PlanView>, window: Option<&Calendar>) -> Self {
        let Some(plan) = plan else {
            return Self::unavailable("unknown");
        };
        if let Some(cal) = window.filter(|cal| cal.enabled) {
            return Self {
                kind: "calendar_window",
                cron: None,
                timezone: Some(cal.timezone.clone()),
                auto_enabled: Some(true),
                window: Some(Window {
                    start_minute: cal.window.start_minute,
                    end_minute: cal.window.end_minute,
                }),
            };
        }
        if !plan.exists {
            return Self::unavailable("not_configured");
        }
        Self {
            kind: "cron",
            cron: Some(plan.cron.clone()),
            timezone: Some(plan.timezone.clone()),
            auto_enabled: Some(plan.auto_enabled),
            window: None,
        }
    }

    fn platform_relation(
        &self,
        schedule: Option<&PlatformSchedule>,
        plan: Option<&PlanView>,
    ) -> &'static str {
        match self.kind {
            "cron" | "calendar_window" | "not_configured" => schedule
                .map_or("no_platform", |schedule| {
                    enabled::coverage_state(schedule, plan, self.kind == "calendar_window")
                }),
            // Preserve unknown and unlinked even when no platform exists.
            other => other,
        }
    }
}

#[derive(Default)]
struct Plugin {
    platform_schedule: Option<PlatformSchedule>,
    groups: BTreeMap<GroupKey, Vec<AccountRow>>,
}

#[derive(Serialize)]
struct AccountRow {
    account_id: Option<String>,
    registry_account: Option<directory::DirectoryRow>,
    plan_revision: Option<u64>,
    updated_utc_ms: Option<i64>,
    platform_relation: &'static str,
    effective_auto_enabled: Option<bool>,
}

#[derive(Serialize)]
struct Group {
    #[serde(flatten)]
    key: GroupKey,
    accounts: Vec<AccountRow>,
}

pub(super) fn load(state: &AppState) -> anyhow::Result<Value> {
    let store = state.alert_store.as_ref();
    let now_ms = chrono::Utc::now().timestamp_millis();
    let master = checkin_settings::get(store)?;
    let schedules = checkin_platform::list(store)?;
    let mut plugins: BTreeMap<String, Plugin> = schedules
        .into_iter()
        .map(|schedule| {
            (
                schedule.plugin_id.clone(),
                Plugin {
                    platform_schedule: Some(schedule),
                    ..Default::default()
                },
            )
        })
        .collect();
    let accounts = Registry::new(store)?.list()?;
    let (directory_rows, mut mappings) = directory::snapshot(
        store,
        &state.data_dir,
        &accounts,
        u64::try_from(now_ms).unwrap_or(0),
    )?;
    let mut linked = BTreeMap::new();
    for row in directory_rows {
        if let Some(id) = row.checkin_account_id.clone() {
            linked.insert(id, row);
            continue;
        }
        let kind = if row.binding_state == "unlinked" {
            "not_linked"
        } else {
            "binding_mismatch"
        };
        plugins
            .entry(row.plugin_id.clone())
            .or_default()
            .groups
            .entry(GroupKey::unavailable(kind))
            .or_default()
            .push(AccountRow {
                account_id: None,
                registry_account: Some(row),
                plan_revision: None,
                updated_utc_ms: None,
                platform_relation: kind,
                effective_auto_enabled: None,
            });
    }
    for account in accounts {
        let authority =
            enabled::authority_with_mapping(state, &account, mappings.remove(&account.id));
        let (view, saved) = checkin::account_view_with_saved_plan_at(store, &authority, now_ms)?;
        let plan = saved.as_ref();
        let key = GroupKey::observed(plan, view.calendar_window.as_ref());
        let plugin = plugins.entry(authority.plugin_id).or_default();
        let platform_relation = key.platform_relation(plugin.platform_schedule.as_ref(), plan);
        // This is the account-level gate only, not the master switch, a
        // dispatch promise, or the success of a previous occurrence.
        let effective_auto_enabled = plan.map(|_| {
            let eligible = authority.provider_account_id.is_some()
                && view.account_active
                && view.capability.state == "supported"
                && view.checkin_enabled;
            eligible
                && if key.kind == "calendar_window" {
                    view.calendar_window
                        .as_ref()
                        .is_some_and(|window| window.enabled)
                } else {
                    view.plan.auto_enabled
                }
        });
        plugin.groups.entry(key).or_default().push(AccountRow {
            registry_account: linked.remove(&account.id),
            account_id: Some(account.id),
            plan_revision: plan.map(|plan| plan.revision),
            updated_utc_ms: plan.and_then(|plan| plan.updated_utc_ms),
            platform_relation,
            effective_auto_enabled,
        });
    }
    let rows: Vec<Value> = plugins
        .into_iter()
        .map(|(id, plugin)| {
            let groups: Vec<Group> = plugin
                .groups
                .into_iter()
                .map(|(key, accounts)| Group { key, accounts })
                .collect();
            json!({
                "plugin_id": id,
                "platform_schedule": plugin.platform_schedule,
                "groups": groups,
            })
        })
        .collect();
    Ok(json!({
        "mode": "admin_upstream_checkin_schedule_plan_overview",
        "customer_checkin_separate": true,
        "as_of_utc_ms": now_ms,
        "master_enabled": master.auto_enabled,
        "plugins": rows,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_package::checkin::calendar_window;

    fn plan() -> PlanView {
        PlanView {
            cron: "0 8 * * *".into(),
            timezone: "Asia/Shanghai".into(),
            auto_enabled: true,
            revision: 1,
            exists: true,
            updated_utc_ms: Some(10),
        }
    }

    fn platform() -> PlatformSchedule {
        PlatformSchedule {
            schema: 1,
            plugin_id: "demo".into(),
            cron: "0 8 * * *".into(),
            timezone: "Asia/Shanghai".into(),
            enabled: true,
            revision: 42,
            created_utc_ms: 1,
            updated_utc_ms: 20,
        }
    }

    #[test]
    fn independent_revisions_share_actual_config_group_but_changes_do_not() {
        let mut p = plan();
        let first = GroupKey::observed(Some(&p), None);
        p.revision = 99;
        p.updated_utc_ms = Some(123);
        assert_eq!(first, GroupKey::observed(Some(&p), None));
        assert_eq!(
            first.platform_relation(Some(&platform()), Some(&p)),
            "matches"
        );
        p.auto_enabled = false;
        let second = GroupKey::observed(Some(&p), None);
        assert_ne!(first, second);
        assert_eq!(
            second.platform_relation(Some(&platform()), Some(&p)),
            "differs"
        );
        assert_eq!(second.platform_relation(None, Some(&p)), "no_platform");
        p.exists = false;
        assert_eq!(GroupKey::observed(Some(&p), None).kind, "not_configured");
        assert_eq!(
            GroupKey::observed(None, None).platform_relation(None, None),
            "unknown"
        );
    }

    #[test]
    fn active_window_is_never_mistaken_for_disabled_cron_or_platform_match() {
        let mut p = plan();
        p.auto_enabled = false;
        let window = Calendar {
            schema: 1,
            enabled: true,
            plan_revision: p.revision,
            authority_revision: 1,
            timezone: p.timezone.clone(),
            window: calendar_window::Window {
                start_minute: 480,
                end_minute: 510,
            },
            previous: None,
            next: None,
        };
        let key = GroupKey::observed(Some(&p), Some(&window));
        assert_eq!(key.kind, "calendar_window");
        assert_eq!(key.auto_enabled, Some(true));
        assert!(key.cron.is_none());
        assert_eq!(
            key.platform_relation(Some(&platform()), Some(&p)),
            "calendar_window"
        );
        assert_ne!(key, GroupKey::observed(Some(&p), None));
        assert_eq!(GroupKey::observed(None, Some(&window)).kind, "unknown");
    }
}
