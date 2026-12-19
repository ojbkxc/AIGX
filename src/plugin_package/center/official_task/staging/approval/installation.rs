//! Private disabled installation storage, never read by the registry, worker, or scheduler.
use rusqlite::params;

use serde::{Deserialize, Serialize};

use super::super::{StageBinding, MAX_STAGED_RELEASES};
use super::revocation::{
    authoritative_receipt, authority_book, table_exists, AuthoritativeReceipt, CustodyReceiptInput,
    CustodyRevocationRefusal, AUTHORITY_TABLE, CREATE_REVOCATIONS, LEDGER_TABLE,
};
use super::{
    canonical_sha256, custody_unchanged, ensure_review, now_utc_ms, target, valid_actor_id,
    Connection, CustodyApprovalRefusal, OptionalExtension, PermissionSet, PreparedReview, Refusal,
    Registry, Transaction, TransactionBehavior, VerifyOfficialTaskInput,
};

const INSTALL_TABLE: &str = "plugin_official_task_private_install_v1";
const AUDIT_TABLE: &str = "plugin_official_task_private_install_audit_v1";

#[cfg_attr(
    not(test),
    allow(
        dead_code,
        reason = "only separate explicit authority migration initializes tables"
    )
)]
const CREATE_AUTHORITY: &str = "
    CREATE TABLE plugin_official_task_private_install_v1 (
        plugin_id TEXT PRIMARY KEY,
        installation_id TEXT NOT NULL UNIQUE CHECK(length(installation_id)=36),
        revision INTEGER NOT NULL CHECK(revision=1),
        scope TEXT NOT NULL CHECK(scope='private_custody'),
        enabled INTEGER NOT NULL CHECK(enabled=0),
        runtime_authorized INTEGER NOT NULL CHECK(runtime_authorized=0),
        receipt_sha256 TEXT NOT NULL CHECK(length(receipt_sha256)=64),
        stage_sha256 TEXT NOT NULL CHECK(length(stage_sha256)=64),
        binding TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE plugin_official_task_private_install_audit_v1 (
        installation_id TEXT PRIMARY KEY,
        event TEXT NOT NULL CHECK(event='official_task_private_install_committed'),
        revision INTEGER NOT NULL CHECK(revision=1),
        actor TEXT NOT NULL,
        occurred_at_utc_ms INTEGER NOT NULL,
        receipt_sha256 TEXT NOT NULL CHECK(length(receipt_sha256)=64),
        stage_sha256 TEXT NOT NULL CHECK(length(stage_sha256)=64),
        binding TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE plugin_official_task_install_authority_v1 (
        slot INTEGER PRIMARY KEY CHECK(slot=1),
        schema_version INTEGER NOT NULL CHECK(schema_version=1),
        registry_instance_id TEXT NOT NULL CHECK(length(registry_instance_id)=36),
        initialized_by TEXT NOT NULL,
        initialized_at_utc_ms INTEGER NOT NULL
    ) WITHOUT ROWID;
";

#[derive(Debug, Eq, PartialEq, thiserror::Error)]
pub(crate) enum PrivateInstallRefusal {
    #[error("private install authority is not initialized or is inconsistent")]
    AuthorityUnavailable,
    #[error("explicit installation of the exact active custody receipt is required")]
    ReceiptMismatch,
    #[error("private installation revision changed; no record replaced")]
    RevisionConflict,
    #[error("the legacy registry already owns this plugin identity")]
    LegacyOwner,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PrivateInstallInput {
    pub(super) candidate: VerifyOfficialTaskInput,
    pub(super) expected_receipt_sha256: String,
    pub(super) expected_stage_sha256: String,
    pub(super) expected_permissions_sha256: String,
    pub(super) expected_approval_revision: u64,
    pub(super) expected_install_revision: u64,
    pub(super) confirm_install: bool,
}

struct PreparedInstall {
    custody: PreparedReview,
    expected_receipt_sha256: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct PrivateInstallation {
    pub(super) installation_id: String,
    revision: u64,
    scope: &'static str,
    enabled: bool,
    runtime_authorized: bool,
    receipt_sha256: String,
    stage_sha256: String,
    binding: StageBinding,
}

#[derive(Debug, Serialize)]
pub(crate) struct PrivateInstallReview {
    receipt_sha256: String,
    stage_sha256: String,
    approval_revision: u64,
    pub(super) install_revision: i64,
    binding: StageBinding,
    permissions: PermissionSet,
}

impl Registry<'_> {
    /// This view and the install CAS use the same authoritative custody checks.
    pub(crate) fn review_private_official_task_install(
        &self,
        source_id: &str,
        candidate: VerifyOfficialTaskInput,
    ) -> anyhow::Result<PrivateInstallReview> {
        let prepared = self.prepare_official_custody(source_id, candidate)?;
        self.store
            .with_sqlite(|conn| {
                let tx = Transaction::new_unchecked(conn, TransactionBehavior::Deferred)?;
                let receipt = current_install_custody(&tx, &prepared)?;
                let binding = prepared.review.staged.binding;
                let stage_sha256 = prepared.review.stage_sha256;
                let installed: Option<(i64, String, String)> = tx
                    .query_row(
                        "SELECT revision, receipt_sha256, stage_sha256
                         FROM plugin_official_task_private_install_v1 WHERE plugin_id=?1",
                        [&binding.plugin_id],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                    )
                    .optional()?;
                let install_revision = match installed {
                    None => 0,
                    Some((1, pin, stage))
                        if pin == receipt.receipt_sha256 && stage == stage_sha256 =>
                    {
                        1
                    }
                    Some(_) => return Err(PrivateInstallRefusal::RevisionConflict.into()),
                };
                tx.commit()?;
                Ok(PrivateInstallReview {
                    receipt_sha256: receipt.receipt_sha256,
                    stage_sha256,
                    approval_revision: receipt.approval.approval_revision,
                    install_revision,
                    binding,
                    permissions: prepared.review.permissions,
                })
            })
            .ok_or(Refusal::Storage)?
    }

    /// Separate trusted migration; installation never initializes its own authority.
    #[cfg_attr(
        not(test),
        allow(dead_code, reason = "no live bootstrap command in this patch")
    )]
    pub(crate) fn initialize_official_task_private_authority(
        &self,
        actor: &str,
    ) -> anyhow::Result<()> {
        anyhow::ensure!(valid_actor_id(actor), Refusal::Input);
        self.store
            .with_sqlite(|conn| {
                let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
                let book = authority_book(&tx)?;
                if table_exists(&tx, AUTHORITY_TABLE)? {
                    require_ready(&tx, &book.instance_id)?;
                    tx.commit()?;
                    return Ok(());
                }
                // Existing private state without its marker is not a fresh database.
                anyhow::ensure!(
                    !table_exists(&tx, INSTALL_TABLE)? && !table_exists(&tx, AUDIT_TABLE)?,
                    PrivateInstallRefusal::AuthorityUnavailable
                );
                tx.execute_batch(CREATE_REVOCATIONS)?;
                validate_existing_denials(&tx, &book.instance_id)?;
                tx.execute_batch(CREATE_AUTHORITY)?;
                tx.execute(
                    "INSERT INTO plugin_official_task_install_authority_v1
                     (slot, schema_version, registry_instance_id, initialized_by, initialized_at_utc_ms)
                     VALUES (1, 1, ?1, ?2, ?3)",
                    params![book.instance_id, actor, now_utc_ms()],
                )?;
                tx.commit()?;
                Ok(())
            })
            .ok_or(Refusal::Storage)?
    }

    pub(crate) fn install_official_task_privately(
        &self,
        source_id: &str,
        input: PrivateInstallInput,
        actor: &str,
    ) -> anyhow::Result<PrivateInstallation> {
        anyhow::ensure!(valid_actor_id(actor), Refusal::Input);
        let prepared = self.prepare_private_install(source_id, input)?;
        self.commit_private_install(prepared, actor)
    }

    fn prepare_private_install(
        &self,
        source_id: &str,
        input: PrivateInstallInput,
    ) -> anyhow::Result<PreparedInstall> {
        anyhow::ensure!(
            input.confirm_install
                && input.expected_approval_revision == 1
                && canonical_sha256(&input.expected_receipt_sha256)
                && canonical_sha256(&input.expected_stage_sha256)
                && canonical_sha256(&input.expected_permissions_sha256),
            PrivateInstallRefusal::ReceiptMismatch
        );
        anyhow::ensure!(
            input.expected_install_revision == 0,
            PrivateInstallRefusal::RevisionConflict
        );
        // Hash, parse and verify outside the SQLite writer. The exact evidence,
        // ZIP and module are compared again under the grant-fencing transaction.
        let custody = self.prepare_official_custody(source_id, input.candidate)?;
        ensure_review(
            &custody,
            &input.expected_stage_sha256,
            &input.expected_permissions_sha256,
        )?;
        Ok(PreparedInstall {
            custody,
            expected_receipt_sha256: input.expected_receipt_sha256,
        })
    }

    fn commit_private_install(
        &self,
        prepared: PreparedInstall,
        actor: &str,
    ) -> anyhow::Result<PrivateInstallation> {
        anyhow::ensure!(valid_actor_id(actor), Refusal::Input);
        self.store
            .with_sqlite(|conn| {
                let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
                let receipt = current_install_custody(&tx, &prepared.custody)?;
                anyhow::ensure!(
                    receipt.receipt_sha256 == prepared.expected_receipt_sha256,
                    PrivateInstallRefusal::ReceiptMismatch
                );
                let stage_sha256 = prepared.custody.review.stage_sha256;
                let stage = prepared.custody.review.staged.binding;
                let record = PrivateInstallation {
                    installation_id: uuid::Uuid::new_v4().to_string(),
                    revision: 1,
                    scope: "private_custody",
                    enabled: false,
                    runtime_authorized: false,
                    receipt_sha256: receipt.receipt_sha256,
                    stage_sha256,
                    binding: stage,
                };
                insert_disabled_with_audit(&tx, &record, actor)?;
                tx.commit()?;
                Ok(record)
            })
            .ok_or(Refusal::Storage)?
    }
}

fn current_install_custody(
    conn: &Transaction<'_>,
    prepared: &PreparedReview,
) -> anyhow::Result<AuthoritativeReceipt> {
    let issued = &prepared.issued;
    let stage = &prepared.review.staged.binding;
    let book = authority_book(conn)?;
    require_ready(conn, &book.instance_id)?;
    let current = target(&book, &stage.source_id, issued.selected.clone())?;
    anyhow::ensure!(
        current.package.trusted_keys == issued.package.trusted_keys
            && current.package.asset_url == issued.package.asset_url
            && current.package.declared_sha256 == stage.archive_sha256
            && current.package.declared_bytes == stage.archive_bytes,
        Refusal::Conflict
    );
    anyhow::ensure!(
        !book.installs.contains_key(&stage.plugin_id),
        PrivateInstallRefusal::LegacyOwner
    );
    let selector = CustodyReceiptInput {
        plugin_id: stage.plugin_id.clone(),
        version: stage.version.clone(),
    };
    let receipt =
        authoritative_receipt(conn, &book.instance_id, Some(&stage.source_id), &selector)?;
    anyhow::ensure!(
        receipt.revocation_revision == 0,
        CustodyRevocationRefusal::Revoked
    );
    anyhow::ensure!(
        receipt.approval.stage_sha256 == prepared.review.stage_sha256
            && receipt.approval.binding == *stage,
        PrivateInstallRefusal::ReceiptMismatch
    );
    anyhow::ensure!(
        custody_unchanged(conn, &stage.plugin_id, &stage.version, &prepared.bytes)?,
        CustodyApprovalRefusal::InvalidCustody
    );
    Ok(receipt)
}

fn require_ready(conn: &Connection, instance_id: &str) -> anyhow::Result<()> {
    for name in [AUTHORITY_TABLE, LEDGER_TABLE, INSTALL_TABLE, AUDIT_TABLE] {
        anyhow::ensure!(
            table_exists(conn, name)?,
            PrivateInstallRefusal::AuthorityUnavailable
        );
    }
    let identity: Option<String> = conn
        .query_row(
            "SELECT registry_instance_id FROM plugin_official_task_install_authority_v1
             WHERE slot=1 AND schema_version=1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    anyhow::ensure!(
        identity.as_deref() == Some(instance_id),
        PrivateInstallRefusal::AuthorityUnavailable
    );
    Ok(())
}

#[cfg_attr(
    not(test),
    allow(
        dead_code,
        reason = "only separate explicit authority migration checks old denials"
    )
)]
fn validate_existing_denials(conn: &Connection, instance_id: &str) -> anyhow::Result<()> {
    let mut listed = conn.prepare(
        "SELECT plugin_id, version FROM plugin_official_task_receipt_revocation_v1
         ORDER BY plugin_id, version LIMIT ?1",
    )?;
    let mut rows = listed.query([MAX_STAGED_RELEASES + 1])?;
    let mut count = 0;
    while let Some(row) = rows.next()? {
        count += 1;
        anyhow::ensure!(
            count <= MAX_STAGED_RELEASES,
            PrivateInstallRefusal::AuthorityUnavailable
        );
        let selector = CustodyReceiptInput {
            plugin_id: row.get(0)?,
            version: row.get(1)?,
        };
        let receipt = authoritative_receipt(conn, instance_id, None, &selector)?;
        anyhow::ensure!(
            receipt.revocation_revision == 1,
            PrivateInstallRefusal::AuthorityUnavailable
        );
    }
    Ok(())
}

