//! Custody approval is a separate append-only receipt, not a legacy install approval.
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};

use super::super::super::{Book, PermissionSet, KEY};
use super::super::{canonical_sha256, VerifyOfficialTaskInput};
use super::{
    now_utc_ms, target, valid_actor_id, verify_binding, OfficialTaskTarget, Refusal, Registry,
    StageBinding, StageRefusal, StagedOfficialTask,
};
use crate::plugin_package::{artifacts::module_limit, PackageKind};

mod installation;
#[cfg(target_os = "linux")]
pub(crate) use installation::offline as private_install_offline;
pub(crate) use installation::{
    manual_custody_snapshot, PrivateInstallInput, PrivateInstallRefusal,
};
mod revocation;
use revocation::ensure_not_revoked;
pub(crate) use revocation::{
    CustodyReceiptInput, CustodyRevocationRefusal, RevokeOfficialTaskInput,
};

const MAX_STAGE_EVIDENCE_BYTES: i64 = 8192;
const CREATE_APPROVALS: &str = "
    CREATE TABLE IF NOT EXISTS plugin_official_task_approval_v1 (
        plugin_id TEXT NOT NULL,
        version TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK(revision = 1),
        receipt TEXT NOT NULL,
        PRIMARY KEY(plugin_id, version)
    ) WITHOUT ROWID;
";

#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
pub(crate) enum CustodyApprovalRefusal {
    #[error("no staged evidence exists for this official task")]
    NotStaged,
    #[error("the staged evidence does not match the current verified source epoch")]
    StaleCustody,
    #[error("explicit confirmation of the exact staged permissions and evidence is required")]
    ReviewMismatch,
    #[error("custody approval revision changed; immutable receipt was not replaced")]
    RevisionConflict,
    #[error("staged custody bytes or signature no longer match verified evidence")]
    InvalidCustody,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ApproveOfficialTaskInput {
    candidate: VerifyOfficialTaskInput,
    expected_stage_sha256: String,
    expected_permissions_sha256: String,
    expected_approval_revision: u64,
    confirm_permissions: bool,
}

#[derive(Debug, Serialize)]
pub(crate) struct CustodyReview {
    staged: StagedOfficialTask,
    stage_sha256: String,
    permissions: PermissionSet,
    approval_revision: u64,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CustodyApproval {
    approval_revision: u64,
    stage_sha256: String,
    binding: StageBinding,
    approved_by: String,
    approved_at_utc_ms: i64,
}

struct CustodyBytes {
    evidence_json: String,
    archive: Vec<u8>,
    module: Vec<u8>,
}

struct PreparedReview {
    issued: OfficialTaskTarget,
    bytes: CustodyBytes,
    review: CustodyReview,
}

impl Registry<'_> {
    pub(crate) fn review_official_task_custody(
        &self,
        source_id: &str,
        input: VerifyOfficialTaskInput,
    ) -> anyhow::Result<CustodyReview> {
        let prepared = self.prepare_official_custody(source_id, input)?;
        // This is read-only. Catch a concurrent source or key change while
        // presenting the evidence; a subsequent approval still uses its own CAS.
        let current = self.prepare_official_task(source_id, prepared.issued.selected.clone())?;
        anyhow::ensure!(
            current.package.trusted_keys == prepared.issued.package.trusted_keys,
            Refusal::Conflict
        );
        let binding = &prepared.review.staged.binding;
        self.store
            .with_sqlite(|conn| ensure_not_revoked(conn, &binding.plugin_id, &binding.version))
            .ok_or(Refusal::Storage)??;
        Ok(prepared.review)
    }

