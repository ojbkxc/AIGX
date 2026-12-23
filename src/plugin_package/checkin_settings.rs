//! Global upstream check-in execution settings.
//!
//! One administrator-owned master switch gates *scheduled* check-ins only.
//! Manual single runs, reviewed batches and platform "run now" stay available
//! when the master switch is off (same split as Agent2API's auto master
//! switch). The switch defaults to enabled so existing deployments keep their
//! configured plans.

use serde::{Deserialize, Serialize};

use crate::storage::FileStore;

const KEY: &str = "plugin_checkin_settings:v1";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Settings {
    pub(crate) schema: u8,
    pub(crate) auto_enabled: bool,
    pub(crate) updated_utc_ms: i64,
}

impl Settings {
    fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.schema == 1 && self.updated_utc_ms >= 0,
            "corrupt settings"
        );
        Ok(())
    }
}

fn default_settings() -> Settings {
    Settings {
        schema: 1,
        auto_enabled: true,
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
        if let Some(prior) = &prior {
            prior.validate()?;
        }
        Ok(Settings {
            schema: 1,
            auto_enabled: enabled,
            updated_utc_ms: now_ms.max(0),
        })
    })?;
    Ok(settings)
}

#[cfg(all(test, feature = "sqlite-kv"))]
mod tests {
    use super::*;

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
