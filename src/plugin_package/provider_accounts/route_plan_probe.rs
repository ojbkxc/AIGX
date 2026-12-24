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

// Reject malformed/oversized imported rows without copying them across the
// connection boundary. The provider metadata row can contain sealed login
// session contexts, but never individual sealed credential payload rows.
const MAX_ROUTE_BOOK_BYTES: i64 = 8 * 1024 * 1024;
const MAX_PROVIDER_BOOK_BYTES: i64 = 32 * 1024 * 1024;

pub(in crate::plugin_package) struct PairedStamp {
    route: String,
    provider: String,
}

impl PairedStamp {
    fn read(conn: &rusqlite::Connection, route_key: &str) -> anyhow::Result<Self> {
        anyhow::ensure!(route_key != KEY, Refusal::Input);
        // Both values are owned by one SQLite statement snapshot, even if a
        // separate process can write. Bound copied bytes on import/corruption.
        let (route, provider): (Option<String>, Option<String>) = conn
            .prepare_cached(
                "SELECT
                 (SELECT CASE WHEN length(CAST(value AS BLOB)) <= ?3 THEN value END
                  FROM kv WHERE key = ?1),
                 (SELECT CASE WHEN length(CAST(value AS BLOB)) <= ?4 THEN value END
                  FROM kv WHERE key = ?2)",
            )?
            .query_row(
                rusqlite::params![
                    route_key,
                    KEY,
                    MAX_ROUTE_BOOK_BYTES,
                    MAX_PROVIDER_BOOK_BYTES
                ],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
        Ok(Self {
            route: route.ok_or(Refusal::NotFound)?,
            provider: provider.ok_or(Refusal::NotFound)?,
        })
    }

    fn decode<T: DeserializeOwned>(&self) -> anyhow::Result<(T, ProviderSnapshot)> {
        let route: T = serde_json::from_str(&self.route)?;
        let providers: Book = serde_json::from_str(&self.provider)?;
        providers.validate()?;
        Ok((route, ProviderSnapshot(providers)))
    }

    pub(in crate::plugin_package) fn still_matches(
        &self,
        store: &FileStore,
        route_key: &str,
    ) -> anyhow::Result<bool> {
        store
            .with_sqlite(|conn| self.matches_on_connection(conn, route_key))
            .ok_or(Refusal::Storage)?
    }

    pub(in crate::plugin_package) fn with_current_under_writer<T>(
        &self,
        store: &FileStore,
        route_key: &str,
        observe: impl FnOnce() -> anyhow::Result<T>,
    ) -> anyhow::Result<T> {
        store.test_local_writer_fence(|conn| {
            anyhow::ensure!(
                self.matches_on_connection(conn, route_key)?,
                "durable plugin authority changed before publication"
            );
            // The caller may observe, but must not publish an unguarded cache
            // or perform storage, runner mutations, or acquire/invoke here.
            observe()
        })
    }

    fn matches_on_connection(
        &self,
        conn: &rusqlite::Connection,
        route_key: &str,
    ) -> anyhow::Result<bool> {
        // Compare against the active database; a prepared read may have used
        // a separate read-only handle. Each compare covers both rows.
        Ok(conn
            .prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM kv WHERE key = ?1 AND value = ?3)
                    AND EXISTS(SELECT 1 FROM kv WHERE key = ?2 AND value = ?4)",
            )?
            .query_row(
                rusqlite::params![route_key, KEY, self.route, self.provider],
                |row| row.get::<_, bool>(0),
            )?)
    }
}

pub(in crate::plugin_package) fn capture_route_and_provider<T: DeserializeOwned>(
    store: &FileStore,
    route_key: &str,
) -> anyhow::Result<(T, ProviderSnapshot)> {
    let stamp = store
        .with_sqlite(|conn| PairedStamp::read(conn, route_key))
        .ok_or(Refusal::Storage)??;
    stamp.decode()
}

pub(in crate::plugin_package) fn hydrate_route_and_provider<T: DeserializeOwned>(
    store: &FileStore,
    route_key: &str,
) -> anyhow::Result<(T, ProviderSnapshot, PairedStamp)> {
    // Must run off the async request path. Borrow the active connection only
    // for its database path, not for copying/parsing both durable rows.
    let path = store
        .with_sqlite(|conn| conn.path().map(PathBuf::from))
        .flatten()
        .filter(|path| !path.as_os_str().is_empty())
        .ok_or(Refusal::Storage)?;
    let reader = rusqlite::Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    let stamp = PairedStamp::read(&reader, route_key)?;
    let (route, providers) = stamp.decode()?;
    Ok((route, providers, stamp))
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
            label: None,
            group: None,
            proxy: None,
            max_concurrent: None,
            max_rpm: None,
            rpm_wait_seconds: None,
            user_agent: None,
            usage_query: None,
            priority: None,
            limiters: None,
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
