//! Explicit denial for an immutable v1 custody receipt. No source fetch or runtime registration.
use sha2::{Digest, Sha256};

use super::{
    canonical_sha256, current_revision, now_utc_ms, valid_actor_id, Book, Connection,
    CustodyApproval, OptionalExtension, Refusal, Registry, Transaction, TransactionBehavior, KEY,
};
use crate::plugin_package::{
    artifacts::module_limit,
    center::{official_task, valid_id_like, valid_key_id, valid_slug_id},
    PackageKind,
};
use rusqlite::params;
use serde::{Deserialize, Serialize};

pub(super) const LEDGER_TABLE: &str = "plugin_official_task_receipt_revocation_v1";
pub(super) const AUTHORITY_TABLE: &str = "plugin_official_task_install_authority_v1";
const MAX_RECEIPT_BYTES: i64 = 8192;
pub(super) const CREATE_REVOCATIONS: &str = "
    CREATE TABLE IF NOT EXISTS plugin_official_task_receipt_revocation_v1 (
        plugin_id TEXT NOT NULL,
        version TEXT NOT NULL,
        approval_revision INTEGER NOT NULL CHECK(approval_revision = 1),
        receipt_sha256 TEXT NOT NULL UNIQUE,
        revision INTEGER NOT NULL CHECK(revision = 1),
        revoked_by TEXT NOT NULL,
        revoked_at_utc_ms INTEGER NOT NULL,
        reason TEXT NOT NULL CHECK(reason IN ('operator_request', 'security_concern')),
        PRIMARY KEY(plugin_id, version, approval_revision)
    ) WITHOUT ROWID;
";

