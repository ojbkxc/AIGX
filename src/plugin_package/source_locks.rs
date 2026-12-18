//! Offline match evidence only. Never consulted for publication or execution.
use serde::{Deserialize, Serialize};

use super::Match;
use crate::storage::FileStore;

const KEY: &str = "plugin_source_locks:v1";
const MAX_RECORDS: usize = 128;
const MAX_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Lock {
    id: String,
    version: String,
    target: String,
    catalog_sha256: String,
    archive_sha256: String,
    archive_bytes: u64,
}

impl Lock {
    pub(crate) fn id(&self) -> &str {
        &self.id
    }

    pub(crate) fn version(&self) -> &str {
        &self.version
    }

    pub(crate) fn archive_sha256(&self) -> &str {
        &self.archive_sha256
    }

        pub(crate) fn target(&self) -> &str {
        &self.target
    }

    pub(crate) fn has_release_key(&self, id: &str, version: &str, target: &str) -> bool {
        self.id == id && self.version == version && self.target == target
    }

    pub(crate) fn matching_archive_catalog_digest(
        &self,
        digest: &str,
        bytes: u64,
    ) -> Option<[u8; 32]> {
        if self.archive_sha256 != digest || self.archive_bytes != bytes {
            return None;
        }
        crate::plugin_package::parse_expected_digest(&self.catalog_sha256)
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Book {
    schema: u8,
    entries: Vec<Lock>,
}

impl Default for Book {
    fn default() -> Self {
        Self {
            schema: 1,
            entries: Vec::new(),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum Refusal {
    #[error("plugin source lock inputs did not re-verify: {0:?}")]
    Invalid(super::Refusal),
    #[error("plugin release already has different offline evidence")]
    Conflict,
    #[error("plugin source lock capacity reached")]
    Capacity,
    #[error("unknown plugin source lock schema")]
    Schema,
    #[error("identical plugin release evidence already recorded")]
    Existing(Lock),
}

impl Book {
    fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(self.schema == 1, Refusal::Schema);
        anyhow::ensure!(
            self.entries.len() <= MAX_RECORDS && serde_json::to_vec(self)?.len() <= MAX_BYTES,
            Refusal::Capacity
        );
        Ok(())
    }

    fn append(&mut self, desired: Lock) -> anyhow::Result<()> {
        self.validate()?;
        // Only provider WASM matches exist in v1; target is nevertheless part of the key.
        if let Some(existing) = self.entries.iter().find(|entry| {
            (&entry.id, &entry.version, &entry.target)
                == (&desired.id, &desired.version, &desired.target)
        }) {
            if existing == &desired {
                return Err(Refusal::Existing(existing.clone()).into());
            }
            return Err(Refusal::Conflict.into());
        }
        anyhow::ensure!(self.entries.len() < MAX_RECORDS, Refusal::Capacity);
        self.entries.push(desired);
        self.validate()
    }
}

pub(crate) fn list(store: &FileStore) -> anyhow::Result<Vec<Lock>> {
    let book = store.get::<Book>(KEY)?.unwrap_or_default();
    book.validate()?;
    Ok(book.entries)
}

/// The only writer re-verifies the supplied raw bytes before touching storage.
/// An earlier match or inspection receipt cannot be supplied instead of bytes.
pub(crate) fn record(
    store: &FileStore,
    catalog: &[u8],
    archive: &[u8],
    expected_catalog_sha256: [u8; 32],
    id: &str,
    version: &str,
) -> anyhow::Result<Lock> {
    let Match {
        id,
        version,
        target,
        catalog_sha256,
        archive_sha256,
        archive_bytes,
    } = super::verify(catalog, archive, expected_catalog_sha256, id, version)
        .map_err(Refusal::Invalid)?;
    let desired = Lock {
        id,
        version,
        target: target.to_owned(),
        catalog_sha256,
        archive_sha256,
        archive_bytes,
    };
    let result = desired.clone();
    store.put_if_absent(KEY, &Book::default())?;
    match store.mutate_with_writes::<Book, _>(KEY, move |prior| {
        let mut book = prior.ok_or(Refusal::Schema)?;
        book.append(desired)?;
        Ok((book, Vec::new()))
    }) {
        Ok(_) => Ok(result),
        Err(error) => match error.downcast::<Refusal>() {
            Ok(Refusal::Existing(prior)) => Ok(prior),
            Ok(other) => Err(other.into()),
            Err(other) => Err(other),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn account_revocation_commits_with_audit_and_survives_reopen() {
        use crate::plugin_package::account_registry::{Registry, RevokeInput};
        use serde_json::{json, Value};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_owned();
        let store = FileStore::open(path.clone()).unwrap();
        let zip = super::super::tests::package("fixture", "1.0.0");
        let doc = super::super::tests::catalog(&zip, zip.len());
        let pin = record(
            &store,
            &doc,
            &zip,
            Sha256::digest(&doc).into(),
            "fixture",
            "1.0.0",
        )
        .unwrap();
        let registry = Registry::new(&store).unwrap();
        let enrolled =
            serde_json::to_value(registry.create(pin, "fixture-admin".into()).unwrap()).unwrap();
        let id = enrolled["id"].as_str().unwrap();
        let instance = enrolled["instance_id"].as_str().unwrap();
        let prefix = format!("plugin_account_pre_enrollment_audit:v1:{instance}:{id}");
        let created: Value = store.get(&format!("{prefix}:1")).unwrap().unwrap();
        assert_eq!(created["actor_id"], "fixture-admin");
        assert_eq!(created["action"], "pre_enrolled");
        assert_eq!(enrolled["runtime_authorized"], false);
        let blocked = format!("{prefix}:2");
        let existing = json!({"fixture": "duplicate"});
        store.put(&blocked, &existing).unwrap();
        let request =
            || -> RevokeInput { serde_json::from_value(json!({"expected_revision": 1})).unwrap() };
        assert!(registry
            .revoke(id.into(), request(), "fixture-admin".into())
            .is_err());
        assert_eq!(
            serde_json::to_value(registry.list().unwrap()).unwrap(),
            json!([enrolled])
        );
        assert_eq!(store.get::<Value>(&blocked).unwrap(), Some(existing));
        store.delete(&blocked).unwrap();
        let revoked = serde_json::to_value(
            registry
                .revoke(id.into(), request(), "fixture-admin".into())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(revoked["status"], "revoked");
        assert_eq!(revoked["revision"], 2);
        assert_eq!(revoked["runtime_authorized"], false);
        drop(store);
        let reopened = FileStore::open(path).unwrap();
        let registry = Registry::new(&reopened).unwrap();
        assert_eq!(
            serde_json::to_value(registry.list().unwrap()).unwrap(),
            json!([revoked])
        );
        assert!(registry
            .revoke(id.into(), request(), "fixture-admin".into())
            .is_err());
    }

    #[test]
    fn manual_catalog_preserves_exact_ids_and_revocation_removes_it() {
        use crate::plugin_package::account_registry::{
            CatalogInput, Refusal as RegistryRefusal, Registry, RevokeInput,
        };
        use serde_json::{json, Value};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_owned();
        let store = FileStore::open(path.clone()).unwrap();
        let zip = super::super::tests::package("fixture", "1.0.0");
        let doc = super::super::tests::catalog(&zip, zip.len());
        let lock = record(
            &store,
            &doc,
            &zip,
            Sha256::digest(&doc).into(),
            "fixture",
            "1.0.0",
        )
        .unwrap();
        let registry = Registry::new(&store).unwrap();
        let make_account = || {
            serde_json::to_value(
                registry
                    .create(lock.clone(), "fixture-admin".into())
                    .unwrap(),
            )
            .unwrap()
        };
        let enrollment = make_account();
        let other = make_account();
        let id = enrollment["id"].as_str().unwrap();
        let other_id = other["id"].as_str().unwrap();
        let instance = enrollment["instance_id"].as_str().unwrap();
        let make_request = |rev, ids: Value| -> CatalogInput {
            serde_json::from_value(json!({
                "expected_account_revision": 1,
                "expected_catalog_revision": rev,
                "model_ids": ids,
            }))
            .unwrap()
        };

        let empty = serde_json::to_value(registry.catalog(id).unwrap()).unwrap();
        assert_eq!(empty["catalog_revision"], 0);
        assert_eq!(empty["model_ids"], json!([]));
        let unchanged_empty = registry
            .stage_catalog(
                id.into(),
                make_request(0, json!([])),
                "fixture-admin".into(),
            )
            .unwrap();
        assert_eq!(serde_json::to_value(unchanged_empty).unwrap(), empty);
        let draft = serde_json::to_value(
            registry
                .stage_catalog(
                    id.into(),
                    make_request(0, json!(["Vendor/Alpha", "vendor/Alpha"])),
                    "fixture-admin".into(),
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(draft["model_ids"], json!(["Vendor/Alpha", "vendor/Alpha"]));
        assert_eq!(draft["origin"], "manual_staging");
        assert_eq!(draft["published"], false);
        assert_eq!(draft["source_lock"], enrollment["source_lock"]);
        assert_eq!(
            serde_json::to_value(registry.catalog(other_id).unwrap()).unwrap()["model_ids"],
            json!([])
        );
        assert!(matches!(
            registry.stage_catalog(id.into(), make_request(0, json!([])), "fixture-admin".into()),
            Err(error) if matches!(error.downcast_ref::<RegistryRefusal>(), Some(RegistryRefusal::Conflict))
        ));
        assert!(matches!(
            registry.stage_catalog(id.into(), make_request(1, json!(["same", "same"])), "fixture-admin".into()),
            Err(error) if matches!(error.downcast_ref::<RegistryRefusal>(), Some(RegistryRefusal::Input))
        ));
        let journal: Value = store
            .get(&format!(
                "plugin_account_pre_enrollment_audit:v1:{instance}:{id}:1:catalog:1"
            ))
            .unwrap()
            .unwrap();
        assert_eq!(journal["model_count"], 2);
        assert!(journal.get("model_ids").is_none());
        let unchanged = registry
            .stage_catalog(
                id.into(),
                make_request(1, json!(["Vendor/Alpha", "vendor/Alpha"])),
                "fixture-admin".into(),
            )
            .unwrap();
        assert_eq!(serde_json::to_value(unchanged).unwrap(), draft);
        assert!(store
            .get::<Value>(&format!(
                "plugin_account_pre_enrollment_audit:v1:{instance}:{id}:1:catalog:2"
            ))
            .unwrap()
            .is_none());

        drop(store);
        let reopened = FileStore::open(path.clone()).unwrap();
        let registry = Registry::new(&reopened).unwrap();
        assert_eq!(
            serde_json::to_value(registry.catalog(id).unwrap()).unwrap(),
            draft
        );
        let concurrent = FileStore::open(path).unwrap();
        let second = Registry::new(&concurrent).unwrap();
        registry
            .revoke(
                id.into(),
                serde_json::from_value::<RevokeInput>(json!({"expected_revision": 1})).unwrap(),
                "fixture-admin".into(),
            )
            .unwrap();
        assert!(matches!(
            second.stage_catalog(id.into(), make_request(1, json!(["Late/Model"])), "fixture-admin".into()),
            Err(error) if matches!(error.downcast_ref::<RegistryRefusal>(), Some(RegistryRefusal::Conflict))
        ));
        assert!(matches!(
            second.catalog(id),
            Err(error) if matches!(error.downcast_ref::<RegistryRefusal>(), Some(RegistryRefusal::Conflict))
        ));
        let stored: Value = reopened
            .get("plugin_account_pre_enrollments:v1")
            .unwrap()
            .unwrap();
        assert!(stored.get("catalogs").is_none());
    }

    #[test]
    fn reverify_before_writing_then_pin_first_evidence_across_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileStore::open(dir.path().to_owned()).unwrap();
        let zip = super::super::tests::package("fixture", "1.0.0");
        let doc = super::super::tests::catalog(&zip, zip.len());
        let hash = Sha256::digest(&doc).into();
        let fixture = |store: &FileStore, doc: &[u8], hash| {
            record(store, doc, &zip, hash, "fixture", "1.0.0")
        };
        assert!(matches!(
            fixture(&store, &doc, [0; 32])
                .unwrap_err()
                .downcast::<Refusal>(),
            Ok(Refusal::Invalid(_))
        ));
        assert!(store.get::<Book>(KEY).unwrap().is_none());
        let first = fixture(&store, &doc, hash).unwrap();
        assert_eq!(fixture(&store, &doc, hash).unwrap(), first);
        let mut changed = doc.clone();
        changed.push(b'\n'); // Semantically equivalent catalog; different pinned raw bytes.
        let hash = Sha256::digest(&changed).into();
        assert!(matches!(
            fixture(&store, &changed, hash)
                .unwrap_err()
                .downcast::<Refusal>(),
            Ok(Refusal::Conflict)
        ));
        assert!(crate::plugin_package::receipts::list(&store)
            .unwrap()
            .is_empty());
        drop(store);
        let reopened = FileStore::open(dir.path().to_owned()).unwrap();
        assert_eq!(list(&reopened).unwrap(), vec![first.clone()]);
        let archive = serde_json::to_string(&first).unwrap();
        assert!(!archive.contains("example.test"));
        assert!(!archive.contains("fixture.wasm"));
    }

    #[test]
    fn rejects_record_and_serialized_capacity_without_evicting_first_record() {
        let fixture = |id: String, version: String| Lock {
            id,
            version,
            target: "wasm32-unknown-unknown".into(),
            catalog_sha256: "b".repeat(64),
            archive_sha256: "a".repeat(64),
            archive_bytes: 1,
        };
        let mut book = Book::default();
        for i in 0..MAX_RECORDS {
            book.append(fixture(i.to_string(), "1".into())).unwrap();
        }
        assert!(matches!(
            book.append(fixture("another".into(), "1".into()))
                .unwrap_err()
                .downcast::<Refusal>(),
            Ok(Refusal::Capacity)
        ));
        assert_eq!(book.entries[0].id, "0");
        let mut oversized = Book::default();
        oversized
            .entries
            .push(fixture("x".repeat(MAX_BYTES), "1".into()));
        assert!(matches!(
            oversized.validate().unwrap_err().downcast::<Refusal>(),
            Ok(Refusal::Capacity)
        ));
    }
}
