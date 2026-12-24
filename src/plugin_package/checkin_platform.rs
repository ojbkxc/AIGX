//! Platform-level (per provider plugin) upstream check-in schedules.
//!
//! A platform plan stores the administrator's intent for every account of one
//! provider plugin (cron / timezone / enabled). Applying a plan fans the change
//! out to each account ledger through `checkin::set_schedule`, so capability
//! support, account activity, calendar-window conflicts and the per-account
//! plan-revision CAS keep working exactly as in the account schedule editor.
//!
//! The plan is off by default (auto check-in is administrator-enabled only);
//! it never auto-makes-up, auto-retries or solves captchas.

use serde::{Deserialize, Serialize};

use crate::plugin_package::checkin::Refusal;
use crate::plugin_package::task_calendar;
use crate::storage::FileStore;

const KEY_PREFIX: &str = "plugin_checkin_platform_schedule:v1:";
const MAX_PLUGIN_ID_BYTES: usize = 128;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PlatformSchedule {
    pub(crate) schema: u8,
    pub(crate) plugin_id: String,
    pub(crate) cron: String,
    pub(crate) timezone: String,
    pub(crate) enabled: bool,
    pub(crate) revision: u64,
    pub(crate) created_utc_ms: i64,
    pub(crate) updated_utc_ms: i64,
}

fn key(plugin_id: &str) -> String {
    format!("{KEY_PREFIX}{plugin_id}")
}

pub(crate) fn valid_plugin_id(value: &str) -> bool {
    (1..=MAX_PLUGIN_ID_BYTES).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

pub(crate) fn normalized_schedule(cron: &str, timezone: &str) -> anyhow::Result<(String, String)> {
    let cron = cron.trim();
    task_calendar::parse_cron(cron).map_err(|_| Refusal::Input)?;
    let normalized = cron.split_ascii_whitespace().collect::<Vec<_>>().join(" ");
    let timezone = task_calendar::parse_timezone(timezone.trim()).map_err(|_| Refusal::Input)?;
    Ok((normalized, timezone.to_string()))
}

impl PlatformSchedule {
    fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.schema == 1
                && valid_plugin_id(&self.plugin_id)
                && self.revision >= 1
                && self.updated_utc_ms >= self.created_utc_ms,
            Refusal::Corrupt
        );
        let (cron, timezone) = normalized_schedule(&self.cron, &self.timezone)?;
        anyhow::ensure!(
            cron == self.cron && timezone == self.timezone,
            Refusal::Corrupt
        );
        Ok(())
    }
}

fn decode(plugin_id: &str, value: PlatformSchedule) -> anyhow::Result<PlatformSchedule> {
    anyhow::ensure!(value.plugin_id == plugin_id, Refusal::Corrupt);
    value.validate()?;
    Ok(value)
}

/// Every persisted platform plan, ordered by plugin id.
pub(crate) fn list(store: &FileStore) -> anyhow::Result<Vec<PlatformSchedule>> {
    let mut keys = store.list(KEY_PREFIX)?;
    keys.sort();
    let mut out = Vec::new();
    for item in keys {
        let Some(plugin_id) = item.strip_prefix(KEY_PREFIX) else {
            continue;
        };
        if let Some(value) = store.get::<PlatformSchedule>(&item)? {
            out.push(decode(plugin_id, value)?);
        }
    }
    Ok(out)
}

pub(crate) fn get(store: &FileStore, plugin_id: &str) -> anyhow::Result<Option<PlatformSchedule>> {
    anyhow::ensure!(valid_plugin_id(plugin_id), Refusal::Input);
    match store.get::<PlatformSchedule>(&key(plugin_id))? {
        Some(value) => Ok(Some(decode(plugin_id, value)?)),
        None => Ok(None),
    }
}

/// Create the platform plan for one plugin. A second plan for the same plugin
/// is a conflict; `enabled` defaults to `false` (administrator opt-in only).
pub(crate) fn create(
    store: &FileStore,
    plugin_id: &str,
    cron: &str,
    timezone: &str,
    enabled: bool,
    now_ms: i64,
) -> anyhow::Result<PlatformSchedule> {
    anyhow::ensure!(valid_plugin_id(plugin_id), Refusal::Input);
    let (cron, timezone) = normalized_schedule(cron, timezone)?;
    let item_key = key(plugin_id);
    let owned_plugin_id = plugin_id.to_owned();
    let schedule = store.mutate::<PlatformSchedule, _>(&item_key, move |prior| {
        anyhow::ensure!(prior.is_none(), Refusal::Conflict);
        Ok(PlatformSchedule {
            schema: 1,
            plugin_id: owned_plugin_id,
            cron,
            timezone,
            enabled,
            revision: 1,
            created_utc_ms: now_ms,
            updated_utc_ms: now_ms,
        })
    })?;
    Ok(schedule)
}