fn insert_disabled_with_audit(
    tx: &Transaction<'_>,
    record: &PrivateInstallation,
    actor: &str,
) -> anyhow::Result<()> {
    let binding = serde_json::to_string(&record.binding)?;
    let created = tx.execute(
        "INSERT INTO plugin_official_task_private_install_v1
         (plugin_id, installation_id, revision, scope, enabled, runtime_authorized,
          receipt_sha256, stage_sha256, binding)
         VALUES (?1, ?2, 1, 'private_custody', 0, 0, ?3, ?4, ?5)
         ON CONFLICT(plugin_id) DO NOTHING",
        params![
            record.binding.plugin_id,
            record.installation_id,
            record.receipt_sha256,
            record.stage_sha256,
            binding,
        ],
    )?;
    anyhow::ensure!(created == 1, PrivateInstallRefusal::RevisionConflict);
    tx.execute(
        "INSERT INTO plugin_official_task_private_install_audit_v1
         (installation_id, event, revision, actor, occurred_at_utc_ms,
          receipt_sha256, stage_sha256, binding)
         VALUES (?1, 'official_task_private_install_committed', 1, ?2, ?3, ?4, ?5, ?6)",
        params![
            record.installation_id,
            actor,
            now_utc_ms(),
            record.receipt_sha256,
            record.stage_sha256,
            binding,
        ],
    )?;
    Ok(())
}

