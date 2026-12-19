//! Admin-managed upstream plugin check-in and scheduling.
//!
//! This is intentionally separate from AIGX user wallet check-in (`/api/checkin`
//! and `user::checkin`). It never touches user quota, wallet ledgers, rewards,
//! onboarding grants, or redemption codes.
//!
//! The durable per-account ledger is shared by manual and scheduled triggers.
//! It is mutated with `FileStore::mutate_with_writes`, whose SQLite transaction
//! and PostgreSQL `SELECT ... FOR UPDATE` transaction make claim/start/finish
//! transitions single-owner across replicas and restarts. When a PostgreSQL
//! slot authority is installed, the same single attempt also passes through
//! `task_calendar::checkin_slot::CheckinSlots` before any upstream call.
//!
//! Unknown outcomes are never retried automatically. A status query
//! (`claim.status`) can only annotate an indeterminate occurrence; it is never
//! reported as a successful check-in.

use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use uuid::Uuid;

use crate::plugin_package::task_calendar;
use crate::storage::FileStore;

#[cfg(feature = "sqlite-kv")]
#[path = "checkin_window.rs"]
pub(crate) mod calendar_window;

#[cfg(all(test, feature = "sqlite-kv"))]
#[path = "checkin_v373_contract.rs"]
mod upstream_v373_contract;

const KEY_PREFIX: &str = "plugin_checkin:v1:ledger:";
const LEDGER_SCHEMA: u8 = 1;
pub(crate) const MAX_HISTORY: usize = 200;
const MAX_OCCURRENCES: usize = 370;
const MAX_ACCOUNT_ID_BYTES: usize = 96;
const MAX_TEXT_BYTES: usize = 128;
const MINUTE_MS: i64 = 60_000;

// Echoed by an administrator after preflight. This is a compare-and-set
// condition, never an authorization token or proof of upstream readiness.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct ManualFence {
    account_id: String,
    account_revision: u64,
    account_generation: u64,
    authority_revision: u64,
    plan_revision: u64,
    package_digest: String,
    occurrence_day: String,
}
const MIN_DUE_MS: i64 = 946_684_800_000;
const MAX_DUE_MS: i64 = 4_102_444_800_000;
/// Runtime invocations reject zero timeouts and anything over 300s.
const DEFAULT_CLAIM_TIMEOUT_MS: u64 = 45_000;
const VERIFY_TIMEOUT_MS: u64 = 15_000;
const MAX_HOST_TIMEOUT_MS: u64 = 300_000;

const DEFAULT_CRON: &str = "0 8 * * *";
const DEFAULT_TIMEZONE: &str = "Asia/Shanghai";

