//! Read-only crosswalk between the provider account menu and check-in ledger.
//! Selection, batch runs, plans and occurrences continue to use enrollment IDs.
use crate::plugin_package::{
    account_registry::Account,
    checkin::{mapping_for_view, ProviderAccountMapping},
    provider_accounts::{AccountDisplayProfile, ProviderAccounts, Status},
};
use crate::storage::FileStore;
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Serialize)]
pub(super) struct DirectoryRow {
    provider_account_id: String,
    tenant_id: String,
    provider: String,
    pub(super) plugin_id: String,
    label: Option<String>,
    generation: u64,
    revision: u64,
    status: Status,
    pub(super) binding_state: &'static str,
    pub(super) checkin_account_id: Option<String>,
}

impl DirectoryRow {
    /// A current display label is not historical identity or execution authority.
    /// Only the source-lock-checked enrollment is allowed to own this label.
    pub(super) fn into_enrollment_label(self) -> Option<(String, String)> {
        Some((self.checkin_account_id?, self.label?))
    }
}

type Snapshot = (Vec<DirectoryRow>, BTreeMap<String, ProviderAccountMapping>);

pub(super) fn snapshot(
    store: &FileStore,
    data_dir: &Path,
    enrollments: &[Account],
    now: u64,
) -> anyhow::Result<Snapshot> {
    snapshot_with_profiles(store, data_dir, enrollments, now, None)
}

