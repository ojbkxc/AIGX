//! Always compiled-in synthetic JavaScript. This file cannot read original packages.
use std::cell::Cell;

use super::*;
use crate::plugin_runtime::supervisor::manual_quickjs::{dispatch, fixture, Isolated};

const KEY: &str = "ai_status_watch_state_v1";
const MESSAGE: &str = "synthetic baseline reset";
const SCRIPT: &str = r#"/* @agent2api-task-plugin
{"id":"status-watch-reset-synthetic","name":"Synthetic Status Watch reset","version":"1.0.0"}
*/
export async function onAction(action, ctx) {
  if (action !== "reset_baseline") throw new Error("unexpected action");
  await ctx.storage.delete("ai_status_watch_state_v1");
  console.info("synthetic baseline reset");
  return { level: "info" };
}
"#;

struct Trace {
    seeded: bool,
    deletes: u8,
    logs: u8,
    refused: u8,
}

struct ResetHost(StdMutex<Trace>);

#[async_trait]
impl HostBridge for ResetHost {
    async fn call(&self, request: HostCallRequest) -> Result<Value, HostFailure> {
        let mut trace = self
            .0
            .lock()
            .map_err(|_| HostFailure::failed("synthetic trace unavailable"))?;
        match request.method.as_str() {
            "task.storage_delete" if trace.seeded && request.params == json!({ "key": KEY }) => {
                trace.seeded = false;
                trace.deletes = 1;
            }
            "task.log"
                if trace.deletes == 1
                    && trace.logs == 0
                    && request.params == json!({ "level": "info", "message": MESSAGE }) =>
            {
                trace.logs = 1;
            }
            _ => {
                trace.refused = trace.refused.saturating_add(1);
                return Err(HostFailure::forbidden("unexpected reset host call"));
            }
        }
        Ok(json!(true))
    }
}

struct Launch {
    count: Cell<u8>,
    pin: [u8; 32],
}

impl Isolated for Launch {
    type Started = (tokio::process::Child, RunJob);

    fn checked_pin(&self) -> Result<[u8; 32]> {
        Ok(self.pin)
    }

    fn launch(&self, job: RunJob) -> Result<Self::Started> {
        self.count.set(self.count.get() + 1);
        Ok((spawn_pinned_worker()?, job))
    }
}

pub(super) async fn run() -> Result<()> {
    // Called only after the existing OCI attestation, including both binary pins.
    let mut pin = [0; 32];
    hex::decode_to_slice(
        fs::read_to_string("/fixture/pins")?
            .lines()
            .next()
            .context("missing worker pin")?,
        &mut pin,
    )?;
    let sandbox = Launch {
        count: Cell::new(0),
        pin,
    };
    let a = fixture::IntentAuthority(fixture::Example::reset_fixture(SCRIPT, pin, 31)?);
    let b = fixture::IntentAuthority(fixture::Example::reset_fixture(SCRIPT, pin, 32)?);
    let mut db = rusqlite::Connection::open_in_memory()?;
    a.prepare(&db)?;
    let request = a.0.request();
    ensure!(dispatch(&mut db, Some(&a), Some(&sandbox), &request).is_err());
    a.confirm_reset(&mut db)?;
    b.confirm_reset(&mut db)?;
    let (child, job) = dispatch(&mut db, Some(&a), Some(&sandbox), &request)?;
    ensure!(dispatch(&mut db, Some(&a), Some(&sandbox), &request).is_err());
    let host = Arc::new(ResetHost(StdMutex::new(Trace {
        seeded: true,
        deletes: 0,
        logs: 0,
        refused: 0,
    })));
    let result = complete_worker(child, job, host.clone(), None, Duration::from_secs(2)).await??;
    ensure!(
        result == json!({ "level": "info" }),
        "synthetic reset result mismatch"
    );
    {
        let trace = host
            .0
            .lock()
            .map_err(|_| anyhow::anyhow!("synthetic trace unavailable"))?;
        ensure!(
            !trace.seeded && trace.deletes == 1 && trace.logs == 1 && trace.refused == 0,
            "synthetic reset had unexpected state or host calls"
        );
    }
    db.execute("UPDATE fixture_receipt SET live=0", [])?;
    ensure!(dispatch(&mut db, Some(&b), Some(&sandbox), &b.0.request()).is_err());
    ensure!(
        sandbox.count.get() == 1,
        "unexpected duplicate or post-revoke launch"
    );
    println!("\nsynthetic-status-watch-reset-verified delete=1 info=1 refused=0 post_revoke_launch=0 original_executed=false");
    Ok(())
}