#[derive(Debug, thiserror::Error)]
pub(crate) enum Refusal {
    #[error("invalid plugin check-in input")]
    Input,
    #[error("plugin account not found")]
    NotFound,
    #[error("plugin account or check-in state changed")]
    Conflict,
    #[error("this plugin does not support check-in")]
    Unsupported,
    #[error("plugin check-in state is corrupt")]
    Corrupt,
    #[error("plugin check-in storage is unavailable")]
    Storage,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Trigger {
    Manual,
    Scheduled,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum OccStatus {
    Claimed,
    Started,
    Indeterminate,
    Confirmed,
    Rejected,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum UpstreamOutcome {
    Confirmed,
    Rejected,
    Indeterminate,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum VerificationOutcome {
    CheckedIn,
    NotCheckedIn,
    Unknown,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DeclaredCapability {
    pub(crate) checkin: bool,
    pub(crate) claims: bool,
}

/// Snapshot of an approved provider account. Supplied by the local account
/// registry; it is never derived from browser input.
#[derive(Clone, Debug)]
pub(crate) struct AccountAuthority {
    pub(crate) account_id: String,
    pub(crate) plugin_id: String,
    pub(crate) plugin_version: String,
    pub(crate) package_digest: String,
    pub(crate) account_revision: u64,
    pub(crate) account_generation: u64,
    pub(crate) active: bool,
}

/// Only metadata observed from provider.info; never an execution grant.
#[derive(Clone, Debug, Serialize)]
pub(crate) struct CapabilityView {
    pub(crate) state: &'static str,
    pub(crate) reason: &'static str,
    pub(crate) method: Option<&'static str>,
    pub(crate) declared: Option<DeclaredCapability>,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct PlanView {
    pub(crate) cron: String,
    pub(crate) timezone: String,
    pub(crate) auto_enabled: bool,
    pub(crate) revision: u64,
    pub(crate) exists: bool,
    pub(crate) updated_utc_ms: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct VerificationRecord {
    pub(crate) outcome: VerificationOutcome,
    pub(crate) at_utc_ms: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Occurrence {
    occurrence_day: String,
    due_utc_ms: i64,
    trigger: Trigger,
    owner: String,
    status: OccStatus,
    authority_revision: u64,
    account_generation: u64,
    package_digest: String,
    claimed_utc_ms: i64,
    started_utc_ms: Option<i64>,
    finished_utc_ms: Option<i64>,
    verification: Option<VerificationRecord>,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct OccurrenceView {
    pub(crate) occurrence_day: String,
    pub(crate) due_utc_ms: i64,
    pub(crate) trigger: Trigger,
    pub(crate) status: OccStatus,
    pub(crate) claimed_utc_ms: i64,
    pub(crate) started_utc_ms: Option<i64>,
    pub(crate) finished_utc_ms: Option<i64>,
    pub(crate) verification: Option<VerificationRecord>,
}

impl From<&Occurrence> for OccurrenceView {
    fn from(value: &Occurrence) -> Self {
        Self {
            occurrence_day: value.occurrence_day.clone(),
            due_utc_ms: value.due_utc_ms,
            trigger: value.trigger,
            status: value.status,
            claimed_utc_ms: value.claimed_utc_ms,
            started_utc_ms: value.started_utc_ms,
            finished_utc_ms: value.finished_utc_ms,
            verification: value.verification.clone(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct HistoryEvent {
    pub(crate) seq: u64,
    pub(crate) at_utc_ms: i64,
    pub(crate) trigger: Option<Trigger>,
    pub(crate) occurrence_day: Option<String>,
    pub(crate) outcome: String,
    pub(crate) detail: Option<String>,
    pub(crate) actor: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    cron: String,
    timezone: String,
    auto_enabled: bool,
    revision: u64,
    updated_utc_ms: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Ledger {
    schema: u8,
    account_id: String,
    plugin_id: String,
    plugin_version: String,
    package_digest: String,
    account_revision: u64,
    account_generation: u64,
    account_active: bool,
    checkin_enabled: bool,
    authority_revision: u64,
    capability: Option<DeclaredCapability>,
    plan: Option<Plan>,
    occurrences: BTreeMap<String, Occurrence>,
    history: Vec<HistoryEvent>,
    history_seq: u64,
    updated_utc_ms: i64,
}

impl Ledger {
    fn new(authority: &AccountAuthority) -> Self {
        let generation = authority.account_generation.max(1);
        Self {
            schema: LEDGER_SCHEMA,
            account_id: authority.account_id.clone(),
            plugin_id: authority.plugin_id.clone(),
            plugin_version: authority.plugin_version.clone(),
            package_digest: authority.package_digest.clone(),
            account_revision: authority.account_revision,
            account_generation: generation,
            account_active: authority.active,
            checkin_enabled: false,
            authority_revision: 1,
            capability: None,
            plan: None,
            occurrences: BTreeMap::new(),
            history: Vec::new(),
            history_seq: 0,
            updated_utc_ms: 0,
        }
    }

    fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.schema == LEDGER_SCHEMA
                && valid_account_id(&self.account_id)
                && valid_bounded_text(&self.plugin_id)
                && valid_bounded_text(&self.plugin_version)
                && crate::plugin_package::parse_expected_digest(&self.package_digest).is_some()
                && self.account_revision > 0
                && self.account_generation > 0
                && self.authority_revision > 0,
            Refusal::Corrupt
        );
        anyhow::ensure!(
            self.occurrences.len() <= MAX_OCCURRENCES && self.history.len() <= MAX_HISTORY,
            Refusal::Corrupt
        );
        anyhow::ensure!(
            self.history
                .iter()
                .all(|event| event.seq > 0 && event.outcome.len() <= MAX_TEXT_BYTES),
            Refusal::Corrupt
        );
        Ok(())
    }

    fn capability_supported(&self, plugin_id: &str) -> bool {
        capability_view(plugin_id, self.capability.as_ref()).state == "supported"
    }

    fn effective_plan_maintenance(&mut self) {
        let supported = self.capability_supported(&self.plugin_id);
        let disallowed = !self.account_active || !supported;
        if let Some(plan) = self.plan.as_mut() {
            if disallowed && plan.auto_enabled {
                plan.auto_enabled = false;
                plan.revision = plan.revision.saturating_add(1);
            }
        }
        self.checkin_enabled = self.account_active && supported;
    }
}

/// Result of one manual or scheduled dispatch.
#[derive(Clone, Debug, Serialize)]
pub(crate) struct RunResult {
    pub(crate) account_id: String,
    pub(crate) outcome: &'static str,
    pub(crate) checked_in: bool,
    pub(crate) reason: Option<&'static str>,
    pub(crate) capability: CapabilityView,
    pub(crate) plan: PlanView,
    pub(crate) occurrence: Option<OccurrenceView>,
}

/// Result of an explicit status verification. `checked_in` is always false:
/// a status query never becomes a successful check-in.
#[derive(Clone, Debug, Serialize)]
pub(crate) struct VerifyResult {
    pub(crate) account_id: String,
    pub(crate) outcome: &'static str,
    pub(crate) verification: Option<VerificationOutcome>,
    pub(crate) checked_in: bool,
    pub(crate) reason: Option<&'static str>,
    pub(crate) capability: CapabilityView,
    pub(crate) plan: PlanView,
    pub(crate) occurrence: Option<OccurrenceView>,
    pub(crate) slot_evidence: Option<&'static str>,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct AccountCheckinView {
    pub(crate) account_id: String,
    pub(crate) plugin_id: String,
    pub(crate) plugin_version: String,
    pub(crate) package_digest: String,
    pub(crate) account_revision: u64,
    pub(crate) account_active: bool,
    pub(crate) capability: CapabilityView,
    pub(crate) plan: PlanView,
    pub(crate) latest: Option<OccurrenceView>,
    pub(crate) history_count: usize,
    #[cfg(feature = "sqlite-kv")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) calendar_window: Option<calendar_window::Calendar>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ScheduleInput {
    pub(crate) expected_plan_revision: u64,
    pub(crate) cron: String,
    pub(crate) timezone: String,
    pub(crate) auto_enabled: bool,
}

/// Cooperative cancellation for one host invocation. Dropping the future that
/// owns the invocation cancels the signal, so a runtime adapter can forward it
/// to the runner's cancel handle and kill an in-flight worker. The signal is
/// advisory only: a timed-out or cancelled claim is still treated as
/// indeterminate and never automatically replayed.
#[derive(Clone)]
pub(crate) struct HostCancel {
    tx: Arc<watch::Sender<bool>>,
    rx: watch::Receiver<bool>,
}

impl Default for HostCancel {
    fn default() -> Self {
        Self::new()
    }
}

impl std::fmt::Debug for HostCancel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HostCancel")
            .field("cancelled", &self.is_cancelled())
            .finish()
    }
}

impl HostCancel {
    pub(crate) fn new() -> Self {
        let (tx, rx) = watch::channel(false);
        Self {
            tx: Arc::new(tx),
            rx,
        }
    }

    pub(crate) fn cancel(&self) {
        self.tx.send_replace(true);
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        *self.rx.borrow()
    }

    pub(crate) async fn cancelled(&self) {
        let mut rx = self.rx.clone();
        loop {
            if *rx.borrow() {
                return;
            }
            if rx.changed().await.is_err() {
                return;
            }
        }
    }
}

/// Cancels the shared host signal when the owning run/verify future ends or is
/// dropped mid-await.
struct CancelOnDrop(HostCancel);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

#[derive(Clone, Debug)]
pub(crate) struct HostContext {
    pub(crate) account_id: String,
    pub(crate) plugin_id: String,
    pub(crate) plugin_version: String,
    pub(crate) package_digest: String,
    pub(crate) account_generation: u64,
    pub(crate) account_active: bool,
    /// Upper bound handed to the runner invocation (1..=300000 ms).
    pub(crate) timeout_ms: u64,
    /// Cancellation signal to bridge into the runner's cancel handle.
    pub(crate) cancel: HostCancel,
}

/// Contract implemented by the approved plugin host. The default host is
/// unavailable: it never reports a check-in without an authorized runner.
#[async_trait::async_trait]
pub(crate) trait CheckinHost: Send + Sync {
    fn available(&self) -> bool {
        false
    }

    /// Whether this exact plugin version/digest can be invoked right now.
    /// Checked before a daily occurrence is claimed so a missing/outdated
    /// runner never spends the day's dedup slot.
    fn ready_for(&self, plugin_id: &str, plugin_version: &str, package_digest: &str) -> bool {
        let _ = (plugin_id, plugin_version, package_digest);
        self.available()
    }

    async fn claim(&self, context: &HostContext) -> UpstreamOutcome {
        let _ = context;
        UpstreamOutcome::Indeterminate
    }

    async fn verify(&self, context: &HostContext) -> VerificationOutcome {
        let _ = context;
        VerificationOutcome::Unknown
    }
}

struct UnavailableHost;

#[async_trait::async_trait]
impl CheckinHost for UnavailableHost {
    fn available(&self) -> bool {
        false
    }

    async fn claim(&self, _context: &HostContext) -> UpstreamOutcome {
        UpstreamOutcome::Indeterminate
    }

    async fn verify(&self, _context: &HostContext) -> VerificationOutcome {
        VerificationOutcome::Unknown
    }
}

static HOST: OnceLock<Arc<dyn CheckinHost>> = OnceLock::new();

#[allow(dead_code)] // Approved runner integration point; default host is unavailable.
pub(crate) fn install_host(host: Arc<dyn CheckinHost>) {
    let _ = HOST.set(host);
}

pub(crate) fn host() -> Arc<dyn CheckinHost> {
    HOST.get()
        .cloned()
        .unwrap_or_else(|| Arc::new(UnavailableHost))
}

#[cfg(feature = "postgres")]
static POSTGRES_SLOTS: OnceLock<Arc<task_calendar::checkin_slot::CheckinSlots>> = OnceLock::new();

#[cfg(feature = "postgres")]
pub(crate) async fn install_postgres_slots(url: &str, max_connections: u32) -> anyhow::Result<()> {
    use sea_orm::sqlx::postgres::PgPoolOptions;

    let pool = PgPoolOptions::new()
        .max_connections(max_connections.max(1))
        .connect(url)
        .await
        .map_err(|error| {
            anyhow::anyhow!("connect plugin check-in PostgreSQL authority: {error}")
        })?;
    let slots = task_calendar::checkin_slot::CheckinSlots::initialize(pool)
        .await
        .map_err(|error| {
            anyhow::anyhow!("initialize plugin check-in PostgreSQL schema: {error}")
        })?;
    let _ = POSTGRES_SLOTS.set(Arc::new(slots));
    Ok(())
}

#[cfg(feature = "postgres")]
fn postgres_slots() -> Option<Arc<task_calendar::checkin_slot::CheckinSlots>> {
    POSTGRES_SLOTS.get().cloned()
}

fn valid_account_id(value: &str) -> bool {
    (1..=MAX_ACCOUNT_ID_BYTES).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn valid_bounded_text(value: &str) -> bool {
    !value.is_empty() && value.len() <= MAX_TEXT_BYTES && !value.chars().any(char::is_control)
}

fn valid_day(value: &str) -> bool {
    value.len() == 10
        && value
            .as_bytes()
            .iter()
            .enumerate()
            .all(|(index, byte)| match index {
                4 | 7 => *byte == b'-',
                _ => byte.is_ascii_digit(),
            })
}

fn truncate_text(value: &str) -> Option<String> {
    if value.is_empty() {
        return None;
    }
    let bounded: String = value.chars().take(MAX_TEXT_BYTES).collect();
    Some(bounded)
}

fn ledger_key(account_id: &str) -> String {
    format!("{KEY_PREFIX}{account_id}")
}

fn floor_minute(now_ms: i64) -> i64 {
    now_ms.div_euclid(MINUTE_MS) * MINUTE_MS
}

pub(crate) fn capability_view(
    plugin_id: &str,
    declared: Option<&DeclaredCapability>,
) -> CapabilityView {
    if let Some(declared) = declared {
        if declared.checkin {
            return CapabilityView {
                state: "supported",
                reason: "provider_declares_checkin",
                method: Some("checkin.claim"),
                declared: Some(declared.clone()),
            };
        }
        return CapabilityView {
            state: "unsupported",
            reason: if declared.claims {
                "claims_only_not_checkin"
            } else {
                "provider_declares_no_checkin"
            },
            method: None,
            declared: Some(declared.clone()),
        };
    }
    let lower = plugin_id.to_ascii_lowercase();
    if lower.contains("collector")
        || lower.contains("task-")
        || lower.contains("scheduled")
        || lower.contains("magpie")
    {
        return CapabilityView {
            state: "unsupported",
            reason: "not_provider_checkin_contract",
            method: None,
            declared: None,
        };
    }
    if lower.contains("codearts") {
        return CapabilityView {
            state: "unsupported",
            reason: "upstream_rejected",
            method: None,
            declared: None,
        };
    }
    CapabilityView {
        state: "unknown",
        reason: "provider_info_not_recorded",
        method: None,
        declared: None,
    }
}

fn plan_view(plan: Option<&Plan>, allowed: bool) -> PlanView {
    match plan {
        None => PlanView {
            cron: DEFAULT_CRON.to_owned(),
            timezone: DEFAULT_TIMEZONE.to_owned(),
            auto_enabled: false,
            revision: 0,
            exists: false,
            updated_utc_ms: None,
        },
        Some(plan) => PlanView {
            cron: plan.cron.clone(),
            timezone: plan.timezone.clone(),
            auto_enabled: plan.auto_enabled && allowed,
            revision: plan.revision,
            exists: true,
            updated_utc_ms: Some(plan.updated_utc_ms),
        },
    }
}

#[allow(clippy::too_many_arguments)]
fn push_history(
    ledger: &mut Ledger,
    at_utc_ms: i64,
    trigger: Option<Trigger>,
    occurrence_day: Option<&str>,
    outcome: &str,
    detail: Option<&str>,
    actor: Option<&str>,
) {
    ledger.history_seq = ledger.history_seq.saturating_add(1);
    ledger.history.push(HistoryEvent {
        seq: ledger.history_seq,
        at_utc_ms,
        trigger,
        occurrence_day: occurrence_day.map(str::to_owned),
        outcome: outcome.to_owned(),
        detail: detail.and_then(truncate_text),
        actor: actor.and_then(truncate_text),
    });
    if ledger.history.len() > MAX_HISTORY {
        let excess = ledger.history.len() - MAX_HISTORY;
        ledger.history.drain(0..excess);
    }
}

fn ensure_ledger(store: &FileStore, authority: &AccountAuthority) -> anyhow::Result<()> {
    anyhow::ensure!(valid_account_id(&authority.account_id), Refusal::Input);
    let key = ledger_key(&authority.account_id);
    let existing = store.get::<Ledger>(&key).map_err(|error| {
        tracing::warn!(error = %error, "plugin check-in ledger read failed");
        Refusal::Storage
    })?;
    if existing.is_none() {
        let initial = Ledger::new(authority);
        let _ = store.put_if_absent(&key, &initial).map_err(|error| {
            tracing::warn!(error = %error, "plugin check-in ledger create failed");
            Refusal::Storage
        })?;
    }
    Ok(())
}

fn mutate_ledger<T, F>(store: &FileStore, account_id: &str, f: F) -> anyhow::Result<T>
where
    T: Send + 'static,
    F: FnOnce(&mut Ledger) -> anyhow::Result<T> + Send + 'static,
{
    anyhow::ensure!(valid_account_id(account_id), Refusal::Input);
    let key = ledger_key(account_id);
    let result_slot = Arc::new(std::sync::Mutex::new(None::<T>));
    #[cfg(feature = "sqlite-kv")]
    {
        let slot = result_slot.clone();
        store.mutate_with_writes::<Ledger, _>(&key, move |prior| {
            let mut ledger =
                prior.ok_or_else(|| anyhow::anyhow!("plugin check-in ledger missing"))?;
            ledger.validate()?;
            let result = f(&mut ledger)?;
            *slot
                .lock()
                .map_err(|_| anyhow::anyhow!("plugin check-in result slot poisoned"))? =
                Some(result);
            Ok((ledger, Vec::new()))
        })?;
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let slot = result_slot.clone();
        let _ = store.mutate::<Ledger, _>(&key, move |prior| {
            let mut ledger =
                prior.ok_or_else(|| anyhow::anyhow!("plugin check-in ledger missing"))?;
            ledger.validate()?;
            let result = f(&mut ledger)?;
            *slot
                .lock()
                .map_err(|_| anyhow::anyhow!("plugin check-in result slot poisoned"))? =
                Some(result);
            Ok(ledger)
        })?;
    }
    let mut guard = result_slot
        .lock()
        .map_err(|_| anyhow::anyhow!("plugin check-in result slot poisoned"))?;
    guard
        .take()
        .ok_or_else(|| anyhow::anyhow!("plugin check-in mutation completed without a result"))
}

fn apply_authority(ledger: &mut Ledger, authority: &AccountAuthority, now_ms: i64) -> bool {
    let mut changed = false;
    if ledger.plugin_id != authority.plugin_id
        || ledger.plugin_version != authority.plugin_version
        || ledger.package_digest != authority.package_digest
    {
        ledger.plugin_id = authority.plugin_id.clone();
        ledger.plugin_version = authority.plugin_version.clone();
        ledger.package_digest = authority.package_digest.clone();
        // A package change invalidates any earlier capability observation and
        // requires an explicit new schedule/auto opt-in.
        ledger.capability = None;
        changed = true;
    }
    if ledger.account_revision != authority.account_revision {
        ledger.account_revision = authority.account_revision;
        changed = true;
    }
    if ledger.account_generation != authority.account_generation.max(1) {
        ledger.account_generation = authority.account_generation.max(1);
        changed = true;
    }
    if ledger.account_active != authority.active {
        ledger.account_active = authority.active;
        changed = true;
    }
    let previous_enabled = ledger.checkin_enabled;
    ledger.effective_plan_maintenance();
    if changed || previous_enabled != ledger.checkin_enabled {
        ledger.authority_revision = ledger.authority_revision.saturating_add(1);
        push_history(
            ledger,
            now_ms,
            None,
            None,
            "authority_updated",
            if ledger.account_active {
                Some("active")
            } else {
                Some("inactive")
            },
            None,
        );
        ledger.updated_utc_ms = now_ms;
    }
    changed
}

fn sync_authority(
    store: &FileStore,
    authority: &AccountAuthority,
    now_ms: i64,
) -> anyhow::Result<Ledger> {
    ensure_ledger(store, authority)?;
    let auth = authority.clone();
    mutate_ledger(store, &authority.account_id, move |ledger| {
        apply_authority(ledger, &auth, now_ms);
        Ok(ledger.clone())
    })
}

fn manual_occurrence(plan: Option<&Plan>, now_ms: i64) -> anyhow::Result<(String, i64)> {
    let timezone = plan.map_or(DEFAULT_TIMEZONE, |plan| plan.timezone.as_str());
    let tz = task_calendar::parse_timezone(timezone).map_err(|_| Refusal::Corrupt)?;
    let minute = floor_minute(now_ms);
    anyhow::ensure!((MIN_DUE_MS..MAX_DUE_MS).contains(&minute), Refusal::Corrupt);
    let dt = DateTime::<Utc>::from_timestamp_millis(minute).ok_or(Refusal::Corrupt)?;
    Ok((dt.with_timezone(&tz).format("%Y-%m-%d").to_string(), minute))
}

fn scheduled_occurrence(plan: &Plan, now_ms: i64) -> anyhow::Result<Option<(String, i64)>> {
    if !plan.auto_enabled {
        return Ok(None);
    }
    let tz = task_calendar::parse_timezone(&plan.timezone).map_err(|_| Refusal::Corrupt)?;
    let cron = task_calendar::parse_cron(&plan.cron).map_err(|_| Refusal::Corrupt)?;
    let minute = floor_minute(now_ms);
    anyhow::ensure!((MIN_DUE_MS..MAX_DUE_MS).contains(&minute), Refusal::Corrupt);
    let dt = DateTime::<Utc>::from_timestamp_millis(minute).ok_or(Refusal::Corrupt)?;
    let local = dt.with_timezone(&tz);
    let matched = cron
        .is_time_matching(&local)
        .map_err(|_| Refusal::Corrupt)?;
    if !matched {
        return Ok(None);
    }
    Ok(Some((local.format("%Y-%m-%d").to_string(), minute)))
}

enum ClaimOutcome {
    Claimed(Occurrence),
    AlreadyClaimed(Occurrence),
}

#[allow(clippy::too_many_arguments)]
fn claim_occurrence(
    ledger: &mut Ledger,
    trigger: Trigger,
    occurrence_day: &str,
    due_utc_ms: i64,
    now_ms: i64,
    actor: Option<&str>,
) -> anyhow::Result<ClaimOutcome> {
    anyhow::ensure!(valid_day(occurrence_day), Refusal::Corrupt);
    if let Some(existing) = ledger.occurrences.get(occurrence_day).cloned() {
        push_history(
            ledger,
            now_ms,
            Some(trigger),
            Some(occurrence_day),
            "already_claimed",
            Some("same_day_already_claimed"),
            actor,
        );
        ledger.updated_utc_ms = now_ms;
        return Ok(ClaimOutcome::AlreadyClaimed(existing));
    }
    let occurrence = Occurrence {
        occurrence_day: occurrence_day.to_owned(),
        due_utc_ms,
        trigger,
        owner: Uuid::new_v4().to_string(),
        status: OccStatus::Claimed,
        authority_revision: ledger.authority_revision,
        account_generation: ledger.account_generation,
        package_digest: ledger.package_digest.clone(),
        claimed_utc_ms: now_ms,
        started_utc_ms: None,
        finished_utc_ms: None,
        verification: None,
    };
    ledger
        .occurrences
        .insert(occurrence_day.to_owned(), occurrence.clone());
    while ledger.occurrences.len() > MAX_OCCURRENCES {
        let Some(oldest) = ledger.occurrences.keys().next().cloned() else {
            break;
        };
        ledger.occurrences.remove(&oldest);
    }
    push_history(
        ledger,
        now_ms,
        Some(trigger),
        Some(occurrence_day),
        "claimed",
        None,
        actor,
    );
    ledger.updated_utc_ms = now_ms;
    Ok(ClaimOutcome::Claimed(occurrence))
}

#[allow(clippy::too_many_arguments)]
fn authorize_start(
    ledger: &mut Ledger,
    occurrence_day: &str,
    owner: &str,
    trigger: Trigger,
    now_ms: i64,
    actor: Option<&str>,
) -> bool {
    let supported = ledger.capability_supported(&ledger.plugin_id);
    let Some(current) = ledger.occurrences.get(occurrence_day).cloned() else {
        push_history(
            ledger,
            now_ms,
            Some(trigger),
            Some(occurrence_day),
            "start_denied",
            Some("missing_occurrence"),
            actor,
        );
        ledger.updated_utc_ms = now_ms;
        return false;
    };
    let in_window = now_ms >= current.due_utc_ms && now_ms < current.due_utc_ms + MINUTE_MS;
    let matches = in_window
        && current.status == OccStatus::Claimed
        && current.owner == owner
        && current.trigger == trigger
        && current.authority_revision == ledger.authority_revision
        && current.account_generation == ledger.account_generation
        && current.package_digest == ledger.package_digest
        && ledger.checkin_enabled
        && ledger.account_active
        && supported;
    let reason = if current.status != OccStatus::Claimed {
        "not_claimed"
    } else if current.owner != owner {
        "owner_mismatch"
    } else if !ledger.checkin_enabled || !ledger.account_active || !supported {
        "authority_revoked"
    } else if current.authority_revision != ledger.authority_revision
        || current.account_generation != ledger.account_generation
        || current.package_digest != ledger.package_digest
    {
        "stale_authority"
    } else if !in_window {
        "outside_due_window"
    } else {
        ""
    };
    if !matches {
        push_history(
            ledger,
            now_ms,
            Some(trigger),
            Some(occurrence_day),
            "start_denied",
            Some(reason),
            actor,
        );
        ledger.updated_utc_ms = now_ms;
        return false;
    }
    if let Some(occurrence) = ledger.occurrences.get_mut(occurrence_day) {
        occurrence.status = OccStatus::Started;
        occurrence.started_utc_ms = Some(now_ms);
    }
    push_history(
        ledger,
        now_ms,
        Some(trigger),
        Some(occurrence_day),
        "dispatched",
        None,
        actor,
    );
    ledger.updated_utc_ms = now_ms;
    true
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CompleteKind {
    Recorded(OccStatus),
    Stale,
}

struct CompleteResult {
    kind: CompleteKind,
    occurrence: Option<Occurrence>,
}

#[allow(clippy::too_many_arguments)]
fn complete_occurrence(
    ledger: &mut Ledger,
    occurrence_day: &str,
    owner: &str,
    trigger: Trigger,
    target: Option<OccStatus>,
    now_ms: i64,
    actor: Option<&str>,
) -> CompleteResult {
    let supported = ledger.capability_supported(&ledger.plugin_id);
    let existing = ledger.occurrences.get(occurrence_day).cloned();
    let Some(current) = existing else {
        return CompleteResult {
            kind: CompleteKind::Stale,
            occurrence: None,
        };
    };
    if current.status != OccStatus::Started || current.owner != owner || current.trigger != trigger
    {
        push_history(
            ledger,
            now_ms,
            Some(trigger),
            Some(occurrence_day),
            "stale_completion",
            Some("not_started_or_owner_mismatch"),
            actor,
        );
        ledger.updated_utc_ms = now_ms;
        return CompleteResult {
            kind: CompleteKind::Stale,
            occurrence: ledger.occurrences.get(occurrence_day).cloned(),
        };
    }
    let authority_current = ledger.checkin_enabled
        && ledger.account_active
        && supported
        && current.authority_revision == ledger.authority_revision
        && current.account_generation == ledger.account_generation
        && current.package_digest == ledger.package_digest;
    if !authority_current {
        if let Some(occurrence) = ledger.occurrences.get_mut(occurrence_day) {
            occurrence.status = OccStatus::Indeterminate;
        }
        push_history(
            ledger,
            now_ms,
            Some(trigger),
            Some(occurrence_day),
            "stale_completion",
            Some("authority_changed"),
            actor,
        );
        ledger.updated_utc_ms = now_ms;
        return CompleteResult {
            kind: CompleteKind::Stale,
            occurrence: ledger.occurrences.get(occurrence_day).cloned(),
        };
    }
    let Some(status) = target else {
        return CompleteResult {
            kind: CompleteKind::Stale,
            occurrence: ledger.occurrences.get(occurrence_day).cloned(),
        };
    };
    if let Some(occurrence) = ledger.occurrences.get_mut(occurrence_day) {
        occurrence.status = status;
        occurrence.finished_utc_ms = Some(now_ms);
    }
    let outcome = match status {
        OccStatus::Confirmed => "confirmed",
        OccStatus::Rejected => "rejected",
        _ => "completed",
    };
    push_history(
        ledger,
        now_ms,
        Some(trigger),
        Some(occurrence_day),
        outcome,
        None,
        actor,
    );
    ledger.updated_utc_ms = now_ms;
    CompleteResult {
        kind: CompleteKind::Recorded(status),
        occurrence: ledger.occurrences.get(occurrence_day).cloned(),
    }
}

#[allow(clippy::too_many_arguments)]
fn mark_indeterminate(
    ledger: &mut Ledger,
    occurrence_day: &str,
    owner: &str,
    trigger: Trigger,
    detail: &str,
    now_ms: i64,
    actor: Option<&str>,
) -> Option<Occurrence> {
    let current = ledger.occurrences.get(occurrence_day).cloned()?;
    if current.owner != owner || current.trigger != trigger {
        return Some(current);
    }
    if matches!(current.status, OccStatus::Started | OccStatus::Claimed) {
        if let Some(occurrence) = ledger.occurrences.get_mut(occurrence_day) {
            occurrence.status = OccStatus::Indeterminate;
        }
    }
    push_history(
        ledger,
        now_ms,
        Some(trigger),
        Some(occurrence_day),
        "unconfirmed",
        Some(detail),
        actor,
    );
    ledger.updated_utc_ms = now_ms;
    ledger.occurrences.get(occurrence_day).cloned()
}

#[allow(dead_code)] // some variants are only produced by the PostgreSQL slot path
enum DispatchResult {
    Upstream(UpstreamOutcome),
    NotCalled(&'static str),
    StaleCompletion,
    Uncertain,
    TimedOut,
}

async fn dispatch_upstream(
    host: Arc<dyn CheckinHost>,
    authority: &AccountAuthority,
    occurrence: &Occurrence,
    context: &HostContext,
) -> DispatchResult {
    #[cfg(feature = "postgres")]
    if let Some(slots) = postgres_slots() {
        return dispatch_with_postgres_slots(slots, host, authority, occurrence, context).await;
    }
    let _ = (authority, occurrence);
    DispatchResult::Upstream(host.claim(context).await)
}

#[cfg(feature = "postgres")]
async fn dispatch_with_postgres_slots(
    slots: Arc<task_calendar::checkin_slot::CheckinSlots>,
    host: Arc<dyn CheckinHost>,
    authority: &AccountAuthority,
    occurrence: &Occurrence,
    context: &HostContext,
) -> DispatchResult {
    use task_calendar::checkin_slot::{Dispatch, Slot, UpstreamResult};

    let Some(digest) = crate::plugin_package::parse_expected_digest(&occurrence.package_digest)
    else {
        return DispatchResult::NotCalled("invalid_package_digest");
    };
    let task = format!("checkin:{}", occurrence.occurrence_day);
    let revision = i64::try_from(occurrence.authority_revision).unwrap_or(i64::MAX);
    let generation = i64::try_from(occurrence.account_generation).unwrap_or(i64::MAX);
    let slot = Slot {
        tenant: "default",
        account: &authority.account_id,
        task: &task,
        revision,
        account_generation: generation,
        package_digest: &digest,
        due_utc_ms: occurrence.due_utc_ms,
    };
    match slots.set_schedule(slot, true, None).await {
        Ok(true) => {}
        Ok(false) => return DispatchResult::NotCalled("slot_schedule_exists"),
        Err(_) => return DispatchResult::NotCalled("slot_admission_error"),
    }
    let host_for_call = host.clone();
    let context = context.clone();
    let dispatch = slots
        .dispatch(slot, move |_slot| {
            let host = host_for_call.clone();
            let context = context.clone();
            Box::pin(async move {
                match host.claim(&context).await {
                    UpstreamOutcome::Confirmed => UpstreamResult::Confirmed,
                    UpstreamOutcome::Rejected => UpstreamResult::Rejected,
                    UpstreamOutcome::Indeterminate => UpstreamResult::Indeterminate,
                }
            })
        })
        .await;
    match dispatch {
        Ok(Dispatch::Recorded(UpstreamResult::Confirmed)) => {
            DispatchResult::Upstream(UpstreamOutcome::Confirmed)
        }
        Ok(Dispatch::Recorded(UpstreamResult::Rejected)) => {
            DispatchResult::Upstream(UpstreamOutcome::Rejected)
        }
        Ok(Dispatch::Recorded(UpstreamResult::Indeterminate)) | Ok(Dispatch::Indeterminate) => {
            DispatchResult::Upstream(UpstreamOutcome::Indeterminate)
        }
        Ok(Dispatch::StaleCompletion) => DispatchResult::StaleCompletion,
        Ok(Dispatch::AlreadyClaimed) => DispatchResult::NotCalled("slot_already_claimed"),
        Ok(Dispatch::Ineligible) => DispatchResult::NotCalled("slot_ineligible"),
        Err(_) => DispatchResult::Uncertain,
    }
}

#[allow(clippy::too_many_arguments)]
fn run_result_from(
    account_id: &str,
    outcome: &'static str,
    reason: Option<&'static str>,
    capability: CapabilityView,
    plan: PlanView,
    occurrence: Option<&Occurrence>,
    checked_in: bool,
) -> RunResult {
    RunResult {
        account_id: account_id.to_owned(),
        outcome,
        checked_in,
        reason,
        capability,
        plan,
        occurrence: occurrence.map(OccurrenceView::from),
    }
}

async fn slot_evidence_for(
    occurrence: &Occurrence,
    authority: &AccountAuthority,
) -> Option<&'static str> {
    #[cfg(feature = "postgres")]
    {
        use task_calendar::checkin_slot::{Slot, SlotStatus};

        let slots = postgres_slots()?;
        let digest = crate::plugin_package::parse_expected_digest(&occurrence.package_digest)?;
        let task = format!("checkin:{}", occurrence.occurrence_day);
        let revision = i64::try_from(occurrence.authority_revision).ok()?;
        let generation = i64::try_from(occurrence.account_generation).ok()?;
        let slot = Slot {
            tenant: "default",
            account: &authority.account_id,
            task: &task,
            revision,
            account_generation: generation,
            package_digest: &digest,
            due_utc_ms: occurrence.due_utc_ms,
        };
        match slots.status(slot).await.ok()? {
            None => Some("no_matching_slot"),
            Some(SlotStatus::NoStartRecorded) => Some("no_start_recorded"),
            Some(SlotStatus::StartedUnconfirmed) => Some("started_unconfirmed"),
            Some(SlotStatus::Confirmed) => Some("confirmed"),
            Some(SlotStatus::Rejected) => Some("rejected"),
        }
    }
    #[cfg(not(feature = "postgres"))]
    {
        let _ = (occurrence, authority);
        None
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_checkin(
    store: Arc<FileStore>,
    host: Arc<dyn CheckinHost>,
    authority: AccountAuthority,
    trigger: Trigger,
    actor: Option<String>,
    now_ms: i64,
) -> anyhow::Result<RunResult> {
    run_checkin_with_timeout(
        store,
        host,
        authority,
        trigger,
        actor,
        now_ms,
        DEFAULT_CLAIM_TIMEOUT_MS,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn run_checkin_with_timeout(
    store: Arc<FileStore>,
    host: Arc<dyn CheckinHost>,
    authority: AccountAuthority,
    trigger: Trigger,
    actor: Option<String>,
    now_ms: i64,
    timeout_ms: u64,
) -> anyhow::Result<RunResult> {
    run_fenced_checkin(
        store, host, authority, trigger, actor, now_ms, timeout_ms, None, None,
    )
    .await
}

#[cfg(feature = "sqlite-kv")]
pub(crate) async fn run_reviewed_manual(
    store: Arc<FileStore>,
    authority: AccountAuthority,
    actor: String,
    fence: ManualFence,
) -> anyhow::Result<RunResult> {
    let now_ms = Utc::now().timestamp_millis();
    run_fenced_checkin(
        store,
        host(),
        authority,
        Trigger::Manual,
        Some(actor),
        now_ms,
        DEFAULT_CLAIM_TIMEOUT_MS,
        Some(fence),
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn run_fenced_checkin(
    store: Arc<FileStore>,
    host: Arc<dyn CheckinHost>,
    authority: AccountAuthority,
    trigger: Trigger,
    actor: Option<String>,
    now_ms: i64,
    timeout_ms: u64,
    fence: Option<ManualFence>,
    calendar_minute: Option<i64>,
) -> anyhow::Result<RunResult> {
    let elapsed = std::time::Instant::now();
    let timeout_ms = timeout_ms.clamp(1, MAX_HOST_TIMEOUT_MS);
    // A queued bulk action must never write an older authority snapshot back.
    let ledger = if let Some(expected) = &fence {
        let ledger: Ledger = store
            .get(&ledger_key(&authority.account_id))?
            .ok_or(Refusal::Conflict)?;
        ledger.validate()?;
        anyhow::ensure!(
            manual_fence(&ledger, &authority, now_ms)? == *expected,
            Refusal::Conflict
        );
        ledger
    } else {
        sync_authority(store.as_ref(), &authority, now_ms)?
    };
    let capability = capability_view(&authority.plugin_id, ledger.capability.as_ref());
    let allowed = authority.active && capability.state == "supported";
    let plan = plan_view(ledger.plan.as_ref(), allowed);
    let previous = ledger.occurrences.values().next_back().cloned();

    if capability.state != "supported" {
        return Ok(run_result_from(
            &authority.account_id,
            "unsupported",
            Some(capability.reason),
            capability,
            plan,
            previous.as_ref(),
            false,
        ));
    }
    if !authority.active || !ledger.checkin_enabled {
        return Ok(run_result_from(
            &authority.account_id,
            "ineligible",
            Some("account_inactive"),
            capability,
            plan,
            previous.as_ref(),
            false,
        ));
    }

    let (occurrence_day, due_utc_ms) = match trigger {
        Trigger::Manual => manual_occurrence(ledger.plan.as_ref(), now_ms)?,
        Trigger::Scheduled => {
            let Some(plan_config) = ledger.plan.as_ref() else {
                return Ok(run_result_from(
                    &authority.account_id,
                    "ineligible",
                    Some("auto_checkin_disabled"),
                    capability,
                    plan,
                    previous.as_ref(),
                    false,
                ));
            };
            if let Some(due) = calendar_minute {
                anyhow::ensure!(
                    fence.is_some() && !plan_config.auto_enabled && due == floor_minute(now_ms),
                    Refusal::Conflict
                );
                manual_occurrence(Some(plan_config), now_ms)?
            } else {
                if !plan_config.auto_enabled {
                    return Ok(run_result_from(
                        &authority.account_id,
                        "ineligible",
                        Some("auto_checkin_disabled"),
                        capability,
                        plan,
                        previous.as_ref(),
                        false,
                    ));
                }
                match scheduled_occurrence(plan_config, now_ms)? {
                    Some(value) => value,
                    None => {
                        return Ok(run_result_from(
                            &authority.account_id,
                            "ineligible",
                            Some("schedule_not_due"),
                            capability,
                            plan,
                            previous.as_ref(),
                            false,
                        ));
                    }
                }
            }
        }
    };

    if !host.ready_for(
        &authority.plugin_id,
        &authority.plugin_version,
        &authority.package_digest,
    ) {
        return Ok(run_result_from(
            &authority.account_id,
            "runtime_unavailable",
            Some("checkin_host_unavailable"),
            capability,
            plan,
            previous.as_ref(),
            false,
        ));
    }

    let day_for_claim = occurrence_day.clone();
    let actor_for_claim = actor.clone();
    let auth_for_claim = authority.clone();
    let claim = mutate_ledger(store.as_ref(), &authority.account_id, move |ledger| {
        if let Some(due) = calendar_minute {
            anyhow::ensure!(
                due == floor_minute(Utc::now().timestamp_millis()),
                Refusal::Conflict
            );
        }
        if let Some(expected) = &fence {
            // Recheck inside the same ledger transaction that spends the day.
            anyhow::ensure!(
                manual_fence(ledger, &auth_for_claim, Utc::now().timestamp_millis())? == *expected,
                Refusal::Conflict
            );
        }
        claim_occurrence(
            ledger,
            trigger,
            &day_for_claim,
            due_utc_ms,
            now_ms,
            actor_for_claim.as_deref(),
        )
    })?;
    let occurrence = match claim {
        ClaimOutcome::AlreadyClaimed(existing) => {
            let checked_in = existing.status == OccStatus::Confirmed;
            return Ok(run_result_from(
                &authority.account_id,
                "already_claimed",
                Some("same_day_already_claimed"),
                capability,
                plan,
                Some(&existing),
                checked_in,
            ));
        }
        ClaimOutcome::Claimed(occurrence) => occurrence,
    };
    let owner = occurrence.owner.clone();
    let day = occurrence.occurrence_day.clone();
    let actor_for_start = actor.clone();
    let owner_for_start = owner.clone();
    let day_for_start = day.clone();
    let started = mutate_ledger(store.as_ref(), &authority.account_id, move |ledger| {
        Ok(authorize_start(
            ledger,
            &day_for_start,
            &owner_for_start,
            trigger,
            now_ms.saturating_add(elapsed.elapsed().as_millis().min(i64::MAX as u128) as i64),
            actor_for_start.as_deref(),
        ))
    })?;
    if !started {
        return Ok(run_result_from(
            &authority.account_id,
            "ineligible",
            Some("start_denied"),
            capability,
            plan,
            Some(&occurrence),
            false,
        ));
    }

    let cancel = HostCancel::new();
    let _cancel_guard = CancelOnDrop(cancel.clone());
    let context = HostContext {
        account_id: authority.account_id.clone(),
        plugin_id: ledger.plugin_id.clone(),
        plugin_version: ledger.plugin_version.clone(),
        package_digest: ledger.package_digest.clone(),
        account_generation: ledger.account_generation,
        account_active: authority.active,
        timeout_ms,
        cancel: cancel.clone(),
    };
    let dispatch = match tokio::time::timeout(
        Duration::from_millis(timeout_ms),
        dispatch_upstream(host, &authority, &occurrence, &context),
    )
    .await
    {
        Ok(result) => result,
        Err(_) => {
            cancel.cancel();
            DispatchResult::TimedOut
        }
    };

    let outcome = match dispatch {
        DispatchResult::Upstream(UpstreamOutcome::Confirmed) => {
            let actor_for_complete = actor.clone();
            let day_for_complete = day.clone();
            let owner_for_complete = owner.clone();
            let completed = mutate_ledger(store.as_ref(), &authority.account_id, move |ledger| {
                Ok(complete_occurrence(
                    ledger,
                    &day_for_complete,
                    &owner_for_complete,
                    trigger,
                    Some(OccStatus::Confirmed),
                    now_ms,
                    actor_for_complete.as_deref(),
                ))
            })?;
            if completed.kind == CompleteKind::Recorded(OccStatus::Confirmed) {
                ("confirmed", None, true, completed.occurrence)
            } else {
                (
                    "unconfirmed",
                    Some("stale_completion"),
                    false,
                    completed.occurrence,
                )
            }
        }
        DispatchResult::Upstream(UpstreamOutcome::Rejected) => {
            let actor_for_complete = actor.clone();
            let day_for_complete = day.clone();
            let owner_for_complete = owner.clone();
            let completed = mutate_ledger(store.as_ref(), &authority.account_id, move |ledger| {
                Ok(complete_occurrence(
                    ledger,
                    &day_for_complete,
                    &owner_for_complete,
                    trigger,
                    Some(OccStatus::Rejected),
                    now_ms,
                    actor_for_complete.as_deref(),
                ))
            })?;
            if completed.kind == CompleteKind::Recorded(OccStatus::Rejected) {
                ("rejected", None, false, completed.occurrence)
            } else {
                (
                    "unconfirmed",
                    Some("stale_completion"),
                    false,
                    completed.occurrence,
                )
            }
        }
        DispatchResult::Upstream(UpstreamOutcome::Indeterminate) => {
            let actor_for_mark = actor.clone();
            let day_for_mark = day.clone();
            let owner_for_mark = owner.clone();
            let updated = mutate_ledger(store.as_ref(), &authority.account_id, move |ledger| {
                Ok(mark_indeterminate(
                    ledger,
                    &day_for_mark,
                    &owner_for_mark,
                    trigger,
                    "upstream_indeterminate",
                    now_ms,
                    actor_for_mark.as_deref(),
                ))
            })?;
            (
                "unconfirmed",
                Some("upstream_indeterminate"),
                false,
                updated,
            )
        }
        DispatchResult::Uncertain => {
            let actor_for_mark = actor.clone();
            let day_for_mark = day.clone();
            let owner_for_mark = owner.clone();
            let updated = mutate_ledger(store.as_ref(), &authority.account_id, move |ledger| {
                Ok(mark_indeterminate(
                    ledger,
                    &day_for_mark,
                    &owner_for_mark,
                    trigger,
                    "slot_uncertain",
                    now_ms,
                    actor_for_mark.as_deref(),
                ))
            })?;
            ("unconfirmed", Some("slot_uncertain"), false, updated)
        }
        DispatchResult::TimedOut => {
            let actor_for_mark = actor.clone();
            let day_for_mark = day.clone();
            let owner_for_mark = owner.clone();
            let updated = mutate_ledger(store.as_ref(), &authority.account_id, move |ledger| {
                Ok(mark_indeterminate(
                    ledger,
                    &day_for_mark,
                    &owner_for_mark,
                    trigger,
                    "upstream_timeout",
                    now_ms,
                    actor_for_mark.as_deref(),
                ))
            })?;
            ("unconfirmed", Some("upstream_timeout"), false, updated)
        }
        DispatchResult::StaleCompletion => {
            let actor_for_mark = actor.clone();
            let day_for_mark = day.clone();
            let owner_for_mark = owner.clone();
            let updated = mutate_ledger(store.as_ref(), &authority.account_id, move |ledger| {
                Ok(mark_indeterminate(
                    ledger,
                    &day_for_mark,
                    &owner_for_mark,
                    trigger,
                    "stale_completion",
                    now_ms,
                    actor_for_mark.as_deref(),
                ))
            })?;
            ("unconfirmed", Some("stale_completion"), false, updated)
        }
        DispatchResult::NotCalled(reason) => {
            let actor_for_mark = actor.clone();
            let day_for_mark = day.clone();
            let owner_for_mark = owner.clone();
            let updated = mutate_ledger(store.as_ref(), &authority.account_id, move |ledger| {
                Ok(mark_indeterminate(
                    ledger,
                    &day_for_mark,
                    &owner_for_mark,
                    trigger,
                    "not_dispatched",
                    now_ms,
                    actor_for_mark.as_deref(),
                ))
            })?;
            ("ineligible", Some(reason), false, updated)
        }
    };
    let (outcome_name, reason, checked_in, final_occurrence) = outcome;
    Ok(run_result_from(
        &authority.account_id,
        outcome_name,
        reason,
        capability,
        plan,
        final_occurrence.as_ref(),
        checked_in,
    ))
}

pub(crate) async fn verify_checkin(
    store: Arc<FileStore>,
    host: Arc<dyn CheckinHost>,
    authority: AccountAuthority,
    occurrence_day: Option<String>,
    now_ms: i64,
) -> anyhow::Result<VerifyResult> {
    let ledger = sync_authority(store.as_ref(), &authority, now_ms)?;
    let capability = capability_view(&authority.plugin_id, ledger.capability.as_ref());
    let allowed = authority.active && capability.state == "supported";
    let plan = plan_view(ledger.plan.as_ref(), allowed);
    let target = match occurrence_day.as_deref() {
        Some(day) => {
            anyhow::ensure!(valid_day(day), Refusal::Input);
            let found = ledger.occurrences.get(day).ok_or(Refusal::NotFound)?;
            anyhow::ensure!(
                matches!(found.status, OccStatus::Started | OccStatus::Indeterminate),
                Refusal::Conflict
            );
            found.clone()
        }
        None => ledger
            .occurrences
            .values()
            .rev()
            .find(|occurrence| {
                matches!(
                    occurrence.status,
                    OccStatus::Started | OccStatus::Indeterminate
                )
            })
            .cloned()
            .ok_or(Refusal::NotFound)?,
    };
    anyhow::ensure!(
        target.package_digest == ledger.package_digest
            && target.account_generation == ledger.account_generation,
        Refusal::Conflict
    );
    let slot_evidence = slot_evidence_for(&target, &authority).await;
    if !host.ready_for(
        &authority.plugin_id,
        &authority.plugin_version,
        &authority.package_digest,
    ) {
        return Ok(VerifyResult {
            account_id: authority.account_id,
            outcome: "runtime_unavailable",
            verification: None,
            checked_in: false,
            reason: Some("checkin_host_unavailable"),
            capability,
            plan,
            occurrence: Some(OccurrenceView::from(&target)),
            slot_evidence,
        });
    }
    let cancel = HostCancel::new();
    let _cancel_guard = CancelOnDrop(cancel.clone());
    let context = HostContext {
        account_id: authority.account_id.clone(),
        plugin_id: ledger.plugin_id.clone(),
        plugin_version: ledger.plugin_version.clone(),
        package_digest: ledger.package_digest.clone(),
        account_generation: ledger.account_generation,
        account_active: authority.active,
        timeout_ms: VERIFY_TIMEOUT_MS,
        cancel: cancel.clone(),
    };
    let verification = match tokio::time::timeout(
        Duration::from_millis(VERIFY_TIMEOUT_MS),
        host.verify(&context),
    )
    .await
    {
        Ok(outcome) => outcome,
        Err(_) => {
            cancel.cancel();
            VerificationOutcome::Unknown
        }
    };
    let day = target.occurrence_day.clone();
    let actor_day = day.clone();
    let verified = mutate_ledger(store.as_ref(), &authority.account_id, move |ledger| {
        let current = ledger
            .occurrences
            .get(&actor_day)
            .cloned()
            .ok_or(Refusal::NotFound)?;
        anyhow::ensure!(
            matches!(
                current.status,
                OccStatus::Started | OccStatus::Indeterminate
            ),
            Refusal::Conflict
        );
        anyhow::ensure!(
            current.package_digest == ledger.package_digest
                && current.account_generation == ledger.account_generation,
            Refusal::Conflict
        );
        let record = VerificationRecord {
            outcome: verification,
            at_utc_ms: now_ms,
        };
        if let Some(occurrence) = ledger.occurrences.get_mut(&actor_day) {
            occurrence.verification = Some(record);
        }
        let detail = match verification {
            VerificationOutcome::CheckedIn => "checked_in",
            VerificationOutcome::NotCheckedIn => "not_checked_in",
            VerificationOutcome::Unknown => "unknown",
        };
        push_history(
            ledger,
            now_ms,
            Some(current.trigger),
            Some(&actor_day),
            "verified",
            Some(detail),
            None,
        );
        ledger.updated_utc_ms = now_ms;
        Ok(ledger.occurrences.get(&actor_day).cloned())
    })?;
    Ok(VerifyResult {
        account_id: authority.account_id,
        outcome: "verification_recorded",
        verification: Some(verification),
        checked_in: false,
        reason: None,
        capability,
        plan,
        occurrence: verified.as_ref().map(OccurrenceView::from),
        slot_evidence,
    })
}

fn normalized_schedule(cron: &str, timezone: &str) -> anyhow::Result<(String, String)> {
    let cron = cron.trim();
    task_calendar::parse_cron(cron).map_err(|_| Refusal::Input)?;
    let normalized = cron.split_ascii_whitespace().collect::<Vec<_>>().join(" ");
    let tz = task_calendar::parse_timezone(timezone.trim()).map_err(|_| Refusal::Input)?;
    Ok((normalized, tz.to_string()))
}

pub(crate) fn set_schedule(
    store: &FileStore,
    authority: &AccountAuthority,
    input: ScheduleInput,
    actor: Option<String>,
    now_ms: i64,
) -> anyhow::Result<AccountCheckinView> {
    anyhow::ensure!(valid_account_id(&authority.account_id), Refusal::Input);
    let (cron, timezone) = normalized_schedule(&input.cron, &input.timezone)?;
    #[cfg(feature = "sqlite-kv")]
    let cancel_window = calendar_window::current(store, authority)?.is_some_and(|cal| cal.enabled);
    #[cfg(not(feature = "sqlite-kv"))]
    let cancel_window = false;
    // A legacy client may explicitly turn the plan off, but cannot silently
    // replace a currently active window with a cron schedule.
    anyhow::ensure!(!cancel_window || !input.auto_enabled, Refusal::Conflict);
    let _ = sync_authority(store, authority, now_ms)?;
    let auth = authority.clone();
    let updated = mutate_ledger(store, &authority.account_id, move |ledger| {
        let plan_revision = ledger.plan.as_ref().map_or(0, |plan| plan.revision);
        anyhow::ensure!(
            input.expected_plan_revision == plan_revision,
            Refusal::Conflict
        );
        let supported = ledger.capability_supported(&ledger.plugin_id);
        anyhow::ensure!(
            !input.auto_enabled || (supported && ledger.account_active),
            Refusal::Unsupported
        );
        let unchanged = ledger.plan.as_ref().is_some_and(|plan| {
            plan.cron == cron
                && plan.timezone == timezone
                && plan.auto_enabled == input.auto_enabled
        });
        if unchanged && !cancel_window {
            return Ok(ledger.clone());
        }
        let revision = plan_revision.checked_add(1).ok_or(Refusal::Conflict)?;
        ledger.plan = Some(Plan {
            cron: cron.clone(),
            timezone: timezone.clone(),
            auto_enabled: input.auto_enabled,
            revision,
            updated_utc_ms: now_ms,
        });
        ledger.effective_plan_maintenance();
        if !ledger.checkin_enabled && input.auto_enabled {
            return Err(Refusal::Unsupported.into());
        }
        ledger.authority_revision = ledger.authority_revision.saturating_add(1);
        push_history(
            ledger,
            now_ms,
            None,
            None,
            "schedule_updated",
            Some(if input.auto_enabled {
                "auto_enabled"
            } else {
                "auto_disabled"
            }),
            actor.as_deref(),
        );
        ledger.updated_utc_ms = now_ms;
        Ok(ledger.clone())
    })?;
    Ok(view_from(&updated, &auth))
}

pub(crate) fn set_capability(
    store: &FileStore,
    authority: &AccountAuthority,
    declared: DeclaredCapability,
    actor: Option<String>,
    now_ms: i64,
) -> anyhow::Result<AccountCheckinView> {
    anyhow::ensure!(valid_account_id(&authority.account_id), Refusal::Input);
    let _ = sync_authority(store, authority, now_ms)?;
    let auth = authority.clone();
    let updated = mutate_ledger(store, &authority.account_id, move |ledger| {
        if ledger.capability.as_ref() == Some(&declared) {
            return Ok(ledger.clone());
        }
        ledger.capability = Some(declared.clone());
        ledger.effective_plan_maintenance();
        ledger.authority_revision = ledger.authority_revision.saturating_add(1);
        let detail = if declared.checkin {
            "checkin"
        } else if declared.claims {
            "claims_only"
        } else {
            "no_checkin"
        };
        push_history(
            ledger,
            now_ms,
            None,
            None,
            "capability_recorded",
            Some(detail),
            actor.as_deref(),
        );
        ledger.updated_utc_ms = now_ms;
        Ok(ledger.clone())
    })?;
    Ok(view_from(&updated, &auth))
}

fn view_from(ledger: &Ledger, authority: &AccountAuthority) -> AccountCheckinView {
    let capability = capability_view(&authority.plugin_id, ledger.capability.as_ref());
    let allowed = authority.active && capability.state == "supported";
    let latest = ledger
        .occurrences
        .values()
        .next_back()
        .map(OccurrenceView::from);
    AccountCheckinView {
        account_id: authority.account_id.clone(),
        plugin_id: authority.plugin_id.clone(),
        plugin_version: authority.plugin_version.clone(),
        package_digest: authority.package_digest.clone(),
        account_revision: authority.account_revision,
        account_active: authority.active,
        capability,
        plan: plan_view(ledger.plan.as_ref(), allowed),
        latest,
        history_count: ledger.history.len(),
        #[cfg(feature = "sqlite-kv")]
        calendar_window: None,
    }
}

fn manual_fence(
    ledger: &Ledger,
    authority: &AccountAuthority,
    now_ms: i64,
) -> anyhow::Result<ManualFence> {
    anyhow::ensure!(
        ledger.account_id == authority.account_id
            && ledger.account_revision == authority.account_revision
            && ledger.account_generation == authority.account_generation
            && ledger.package_digest == authority.package_digest
            && ledger.plugin_id == authority.plugin_id
            && ledger.plugin_version == authority.plugin_version
            && ledger.account_active
            && authority.active
            && ledger.checkin_enabled
            && ledger.capability_supported(&authority.plugin_id),
        Refusal::Conflict
    );
    Ok(ManualFence {
        account_id: ledger.account_id.clone(),
        account_revision: ledger.account_revision,
        account_generation: ledger.account_generation,
        authority_revision: ledger.authority_revision,
        plan_revision: ledger.plan.as_ref().map_or(0, |plan| plan.revision),
        package_digest: ledger.package_digest.clone(),
        occurrence_day: manual_occurrence(ledger.plan.as_ref(), now_ms)?.0,
    })
}

#[cfg(feature = "sqlite-kv")]
fn manual_evidence_matches(ledger: &Ledger, authority: &AccountAuthority) -> bool {
    ledger.account_id == authority.account_id
        && ledger.package_digest == authority.package_digest
        && ledger.plugin_version == authority.plugin_version
        && ledger.plugin_id == authority.plugin_id
        && ledger.account_revision == authority.account_revision
        && ledger.account_generation == authority.account_generation
        && ledger.account_active
}

#[cfg(feature = "sqlite-kv")]
pub(crate) fn manual_preview(
    store: &FileStore,
    authority: &AccountAuthority,
    now_ms: i64,
) -> anyhow::Result<(&'static str, Option<ManualFence>)> {
    if !authority.active {
        return Ok(("account_inactive", None));
    }
    let Some(ledger) = store.get::<Ledger>(&ledger_key(&authority.account_id))? else {
        return Ok(("capability_not_observed", None));
    };
    ledger.validate()?;
    if !manual_evidence_matches(&ledger, authority) {
        return Ok(("authority_changed", None));
    }
    manual_preview_from_ledger(&ledger, authority, now_ms)
}

#[cfg(feature = "sqlite-kv")]
fn manual_preview_from_ledger(
    ledger: &Ledger,
    authority: &AccountAuthority,
    now_ms: i64,
) -> anyhow::Result<(&'static str, Option<ManualFence>)> {
    let capability = capability_view(&authority.plugin_id, ledger.capability.as_ref());
    if capability.state != "supported" {
        return Ok((capability.reason, None));
    }
    let fence = manual_fence(ledger, authority, now_ms)?;
    if ledger.occurrences.contains_key(&fence.occurrence_day) {
        return Ok(("already_claimed", None));
    }
    if !host().ready_for(
        &authority.plugin_id,
        &authority.plugin_version,
        &authority.package_digest,
    ) {
        return Ok(("runtime_unavailable", None));
    }
    Ok(("eligible", Some(fence)))
}

/// Local operation state only. Does not grant dispatch authority or prove upstream
/// access. Reads the same ledger and runner pin that a daily preview uses.
#[cfg(feature = "sqlite-kv")]
#[derive(Serialize)]
pub(crate) struct DailyOperationsView {
    manual_preview: &'static str,
    capability_evidence: &'static str,
    schedule_configuration: &'static str,
}

#[cfg(feature = "sqlite-kv")]
pub(crate) fn daily_operations_view(
    store: &FileStore,
    authority: &AccountAuthority,
    now_ms: i64,
) -> anyhow::Result<DailyOperationsView> {
    let blocked = |reason| DailyOperationsView {
        manual_preview: reason,
        capability_evidence: "not_observed",
        schedule_configuration: "not_available",
    };
    if !authority.active {
        return Ok(blocked("account_inactive"));
    }
    let Some(ledger) = store.get::<Ledger>(&ledger_key(&authority.account_id))? else {
        return Ok(blocked("capability_not_observed"));
    };
    ledger.validate()?;
    if !manual_evidence_matches(&ledger, authority) {
        return Ok(blocked("authority_changed"));
    }
    let (manual_preview, _) = manual_preview_from_ledger(&ledger, authority, now_ms)?;
    let capability_evidence = if ledger.capability.is_some() {
        "admin_recorded"
    } else {
        "not_observed"
    };
    let schedule_configuration = if !ledger.checkin_enabled {
        "not_available"
    } else if let Some(window) = calendar_window::from_ledger(store, authority, &ledger)? {
        if window.enabled {
            "calendar_window_enabled"
        } else {
            "configured_disabled"
        }
    } else {
        match ledger.plan.as_ref() {
            Some(plan) if plan.auto_enabled => "legacy_cron_enabled",
            Some(_) => "configured_disabled",
            None => "not_configured",
        }
    };
    Ok(DailyOperationsView {
        manual_preview,
        capability_evidence,
        schedule_configuration,
    })
}

pub(crate) fn account_view(
    store: &FileStore,
    authority: &AccountAuthority,
) -> anyhow::Result<AccountCheckinView> {
    anyhow::ensure!(valid_account_id(&authority.account_id), Refusal::Input);
    let ledger = match store.get::<Ledger>(&ledger_key(&authority.account_id))? {
        Some(ledger) => {
            ledger.validate()?;
            ledger
        }
        None => Ledger::new(authority),
    };
    let view = view_from(&ledger, authority);
    #[cfg(feature = "sqlite-kv")]
    let view = {
        let mut view = view;
        view.calendar_window = calendar_window::from_ledger(store, authority, &ledger)?;
        view
    };
    Ok(view)
}

pub(crate) fn history(
    store: &FileStore,
    account_id: &str,
    limit: usize,
) -> anyhow::Result<Vec<HistoryEvent>> {
    anyhow::ensure!(valid_account_id(account_id), Refusal::Input);
    let Some(ledger) = store.get::<Ledger>(&ledger_key(account_id))? else {
        return Ok(Vec::new());
    };
    ledger.validate()?;
    let limit = limit.clamp(1, MAX_HISTORY);
    Ok(ledger.history.iter().rev().take(limit).cloned().collect())
}

pub(crate) fn on_account_revoked(
    store: &FileStore,
    account_id: &str,
    now_ms: i64,
) -> anyhow::Result<()> {
    if !valid_account_id(account_id) {
        return Ok(());
    }
    let key = ledger_key(account_id);
    let Some(ledger) = store.get::<Ledger>(&key)? else {
        return Ok(());
    };
    ledger.validate()?;
    mutate_ledger::<(), _>(store, account_id, move |ledger| {
        if ledger.account_active || ledger.checkin_enabled {
            ledger.account_active = false;
            ledger.checkin_enabled = false;
            ledger.authority_revision = ledger.authority_revision.saturating_add(1);
            ledger.effective_plan_maintenance();
            push_history(ledger, now_ms, None, None, "revoked", None, None);
            ledger.updated_utc_ms = now_ms;
        }
        Ok(())
    })?;
    Ok(())
}

fn authority_from_ledger(ledger: &Ledger) -> AccountAuthority {
    AccountAuthority {
        account_id: ledger.account_id.clone(),
        plugin_id: ledger.plugin_id.clone(),
        plugin_version: ledger.plugin_version.clone(),
        package_digest: ledger.package_digest.clone(),
        account_revision: ledger.account_revision,
        account_generation: ledger.account_generation,
        active: ledger.account_active,
    }
}

async fn worker_tick(store: Arc<FileStore>) -> anyhow::Result<usize> {
    let host = host();
    if !host.available() {
        return Ok(0);
    }
    let keys = store.list(KEY_PREFIX)?;
    let mut processed = 0usize;
    for key in keys {
        let now_ms = Utc::now().timestamp_millis();
        let Some(ledger) = store.get::<Ledger>(&key)? else {
            continue;
        };
        if ledger.validate().is_err()
            || !ledger.account_active
            || !ledger.checkin_enabled
            || !ledger.capability_supported(&ledger.plugin_id)
        {
            continue;
        }
        let Some(plan) = ledger.plan.as_ref() else {
            continue;
        };
        let authority = authority_from_ledger(&ledger);
        #[cfg(feature = "sqlite-kv")]
        if !plan.auto_enabled {
            let due = match calendar_window::due(store.as_ref(), &ledger, now_ms) {
                Ok(due) => due,
                Err(error) => {
                    tracing::warn!(account = %ledger.account_id, %error, "skipped unavailable calendar window");
                    continue;
                }
            };
            if let Some(slot) = due {
                let fence = manual_fence(&ledger, &authority, now_ms)?;
                if fence.occurrence_day != slot.local_date {
                    continue;
                }
                match run_fenced_checkin(
                    store.clone(),
                    host.clone(),
                    authority.clone(),
                    Trigger::Scheduled,
                    None,
                    now_ms,
                    DEFAULT_CLAIM_TIMEOUT_MS,
                    Some(fence),
                    Some(slot.at_utc_ms),
                )
                .await
                {
                    Ok(run) if !matches!(run.outcome, "already_claimed" | "ineligible") => {
                        processed += 1
                    }
                    Ok(_) => {}
                    Err(e) if matches!(e.downcast_ref::<Refusal>(), Some(Refusal::Conflict)) => {}
                    Err(error) => {
                        tracing::warn!(account = %ledger.account_id, %error, "calendar slot was not confirmed")
                    }
                }
            }
            continue;
        }
        if !plan.auto_enabled || scheduled_occurrence(plan, now_ms)?.is_none() {
            continue;
        }
        let result = run_checkin(
            store.clone(),
            host.clone(),
            authority,
            Trigger::Scheduled,
            None,
            now_ms,
        )
        .await?;
        if !matches!(result.outcome, "already_claimed" | "ineligible") {
            processed += 1;
        }
    }
    Ok(processed)
}

pub(crate) fn spawn_worker(state: crate::api::openai::AppState) {
    let store = state.alert_store.clone();
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(15));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        ticker.tick().await;
        loop {
            ticker.tick().await;
            if let Err(error) = worker_tick(store.clone()).await {
                tracing::warn!(error = %error, "plugin check-in scheduler tick failed");
            }
        }
    });
}

#[cfg(all(test, feature = "sqlite-kv"))]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Mutex;

    struct FakeHost {
        available: bool,
        claim_result: Mutex<UpstreamOutcome>,
        verify_result: Mutex<VerificationOutcome>,
        claims: AtomicUsize,
        verifies: AtomicUsize,
    }

    impl FakeHost {
        fn new(claim: UpstreamOutcome, verify: VerificationOutcome) -> Self {
            Self {
                available: true,
                claim_result: Mutex::new(claim),
                verify_result: Mutex::new(verify),
                claims: AtomicUsize::new(0),
                verifies: AtomicUsize::new(0),
            }
        }
    }

    #[async_trait::async_trait]
    impl CheckinHost for FakeHost {
        fn available(&self) -> bool {
            self.available
        }

        async fn claim(&self, _context: &HostContext) -> UpstreamOutcome {
            self.claims.fetch_add(1, Ordering::SeqCst);
            *self.claim_result.lock().unwrap()
        }

        async fn verify(&self, _context: &HostContext) -> VerificationOutcome {
            self.verifies.fetch_add(1, Ordering::SeqCst);
            *self.verify_result.lock().unwrap()
        }
    }

    fn authority() -> AccountAuthority {
        AccountAuthority {
            account_id: "account-a".to_owned(),
            plugin_id: "agent2api-wasm-fixture".to_owned(),
            plugin_version: "1.0.0".to_owned(),
            package_digest: "ab".repeat(32),
            account_revision: 1,
            account_generation: 1,
            active: true,
        }
    }

    fn enabled_store(dir: &std::path::Path, authority: &AccountAuthority) -> FileStore {
        let store = FileStore::open(dir.to_owned()).unwrap();
        set_capability(
            &store,
            authority,
            DeclaredCapability {
                checkin: true,
                claims: true,
            },
            Some("admin".to_owned()),
            1_800_000_000_000,
        )
        .unwrap();
        store
    }

    #[test]
    fn operation_status_never_reuses_observation_from_a_different_account_revision() {
        let dir = tempfile::tempdir().unwrap();
        let mut auth = authority();
        let store = enabled_store(dir.path(), &auth);
        let now = 1_800_000_000_000;
        auth.account_revision += 1;
        let stale = daily_operations_view(&store, &auth, now).unwrap();
        assert_eq!(stale.manual_preview, "authority_changed");
        assert_eq!(stale.capability_evidence, "not_observed");
        assert_eq!(stale.schedule_configuration, "not_available");

        auth.active = false;
        let inactive = daily_operations_view(&store, &auth, now).unwrap();
        assert_eq!(inactive.manual_preview, "account_inactive");
        assert_eq!(inactive.schedule_configuration, "not_available");

        auth.active = true;
        auth.account_revision -= 1;
        auth.package_digest = "cd".repeat(32);
        let wrong_package = daily_operations_view(&store, &auth, now).unwrap();
        assert_eq!(wrong_package.manual_preview, "authority_changed");
    }

    #[test]
    fn capabilities_never_equate_claims_or_status_queries_with_checkin() {
        let claims_only = capability_view(
            "agent2api-wasm-fixture",
            Some(&DeclaredCapability {
                checkin: false,
                claims: true,
            }),
        );
        assert_eq!(claims_only.state, "unsupported");
        assert_eq!(claims_only.reason, "claims_only_not_checkin");
        assert_eq!(claims_only.method, None);

        let supported = capability_view(
            "agent2api-wasm-fixture",
            Some(&DeclaredCapability {
                checkin: true,
                claims: true,
            }),
        );
        assert_eq!(supported.state, "supported");
        assert_eq!(supported.method, Some("checkin.claim"));

        assert_eq!(
            capability_view("agent2api-task-fixture", None).state,
            "unsupported"
        );
        assert_eq!(
            capability_view("agent2api-collector-fixture", None).state,
            "unsupported"
        );
        assert_eq!(
            capability_view("agent2api-wasm-unobserved", None).state,
            "unknown"
        );
    }

    #[tokio::test]
    async fn unsupported_plugin_returns_unsupported_without_dispatch() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_owned()).unwrap());
        let authority = authority();
        set_capability(
            store.as_ref(),
            &authority,
            DeclaredCapability {
                checkin: false,
                claims: true,
            },
            Some("admin".to_owned()),
            1_800_000_000_000,
        )
        .unwrap();
        let host = Arc::new(FakeHost::new(
            UpstreamOutcome::Confirmed,
            VerificationOutcome::CheckedIn,
        ));
        let result = run_checkin(
            store.clone(),
            host.clone(),
            authority.clone(),
            Trigger::Manual,
            Some("admin".to_owned()),
            1_800_000_000_000,
        )
        .await
        .unwrap();
        assert_eq!(result.outcome, "unsupported");
        assert_eq!(result.reason, Some("claims_only_not_checkin"));
        assert!(!result.checked_in);
        assert_eq!(host.claims.load(Ordering::SeqCst), 0);
        let events = history(store.as_ref(), &authority.account_id, 10).unwrap();
        assert!(!events
            .iter()
            .any(|event| matches!(event.outcome.as_str(), "claimed" | "dispatched")));
        let view = account_view(store.as_ref(), &authority).unwrap();
        assert_eq!(view.capability.state, "unsupported");
        assert!(view.latest.is_none());
    }

    #[tokio::test]
    async fn manual_and_scheduled_share_daily_dedup_across_restart() {
        let dir = tempfile::tempdir().unwrap();
        let authority = authority();
        let store = Arc::new(enabled_store(dir.path(), &authority));
        let host = Arc::new(FakeHost::new(
            UpstreamOutcome::Confirmed,
            VerificationOutcome::CheckedIn,
        ));
        let now = 1_800_000_000_000i64;
        let first = run_checkin(
            store.clone(),
            host.clone(),
            authority.clone(),
            Trigger::Manual,
            Some("admin".to_owned()),
            now,
        )
        .await
        .unwrap();
        assert_eq!(first.outcome, "confirmed");
        assert!(first.checked_in);
        assert_eq!(host.claims.load(Ordering::SeqCst), 1);

        let duplicate = run_checkin(
            store.clone(),
            host.clone(),
            authority.clone(),
            Trigger::Manual,
            Some("admin".to_owned()),
            now + 5 * MINUTE_MS,
        )
        .await
        .unwrap();
        assert_eq!(duplicate.outcome, "already_claimed");
        assert!(duplicate.checked_in);
        assert_eq!(host.claims.load(Ordering::SeqCst), 1);

        // Enable an auto schedule matching the next minute; same local day is
        // already claimed by the manual trigger, so no second upstream call.
        let view = set_schedule(
            store.as_ref(),
            &authority,
            ScheduleInput {
                expected_plan_revision: 0,
                cron: "* * * * *".to_owned(),
                timezone: "Asia/Shanghai".to_owned(),
                auto_enabled: true,
            },
            Some("admin".to_owned()),
            now + 2 * MINUTE_MS,
        )
        .unwrap();
        assert!(view.plan.auto_enabled);
        let scheduled = run_checkin(
            store.clone(),
            host.clone(),
            authority.clone(),
            Trigger::Scheduled,
            None,
            now + 2 * MINUTE_MS,
        )
        .await
        .unwrap();
        assert_eq!(scheduled.outcome, "already_claimed");
        assert_eq!(host.claims.load(Ordering::SeqCst), 1);

        // Reopen storage as a restarted instance: the same day stays spent.
        drop(store);
        let reopened = Arc::new(FileStore::open(dir.path().to_owned()).unwrap());
        let after_restart = run_checkin(
            reopened.clone(),
            host.clone(),
            authority.clone(),
            Trigger::Manual,
            Some("admin".to_owned()),
            now + 3 * MINUTE_MS,
        )
        .await
        .unwrap();
        assert_eq!(after_restart.outcome, "already_claimed");
        assert_eq!(host.claims.load(Ordering::SeqCst), 1);
        let events = history(reopened.as_ref(), &authority.account_id, 50).unwrap();
        assert!(events.iter().any(|event| event.outcome == "confirmed"));
        assert!(events
            .iter()
            .any(|event| event.outcome == "already_claimed"));
    }

    #[tokio::test]
    async fn indeterminate_stays_spent_and_verification_never_reports_success() {
        let dir = tempfile::tempdir().unwrap();
        let authority = authority();
        let store = Arc::new(enabled_store(dir.path(), &authority));
        let host = Arc::new(FakeHost::new(
            UpstreamOutcome::Indeterminate,
            VerificationOutcome::CheckedIn,
        ));
        let now = 1_800_000_000_000i64;
        let first = run_checkin(
            store.clone(),
            host.clone(),
            authority.clone(),
            Trigger::Manual,
            Some("admin".to_owned()),
            now,
        )
        .await
        .unwrap();
        assert_eq!(first.outcome, "unconfirmed");
        assert!(!first.checked_in);
        assert_eq!(host.claims.load(Ordering::SeqCst), 1);
        assert_eq!(first.occurrence.unwrap().status, OccStatus::Indeterminate);

        // No blind retry, even later in the same day.
        let retry = run_checkin(
            store.clone(),
            host.clone(),
            authority.clone(),
            Trigger::Manual,
            Some("admin".to_owned()),
            now + 10 * MINUTE_MS,
        )
        .await
        .unwrap();
        assert_eq!(retry.outcome, "already_claimed");
        assert!(!retry.checked_in);
        assert_eq!(host.claims.load(Ordering::SeqCst), 1);

        // Verification queries status only; checked_in remains false and the
        // occurrence is never upgraded to confirmed by a status query.
        let verified = verify_checkin(
            store.clone(),
            host.clone(),
            authority.clone(),
            None,
            now + 11 * MINUTE_MS,
        )
        .await
        .unwrap();
        assert_eq!(verified.outcome, "verification_recorded");
        assert_eq!(verified.verification, Some(VerificationOutcome::CheckedIn));
        assert!(!verified.checked_in);
        assert_eq!(host.claims.load(Ordering::SeqCst), 1);
        assert_eq!(host.verifies.load(Ordering::SeqCst), 1);
        let occurrence = verified.occurrence.unwrap();
        assert_eq!(occurrence.status, OccStatus::Indeterminate);
        assert_eq!(
            occurrence.verification.unwrap().outcome,
            VerificationOutcome::CheckedIn
        );

        // Revoking and restoring authorization never auto-dispatches the spent day.
        let mut revoked = authority.clone();
        revoked.active = false;
        let _ = sync_authority(store.as_ref(), &revoked, now + 12 * MINUTE_MS).unwrap();
        let _ = sync_authority(store.as_ref(), &authority, now + 13 * MINUTE_MS).unwrap();
        let after_restore = run_checkin(
            store.clone(),
            host.clone(),
            authority.clone(),
            Trigger::Manual,
            Some("admin".to_owned()),
            now + 14 * MINUTE_MS,
        )
        .await
        .unwrap();
        assert_eq!(after_restore.outcome, "already_claimed");
        assert_eq!(host.claims.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn revocation_fences_start_and_restore_requires_explicit_opt_in() {
        let dir = tempfile::tempdir().unwrap();
        let authority = authority();
        let store = enabled_store(dir.path(), &authority);
        let now = 1_800_000_000_000i64;
        let view = set_schedule(
            &store,
            &authority,
            ScheduleInput {
                expected_plan_revision: 0,
                cron: "0 8 * * *".to_owned(),
                timezone: "UTC".to_owned(),
                auto_enabled: true,
            },
            Some("admin".to_owned()),
            now,
        )
        .unwrap();
        assert!(view.plan.auto_enabled);

        on_account_revoked(&store, &authority.account_id, now + 1).unwrap();
        let revoked_authority = AccountAuthority {
            active: false,
            ..authority.clone()
        };
        let revoked_view = account_view(&store, &revoked_authority).unwrap();
        assert!(!revoked_view.account_active);
        assert!(!revoked_view.plan.auto_enabled);
        assert!(!revoked_view.capability.state.is_empty());
        assert!(set_schedule(
            &store,
            &revoked_authority,
            ScheduleInput {
                expected_plan_revision: revoked_view.plan.revision,
                cron: "0 8 * * *".to_owned(),
                timezone: "UTC".to_owned(),
                auto_enabled: true,
            },
            None,
            now + 2,
        )
        .is_err());

        // A revoked ledger fails closed and never dispatches upstream.
        let host = Arc::new(FakeHost::new(
            UpstreamOutcome::Confirmed,
            VerificationOutcome::Unknown,
        ));
        let blocked = run_checkin(
            Arc::new(FileStore::open(dir.path().to_owned()).unwrap()),
            host.clone(),
            revoked_authority,
            Trigger::Manual,
            None,
            now + 2,
        )
        .await
        .unwrap();
        assert_eq!(blocked.outcome, "ineligible");
        assert_eq!(host.claims.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn two_independent_instances_claim_only_one_occurrence() {
        let dir = tempfile::tempdir().unwrap();
        let authority = authority();
        let first = FileStore::open(dir.path().to_owned()).unwrap();
        let _ = enabled_store(dir.path(), &authority);
        let second = FileStore::open(dir.path().to_owned()).unwrap();
        let now = 1_800_000_000_000i64;
        let due = floor_minute(now);
        let day = manual_occurrence(None, now).unwrap().0;
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let outcome = std::thread::scope(|scope| {
            let handles: Vec<_> = [&first, &second]
                .into_iter()
                .map(|store| {
                    let barrier = barrier.clone();
                    let authority = authority.clone();
                    let day = day.clone();
                    scope.spawn(move || {
                        barrier.wait();
                        let ledger = sync_authority(store, &authority, now).unwrap();
                        assert!(ledger.account_active);
                        let result = mutate_ledger(store, &authority.account_id, move |ledger| {
                            claim_occurrence(ledger, Trigger::Manual, &day, due, now, Some("admin"))
                        })
                        .unwrap();
                        match result {
                            ClaimOutcome::Claimed(_) => "claimed",
                            ClaimOutcome::AlreadyClaimed(_) => "already",
                        }
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|handle| handle.join().unwrap())
                .collect::<Vec<_>>()
        });
        assert!(outcome.contains(&"claimed"));
        assert!(outcome.contains(&"already"));
        let ledger: Ledger = first
            .get(&ledger_key(&authority.account_id))
            .unwrap()
            .unwrap();
        assert_eq!(ledger.occurrences.len(), 1);
        assert_eq!(
            ledger.occurrences.get(&day).unwrap().status,
            OccStatus::Claimed
        );
    }

    #[test]
    fn ledger_schema_rejects_unknown_or_corrupt_records_without_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let authority = authority();
        let store = FileStore::open(dir.path().to_owned()).unwrap();
        let key = ledger_key(&authority.account_id);
        let mut ledger = Ledger::new(&authority);
        ledger.schema = 2;
        store.put(&key, &ledger).unwrap();
        let error = account_view(&store, &authority).unwrap_err();
        assert!(matches!(
            error.downcast_ref::<Refusal>(),
            Some(Refusal::Corrupt)
        ));
        let stored: Ledger = store.get(&key).unwrap().unwrap();
        assert_eq!(stored.schema, 2);
        assert!(stored.occurrences.is_empty());
    }

    #[tokio::test]
    async fn upgrade_and_rollback_preserve_ledger_and_never_replay() {
        let dir = tempfile::tempdir().unwrap();
        let authority = authority();
        let now = 1_800_000_000_000i64;
        let store = Arc::new(enabled_store(dir.path(), &authority));
        let host = Arc::new(FakeHost::new(
            UpstreamOutcome::Confirmed,
            VerificationOutcome::Unknown,
        ));
        let first = run_checkin(
            store.clone(),
            host.clone(),
            authority.clone(),
            Trigger::Manual,
            Some("admin".to_owned()),
            now,
        )
        .await
        .unwrap();
        assert_eq!(first.outcome, "confirmed");
        let key = ledger_key(&authority.account_id);
        let snapshot: Ledger = store.get(&key).unwrap().unwrap();

        // A newer binary's schema is rejected without overwriting the stored ledger.
        let mut newer = snapshot.clone();
        newer.schema = LEDGER_SCHEMA + 1;
        store.put(&key, &newer).unwrap();
        let refused = run_checkin(
            store.clone(),
            host.clone(),
            authority.clone(),
            Trigger::Manual,
            None,
            now + MINUTE_MS,
        )
        .await;
        assert!(refused.is_err());
        assert_eq!(
            store.get::<Ledger>(&key).unwrap().unwrap().schema,
            LEDGER_SCHEMA + 1
        );

        // Rolling back to the compatible snapshot keeps the spent occurrence and
        // history intact; the same day still cannot be dispatched again.
        store.put(&key, &snapshot).unwrap();
        let reopened = Arc::new(FileStore::open(dir.path().to_owned()).unwrap());
        let replay = run_checkin(
            reopened.clone(),
            host.clone(),
            authority.clone(),
            Trigger::Manual,
            None,
            now + 2 * MINUTE_MS,
        )
        .await
        .unwrap();
        assert_eq!(replay.outcome, "already_claimed");
        assert!(replay.checked_in);
        assert_eq!(host.claims.load(Ordering::SeqCst), 1);
        let view = account_view(reopened.as_ref(), &authority).unwrap();
        assert_eq!(view.latest.unwrap().status, OccStatus::Confirmed);
        let events = history(reopened.as_ref(), &authority.account_id, MAX_HISTORY).unwrap();
        assert!(events.iter().any(|event| event.outcome == "confirmed"));
    }

    #[tokio::test]
    async fn persisted_calendar_slot_dispatches_once_and_never_catches_up() {
        use calendar_window::{Calendar, Slot, Window};
        let dir = tempfile::tempdir().unwrap();
        let auth = authority();
        let store = Arc::new(enabled_store(dir.path(), &auth));
        let window = Window {
            start_minute: 0,
            end_minute: 1439,
        };
        let cal = calendar_window::set(
            &store,
            &auth,
            0,
            "UTC",
            window.clone(),
            true,
            "admin".into(),
        )
        .unwrap();
        let reopened = Arc::new(FileStore::open(dir.path().to_owned()).unwrap());
        assert_eq!(
            cal.next,
            calendar_window::current(&reopened, &auth)
                .unwrap()
                .unwrap()
                .next
        );
        let ledger: Ledger = reopened
            .get(&ledger_key(&auth.account_id))
            .unwrap()
            .unwrap();
        assert!(
            !ledger.plan.as_ref().unwrap().auto_enabled,
            "legacy binary has no second schedule"
        );
        let now = Utc::now().timestamp_millis();
        let fence = manual_fence(&ledger, &auth, now).unwrap();
        let scheduled = Slot {
            local_date: fence.occurrence_day.clone(),
            at_utc_ms: floor_minute(now),
        };
        let key = format!("plugin_checkin:v1:local_window:{}", auth.account_id);
        let mut at_slot = cal.clone();
        at_slot.next = Some(scheduled.clone());
        reopened.put(&key, &at_slot).unwrap();
        assert_eq!(
            calendar_window::due(&reopened, &ledger, now).unwrap(),
            Some(scheduled.clone())
        );
        let host = Arc::new(FakeHost::new(
            UpstreamOutcome::Confirmed,
            VerificationOutcome::Unknown,
        ));
        let run = run_fenced_checkin(
            reopened.clone(),
            host.clone(),
            auth.clone(),
            Trigger::Scheduled,
            None,
            now,
            1000,
            Some(fence),
            Some(scheduled.at_utc_ms),
        )
        .await
        .unwrap();
        assert_eq!(run.outcome, "confirmed");
        let next = run_checkin(
            reopened.clone(),
            host.clone(),
            auth.clone(),
            Trigger::Manual,
            None,
            now,
        )
        .await
        .unwrap();
        assert_eq!(next.outcome, "already_claimed");
        assert_eq!(host.claims.load(Ordering::SeqCst), 1);
        let ledger: Ledger = reopened
            .get(&ledger_key(&auth.account_id))
            .unwrap()
            .unwrap();
        assert!(calendar_window::due(&reopened, &ledger, now)
            .unwrap()
            .is_none());
        let advanced: Calendar = reopened.get(&key).unwrap().unwrap();
        assert_eq!(advanced.previous.as_ref().unwrap().1, "day_spent");
        // Simulate restart two minutes after the next planned minute. No replay
        // of the missed slot; persist a future choice rather than dispatch now.
        let missed = advanced.next.unwrap().at_utc_ms + 2 * MINUTE_MS;
        assert!(calendar_window::due(&reopened, &ledger, missed)
            .unwrap()
            .is_none());
        let later: Calendar = reopened.get(&key).unwrap().unwrap();
        assert_eq!(later.previous.unwrap().1, "missed");
        assert!(later.next.unwrap().at_utc_ms > missed);
        let cancelled = calendar_window::set(
            &reopened,
            &auth,
            cal.plan_revision,
            "UTC",
            window,
            false,
            "admin".into(),
        )
        .unwrap();
        assert!(cancelled.next.is_none());
        assert!(calendar_window::due(&reopened, &ledger, missed)
            .unwrap()
            .is_none());
    }

    #[test]
    fn start_cannot_escape_the_claimed_minute() {
        let auth = authority();
        let now = 1_800_000_000_000i64;
        let mut ledger = Ledger::new(&auth);
        ledger.capability = Some(DeclaredCapability {
            checkin: true,
            claims: true,
        });
        ledger.effective_plan_maintenance();
        let (day, due) = manual_occurrence(None, now).unwrap();
        let ClaimOutcome::Claimed(occurrence) =
            claim_occurrence(&mut ledger, Trigger::Manual, &day, due, now, None).unwrap()
        else {
            panic!("expected new claim")
        };
        assert!(!authorize_start(
            &mut ledger,
            &day,
            &occurrence.owner,
            Trigger::Manual,
            due + MINUTE_MS,
            None
        ));
        assert_eq!(ledger.occurrences[&day].started_utc_ms, None);
        assert_eq!(
            ledger.history.last().unwrap().detail.as_deref(),
            Some("outside_due_window")
        );
    }

    #[tokio::test]
    async fn stale_completion_after_schedule_edit_is_not_recorded() {
        let dir = tempfile::tempdir().unwrap();
        let authority = authority();
        let store = Arc::new(enabled_store(dir.path(), &authority));
        let now = 1_800_000_000_000i64;
        let ledger = sync_authority(store.as_ref(), &authority, now).unwrap();
        let day = manual_occurrence(ledger.plan.as_ref(), now).unwrap().0;
        let due = floor_minute(now);
        let occurrence = {
            let day = day.clone();
            let auth = authority.clone();
            let store_ref = store.clone();
            mutate_ledger(store_ref.as_ref(), &auth.account_id, move |ledger| {
                match claim_occurrence(ledger, Trigger::Manual, &day, due, now, None)? {
                    ClaimOutcome::Claimed(occ) => Ok(occ),
                    ClaimOutcome::AlreadyClaimed(_) => Err(anyhow::anyhow!("unexpected claim")),
                }
            })
            .unwrap()
        };
        let owner = occurrence.owner.clone();
        let day_for_start = day.clone();
        let owner_for_start = owner.clone();
        let started = mutate_ledger(store.as_ref(), &authority.account_id, move |ledger| {
            Ok(authorize_start(
                ledger,
                &day_for_start,
                &owner_for_start,
                Trigger::Manual,
                now,
                None,
            ))
        })
        .unwrap();
        assert!(started);

        // Updating the schedule bumps the authority revision while the attempt
        // is in flight; completion must stay unconfirmed, never confirmed.
        set_schedule(
            store.as_ref(),
            &authority,
            ScheduleInput {
                expected_plan_revision: 0,
                cron: "15 7 * * *".to_owned(),
                timezone: "UTC".to_owned(),
                auto_enabled: false,
            },
            Some("admin".to_owned()),
            now + 1,
        )
        .unwrap();
        let completed = mutate_ledger(store.as_ref(), &authority.account_id, move |ledger| {
            Ok(complete_occurrence(
                ledger,
                &day,
                &owner,
                Trigger::Manual,
                Some(OccStatus::Confirmed),
                now + 2,
                None,
            ))
        })
        .unwrap();
        assert_eq!(completed.kind, CompleteKind::Stale);
        assert_eq!(
            completed.occurrence.unwrap().status,
            OccStatus::Indeterminate
        );
    }

    struct SlowCancelHost {
        claim_started: Arc<AtomicBool>,
        cancel_seen: Arc<AtomicBool>,
        claims: Arc<AtomicUsize>,
    }

    #[async_trait::async_trait]
    impl CheckinHost for SlowCancelHost {
        fn available(&self) -> bool {
            true
        }

        async fn claim(&self, context: &HostContext) -> UpstreamOutcome {
            self.claims.fetch_add(1, Ordering::SeqCst);
            self.claim_started.store(true, Ordering::SeqCst);
            let cancel = context.cancel.clone();
            let seen = self.cancel_seen.clone();
            tokio::spawn(async move {
                cancel.cancelled().await;
                seen.store(true, Ordering::SeqCst);
            });
            tokio::time::sleep(Duration::from_secs(30)).await;
            UpstreamOutcome::Confirmed
        }

        async fn verify(&self, _context: &HostContext) -> VerificationOutcome {
            VerificationOutcome::Unknown
        }
    }

    #[tokio::test]
    async fn timed_out_claim_is_indeterminate_spent_and_cancels_host() {
        let dir = tempfile::tempdir().unwrap();
        let authority = authority();
        let store = Arc::new(enabled_store(dir.path(), &authority));
        let host = Arc::new(SlowCancelHost {
            claim_started: Arc::new(AtomicBool::new(false)),
            cancel_seen: Arc::new(AtomicBool::new(false)),
            claims: Arc::new(AtomicUsize::new(0)),
        });
        let now = 1_800_000_000_000i64;
        let timed = run_checkin_with_timeout(
            store.clone(),
            host.clone(),
            authority.clone(),
            Trigger::Manual,
            Some("admin".to_owned()),
            now,
            25,
        )
        .await
        .unwrap();
        assert_eq!(timed.outcome, "unconfirmed");
        assert_eq!(timed.reason, Some("upstream_timeout"));
        assert!(!timed.checked_in);
        assert!(host.claim_started.load(Ordering::SeqCst));
        assert_eq!(host.claims.load(Ordering::SeqCst), 1);
        for _ in 0..50 {
            if host.cancel_seen.load(Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        assert!(host.cancel_seen.load(Ordering::SeqCst));

        // The timed-out day is spent and is never automatically replayed.
        let retry = run_checkin(
            store.clone(),
            host.clone(),
            authority.clone(),
            Trigger::Manual,
            Some("admin".to_owned()),
            now + MINUTE_MS,
        )
        .await
        .unwrap();
        assert_eq!(retry.outcome, "already_claimed");
        assert!(!retry.checked_in);
        assert_eq!(host.claims.load(Ordering::SeqCst), 1);
    }
}
