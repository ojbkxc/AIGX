//! Immutable, Stage-only official task custody in the local plugin SQLite DB.
//! This table is not the approval book or the runtime artifact store.
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::super::{
    now_utc_ms, valid_actor_id, verify_package_bytes, Book, PackageInspection, PermissionSet,
    Refusal, Registry, KEY,
};
use super::{target, OfficialTaskTarget, SignatureState, VerificationState};

mod approval;
#[cfg(target_os = "linux")]
pub(crate) use approval::private_install_offline;
pub(crate) use approval::{
    manual_custody_snapshot, ApproveOfficialTaskInput, CustodyApprovalRefusal, CustodyReceiptInput,
    CustodyRevocationRefusal, PrivateInstallInput, PrivateInstallRefusal, RevokeOfficialTaskInput,
};

const MAX_STAGED_RELEASES: i64 = 128;
const MAX_STAGED_BYTES: i64 = 32 * 1024 * 1024;

const CREATE_CUSTODY: &str = "
    CREATE TABLE IF NOT EXISTS plugin_official_task_custody_v1 (
        plugin_id TEXT NOT NULL,
        version TEXT NOT NULL,
        evidence TEXT NOT NULL,
        archive BLOB NOT NULL,
        module BLOB NOT NULL,
        PRIMARY KEY(plugin_id, version)
    ) WITHOUT ROWID;
";

