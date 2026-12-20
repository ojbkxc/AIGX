//! Worker-side, at-most-once admission for an explicitly authorized manual task action.
//! No registered authority or launcher in production; no HTTP/registry/scheduler caller.
//! A custody approval or a disabled installation is **never** an execution grant.
use anyhow::{ensure, Context, Result};
use rusqlite::{Connection, Transaction, TransactionBehavior};
use uuid::Uuid;

use super::*;
use crate::plugin_runtime::limits::TASK_SCRIPT_MAX_BYTES;

/// Migration is separate from consumption. Never recreate missing history on dispatch.
/// Records must survive restarts at least as long as the corresponding grant can be presented.
pub(super) const CREATE_SPENDS: &str = "
CREATE TABLE manual_quickjs_spend_v1 (
    instance_id BLOB NOT NULL CHECK(length(instance_id)=16),
    grant_id BLOB NOT NULL CHECK(length(grant_id)=16),
    PRIMARY KEY(instance_id, grant_id)
) WITHOUT ROWID";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Binding {
    pub(super) installation: Uuid,
    pub(super) revision: u64,
    pub(super) plugin: String,
    pub(super) version: String,
    pub(super) receipt: [u8; 32],
    pub(super) stage: [u8; 32],
    pub(super) archive: [u8; 32],
    pub(super) entry: [u8; 32],
    pub(super) entry_len: usize,
    pub(super) permissions: [u8; 32],
    pub(super) worker: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Grant {
    pub(super) id: Uuid,
    pub(super) instance: Uuid,
    pub(super) operator: Uuid,
    pub(super) action: String,
    pub(super) expires_ms: i64,
    pub(super) binding: Binding,
}

/// Only authenticated server context supplies instance/operator; no HTTP deserializer.
/// No body, plugin bytes, caller-selected paths, host capabilities or limits.
pub(super) struct Request<'a> {
    pub(super) instance: Uuid,
    pub(super) operator: Uuid,
    pub(super) grant: Uuid,
    pub(super) action: &'a str,
}

/// Read both the separate live manual grant AND the independently current exact
/// installation/receipt under the supplied transaction. The producer must recheck
/// admin entitlement, current signer/source, expiry/retirement and all revocations
/// in this same authority. Never use a result assembled from a cache or separate DB.
/// There is intentionally no production implementation yet.
pub(super) trait Authority {
    fn current(&self, tx: &Transaction<'_>, id: Uuid) -> Result<(Grant, Binding)>;
    fn entry(&self, tx: &Transaction<'_>, binding: &Binding) -> Result<String>;
}

/// Trusted adapter only: pin + operating-system isolation are verified before a
/// job is admitted; launch synchronously starts exactly one confined worker.
/// The adapter takes ownership of a fixed job, never a command line from a request.
/// No plain ProcessRunner/TaskHost fallback.
pub(super) trait Isolated {
    type Started;
    fn checked_pin(&self) -> Result<[u8; 32]>;
    fn launch(&self, job: RunJob) -> Result<Self::Started>;
}

fn now_ms() -> Result<i64> {
    let elapsed = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?;
    Ok(i64::try_from(elapsed.as_millis())?)
}

fn current(
    source: &impl Authority,
    tx: &Transaction<'_>,
    request: &Request<'_>,
    pin: [u8; 32],
) -> Result<Grant> {
    let (grant, installed) = source.current(tx, request.grant)?;
    ensure!(
        !request.instance.is_nil()
            && !request.operator.is_nil()
            && !request.grant.is_nil()
            && grant.id == request.grant
            && grant.instance == request.instance
            && grant.operator == request.operator
            && grant.action == request.action
            && !grant.action.is_empty()
            && grant.action.len() <= 128
            && !grant.action.chars().any(char::is_control)
            && grant.expires_ms > now_ms()?
            && grant.binding == installed
            && !installed.installation.is_nil()
            && installed.revision > 0
            && installed.worker == pin
            && (1..=TASK_SCRIPT_MAX_BYTES).contains(&installed.entry_len),
        "manual action not authorized"
    );
    Ok(grant)
}

fn reserve(
    db: &mut Connection,
    source: &impl Authority,
    request: &Request<'_>,
    pin: [u8; 32],
) -> Result<Grant> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let grant = current(source, &tx, request, pin)?;
    let rows = tx.execute(
        "INSERT INTO manual_quickjs_spend_v1(instance_id,grant_id) VALUES(?1,?2)
         ON CONFLICT(instance_id,grant_id) DO NOTHING",
        rusqlite::params![
            grant.instance.as_bytes().as_slice(),
            grant.id.as_bytes().as_slice()
        ],
    )?;
    ensure!(rows == 1, "manual action already spent");
    tx.commit()?;
    Ok(grant)
}

fn handoff<S: Isolated>(
    db: &mut Connection,
    source: &impl Authority,
    isolated: &S,
    request: &Request<'_>,
    spent: Grant,
    pin: [u8; 32],
) -> Result<S::Started> {
    // A writer winning the reserve→handoff gap is observed. Keep the fence
    // through bounded synchronous spawn; never await the plugin under this lock.
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let grant = current(source, &tx, request, pin)?;
    ensure!(grant == spent, "manual admission changed");
    let script = source.entry(&tx, &grant.binding)?;
    ensure!(
        script.len() == grant.binding.entry_len
            && <[u8; 32]>::from(Sha256::digest(script.as_bytes())) == grant.binding.entry,
        "manual entry changed"
    );
    let spec = TaskSpec::parse(&script)?;
    ensure!(
        spec.id == grant.binding.plugin && spec.version == grant.binding.version,
        "manual entry identity changed"
    );
    let mut limits = ResourceLimits::quickjs_task(Some(1));
    limits.max_host_calls = 8;
    limits.max_host_call_bytes = 8192;
    limits.max_output_bytes = 8192;
    let job = RunJob {
        family: PluginFamily::QuickJsTask,
        policy: spec.policy,
        limits,
        payload: RunPayload::Task {
            script,
            action: Some(grant.action),
            form: json!({}),
            task: json!({"id":grant.binding.plugin}),
            initial_storage: BTreeMap::new(),
            capture_state: false,
            timeout_ms: None,
        },
    };
    ensure!(grant.expires_ms > now_ms()?, "manual action expired");
    // This second transaction performs NO writes: the spent marker was already
    // committed. Spawn/IPC errors, later rollback, controller death, or an
    // unknown outcome do not make a second invocation possible.
    let started = isolated.launch(job)?;
    drop(tx);
    Ok(started)
}

pub(super) fn dispatch<S: Isolated>(
    db: &mut Connection,
    authority: Option<&impl Authority>,
    isolated: Option<&S>,
    request: &Request<'_>,
) -> Result<S::Started> {
    super::super::require_guest_execution_allowed()?;
    let source = authority.context("no manual grant authority")?;
    let isolated = isolated.context("no isolated manual worker")?;
    let pin = isolated.checked_pin()?;
    let spent = reserve(db, source, request, pin)?;
    handoff(db, source, isolated, request, spent, pin)
}

pub(super) mod authority;
#[cfg(test)]
pub(super) mod fixture;

#[cfg(test)]
pub(crate) mod real_custody_probe;
