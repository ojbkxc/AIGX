//! Test-only reader for planning from the same committed SQLite view.

use super::*;
use serde::de::DeserializeOwned;

pub(in crate::plugin_package) struct ProviderSnapshot(Book);

// Metadata only: cannot serialize a plan witness into an API or guest payload.
#[derive(PartialEq, Eq)]
pub(in crate::plugin_package) struct ProviderPlanEvidence {
    account_id: String,
    tenant_id: String,
    provider: String,
    revision: u64,
    generation: u64,
    source: Lock,
}

impl ProviderPlanEvidence {
    pub(in crate::plugin_package) fn matches_source(&self, source: &Lock) -> bool {
        &self.source == source
    }

    pub(in crate::plugin_package) fn identity(&self) -> (&str, &str, &str, u64, u64) {
        (
            &self.account_id,
            &self.tenant_id,
            &self.provider,
            self.revision,
            self.generation,
        )
    }
}

impl ProviderSnapshot {
    pub(in crate::plugin_package) fn for_exact_route_account(
        &self,
        pre_enrollment_id: &str,
        now_ms: u64,
    ) -> anyhow::Result<ProviderPlanEvidence> {
        let view = view_for_pre_enrollment(&self.0, pre_enrollment_id, now_ms)?;
        anyhow::ensure!(view.dispatch_eligible(), Refusal::Conflict);
        Ok(ProviderPlanEvidence {
            account_id: view.id,
            tenant_id: view.tenant_id,
            provider: view.provider,
            revision: view.revision,
            generation: view.generation,
            source: view.source_lock,
        })
    }
}

pub(in crate::plugin_package) fn capture_route_and_provider<T: DeserializeOwned>(
    store: &FileStore,
    route_key: &str,
) -> anyhow::Result<(T, ProviderSnapshot)> {
    anyhow::ensure!(route_key != KEY, Refusal::Input);
    // One statement, not two reads under only the process connection mutex:
    // an independent SQLite connection can commit in between separate SELECTs.
    // Only the two metadata rows are copied, not the sealed credential rows.
    let (route_raw, provider_raw): (Option<String>, Option<String>) = store
        .with_sqlite(|conn| {
            conn.prepare_cached(concat!(
                "SELECT (SELECT value FROM kv WHERE key = ?1), ",
                "(SELECT value FROM kv WHERE key = ?2)"
            ))?
            .query_row(rusqlite::params![route_key, KEY], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
        })
        .ok_or(Refusal::Storage)??;
    // Deserialization/validation doesn't hold the shared connection mutex.
    let route: T = serde_json::from_str(&route_raw.ok_or(Refusal::NotFound)?)?;
    let providers: Book = serde_json::from_str(&provider_raw.ok_or(Refusal::NotFound)?)?;
    providers.validate()?;
    Ok((route, ProviderSnapshot(providers)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_plan_reader_observes_neither_half_of_uncommitted_joint_update() {
        let dir = tempfile::tempdir().unwrap();
        let reader = FileStore::open(dir.path().to_owned()).unwrap();
        let writer = FileStore::open(dir.path().to_owned()).unwrap();
        let old_provider = Book::new();
        let mut new_provider = Book::new();
        new_provider.accounts.push(Account {
            id: Uuid::new_v4().to_string(),
            tenant_id: DEFAULT_TENANT.into(),
            channel_id: "fixture-channel".into(),
            provider: "fixture-provider".into(),
            pre_enroll_account_id: None,
            source_lock: serde_json::from_value(json!({
                "id": "fixture", "version": "1.0.0", "target": "wasm32-unknown-unknown",
                "catalog_sha256": "a".repeat(64), "archive_sha256": "b".repeat(64),
                "archive_bytes": 1,
            }))
            .unwrap(),
            revision: 1,
            generation: 1,
            status: Status::PendingLogin,
            credential: None,
            created_at_ms: 1,
            updated_at_ms: 1,
        });
        reader.put("test-route", &1_u64).unwrap();
        reader.put(KEY, &old_provider).unwrap();

        let read_pair = || {
            let (revision, provider) =
                capture_route_and_provider::<u64>(&reader, "test-route").unwrap();
            (revision, provider.0.accounts.len())
        };
        writer
            .with_sqlite(|conn| {
                use crate::storage::sqlite::SqliteStore;
                conn.execute_batch("BEGIN IMMEDIATE").unwrap();
                SqliteStore::put_conn(conn, "test-route", &json!(2)).unwrap();
                assert_eq!(read_pair(), (1, 0));
                SqliteStore::put_conn(conn, KEY, &serde_json::to_value(new_provider).unwrap())
                    .unwrap();
                assert_eq!(read_pair(), (1, 0));
                conn.execute_batch("COMMIT").unwrap();
            })
            .unwrap();
        assert_eq!(read_pair(), (2, 1));
    }
}
