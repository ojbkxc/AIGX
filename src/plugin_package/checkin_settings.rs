//! Global upstream check-in execution settings.
//!
//! One administrator-owned master switch gates *scheduled* check-ins only.
//! Manual single runs, reviewed batches and platform "run now" stay available
//! when the master switch is off (same split as Agent2API's auto master
//! switch). The switch defaults to enabled so existing deployments keep their
//! configured plans.

use super::checkin_platform::valid_plugin_id;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

use super::checkin::Refusal;
use crate::storage::FileStore;

const KEY: &str = "plugin_checkin_settings:v1";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct MakeupSettings {
    pub(crate) enabled: bool,
    pub(crate) time: String,
    pub(crate) gap_minutes: u16,
    pub(crate) revision: u64,
    pub(crate) updated_utc_ms: i64,
}

impl MakeupSettings {
    pub(crate) fn minute(&self) -> Option<u16> {
        let [a, b, b':', c, d] = *self.time.as_bytes() else {
            return None;
        };
        if ![a, b, c, d].iter().all(u8::is_ascii_digit) {
            return None;
        }
        let hours = (a - b'0') * 10 + (b - b'0');
        let minutes = (c - b'0') * 10 + (d - b'0');
        (hours < 24 && minutes < 60).then_some(u16::from(hours) * 60 + u16::from(minutes))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MakeupInput {
    pub(crate) enabled: bool,
    pub(crate) time: String,
    pub(crate) gap_minutes: u16,
    pub(crate) expected_revision: u64,
    pub(crate) confirm: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Settings {
    pub(crate) schema: u8,
    pub(crate) auto_enabled: bool,
    pub(crate) updated_utc_ms: i64,
    #[serde(default)]
    pub(crate) makeup: MakeupSettings,
    #[serde(default)]
    pub(crate) makeup_platforms: BTreeMap<String, PlatformMakeup>,
}

/// Keep the reset timestamp so restoring inheritance cannot backfill a missed slot.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct PlatformMakeup {
    pub(crate) rule: Option<MakeupSettings>,
    pub(crate) updated_utc_ms: i64,
}

impl Default for MakeupSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            time: "00:10".to_owned(),
            gap_minutes: 10,
            revision: 0,
            updated_utc_ms: 0,
        }
    }
}

impl Settings {
    pub(crate) fn makeup_for(&self, plugin: &str) -> MakeupSettings {
        let Some(platform) = self.makeup_platforms.get(plugin) else {
            return self.makeup.clone();
        };
        let mut rule = platform.rule.as_ref().unwrap_or(&self.makeup).clone();
        rule.updated_utc_ms = rule.updated_utc_ms.max(platform.updated_utc_ms);
        rule
    }

    pub(crate) fn makeup_enabled(&self) -> bool {
        self.auto_enabled
            && (self.makeup.enabled
                || self
                    .makeup_platforms
                    .values()
                    .any(|platform| platform.rule.as_ref().is_some_and(|rule| rule.enabled)))
    }

    fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.schema == 1
                && self.updated_utc_ms >= 0
                && self
                    .makeup_platforms
                    .iter()
                    .all(|(id, platform)| valid_plugin_id(id)
                        && platform.updated_utc_ms > 0
                        && platform
                            .rule
                            .as_ref()
                            .is_none_or(|rule| rule.minute().is_some()
                                && rule.gap_minutes <= 120
                                && rule.revision > 0
                                && rule.revision <= self.makeup.revision
                                && rule.updated_utc_ms == platform.updated_utc_ms))
                && self.makeup.minute().is_some()
                && self.makeup.gap_minutes <= 120
                && self.makeup.updated_utc_ms >= 0
                && (!self.makeup.enabled
                    || (self.makeup.revision > 0 && self.makeup.updated_utc_ms > 0)),
            "corrupt settings"
        );
        Ok(())
    }
}

