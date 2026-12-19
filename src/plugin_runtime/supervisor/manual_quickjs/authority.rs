//! Production `manual_quickjs::Authority` binding private custody installations
//! and active custody receipts to one-shot isolated QuickJS execution grants.
use anyhow::{anyhow, ensure, Context, Result};
use rusqlite::{params, OptionalExtension, Transaction};
use uuid::Uuid;

use super::{now_ms, Authority, Binding, Grant};
use crate::plugin_runtime::limits::TASK_SCRIPT_MAX_BYTES;

pub(super) const CREATE_GRANTS: &str = "
CREATE TABLE IF NOT EXISTS manual_quickjs_grant_v1 (
    grant_id BLOB PRIMARY KEY CHECK(length(grant_id)=16),
    instance_id BLOB NOT NULL CHECK(length(instance_id)=16),
    operator_id BLOB NOT NULL CHECK(length(operator_id)=16),
    installation_id TEXT NOT NULL CHECK(length(installation_id)=36),
    install_revision INTEGER NOT NULL CHECK(install_revision>0),
    plugin_id TEXT NOT NULL,
    version TEXT NOT NULL,
    action TEXT NOT NULL,
    expires_ms INTEGER NOT NULL,
    receipt_sha256 TEXT NOT NULL CHECK(length(receipt_sha256)=64),
    stage_sha256 TEXT NOT NULL CHECK(length(stage_sha256)=64),
    archive_sha256 TEXT NOT NULL CHECK(length(archive_sha256)=64),
    entry_sha256 TEXT NOT NULL CHECK(length(entry_sha256)=64),
    entry_len INTEGER NOT NULL CHECK(entry_len>0),
    permissions_sha256 TEXT NOT NULL CHECK(length(permissions_sha256)=64),
    worker_sha256 BLOB NOT NULL CHECK(length(worker_sha256)=32),
    script_text TEXT NOT NULL
) WITHOUT ROWID";

pub(super) struct IssueGrantInput<'a> {
    pub(super) confirm_execute: bool,
    pub(super) instance: Uuid,
    pub(super) operator: Uuid,
    pub(super) plugin_id: &'a str,
    pub(super) action: &'a str,
    pub(super) ttl_ms: i64,
    pub(super) worker_pin: [u8; 32],
}

fn decode_sha256(hex_str: &str) -> Result<[u8; 32]> {
    let bytes = hex::decode(hex_str).context("invalid sha256 hex")?;
    let arr: [u8; 32] = bytes
        .try_into()
        .map_err(|_| anyhow!("sha256 must be 32 bytes"))?;
    Ok(arr)
}

fn load_live_binding(
    tx: &Transaction<'_>,
    expected_instance: Uuid,
    plugin_id: &str,
    worker_pin: [u8; 32],
) -> Result<(Binding, String)> {
    let snapshot = crate::plugin_package::center::official_task::manual_custody_snapshot(
        tx,
        &expected_instance.to_string(),
        plugin_id,
    )?;
    let entry_len = snapshot.script.len();
    let binding = Binding {
        installation: Uuid::parse_str(&snapshot.installation).context("invalid installation_id")?,
        revision: u64::try_from(snapshot.revision).context("invalid revision")?,
        plugin: plugin_id.to_owned(),
        version: snapshot.version,
        receipt: decode_sha256(&snapshot.receipt)?,
        stage: decode_sha256(&snapshot.stage)?,
        archive: decode_sha256(&snapshot.archive)?,
        entry: decode_sha256(&snapshot.entry)?,
        entry_len,
        permissions: decode_sha256(&snapshot.permissions)?,
        worker: worker_pin,
    };
    Ok((binding, snapshot.script))
}

pub(super) fn issue_grant(tx: &Transaction<'_>, input: &IssueGrantInput<'_>) -> Result<Grant> {
    ensure!(
        input.confirm_execute,
        "explicit operator confirmation required"
    );
    ensure!(
        !input.instance.is_nil() && !input.operator.is_nil(),
        "invalid instance or operator"
    );
    ensure!(
        !input.action.is_empty()
            && input.action.len() <= 128
            && !input.action.chars().any(char::is_control),
        "invalid action"
    );
    ensure!(
        (1..=60_000).contains(&input.ttl_ms),
        "manual grant TTL out of range"
    );
    let (binding, script) =
        load_live_binding(tx, input.instance, input.plugin_id, input.worker_pin)?;
    ensure!(
        (1..=TASK_SCRIPT_MAX_BYTES).contains(&script.len()),
        "stored entry length out of bounds"
    );

    let grant_id = Uuid::new_v4();
    let expires_ms = now_ms()?.saturating_add(input.ttl_ms);
    let entry_hex = hex::encode(binding.entry);

    tx.execute(
        "INSERT INTO manual_quickjs_grant_v1(
            grant_id, instance_id, operator_id, installation_id, install_revision,
            plugin_id, version, action, expires_ms,
            receipt_sha256, stage_sha256, archive_sha256, entry_sha256, entry_len,
            permissions_sha256, worker_sha256, script_text
        ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)",
        params![
            grant_id.as_bytes().as_slice(),
            input.instance.as_bytes().as_slice(),
            input.operator.as_bytes().as_slice(),
            binding.installation.to_string(),
            i64::try_from(binding.revision)?,
            binding.plugin,
            binding.version,
            input.action,
            expires_ms,
            hex::encode(binding.receipt),
            hex::encode(binding.stage),
            hex::encode(binding.archive),
            entry_hex,
            i64::try_from(binding.entry_len)?,
            hex::encode(binding.permissions),
            binding.worker.as_slice(),
            script,
        ],
    )?;

    Ok(Grant {
        id: grant_id,
        instance: input.instance,
        operator: input.operator,
        action: input.action.to_string(),
        expires_ms,
        binding,
    })
}