#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
pub(crate) enum StageRefusal {
    #[error("the exact official archive and publisher signature did not pass verification")]
    InvalidProof,
    #[error("this release is already staged under another source or snapshot epoch")]
    AlreadyStagedAtOtherEpoch,
    #[error("official task custody limit reached; staging is paused")]
    Capacity,
    #[error("official task custody evidence is inconsistent")]
    Inconsistent,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Provenance {
    A2aTaskPublisherBoundV1,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct StageBinding {
    format: Provenance,
    source_id: String,
    source_revision: u64,
    snapshot_revision: u64,
    catalog_sha256: String,
    plugin_id: String,
    version: String,
    release_ref: String,
    archive_sha256: String,
    archive_bytes: u64,
    module_sha256: String,
    module_bytes: u64,
    publisher_key_id: String,
    publisher_key_sha256: String,
    permissions_sha256: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct StagedOfficialTask {
    binding: StageBinding,
    staged_by: String,
    staged_at_utc_ms: i64,
}

impl StagedOfficialTask {
    pub(crate) fn evidence_sha256(&self) -> anyhow::Result<String> {
        let mut digest = Sha256::new();
        digest.update(b"aigx-official-task-staged-evidence-v1\0");
        digest.update(serde_json::to_vec(self)?);
        Ok(hex::encode(digest.finalize()))
    }
}

struct VerifiedCustody {
    binding: StageBinding,
    module: Vec<u8>,
    permissions: PermissionSet,
}

fn verify_binding(issued: &OfficialTaskTarget, archive: &[u8]) -> anyhow::Result<VerifiedCustody> {
    let PackageInspection {
        preview,
        module_bytes,
        publisher,
    } = verify_package_bytes(&issued.package, archive)?;
    anyhow::ensure!(
        preview.verification_state == VerificationState::Verified
            && preview.signature_state == SignatureState::Verified,
        StageRefusal::InvalidProof
    );
    let module = module_bytes.ok_or(StageRefusal::InvalidProof)?;
    let publisher = publisher.ok_or(StageRefusal::InvalidProof)?;
    let permissions = preview.permissions.ok_or(StageRefusal::InvalidProof)?;
    let binding = StageBinding {
        format: Provenance::A2aTaskPublisherBoundV1,
        source_id: preview.source_id,
        source_revision: preview.source_revision,
        snapshot_revision: preview.snapshot_revision,
        catalog_sha256: preview.catalog_sha256,
        plugin_id: preview.plugin_id,
        version: preview.version,
        release_ref: issued.selected.release_ref.clone(),
        archive_sha256: preview.archive_sha256.ok_or(StageRefusal::InvalidProof)?,
        archive_bytes: preview.archive_bytes.ok_or(StageRefusal::InvalidProof)?,
        module_sha256: preview.module_sha256.ok_or(StageRefusal::InvalidProof)?,
        module_bytes: preview.module_bytes.ok_or(StageRefusal::InvalidProof)?,
        publisher_key_id: publisher.key_id,
        publisher_key_sha256: publisher.public_key_sha256,
        permissions_sha256: preview
            .permissions_digest
            .ok_or(StageRefusal::InvalidProof)?,
    };
    Ok(VerifiedCustody {
        binding,
        module,
        permissions,
    })
}

impl Registry<'_> {
    pub(crate) fn stage_official_task(
        &self,
        issued: OfficialTaskTarget,
        archive: &[u8],
        actor: &str,
    ) -> anyhow::Result<StagedOfficialTask> {
        anyhow::ensure!(valid_actor_id(actor), Refusal::Input);
        // Complete parsing, hashing and signature verification before locking SQLite.
        let VerifiedCustody {
            binding, module, ..
        } = verify_binding(&issued, archive)?;

        // Same SQLite connection/transaction reads the authoritative source
        // Book and creates/checks the immutable custody record with both BLOBs.
        // No FileStore accessor may be called again inside this transaction.
        self.store
            .with_sqlite(|conn| {
                let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
                let raw: String = tx
                    .query_row("SELECT value FROM kv WHERE key = ?1", [KEY], |row| {
                        row.get(0)
                    })
                    .optional()?
                    .ok_or(Refusal::NotFound)?;
                let book: Book = serde_json::from_str(&raw)?;
                book.validate()?;
                let current = target(&book, &binding.source_id, issued.selected)?;
                anyhow::ensure!(
                    current.package.asset_url == issued.package.asset_url
                        && current.package.declared_sha256 == binding.archive_sha256
                        && current.package.declared_bytes == binding.archive_bytes
                        && current.package.trusted_keys == issued.package.trusted_keys,
                    Refusal::Conflict
                );
                tx.execute_batch(CREATE_CUSTODY)?;
                let staged = stage_bytes(&tx, binding, archive, &module, actor)?;
                tx.commit()?;
                Ok(staged)
            })
            .ok_or(Refusal::Storage)?
    }
}

fn stage_bytes(
    tx: &Transaction<'_>,
    binding: StageBinding,
    archive: &[u8],
    module: &[u8],
    actor: &str,
) -> anyhow::Result<StagedOfficialTask> {
    anyhow::ensure!(
        binding.archive_bytes == archive.len() as u64
            && binding.module_bytes == module.len() as u64,
        StageRefusal::InvalidProof
    );
    // BLOB comparison is evaluated in SQLite. An identical retry does not
    // copy out, replace, or store another copy of the retained archive/module.
    let previous: Option<(String, bool, bool)> = tx
        .query_row(
            "SELECT evidence, archive = ?3, module = ?4
             FROM plugin_official_task_custody_v1 WHERE plugin_id = ?1 AND version = ?2",
            params![&binding.plugin_id, &binding.version, archive, module],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    if let Some((evidence, archive_equal, module_equal)) = previous {
        let old: StagedOfficialTask =
            serde_json::from_str(&evidence).map_err(|_| StageRefusal::Inconsistent)?;
        anyhow::ensure!(
            old.binding.plugin_id == binding.plugin_id && old.binding.version == binding.version,
            StageRefusal::Inconsistent
        );
        anyhow::ensure!(
            old.binding.archive_sha256 == binding.archive_sha256
                && old.binding.module_sha256 == binding.module_sha256,
            Refusal::VersionEvidenceConflict
        );
        anyhow::ensure!(archive_equal && module_equal, StageRefusal::Inconsistent);
        anyhow::ensure!(
            old.binding == binding,
            StageRefusal::AlreadyStagedAtOtherEpoch
        );
        return Ok(old);
    }

    let (records, retained_bytes): (i64, i64) = tx.query_row(
        "SELECT COUNT(*), COALESCE(SUM(length(archive) + length(module)), 0)
         FROM plugin_official_task_custody_v1",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let added = (archive.len() as i64).saturating_add(module.len() as i64);
    anyhow::ensure!(
        has_capacity(records, retained_bytes, added),
        StageRefusal::Capacity
    );
    let staged = StagedOfficialTask {
        binding,
        staged_by: actor.to_owned(),
        staged_at_utc_ms: now_utc_ms(),
    };
    tx.execute(
        "INSERT INTO plugin_official_task_custody_v1 (plugin_id, version, evidence, archive, module)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            &staged.binding.plugin_id,
            &staged.binding.version,
            serde_json::to_string(&staged)?,
            archive,
            module,
        ],
    )?;
    Ok(staged)
}

fn has_capacity(records: i64, retained_bytes: i64, added: i64) -> bool {
    (0..MAX_STAGED_RELEASES).contains(&records)
        && retained_bytes >= 0
        && added > 0
        && retained_bytes.saturating_add(added) <= MAX_STAGED_BYTES
}

#[cfg(test)]
#[test]
fn custody_quotas_fail_closed_without_an_eviction_path() {
    assert!(has_capacity(
        MAX_STAGED_RELEASES - 1,
        MAX_STAGED_BYTES - 1,
        1
    ));
    assert!(!has_capacity(MAX_STAGED_RELEASES, 0, 1));
    assert!(!has_capacity(0, MAX_STAGED_BYTES, 1));
    assert!(!has_capacity(0, i64::MAX, 1));
    assert!(!has_capacity(0, -1, 1));
}