fn default_settings() -> Settings {
    Settings {
        schema: 1,
        auto_enabled: true,
        makeup: MakeupSettings::default(),
        makeup_platforms: BTreeMap::new(),
        updated_utc_ms: 0,
    }
}

pub(crate) fn get(store: &FileStore) -> anyhow::Result<Settings> {
    match store.get::<Settings>(KEY)? {
        Some(settings) => {
            settings.validate()?;
            Ok(settings)
        }
        None => Ok(default_settings()),
    }
}

/// Read-only scheduler gate. A corrupt record fails closed (no scheduled
/// dispatch) instead of silently running with unknown intent.
pub(crate) fn auto_enabled(store: &FileStore) -> bool {
    get(store)
        .map(|settings| settings.auto_enabled)
        .unwrap_or(false)
}

pub(crate) fn set_auto(store: &FileStore, enabled: bool, now_ms: i64) -> anyhow::Result<Settings> {
    let settings = store.mutate::<Settings, _>(KEY, move |prior| {
        let mut settings = prior.unwrap_or_else(default_settings);
        settings.validate()?;
        settings.auto_enabled = enabled;
        settings.updated_utc_ms = now_ms.max(settings.updated_utc_ms);
        Ok(settings)
    })?;
    Ok(settings)
}

pub(crate) fn set_makeup(
    store: &FileStore,
    input: MakeupInput,
    now_ms: i64,
) -> anyhow::Result<Settings> {
    update_makeup(store, input, now_ms, None)
}

pub(crate) fn set_platform_makeup(
    store: &FileStore,
    plugin_id: String,
    inherit: bool,
    input: MakeupInput,
    now_ms: i64,
) -> anyhow::Result<Settings> {
    anyhow::ensure!(
        valid_plugin_id(&plugin_id) && (!inherit || input.confirm),
        Refusal::Input
    );
    update_makeup(store, input, now_ms, Some((plugin_id, inherit)))
}

fn update_makeup(
    store: &FileStore,
    input: MakeupInput,
    now_ms: i64,
    scope: Option<(String, bool)>,
) -> anyhow::Result<Settings> {
    anyhow::ensure!(
        now_ms > 0 && (!input.enabled || input.confirm),
        Refusal::Input
    );
    let mut next = MakeupSettings {
        enabled: input.enabled,
        time: input.time,
        gap_minutes: input.gap_minutes,
        revision: input
            .expected_revision
            .checked_add(1)
            .ok_or(Refusal::Input)?,
        updated_utc_ms: now_ms,
    };
    anyhow::ensure!(
        next.minute().is_some() && next.gap_minutes <= 120,
        Refusal::Input
    );
    store.mutate::<Settings, _>(KEY, move |prior| {
        let mut settings = prior.unwrap_or_else(default_settings);
        settings.validate()?;
        anyhow::ensure!(
            settings.makeup.revision == input.expected_revision,
            Refusal::Conflict
        );
        // The default revision orders all edits, including inherited overrides.
        if let Some((plugin_id, inherit)) = scope {
            anyhow::ensure!(
                settings.makeup_platforms.len() < 1024
                    || settings.makeup_platforms.contains_key(&plugin_id),
                Refusal::Input
            );
            let at = now_ms.max(settings.makeup_for(&plugin_id).updated_utc_ms);
            next.updated_utc_ms = at;
            settings.makeup.revision = next.revision;
            settings.makeup_platforms.insert(
                plugin_id,
                PlatformMakeup {
                    rule: (!inherit).then_some(next),
                    updated_utc_ms: at,
                },
            );
        } else {
            next.updated_utc_ms = now_ms.max(settings.makeup.updated_utc_ms);
            settings.makeup = next;
        }
        Ok(settings)
    })
}

#[cfg(all(test, feature = "sqlite-kv"))]
mod tests {
    use super::*;