#[derive(Debug, Eq, PartialEq, thiserror::Error)]
pub(crate) enum CustodyRevocationRefusal {
    #[error("no matching official task custody approval receipt")]
    ReceiptNotFound,
    #[error("official task custody receipt or revocation authority is inconsistent")]
    InvalidReceipt,
    #[error("explicit confirmation of the exact current custody receipt is required")]
    ReceiptMismatch,
    #[error("official task custody receipt has been revoked")]
    Revoked,
    #[error("official task custody revocation revision conflict")]
    RevisionConflict,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CustodyReceiptInput {
    pub(super) plugin_id: String,
    pub(super) version: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum RevocationReason {
    OperatorRequest,
    SecurityConcern,
}

impl RevocationReason {
    fn as_db_value(self) -> &'static str {
        match self {
            Self::OperatorRequest => "operator_request",
            Self::SecurityConcern => "security_concern",
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RevokeOfficialTaskInput {
    pub(super) receipt: CustodyReceiptInput,
    pub(super) expected_receipt_sha256: String,
    pub(super) expected_approval_revision: u64,
    pub(super) expected_revocation_revision: u64,
    pub(super) confirm_revocation: bool,
    pub(super) reason: RevocationReason,
}

#[derive(Debug, Serialize)]
pub(crate) struct CustodyRevocationReview {
    pub(super) receipt_sha256: String,
    pub(super) approval_revision: u64,
    pub(super) revocation_revision: u64,
    source_id: String,
    plugin_id: String,
    version: String,
    stage_sha256: String,
    archive_sha256: String,
    publisher_key_sha256: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct CustodyRevocation {
    pub(super) receipt: CustodyRevocationReview,
    revoked_by: String,
    revoked_at_utc_ms: i64,
    reason: RevocationReason,
}

impl Registry<'_> {
    pub(crate) fn review_official_task_revocation(
        &self,
        source_id: &str,
        input: CustodyReceiptInput,
    ) -> anyhow::Result<CustodyRevocationReview> {
        validate_selector(source_id, &input)?;
        self.store
            .with_sqlite(|conn| {
                let tx = Transaction::new_unchecked(conn, TransactionBehavior::Deferred)?;
                let review = review_receipt(&tx, source_id, &input)?;
                tx.commit()?;
                Ok(review)
            })
            .ok_or(Refusal::Storage)?
    }

    pub(crate) fn revoke_official_task_custody(
        &self,
        source_id: &str,
        input: RevokeOfficialTaskInput,
        actor: &str,
    ) -> anyhow::Result<CustodyRevocation> {
        validate_selector(source_id, &input.receipt)?;
        anyhow::ensure!(valid_actor_id(actor), Refusal::Input);
        anyhow::ensure!(
            input.confirm_revocation && canonical_sha256(&input.expected_receipt_sha256),
            CustodyRevocationRefusal::ReceiptMismatch
        );

        self.store
            .with_sqlite(|conn| {
                let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
                let mut receipt = review_receipt(&tx, source_id, &input.receipt)?;
                anyhow::ensure!(
                    receipt.approval_revision == input.expected_approval_revision
                        && receipt.receipt_sha256 == input.expected_receipt_sha256,
                    CustodyRevocationRefusal::ReceiptMismatch
                );
                anyhow::ensure!(
                    receipt.revocation_revision == 0 && input.expected_revocation_revision == 0,
                    CustodyRevocationRefusal::RevisionConflict
                );
                let revoked_at_utc_ms = now_utc_ms();
                tx.execute_batch(CREATE_REVOCATIONS)?;
                tx.execute(
                    "INSERT INTO plugin_official_task_receipt_revocation_v1
                     (plugin_id, version, approval_revision, receipt_sha256, revision,
                      revoked_by, revoked_at_utc_ms, reason)
                     VALUES (?1, ?2, 1, ?3, 1, ?4, ?5, ?6)",
                    params![
                        receipt.plugin_id,
                        receipt.version,
                        receipt.receipt_sha256,
                        actor,
                        revoked_at_utc_ms,
                        input.reason.as_db_value()
                    ],
                )?;
                tx.commit()?;
                receipt.revocation_revision = 1;
                Ok(CustodyRevocation {
                    receipt,
                    revoked_by: actor.to_owned(),
                    revoked_at_utc_ms,
                    reason: input.reason,
                })
            })
            .ok_or(Refusal::Storage)?
    }
}

fn validate_selector(source_id: &str, receipt: &CustodyReceiptInput) -> anyhow::Result<()> {
    anyhow::ensure!(
        valid_slug_id(source_id)
            && valid_id_like(&receipt.plugin_id)
            && official_task::segment(&receipt.version),
        Refusal::Input
    );
    Ok(())
}

pub(super) struct AuthoritativeReceipt {
    pub(super) approval: CustodyApproval,
    pub(super) receipt_sha256: String,
    pub(super) revocation_revision: u64,
}

pub(super) fn authority_book(conn: &Connection) -> anyhow::Result<Book> {
    let raw: String = conn
        .query_row("SELECT value FROM kv WHERE key=?1", [KEY], |row| row.get(0))
        .optional()?
        .ok_or(Refusal::NotFound)?;
    let book: Book = serde_json::from_str(&raw)?;
    book.validate()?;
    Ok(book)
}

fn review_receipt(
    conn: &Connection,
    source_id: &str,
    input: &CustodyReceiptInput,
) -> anyhow::Result<CustodyRevocationReview> {
    let book = authority_book(conn)?;
    let receipt = authoritative_receipt(conn, &book.instance_id, Some(source_id), input)?;
    let binding = receipt.approval.binding;
    Ok(CustodyRevocationReview {
        receipt_sha256: receipt.receipt_sha256,
        approval_revision: receipt.approval.approval_revision,
        revocation_revision: receipt.revocation_revision,
        source_id: binding.source_id,
        plugin_id: binding.plugin_id,
        version: binding.version,
        stage_sha256: receipt.approval.stage_sha256,
        archive_sha256: binding.archive_sha256,
        publisher_key_sha256: binding.publisher_key_sha256,
    })
}

pub(super) fn authoritative_receipt(
    conn: &Connection,
    instance_id: &str,
    source_id: Option<&str>,
    input: &CustodyReceiptInput,
) -> anyhow::Result<AuthoritativeReceipt> {
    let id = &input.plugin_id;
    let version = &input.version;
    anyhow::ensure!(
        current_revision(conn, id, version)? == 1,
        CustodyRevocationRefusal::ReceiptNotFound
    );
    let raw: Option<String> = conn.query_row(
        "SELECT CASE WHEN length(CAST(receipt AS BLOB)) BETWEEN 1 AND ?3 THEN receipt END
         FROM plugin_official_task_approval_v1
         WHERE plugin_id=?1 AND version=?2 AND revision=1",
        params![id, version, MAX_RECEIPT_BYTES],
        |row| row.get(0),
    )?;
    let raw = raw.ok_or(CustodyRevocationRefusal::InvalidReceipt)?;
    let approval: CustodyApproval =
        serde_json::from_str(&raw).map_err(|_| CustodyRevocationRefusal::InvalidReceipt)?;
    let binding = &approval.binding;
    // Only the original owning source can address this receipt. Revoking never
    // requires that the source or its publisher is still trusted or reachable.
    anyhow::ensure!(
        source_id.is_none_or(|source_id| binding.source_id == source_id),
        CustodyRevocationRefusal::ReceiptNotFound
    );
    anyhow::ensure!(
        approval.approval_revision == 1
            && valid_slug_id(&binding.source_id)
            && valid_actor_id(&approval.approved_by)
            && approval.approved_at_utc_ms > 0
            && canonical_sha256(&approval.stage_sha256)
            && binding.plugin_id == *id
            && binding.version == *version
            && binding.source_revision > 0
            && binding.snapshot_revision > 0
            && official_task::segment(&binding.release_ref)
            && valid_key_id(&binding.publisher_key_id)
            && binding.archive_bytes > 0
            && binding.archive_bytes <= PackageKind::ScheduledTask.max_bytes() as u64
            && binding.module_bytes > 0
            && binding.module_bytes <= module_limit(PackageKind::ScheduledTask) as u64
            && [
                &binding.catalog_sha256,
                &binding.archive_sha256,
                &binding.module_sha256,
                &binding.permissions_sha256,
                &binding.publisher_key_sha256,
            ]
            .into_iter()
            .all(|value| canonical_sha256(value)),
        CustodyRevocationRefusal::InvalidReceipt
    );
    let mut hash = Sha256::new();
    hash.update(b"aigx-official-task-revocation-receipt-v1\0");
    hash.update(instance_id.as_bytes());
    hash.update(b"\0");
    hash.update(raw.as_bytes());
    let receipt_sha256 = hex::encode(hash.finalize());
    let revocation_revision = match stored_revocation(conn, id, version)? {
        None => 0,
        Some((1, pin)) if pin == receipt_sha256 => 1,
        Some(_) => return Err(CustodyRevocationRefusal::InvalidReceipt.into()),
    };
    Ok(AuthoritativeReceipt {
        approval,
        receipt_sha256,
        revocation_revision,
    })
}

pub(super) fn table_exists(conn: &Connection, name: &str) -> anyhow::Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [name],
        |row| row.get(0),
    )?)
}

fn stored_revocation(
    conn: &Connection,
    id: &str,
    version: &str,
) -> anyhow::Result<Option<(i64, String)>> {
    if !table_exists(conn, LEDGER_TABLE)? {
        // Legacy approval-only databases can lack the ledger. Once an install
        // authority was initialized, a missing table is a fault, not a clean deny view.
        anyhow::ensure!(
            !table_exists(conn, AUTHORITY_TABLE)?,
            CustodyRevocationRefusal::InvalidReceipt
        );
        return Ok(None);
    }
    Ok(conn
        .query_row(
            "SELECT revision, CASE WHEN length(receipt_sha256)=64 THEN receipt_sha256 ELSE '' END
             FROM plugin_official_task_receipt_revocation_v1
             WHERE plugin_id=?1 AND version=?2 AND approval_revision=1",
            params![id, version],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?)
}

/// Gate the v1 receipt. Consumers doing a positive write must invoke this
/// against their own transaction on the authoritative SQLite DB.
pub(super) fn ensure_not_revoked(conn: &Connection, id: &str, version: &str) -> anyhow::Result<()> {
    anyhow::ensure!(
        stored_revocation(conn, id, version)?.is_none(),
        CustodyRevocationRefusal::Revoked
    );
    Ok(())
}