    pub(crate) fn approve_official_task_custody(
        &self,
        source_id: &str,
        input: ApproveOfficialTaskInput,
        actor: &str,
    ) -> anyhow::Result<CustodyApproval> {
        anyhow::ensure!(valid_actor_id(actor), Refusal::Input);
        anyhow::ensure!(
            input.confirm_permissions
                && canonical_sha256(&input.expected_stage_sha256)
                && canonical_sha256(&input.expected_permissions_sha256),
            CustodyApprovalRefusal::ReviewMismatch
        );
        let prepared = self.prepare_official_custody(source_id, input.candidate)?;
        ensure_review(
            &prepared,
            &input.expected_stage_sha256,
            &input.expected_permissions_sha256,
        )?;
        self.commit_official_custody_approval(prepared, input.expected_approval_revision, actor)
    }

    fn prepare_official_custody(
        &self,
        source_id: &str,
        input: VerifyOfficialTaskInput,
    ) -> anyhow::Result<PreparedReview> {
        let issued = self.prepare_official_task(source_id, input)?;
        let id = &issued.package.plugin_id;
        let version = &issued.package.version;
        let (bytes, approval_revision) = self
            .store
            .with_sqlite(|conn| -> anyhow::Result<_> {
                ensure_not_revoked(conn, id, version)?;
                Ok((
                    load_custody(conn, id, version)?,
                    current_revision(conn, id, version)?,
                ))
            })
            .ok_or(Refusal::Storage)??;
        let staged: StagedOfficialTask = serde_json::from_str(&bytes.evidence_json)
            .map_err(|_| CustodyApprovalRefusal::InvalidCustody)?;
        // A successful verify with another key or newer snapshot is not a
        // renewal of a staged record. The original evidence stays immutable.
        let binding = &staged.binding;
        anyhow::ensure!(
            binding.source_id == issued.package.source_id
                && binding.source_revision == issued.package.source_revision
                && binding.snapshot_revision == issued.package.snapshot_revision
                && binding.catalog_sha256 == issued.package.catalog_sha256
                && binding.plugin_id == *id
                && binding.version == *version
                && binding.release_ref == issued.selected.release_ref
                && binding.archive_sha256 == issued.package.declared_sha256,
            CustodyApprovalRefusal::StaleCustody
        );
        let verified = verify_binding(&issued, &bytes.archive).map_err(|error| {
            if error.downcast_ref::<StageRefusal>().is_some() {
                CustodyApprovalRefusal::InvalidCustody.into()
            } else {
                error
            }
        })?;
        anyhow::ensure!(
            verified.binding == staged.binding && verified.module == bytes.module,
            CustodyApprovalRefusal::InvalidCustody
        );
        let review = CustodyReview {
            stage_sha256: staged.evidence_sha256()?,
            staged,
            permissions: verified.permissions,
            approval_revision,
        };
        Ok(PreparedReview {
            issued,
            bytes,
            review,
        })
    }

    fn commit_official_custody_approval(
        &self,
        prepared: PreparedReview,
        expected_revision: u64,
        actor: &str,
    ) -> anyhow::Result<CustodyApproval> {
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
                let binding = prepared.review.staged.binding;
                let current = target(&book, &binding.source_id, prepared.issued.selected)?;
                anyhow::ensure!(
                    current.package.trusted_keys == prepared.issued.package.trusted_keys
                        && current.package.asset_url == prepared.issued.package.asset_url
                        && current.package.declared_sha256 == binding.archive_sha256
                        && current.package.declared_bytes == binding.archive_bytes,
                    Refusal::Conflict
                );
                let id = &binding.plugin_id;
                let version = &binding.version;
                ensure_not_revoked(&tx, id, version)?;
                // Only the initial 0 -> 1 transition is allowed. A retry
                // never changes or replaces another actor's approval receipt.
                anyhow::ensure!(
                    expected_revision == 0 && current_revision(&tx, id, version)? == 0,
                    CustodyApprovalRefusal::RevisionConflict
                );
                anyhow::ensure!(
                    custody_unchanged(&tx, id, version, &prepared.bytes)?,
                    CustodyApprovalRefusal::InvalidCustody
                );
                let approval = CustodyApproval {
                    approval_revision: 1,
                    stage_sha256: prepared.review.stage_sha256,
                    binding,
                    approved_by: actor.to_owned(),
                    approved_at_utc_ms: now_utc_ms(),
                };
                tx.execute_batch(CREATE_APPROVALS)?;
                tx.execute(
                    "INSERT INTO plugin_official_task_approval_v1
                     (plugin_id, version, revision, receipt) VALUES (?1, ?2, 1, ?3)",
                    params![
                        &approval.binding.plugin_id,
                        &approval.binding.version,
                        serde_json::to_string(&approval)?,
                    ],
                )?;
                tx.commit()?;
                Ok(approval)
            })
            .ok_or(Refusal::Storage)?
    }
}