/// Replace cron / timezone / enabled with a revision fence.
pub(crate) fn update(
    store: &FileStore,
    plugin_id: &str,
    expected_revision: u64,
    cron: &str,
    timezone: &str,
    enabled: bool,
    now_ms: i64,
) -> anyhow::Result<PlatformSchedule> {
    anyhow::ensure!(
        valid_plugin_id(plugin_id) && expected_revision >= 1,
        Refusal::Input
    );
    let (cron, timezone) = normalized_schedule(cron, timezone)?;
    let item_key = key(plugin_id);
    let owned_plugin_id = plugin_id.to_owned();
    let schedule = store.mutate::<PlatformSchedule, _>(&item_key, move |prior| {
        let prior = prior.ok_or(Refusal::NotFound)?;
        prior.validate()?;
        anyhow::ensure!(
            prior.plugin_id == owned_plugin_id && prior.revision == expected_revision,
            Refusal::Conflict
        );
        let revision = prior.revision.checked_add(1).ok_or(Refusal::Conflict)?;
        Ok(PlatformSchedule {
            schema: 1,
            plugin_id: owned_plugin_id,
            cron,
            timezone,
            enabled,
            revision,
            created_utc_ms: prior.created_utc_ms,
            updated_utc_ms: now_ms.max(prior.created_utc_ms),
        })
    })?;
    Ok(schedule)
}

/// Delete one platform plan with a revision fence. The caller is responsible
/// for disabling the accounts' auto plans if deletion should stop execution.
pub(crate) fn delete(
    store: &FileStore,
    plugin_id: &str,
    expected_revision: u64,
) -> anyhow::Result<PlatformSchedule> {
    anyhow::ensure!(
        valid_plugin_id(plugin_id) && expected_revision >= 1,
        Refusal::Input
    );
    let item_key = key(plugin_id);
    let owned_plugin_id = plugin_id.to_owned();
    let prior = store.mutate::<PlatformSchedule, _>(&item_key, move |prior| {
        let prior = prior.ok_or(Refusal::NotFound)?;
        prior.validate()?;
        anyhow::ensure!(
            prior.plugin_id == owned_plugin_id && prior.revision == expected_revision,
            Refusal::Conflict
        );
        Ok(prior.clone())
    })?;
    store.delete(&item_key)?;
    Ok(prior)
}

#[cfg(all(test, feature = "sqlite-kv"))]
mod tests {
    use super::*;

    fn store() -> (tempfile::TempDir, FileStore) {
        let dir = tempfile::tempdir().unwrap();
        let store = FileStore::open(dir.path().to_path_buf()).unwrap();
        (dir, store)
    }

    #[test]
    fn create_validation_and_conflict() {
        let (_dir, store) = store();
        assert!(create(&store, "", "0 8 * * *", "Asia/Shanghai", false, 1).is_err());
        assert!(create(&store, "workbuddy", "not a cron", "Asia/Shanghai", false, 1).is_err());
        assert!(create(&store, "workbuddy", "0 8 * * *", "Not/AZone", false, 1).is_err());
        let created = create(
            &store,
            "workbuddy",
            " 0  8 * * * ",
            "Asia/Shanghai",
            false,
            10,
        )
        .unwrap();
        assert_eq!(created.cron, "0 8 * * *");
        assert_eq!(created.timezone, "Asia/Shanghai");
        assert!(!created.enabled);
        assert_eq!(created.revision, 1);
        assert!(create(&store, "workbuddy", "0 9 * * *", "Asia/Shanghai", true, 11).is_err());
        let listed = list(&store).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].plugin_id, "workbuddy");
    }

    #[test]
    fn update_is_revision_fenced() {
        let (_dir, store) = store();
        assert!(update(&store, "missing", 1, "0 8 * * *", "UTC", false, 1).is_err());
        create(&store, "demo", "0 8 * * *", "UTC", false, 1).unwrap();
        assert!(update(&store, "demo", 2, "0 9 * * *", "UTC", true, 2).is_err());
        let updated = update(&store, "demo", 1, "0 9 * * *", "Asia/Shanghai", true, 3).unwrap();
        assert_eq!(updated.revision, 2);
        assert!(updated.enabled);
        assert_eq!(updated.cron, "0 9 * * *");
        assert_eq!(updated.created_utc_ms, 1);
        assert_eq!(updated.updated_utc_ms, 3);
    }

    #[test]
    fn delete_is_revision_fenced_and_removes_the_plan() {
        let (_dir, store) = store();
        assert!(delete(&store, "missing", 1).is_err());
        create(&store, "demo", "0 8 * * *", "UTC", false, 1).unwrap();
        assert!(delete(&store, "demo", 2).is_err());
        assert_eq!(list(&store).unwrap().len(), 1);
        let removed = delete(&store, "demo", 1).unwrap();
        assert_eq!(removed.plugin_id, "demo");
        assert!(list(&store).unwrap().is_empty());
        assert!(get(&store, "demo").unwrap().is_none());
        // deleting a plan that is already gone is not-found, not success
        assert!(delete(&store, "demo", 1).is_err());
    }
}