pub(super) struct PrivateCustodyAuthority;

impl Authority for PrivateCustodyAuthority {
    fn current(&self, tx: &Transaction<'_>, id: Uuid) -> Result<(Grant, Binding)> {
        #[allow(clippy::type_complexity)]
        let (
            instance_bytes,
            operator_bytes,
            installation_id,
            install_revision,
            plugin_id,
            version,
            action,
            expires_ms,
            receipt_sha256,
            stage_sha256,
            archive_sha256,
            entry_sha256,
            entry_len,
            permissions_sha256,
            worker_bytes,
        ): (
            Vec<u8>,
            Vec<u8>,
            String,
            i64,
            String,
            String,
            String,
            i64,
            String,
            String,
            String,
            String,
            i64,
            String,
            Vec<u8>,
        ) = tx
            .query_row(
                "SELECT instance_id, operator_id, installation_id, install_revision,
                        plugin_id, version, action, expires_ms,
                        receipt_sha256, stage_sha256, archive_sha256, entry_sha256, entry_len,
                        permissions_sha256, worker_sha256
                 FROM manual_quickjs_grant_v1 WHERE grant_id=?1",
                params![id.as_bytes().as_slice()],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                        row.get(8)?,
                        row.get(9)?,
                        row.get(10)?,
                        row.get(11)?,
                        row.get(12)?,
                        row.get(13)?,
                        row.get(14)?,
                    ))
                },
            )
            .optional()?
            .context("manual grant not found")?;

        let instance = Uuid::from_slice(&instance_bytes)?;
        let operator = Uuid::from_slice(&operator_bytes)?;
        let worker: [u8; 32] = worker_bytes
            .try_into()
            .map_err(|_| anyhow!("invalid worker_sha256"))?;

        let grant_binding = Binding {
            installation: Uuid::parse_str(&installation_id)?,
            revision: u64::try_from(install_revision)?,
            plugin: plugin_id.clone(),
            version,
            receipt: decode_sha256(&receipt_sha256)?,
            stage: decode_sha256(&stage_sha256)?,
            archive: decode_sha256(&archive_sha256)?,
            entry: decode_sha256(&entry_sha256)?,
            entry_len: usize::try_from(entry_len)?,
            permissions: decode_sha256(&permissions_sha256)?,
            worker,
        };

        let grant = Grant {
            id,
            instance,
            operator,
            action,
            expires_ms,
            binding: grant_binding,
        };

        let (live_binding, _) = load_live_binding(tx, instance, &plugin_id, worker)?;
        Ok((grant, live_binding))
    }

    fn entry(&self, tx: &Transaction<'_>, binding: &Binding) -> Result<String> {
        let entry_hex = hex::encode(binding.entry);
        let script: String = tx
            .query_row(
                "SELECT script_text FROM manual_quickjs_grant_v1
                 WHERE installation_id=?1 AND install_revision=?2 AND entry_sha256=?3 AND entry_len=?4
                 LIMIT 1",
                params![
                    binding.installation.to_string(),
                    i64::try_from(binding.revision)?,
                    entry_hex,
                    i64::try_from(binding.entry_len)?,
                ],
                |row| row.get(0),
            )
            .optional()?
            .context("manual entry script not found")?;
        Ok(script)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unavailable_real_authority_cannot_issue_grant() {
        let mut db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(CREATE_GRANTS).unwrap();
        let tx = db.transaction().unwrap();
        let request = IssueGrantInput {
            confirm_execute: true,
            instance: Uuid::new_v4(),
            operator: Uuid::new_v4(),
            plugin_id: "missing",
            action: "inspect",
            ttl_ms: 1000,
            worker_pin: [1; 32],
        };
        assert!(issue_grant(&tx, &request).is_err());
        assert_eq!(
            tx.query_row("SELECT COUNT(*) FROM manual_quickjs_grant_v1", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
}
