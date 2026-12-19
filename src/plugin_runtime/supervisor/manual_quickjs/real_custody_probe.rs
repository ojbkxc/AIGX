//! Join the real synthetic custody to one-use dispatch without launching any executable.
use super::authority::{issue_grant, IssueGrantInput, PrivateCustodyAuthority, CREATE_GRANTS};
use super::*;
use std::cell::Cell;

struct NoProcess(Cell<u32>);

impl Isolated for NoProcess {
    type Started = ();

    fn checked_pin(&self) -> Result<[u8; 32]> {
        Ok([7; 32])
    }

    fn launch(&self, job: RunJob) -> Result<()> {
        ensure!(
            matches!(job.payload, RunPayload::Task { action: Some(ref action), .. } if action == "reset_baseline"),
            "unexpected synthetic action"
        );
        self.0.set(self.0.get() + 1);
        Ok(())
    }
}

pub(crate) fn check(path: &str, instance: Uuid, plugin: &str, revoked: bool) -> Result<()> {
    let mut db = Connection::open(path)?;
    let operator = Uuid::new_v4();
    let mock = NoProcess(Cell::new(0));
    if !revoked {
        db.execute_batch(CREATE_GRANTS)?;
        db.execute_batch(CREATE_SPENDS)?;
    }
    let input = IssueGrantInput {
        confirm_execute: true,
        instance,
        operator,
        plugin_id: plugin,
        action: "reset_baseline",
        ttl_ms: 10_000,
        worker_pin: mock.checked_pin()?,
    };
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if revoked {
        ensure!(issue_grant(&tx, &input).is_err(), "revoked receipt issued a grant");
        ensure!(mock.0.get() == 0, "revoked receipt reached handoff");
        return Ok(());
    }
    let grant = issue_grant(&tx, &input)?;
    tx.commit()?;
    let request = Request {
        instance,
        operator,
        grant: grant.id,
        action: "reset_baseline",
    };
    dispatch(&mut db, Some(&PrivateCustodyAuthority), Some(&mock), &request)?;
    ensure!(
        dispatch(&mut db, Some(&PrivateCustodyAuthority), Some(&mock), &request).is_err(),
        "manual grant was replayed"
    );
    ensure!(mock.0.get() == 1, "unexpected synthetic handoff count");
    Ok(())
}