fn ensure_review(prepared: &PreparedReview, staged: &str, permissions: &str) -> anyhow::Result<()> {
    anyhow::ensure!(
        prepared.review.stage_sha256 == staged
            && prepared.review.staged.binding.permissions_sha256 == permissions,
        CustodyApprovalRefusal::ReviewMismatch
    );
    Ok(())
}

fn load_custody(conn: &Connection, id: &str, version: &str) -> anyhow::Result<CustodyBytes> {
    let table: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master
                       WHERE type='table' AND name='plugin_official_task_custody_v1')",
        [],
        |row| row.get(0),
    )?;
    anyhow::ensure!(table, CustodyApprovalRefusal::NotStaged);
    // Bound each value before it leaves SQLite, even on a corrupt local DB.
    struct RawCustody {
        evidence: Option<String>,
        archive: Option<Vec<u8>>,
        module: Option<Vec<u8>>,
    }
    let raw = conn
        .query_row(
            "SELECT CASE WHEN length(evidence) BETWEEN 1 AND ?3 THEN evidence END,
                    CASE WHEN length(archive) BETWEEN 1 AND ?4 THEN archive END,
                    CASE WHEN length(module) BETWEEN 1 AND ?5 THEN module END
             FROM plugin_official_task_custody_v1 WHERE plugin_id=?1 AND version=?2",
            params![
                id,
                version,
                MAX_STAGE_EVIDENCE_BYTES,
                PackageKind::ScheduledTask.max_bytes() as i64,
                module_limit(PackageKind::ScheduledTask) as i64,
            ],
            |row| {
                Ok(RawCustody {
                    evidence: row.get(0)?,
                    archive: row.get(1)?,
                    module: row.get(2)?,
                })
            },
        )
        .optional()?;
    let raw = raw.ok_or(CustodyApprovalRefusal::NotStaged)?;
    Ok(CustodyBytes {
        evidence_json: raw.evidence.ok_or(CustodyApprovalRefusal::InvalidCustody)?,
        archive: raw.archive.ok_or(CustodyApprovalRefusal::InvalidCustody)?,
        module: raw.module.ok_or(CustodyApprovalRefusal::InvalidCustody)?,
    })
}

fn custody_unchanged(
    tx: &Transaction<'_>,
    id: &str,
    version: &str,
    bytes: &CustodyBytes,
) -> anyhow::Result<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM plugin_official_task_custody_v1
                       WHERE plugin_id=?1 AND version=?2
                       AND evidence=?3 AND archive=?4 AND module=?5)",
        params![
            id,
            version,
            &bytes.evidence_json,
            &bytes.archive,
            &bytes.module
        ],
        |row| row.get(0),
    )?)
}

fn current_revision(conn: &Connection, id: &str, version: &str) -> anyhow::Result<u64> {
    let table: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master
                       WHERE type='table' AND name='plugin_official_task_approval_v1')",
        [],
        |row| row.get(0),
    )?;
    if !table {
        return Ok(0);
    }
    let revision: Option<i64> = conn
        .query_row(
            "SELECT revision FROM plugin_official_task_approval_v1
         WHERE plugin_id=?1 AND version=?2",
            params![id, version],
            |row| row.get(0),
        )
        .optional()?;
    match revision {
        None => Ok(0),
        Some(1) => Ok(1),
        Some(_) => Err(CustodyApprovalRefusal::InvalidCustody.into()),
    }
}

#[cfg(test)]
mod tests;