    #[test]
    fn makeup_is_opt_in_versioned_and_independent_of_the_master() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileStore::open(dir.path().to_owned()).unwrap();
        store
            .put(
                KEY,
                &serde_json::json!({"schema":1,"auto_enabled":false,"updated_utc_ms":1}),
            )
            .unwrap();
        assert_eq!(get(&store).unwrap().makeup, MakeupSettings::default());
        let input = || MakeupInput {
            enabled: true,
            time: "23:59".into(),
            gap_minutes: 120,
            expected_revision: 0,
            confirm: true,
        };
        for time in ["0:10", "24:00", "01:60", " 1:10", "01:01:00", "１２:０３"] {
            assert!(set_makeup(
                &store,
                MakeupInput {
                    time: time.into(),
                    ..input()
                },
                2
            )
            .is_err());
        }
        assert!(set_makeup(
            &store,
            MakeupInput {
                confirm: false,
                ..input()
            },
            2
        )
        .is_err());
        assert!(set_makeup(
            &store,
            MakeupInput {
                gap_minutes: 121,
                ..input()
            },
            2
        )
        .is_err());
        let saved = set_makeup(&store, input(), 2).unwrap();
        assert!(!saved.auto_enabled);
        assert_eq!(saved.makeup.minute(), Some(1439));
        assert!(set_makeup(&store, input(), 3).is_err());
        assert_eq!(set_auto(&store, true, 4).unwrap().makeup, saved.makeup);
        let off = set_makeup(
            &store,
            MakeupInput {
                enabled: false,
                confirm: false,
                expected_revision: 1,
                ..input()
            },
            5,
        )
        .unwrap();
        assert!(off.auto_enabled && !off.makeup.enabled);
        assert_eq!(off.makeup.revision, 2);
    }

    #[test]
    fn independent_platform_edits_are_versioned_and_reset_without_backfill() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileStore::open(dir.path().to_owned()).unwrap();
        let input = |expected_revision| MakeupInput {
            enabled: true,
            time: "10:00".into(),
            gap_minutes: 5,
            confirm: true,
            expected_revision,
        };
        let update = |name: &str, inherit, revision, at| {
            set_platform_makeup(&store, name.into(), inherit, input(revision), at)
        };
        assert!(update("", false, 0, 1).is_err());
        let one = update("one", false, 0, 1).unwrap();
        assert!(one.makeup_enabled() && one.makeup_for("one").enabled);
        assert!(!one.makeup_for("two").enabled);
        assert!(update("two", false, 0, 2).is_err());
        let reset = update("one", true, 1, 3).unwrap();
        assert!(!reset.makeup_enabled());
        assert_eq!(reset.makeup_for("one").updated_utc_ms, 3);
        let both = set_makeup(&store, input(2), 4).unwrap();
        assert!(both.makeup_for("one").enabled && both.makeup_for("two").enabled);
        let excluded = set_platform_makeup(
            &store,
            "one".into(),
            false,
            MakeupInput {
                enabled: false,
                confirm: false,
                ..input(3)
            },
            5,
        )
        .unwrap();
        assert!(!excluded.makeup_for("one").enabled && excluded.makeup_for("two").enabled);
        assert!(!set_auto(&store, false, 6).unwrap().makeup_enabled());
    }

    #[test]
    fn default_is_enabled_and_toggle_persists_across_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileStore::open(dir.path().to_path_buf()).unwrap();
        assert!(get(&store).unwrap().auto_enabled);
        assert!(auto_enabled(&store));

        let off = set_auto(&store, false, 1_800_000_000_000).unwrap();
        assert!(!off.auto_enabled);
        assert_eq!(off.updated_utc_ms, 1_800_000_000_000);

        let reopened = FileStore::open(dir.path().to_path_buf()).unwrap();
        assert!(!auto_enabled(&reopened));
        let on = set_auto(&reopened, true, 1_800_000_000_500).unwrap();
        assert!(on.auto_enabled);
        assert!(auto_enabled(&reopened));
    }
}