/// Authoritative, read-only snapshot for the dormant one-shot admission adapter.
/// An active snapshot is never permission to issue or run an action by itself.
#[allow(dead_code)]
pub(crate) struct ManualCustodySnapshot {
    pub(crate) installation: String,
    pub(crate) revision: i64,
    pub(crate) receipt: String,
    pub(crate) stage: String,
    pub(crate) version: String,
    pub(crate) archive: String,
    pub(crate) entry: String,
    pub(crate) permissions: String,
    pub(crate) script: String,
}

#[allow(dead_code)]
pub(crate) fn manual_custody_snapshot(
    tx: &Transaction<'_>,
    instance: &str,
    plugin: &str,
) -> anyhow::Result<ManualCustodySnapshot> {
    let book = authority_book(tx)?;
    anyhow::ensure!(
        book.instance_id == instance,
        PrivateInstallRefusal::AuthorityUnavailable
    );
    require_ready(tx, instance)?;
    anyhow::ensure!(
        !book.installs.contains_key(plugin),
        PrivateInstallRefusal::LegacyOwner
    );
    let (installation,revision,receipt,stage,serialized): (String,i64,String,String,String) =
        tx.query_row("SELECT i.installation_id,i.revision,i.receipt_sha256,i.stage_sha256,i.binding
         FROM plugin_official_task_private_install_v1 i
         JOIN plugin_official_task_private_install_audit_v1 a USING(installation_id)
         WHERE i.plugin_id=?1 AND i.revision=1 AND i.scope='private_custody' AND i.enabled=0
           AND i.runtime_authorized=0 AND a.event='official_task_private_install_committed'
           AND a.revision=i.revision AND a.binding=i.binding AND a.receipt_sha256=i.receipt_sha256
           AND a.stage_sha256=i.stage_sha256 AND length(CAST(i.binding AS BLOB)) BETWEEN 1 AND 8192",
         [plugin], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))?;
    let binding: StageBinding = serde_json::from_str(&serialized)?;
    let selector = CustodyReceiptInput {
        plugin_id: plugin.to_owned(),
        version: binding.version.clone(),
    };
    let live = authoritative_receipt(tx, instance, Some(&binding.source_id), &selector)?;
    anyhow::ensure!(
        live.revocation_revision == 0,
        CustodyRevocationRefusal::Revoked
    );
    anyhow::ensure!(
        live.receipt_sha256 == receipt
            && live.approval.stage_sha256 == stage
            && live.approval.binding == binding,
        PrivateInstallRefusal::ReceiptMismatch
    );
    let selected = VerifyOfficialTaskInput {
        plugin_id: plugin.to_owned(),
        version: binding.version.clone(),
        release_ref: binding.release_ref.clone(),
        archive_sha256: binding.archive_sha256.clone(),
        expected_source_revision: binding.source_revision,
        expected_snapshot_revision: binding.snapshot_revision,
        expected_catalog_sha256: binding.catalog_sha256.clone(),
    };
    let issued = target(&book, &binding.source_id, selected)?;
    let bytes = super::load_custody(tx, plugin, &binding.version)?;
    let staged: super::StagedOfficialTask = serde_json::from_str(&bytes.evidence_json)?;
    let verified = super::verify_binding(&issued, &bytes.archive)?;
    anyhow::ensure!(
        staged.evidence_sha256()? == stage
            && staged.binding == binding
            && verified.binding == binding
            && verified.module == bytes.module,
        CustodyApprovalRefusal::InvalidCustody
    );
    Ok(ManualCustodySnapshot {
        installation,
        revision,
        receipt,
        stage,
        version: binding.version,
        archive: binding.archive_sha256,
        entry: binding.module_sha256,
        permissions: binding.permissions_sha256,
        script: String::from_utf8(bytes.module)?,
    })
}

#[cfg(test)]
mod tests;
