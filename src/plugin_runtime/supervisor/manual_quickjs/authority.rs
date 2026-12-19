//! Production `manual_quickjs::Authority` binding private custody installations
//! and active custody receipts to one-shot isolated QuickJS execution grants.
use anyhow::{anyhow, ensure, Context, Result};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::Deserialize;
use sha2::{Digest, Sha256};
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

#[derive(Deserialize)]
struct StoredStageBinding {
    plugin_id: String,
    version: String,
    archive_sha256: String,
    module_sha256: String,
    module_bytes: u64,
    permissions_sha256: String,
}

pub(super) struct IssueGrantInput<'a> {
    pub(super) confirm_execute: bool,
    pub(super) instance: Uuid,
    pub(super) operator: Uuid,
    pub(super) plugin_id: &'a str,
    pub(super) action: &'a str,
    pub(super) ttl_ms: i64,
    pub(super) worker_pin: [u8; 32],
    pub(super) script_text: &'a str,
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
) -> Result<(Binding, String, String, String, String, String)> {
    let registry_instance_id: String = tx
        .query_row(
            "SELECT registry_instance_id FROM plugin_official_task_install_authority_v1 WHERE slot=1",
            [],
            |row| row.get(0),
        )
        .optional()?
        .context("private install authority is not initialized")?;
    let instance_uuid =
        Uuid::parse_str(&registry_instance_id).context("invalid registry_instance_id")?;
    ensure!(
        instance_uuid == expected_instance,
        "instance mismatch with install authority"
    );

    let (installation_id, revision, receipt_sha256, stage_sha256, binding_json): (
        String,
        i64,
        String,
        String,
        String,
    ) = tx
        .query_row(
            "SELECT installation_id, revision, receipt_sha256, stage_sha256, binding
             FROM plugin_official_task_private_install_v1
             WHERE plugin_id=?1 AND scope='private_custody' AND enabled=0 AND runtime_authorized=0",
            params![plugin_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .optional()?
        .context("private custody installation not found")?;

    let active_receipt: Option<String> = tx
        .query_row(
            "SELECT receipt_sha256 FROM plugin_official_task_custody_authority_v1
             WHERE plugin_id=?1 AND status='active'",
            params![plugin_id],
            |row| row.get(0),
        )
        .optional()?;
    ensure!(
        active_receipt.as_deref() == Some(receipt_sha256.as_str()),
        "custody receipt is not active"
    );

    let revoked: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM plugin_official_task_custody_revocations_v1 WHERE receipt_sha256=?1",
            params![receipt_sha256],
            |row| row.get(0),
        )
        .optional()?;
    ensure!(revoked.is_none(), "custody receipt is revoked");

    let stored: StoredStageBinding =
        serde_json::from_str(&binding_json).context("invalid stored stage binding")?;
    ensure!(stored.plugin_id == plugin_id, "plugin_id mismatch");

    let entry_len = usize::try_from(stored.module_bytes).context("entry_len overflow")?;
    let binding = Binding {
        installation: Uuid::parse_str(&installation_id).context("invalid installation_id")?,
        revision: u64::try_from(revision).context("invalid revision")?,
        plugin: stored.plugin_id,
        version: stored.version,
        receipt: decode_sha256(&receipt_sha256)?,
        stage: decode_sha256(&stage_sha256)?,
        archive: decode_sha256(&stored.archive_sha256)?,
        entry: decode_sha256(&stored.module_sha256)?,
        entry_len,
        permissions: decode_sha256(&stored.permissions_sha256)?,
        worker: worker_pin,
    };
    Ok((
        binding,
        installation_id,
        receipt_sha256,
        stage_sha256,
        stored.archive_sha256,
        stored.permissions_sha256,
    ))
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
    ensure!(input.ttl_ms > 0, "ttl_ms must be positive");
    ensure!(
        (1..=TASK_SCRIPT_MAX_BYTES).contains(&input.script_text.len()),
        "script_text length out of bounds"
    );

    let (
        binding,
        installation_id,
        receipt_sha256,
        stage_sha256,
        archive_sha256,
        permissions_sha256,
    ) = load_live_binding(tx, input.instance, input.plugin_id, input.worker_pin)?;

    let actual_entry_sha256: [u8; 32] = Sha256::digest(input.script_text.as_bytes()).into();
    ensure!(
        actual_entry_sha256 == binding.entry && input.script_text.len() == binding.entry_len,
        "script_text does not match installed module digest"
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
            installation_id,
            i64::try_from(binding.revision)?,
            binding.plugin,
            binding.version,
            input.action,
            expires_ms,
            receipt_sha256,
            stage_sha256,
            archive_sha256,
            entry_hex,
            i64::try_from(binding.entry_len)?,
            permissions_sha256,
            binding.worker.as_slice(),
            input.script_text,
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

        let (live_binding, _, _, _, _, _) = load_live_binding(tx, instance, &plugin_id, worker)?;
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
    use crate::plugin_runtime::supervisor::manual_quickjs::{
        dispatch, Isolated, Request, CREATE_SPENDS,
    };
    use rusqlite::Connection;
    use std::cell::Cell;

    struct MockIsolated {
        pin: [u8; 32],
        launches: Cell<usize>,
    }

    impl Isolated for MockIsolated {
        type Started = usize;

        fn checked_pin(&self) -> Result<[u8; 32]> {
            Ok(self.pin)
        }

        fn launch(&self, _job: crate::plugin_runtime::supervisor::RunJob) -> Result<Self::Started> {
            let next = self.launches.get() + 1;
            self.launches.set(next);
            Ok(next)
        }
    }

    fn setup_db() -> (Connection, Uuid, Uuid, [u8; 32], String) {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE plugin_official_task_install_authority_v1 (
                slot INTEGER PRIMARY KEY CHECK(slot=1),
                schema_version INTEGER NOT NULL,
                registry_instance_id TEXT NOT NULL,
                initialized_by TEXT NOT NULL,
                initialized_at_utc_ms INTEGER NOT NULL
            );
            CREATE TABLE plugin_official_task_private_install_v1 (
                plugin_id TEXT PRIMARY KEY,
                installation_id TEXT NOT NULL UNIQUE,
                revision INTEGER NOT NULL,
                scope TEXT NOT NULL,
                enabled INTEGER NOT NULL,
                runtime_authorized INTEGER NOT NULL,
                receipt_sha256 TEXT NOT NULL,
                stage_sha256 TEXT NOT NULL,
                binding TEXT NOT NULL
            );
            CREATE TABLE plugin_official_task_custody_authority_v1 (
                plugin_id TEXT PRIMARY KEY,
                receipt_sha256 TEXT NOT NULL,
                status TEXT NOT NULL
            );
            CREATE TABLE plugin_official_task_custody_revocations_v1 (
                receipt_sha256 TEXT PRIMARY KEY
            );",
        )
        .unwrap();
        db.execute_batch(CREATE_SPENDS).unwrap();
        db.execute_batch(CREATE_GRANTS).unwrap();

        let instance = Uuid::new_v4();
        let installation = Uuid::new_v4();
        let pin = [7u8; 32];
        let script = format!(
            "/* @agent2api-task-plugin
{}
*/
export async function onAction() {{ return 1; }}",
            serde_json::json!({
                "id": "status-watch",
                "name": "Status Watch",
                "version": "1.0.0"
            })
        );
        let entry_hex = hex::encode(Sha256::digest(script.as_bytes()));
        let receipt_hex = hex::encode([1u8; 32]);
        let stage_hex = hex::encode([2u8; 32]);
        let archive_hex = hex::encode([3u8; 32]);
        let perm_hex = hex::encode([4u8; 32]);
        let binding_json = serde_json::json!({
            "plugin_id": "status-watch",
            "version": "1.0.0",
            "archive_sha256": archive_hex,
            "module_sha256": entry_hex,
            "module_bytes": script.len(),
            "permissions_sha256": perm_hex,
        })
        .to_string();

        db.execute(
            "INSERT INTO plugin_official_task_install_authority_v1 VALUES(1,1,?1,'admin',1000)",
            params![instance.to_string()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO plugin_official_task_private_install_v1 VALUES('status-watch',?1,1,'private_custody',0,0,?2,?3,?4)",
            params![installation.to_string(), receipt_hex, stage_hex, binding_json],
        )
        .unwrap();
        db.execute(
            "INSERT INTO plugin_official_task_custody_authority_v1 VALUES('status-watch',?1,'active')",
            params![receipt_hex],
        )
        .unwrap();

        (db, instance, Uuid::new_v4(), pin, script)
    }

    #[test]
    fn issue_and_dispatch_once_then_reject_replay() {
        let (mut db, instance, operator, pin, script) = setup_db();
        let tx = db.transaction().unwrap();
        let grant = issue_grant(
            &tx,
            &IssueGrantInput {
                confirm_execute: true,
                instance,
                operator,
                plugin_id: "status-watch",
                action: "reset_baseline",
                ttl_ms: 60_000,
                worker_pin: pin,
                script_text: &script,
            },
        )
        .unwrap();
        tx.commit().unwrap();

        let isolated = MockIsolated {
            pin,
            launches: Cell::new(0),
        };
        let req = Request {
            instance,
            operator,
            grant: grant.id,
            action: "reset_baseline",
        };
        assert_eq!(
            dispatch(
                &mut db,
                Some(&PrivateCustodyAuthority),
                Some(&isolated),
                &req
            )
            .unwrap(),
            1
        );
        assert!(dispatch(
            &mut db,
            Some(&PrivateCustodyAuthority),
            Some(&isolated),
            &req
        )
        .is_err());
        assert_eq!(isolated.launches.get(), 1);
    }

    #[test]
    fn zero_start_on_wrong_instance_expiry_revocation_and_permission_change() {
        let (mut db, instance, operator, pin, script) = setup_db();
        let tx = db.transaction().unwrap();
        let grant = issue_grant(
            &tx,
            &IssueGrantInput {
                confirm_execute: true,
                instance,
                operator,
                plugin_id: "status-watch",
                action: "reset_baseline",
                ttl_ms: 60_000,
                worker_pin: pin,
                script_text: &script,
            },
        )
        .unwrap();
        tx.commit().unwrap();

        let isolated = MockIsolated {
            pin,
            launches: Cell::new(0),
        };

        let wrong_req = Request {
            instance: Uuid::new_v4(),
            operator,
            grant: grant.id,
            action: "reset_baseline",
        };
        assert!(dispatch(
            &mut db,
            Some(&PrivateCustodyAuthority),
            Some(&isolated),
            &wrong_req
        )
        .is_err());

        let new_perm = hex::encode([9u8; 32]);
        let entry_hex = hex::encode(Sha256::digest(script.as_bytes()));
        let changed_binding = serde_json::json!({
            "plugin_id": "status-watch",
            "version": "1.0.0",
            "archive_sha256": hex::encode([3u8; 32]),
            "module_sha256": entry_hex,
            "module_bytes": script.len(),
            "permissions_sha256": new_perm,
        })
        .to_string();
        db.execute(
            "UPDATE plugin_official_task_private_install_v1 SET binding=?1 WHERE plugin_id='status-watch'",
            params![changed_binding],
        )
        .unwrap();
        let req = Request {
            instance,
            operator,
            grant: grant.id,
            action: "reset_baseline",
        };
        assert!(dispatch(
            &mut db,
            Some(&PrivateCustodyAuthority),
            Some(&isolated),
            &req
        )
        .is_err());

        db.execute(
            "INSERT INTO plugin_official_task_custody_revocations_v1 VALUES(?1)",
            params![hex::encode([1u8; 32])],
        )
        .unwrap();
        assert!(dispatch(
            &mut db,
            Some(&PrivateCustodyAuthority),
            Some(&isolated),
            &req
        )
        .is_err());

        db.execute(
            "UPDATE manual_quickjs_grant_v1 SET expires_ms=1 WHERE grant_id=?1",
            params![grant.id.as_bytes().as_slice()],
        )
        .unwrap();
        assert!(dispatch(
            &mut db,
            Some(&PrivateCustodyAuthority),
            Some(&isolated),
            &req
        )
        .is_err());

        assert_eq!(isolated.launches.get(), 0);
    }
}