/// Only the admin check-in directory opts in to current saved identities.
/// History and shared read models must not acquire names/emails implicitly.
pub(super) fn snapshot_with_profiles(
    store: &FileStore,
    data_dir: &Path,
    enrollments: &[Account],
    now: u64,
    mut profiles: Option<&mut Vec<AccountDisplayProfile>>,
) -> anyhow::Result<Snapshot> {
    let by_id: BTreeMap<_, _> = enrollments.iter().map(|e| (e.id.as_str(), e)).collect();
    // list() reads and validates the book once, including uniqueness of each
    // enrollment binding. No token material, session challenge, network or writes.
    let providers = ProviderAccounts::new(store, data_dir.to_path_buf())?;
    let accounts = providers.list(now)?;
    let mut rows = Vec::with_capacity(accounts.len());
    let mut mappings = BTreeMap::new();
    for account in accounts {
        if let Some(output) = profiles.as_mut() {
            if let Some(profile) = providers.display_profile(&account) {
                output.push(profile);
            }
        }
        let lock = account.source_lock();
        let target = account.pre_enroll_account_id();
        let exact = target
            .and_then(|id| by_id.get(id))
            .filter(|e| &e.source_lock == lock);
        let binding_state = match (target, exact) {
            (_, Some(_)) => "linked",
            (None, _) => "unlinked",
            _ => "mismatch",
        };
        if let Some(enrollment) = exact {
            if let Some(mapping) =
                mapping_for_view(&account, lock.id(), lock.version(), lock.archive_sha256())
            {
                mappings.insert(enrollment.id.clone(), mapping);
            }
        }
        rows.push(DirectoryRow {
            provider_account_id: account.id().to_owned(),
            tenant_id: account.tenant_id().to_owned(),
            provider: account.provider().to_owned(),
            plugin_id: lock.id().to_owned(),
            label: account.label().map(str::to_owned),
            generation: account.generation(),
            revision: account.usage_revision(),
            status: account.status(),
            binding_state,
            checkin_account_id: exact.map(|e| e.id.clone()),
        });
    }
    Ok((rows, mappings))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_package::{
        account_registry::Registry,
        provider_accounts::{ActionInput, CreateInput, InitialDisplay},
        source_match::source_locks::Lock,
    };
    use serde_json::json;

    fn fixture_lock(catalog_hash: &str) -> Lock {
        serde_json::from_value(json!({
            "id": "agent2api-wasm-demo", "version": "1.0.0", "target": "wasm32-unknown-unknown",
            "catalog_sha256": catalog_hash.repeat(64), "archive_sha256": "a".repeat(64),
            "archive_bytes": 10
        }))
        .unwrap()
    }

    #[test]
    fn added_accounts_are_visible_before_enrollment_and_never_inferred_from_names() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileStore::open(dir.path().to_path_buf()).unwrap();
        let providers = ProviderAccounts::new(&store, dir.path().to_owned()).unwrap();
        let enrollments = Registry::new(&store).unwrap();
        let create = |tenant: &str| {
            providers
                .create_gated(
                    CreateInput {
                        tenant_id: Some(tenant.to_owned()),
                        channel_id: String::new(),
                        provider: "demo".into(),
                        source_lock: fixture_lock("b"),
                        pre_enroll_account_id: None,
                    },
                    None,
                    "fixture-admin".into(),
                    100,
                    true,
                    InitialDisplay {
                        label: Some("same label".into()),
                        ..Default::default()
                    },
                )
                .unwrap()
        };
        let action = |revision| ActionInput {
            expected_revision: revision,
            actor: "fixture-admin".into(),
        };
        let first = create("one");
        let second = create("two");
        let (rows, mappings) = snapshot(&store, dir.path(), &[], 101).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(mappings.is_empty());
        assert!(rows.iter().all(|row| row.binding_state == "unlinked"
            && row.checkin_account_id.is_none()
            && row.label.as_deref() == Some("same label")
            && row.status == Status::PendingLogin));
        assert!(enrollments.list().unwrap().is_empty());

        let linked = providers
            .link_private_catalog(first.id(), "demo", action(first.usage_revision()), 102)
            .unwrap();
        let mut enroll = enrollments.list().unwrap();
        let eid = linked.pre_enroll_account_id().unwrap();
        let (rows, mappings) = snapshot(&store, dir.path(), &enroll, 103).unwrap();
        assert!(
            mappings.is_empty(),
            "pending login is not execution authority"
        );
        let row = rows
            .iter()
            .find(|r| r.provider_account_id == first.id())
            .unwrap();
        assert_eq!(row.checkin_account_id.as_deref(), Some(eid));
        assert_eq!(row.binding_state, "linked");
        assert_eq!(row.tenant_id, "one");
        let other = rows
            .iter()
            .find(|r| r.provider_account_id == second.id())
            .unwrap();
        assert_eq!(other.tenant_id, "two");
        assert!(other.checkin_account_id.is_none());
        assert_eq!(
            serde_json::to_value(row).unwrap(),
            json!({
                "provider_account_id": first.id(), "tenant_id": "one", "provider": "demo",
                "plugin_id": "agent2api-wasm-demo", "label": "same label",
                "revision": linked.usage_revision(), "generation": linked.generation(),
                "status":"pending_login", "binding_state":"linked", "checkin_account_id":eid
            })
        );

        assert_eq!(
            rows.into_iter()
                .filter_map(DirectoryRow::into_enrollment_label)
                .collect::<Vec<_>>(),
            vec![(eid.to_owned(), "same label".to_owned())]
        );

        // Same package id/version/archive hash is insufficient when other lock
        // evidence differs, including a catalog hash from a different release.
        enroll[0].source_lock = fixture_lock("c");
        let (rows, mappings) = snapshot(&store, dir.path(), &enroll, 104).unwrap();
        let stale = rows
            .iter()
            .find(|r| r.provider_account_id == first.id())
            .unwrap();
        assert_eq!(stale.binding_state, "mismatch");
        assert!(stale.checkin_account_id.is_none() && mappings.is_empty());

        providers
            .remove("one", first.id(), action(linked.usage_revision()), 105)
            .unwrap();
        let (rows, mappings) =
            snapshot(&store, dir.path(), &enrollments.list().unwrap(), 106).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].provider_account_id, second.id());
        assert!(mappings.is_empty());
        assert!(store.list("plugin_checkin:v1:ledger:").unwrap().is_empty());
    }
}
