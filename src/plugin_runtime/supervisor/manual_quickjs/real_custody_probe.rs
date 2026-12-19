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
        ensure!(
            issue_grant(&tx, &input).is_err(),
            "revoked receipt issued a grant"
        );
        let (grant, actor): (Vec<u8>, Vec<u8>) = tx.query_row(
            "SELECT g.grant_id, g.operator_id FROM manual_quickjs_grant_v1 g
             WHERE NOT EXISTS (SELECT 1 FROM manual_quickjs_spend_v1 s
                           WHERE s.instance_id=g.instance_id AND s.grant_id=g.grant_id)",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        drop(tx);
        let request = Request {
            instance,
            operator: Uuid::from_slice(&actor)?,
            grant: Uuid::from_slice(&grant)?,
            action: "reset_baseline",
        };
        ensure!(
            dispatch(
                &mut db,
                Some(&PrivateCustodyAuthority),
                Some(&mock),
                &request
            )
            .is_err(),
            "revoked receipt admitted an unspent grant"
        );
        ensure!(mock.0.get() == 0, "revoked receipt reached handoff");
        return Ok(());
    }
    let grant = issue_grant(&tx, &input)?;
    // Keep a distinct unspent grant to prove revocation, not replay, denies it.
    let _unspent = issue_grant(&tx, &input)?;
    tx.commit()?;
    let request = Request {
        instance,
        operator,
        grant: grant.id,
        action: "reset_baseline",
    };
    dispatch(
        &mut db,
        Some(&PrivateCustodyAuthority),
        Some(&mock),
        &request,
    )?;
    ensure!(
        dispatch(
            &mut db,
            Some(&PrivateCustodyAuthority),
            Some(&mock),
            &request
        )
        .is_err(),
        "manual grant was replayed"
    );
    ensure!(mock.0.get() == 1, "unexpected synthetic handoff count");
    Ok(())
}
