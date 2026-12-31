//! Explicit manual jobs and separately opted-in, fenced periodic usage reads.
use super::*;

pub(crate) async fn start(State(state): State<AppState>, request: Request) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input = read_json(request, 8192).await?;
        job::start(state, actor, input).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, request);
        Err(unavailable())
    }
}
pub(crate) async fn status(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        job::get(state, actor, id, false).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id);
        Err(unavailable())
    }
}
pub(crate) async fn cancel(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        job::get(state, actor, id, true).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id);
        Err(unavailable())
    }
}

pub(crate) async fn schedule(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let change = if request.method() == axum::http::Method::PUT {
            Some(read_json(request, 2048).await?)
        } else {
            None
        };
        job::policy(state, actor, id, change).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id, request);
        Err(unavailable())
    }
}
#[cfg(feature = "sqlite-kv")]
pub(crate) fn spawn_schedule(state: AppState) {
    if !job::available(&state) {
        return;
    }
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            if job::tick(&state).await.is_err() {
                tracing::warn!("usage schedule tick could not finish");
            }
        }
    });
}

#[cfg(feature = "sqlite-kv")]
pub(crate) async fn remove_schedule(state: &AppState, account_id: &str) {
    let _ = job::remove_schedule(state, account_id.to_owned()).await;
}

#[cfg(feature = "sqlite-kv")]
pub(super) use job::{recent_daily, JOB_RECEIPT_RETENTION_MS};

pub(crate) fn pacing_available(state: &AppState) -> bool {
    #[cfg(feature = "sqlite-kv")]
    {
        job::available(state)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = state;
        false
    }
}
#[cfg(feature = "sqlite-kv")]
pub(crate) use job::global_policy;

#[cfg(feature = "sqlite-kv")]
mod job {
    mod pacing;
    use super::*;
    use crate::config::usage_schedule::{UsageSchedulePatch, UsageScheduleSettings};
    use crate::plugin_package::provider_accounts::{AccountView, Status};
    use std::collections::HashSet;
    use uuid::Uuid;

    const KEY: &str = "plugin:provider-usage-jobs:v1";
    const CAP: usize = 32;
    const SCHEDULE_BUDGET: u64 = 120;
    const MAX_RECORDS: usize = 128;
    pub(in super::super) const JOB_RECEIPT_RETENTION_MS: u64 = 86_400_000;
    const DAY: u64 = JOB_RECEIPT_RETENTION_MS;
    const LEASE: u64 = 45_000;
    const DEADLINE: u64 = 600_000;
    #[derive(Debug, thiserror::Error)]
    enum Fault {
        #[error("invalid usage job input")]
        Invalid,
        #[error("usage job not found")]
        Missing,
        #[error("usage job selection changed or another job is active")]
        Conflict,
        #[error("usage job history is full")]
        Full,
    }
    fn map(e: anyhow::Error) -> (StatusCode, Json<Value>) {
        let Some(f) = e.downcast_ref::<Fault>() else {
            return unavailable();
        };
        error_response(
            &f.to_string(),
            match f {
                Fault::Invalid => StatusCode::BAD_REQUEST,
                Fault::Missing => StatusCode::NOT_FOUND,
                Fault::Conflict => StatusCode::CONFLICT,
                Fault::Full => StatusCode::TOO_MANY_REQUESTS,
            },
        )
    }
    #[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
    #[serde(deny_unknown_fields)]
    struct Pin {
        id: String,
        revision: u64,
        generation: u64,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    pub(super) struct Input {
        idempotency_key: String,
        accounts: Vec<Pin>,
    }
    fn canonical(id: &str) -> bool {
        Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id && !uuid.is_nil())
    }
    #[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Debug)]
    #[serde(rename_all = "snake_case")]
    enum Phase {
        Running,
        CancelRequested,
        Completed,
        Stopped,
        Interrupted,
    }
    #[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Debug)]
    #[serde(rename_all = "snake_case")]
    enum State {
        Queued,
        Running,
        Succeeded,
        Unsupported,
        Failed,
        Skipped,
        Unknown,
    }
    #[derive(Clone, Deserialize, Serialize)]
    struct Item {
        #[serde(flatten)]
        pin: Pin,
        status: State,
        reason: Option<String>,
        balance: Option<serde_json::Number>,
        unit: Option<String>,
    }
    impl Item {
        fn mark(&mut self, status: State, reason: Option<&str>) {
            self.status = status;
            self.reason = reason.map(str::to_owned);
            self.balance = None;
            self.unit = None;
        }
    }
    #[derive(Clone, Deserialize, Serialize)]
    struct Job {
        id: String,
        revision: u64,
        phase: Phase,
        created_at_ms: u64,
        deadline_ms: u64,
        items: Vec<Item>,
    }
    #[derive(Clone, Deserialize, Serialize)]
    struct Record {
        #[serde(default)]
        scheduled: bool,
        #[serde(default)]
        accelerated: bool,
        actor: String,
        tenant: String,
        worker: String,
        lease_until: u64,
        job: Job,
        // Private to the job ledger; never serialized by the public Job response.
        #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
        daily: std::collections::BTreeMap<String, Value>,
    }
    #[derive(Default, Deserialize, Serialize)]
    struct Ledger {
        records: Vec<Record>,
        #[serde(default)]
        schedules: std::collections::BTreeMap<String, Schedule>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pacing: Option<UsageScheduleSettings>,
    }
    #[derive(Clone, Serialize, Deserialize)]
    struct Schedule {
        pin: Pin,
        actor: String,
        tenant: String,
        policy_revision: u64,
        enabled: bool,
        interval_minutes: u64,
        next_run_ms: Option<u64>,
        last_job: Option<String>,
        // A 24h idle floor can outlive the public job history. Keep only the
        // time of a confirmed success at its normal retention boundary.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expired_success_ms: Option<u64>,
        reason: Option<String>,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    pub(super) struct Change {
        expected_revision: u64,
        expected_generation: u64,
        expected_policy_revision: u64,
        enabled: bool,
        interval_minutes: u64,
    }
    pub(super) fn available(s: &AppState) -> bool {
        s.plugin_account_registry_local
            && s.alert_store.with_sqlite(|_| ()).is_some()
            && std::env::var("AIGX_ENABLE_ACCOUNT_USAGE_SCHEDULES").as_deref() == Ok("1")
    }
    impl Schedule {
        fn pause(&mut self, reason: &str) {
            self.enabled = false;
            self.next_run_ms = None;
            self.reason = Some(reason.to_owned());
            self.policy_revision += 1;
        }
    }
    pub(super) async fn remove_schedule(s: &AppState, id: String) -> anyhow::Result<()> {
        tx(s, move |l, _rows, _now| {
            l.schedules.remove(&id);
            Ok(())
        })
        .await
    }
    pub(crate) async fn global_policy(
        state: &AppState,
        defaults: UsageScheduleSettings,
        patch: UsageSchedulePatch,
    ) -> anyhow::Result<UsageScheduleSettings> {
        anyhow::ensure!(available(state), "usage worker unavailable");
        if patch == UsageSchedulePatch::default() {
            let store = state.alert_store.clone();
            let current = tokio::task::spawn_blocking(move || store.get::<Ledger>(KEY)).await??;
            return pacing::update(current.and_then(|l| l.pacing), defaults, patch);
        }
        tx(state, move |l, _, _| {
            let next = pacing::update(l.pacing, defaults, patch)?;
            l.pacing = Some(next);
            Ok(next)
        })
        .await
    }
    // Only prefill a new draft when the account preference maps exactly to
    // a supported interval. Existing plans always retain their own interval.
    fn initial_minutes(seconds: u64) -> u64 {
        match seconds {
            900..=43_200 if seconds.is_multiple_of(60) => seconds / 60,
            _ => 60,
        }
    }
    pub(super) async fn policy(
        s: AppState,
        actor: String,
        id: String,
        change: Option<Change>,
    ) -> Reply {
        let supported = available(&s);
        if !canonical(&id) {
            return Err(map(Fault::Invalid.into()));
        }
        let view = tx(&s, move |ledger, rows, now| {
            account_policy(ledger, rows, now, supported, actor, id, change)
        })
        .await
        .map_err(map)?;
        ok_data(serde_json::json!({"schedule":view}))
    }

    fn account_policy(
        l: &mut Ledger,
        rows: &[AccountView],
        now: u64,
        supported: bool,
        actor: String,
        id: String,
        change: Option<Change>,
    ) -> anyhow::Result<Value> {
        let a = rows.iter().find(|a| a.id() == id).ok_or(Fault::Missing)?;
        let mut q = l.schedules.get(&id).cloned().unwrap_or_else(|| Schedule {
            pin: Pin {
                id: id.clone(),
                revision: a.usage_revision(),
                generation: a.generation(),
            },
            actor: String::new(),
            tenant: a.tenant_id().to_owned(),
            policy_revision: 0,
            enabled: false,
            interval_minutes: initial_minutes(a.usage_query_settings().interval),
            next_run_ms: None,
            last_job: None,
            expired_success_ms: None,
            reason: None,
        });
        if let Some(c) = change {
            anyhow::ensure!(
                q.policy_revision == c.expected_policy_revision
                    && a.usage_revision() == c.expected_revision
                    && a.generation() == c.expected_generation,
                Fault::Conflict
            );
            anyhow::ensure!((15..=720).contains(&c.interval_minutes), Fault::Invalid);
            let pin = Pin {
                id: id.clone(),
                revision: c.expected_revision,
                generation: c.expected_generation,
            };
            if c.enabled {
                anyhow::ensure!(
                    supported
                        && a.usage_query_settings().enabled
                        && eligible(rows, &pin, Some(a.tenant_id())).is_some(),
                    Fault::Conflict
                );
                anyhow::ensure!(schedule_budget(l, &id, c.interval_minutes), Fault::Full);
            }
            anyhow::ensure!(
                q.policy_revision > 0 || l.schedules.len() < 512,
                Fault::Full
            );
            if let Some(last) = q.last_job.as_ref().and_then(|j| {
                l.records
                    .iter_mut()
                    .find(|r| &r.job.id == j && active(&r.job))
            }) {
                anyhow::ensure!(!c.enabled, Fault::Conflict);
                cancel_record(last);
            }
            q.pin = pin;
            q.actor = actor;
            q.tenant = a.tenant_id().to_owned();
            q.enabled = c.enabled;
            q.interval_minutes = c.interval_minutes;
            q.policy_revision += 1;
            q.next_run_ms = c.enabled.then_some(now + c.interval_minutes * 60_000);
            q.reason = None;
            q.last_job = None;
            q.expired_success_ms = None;
            l.schedules.insert(id, q.clone());
        }
        let next = if supported {
            pacing::next(l, rows, &q, now)
        } else {
            None
        };
        Ok(serde_json::json!({
            "account_id": q.pin.id,
            "account_revision": q.pin.revision,
            "generation": q.pin.generation,
            "policy_revision": q.policy_revision,
            "enabled": q.enabled,
            "interval_minutes": q.interval_minutes,
            "next_run_ms": next,
            "query_enabled": a.usage_query_settings().enabled,
            "last_job_id": q.last_job,
            "pause_reason": q.reason,
            "worker_available": supported,
            "automatic_retries": 0,
        }))
    }
    // Separate 24h pools: scheduled reads cannot evict or consume manual idempotency
    // receipts. Leave eight slots for edits and boundaries; never exceed the hard cap.
    fn schedule_budget(l: &Ledger, id: &str, minutes: u64) -> bool {
        pacing::reserved(l, Some(id)) + 1440u64.div_ceil(minutes.max(1)) <= SCHEDULE_BUDGET
    }
    fn pool_available(l: &Ledger, scheduled: bool) -> bool {
        l.records
            .iter()
            .filter(|r| r.scheduled == scheduled)
            .count()
            < MAX_RECORDS
    }
    fn choose(
        l: &mut Ledger,
        rows: &[AccountView],
        now: u64,
    ) -> anyhow::Result<Option<(String, String)>> {
        let due = pacing::pick(l, rows, now);
        let Some(id) = due else { return Ok(None) };
        let Some(q) = l.schedules.get(&id).cloned() else {
            return Ok(None);
        };
        if let Some(last) = &q.last_job {
            let prev = l.records.iter().find(|r| &r.job.id == last);
            if prev.is_some_and(|r| active(&r.job)) {
                return Ok(None);
            }
            if !prev.map_or(q.expired_success_ms.is_some(), confirmed) {
                if let Some(s) = l.schedules.get_mut(&id) {
                    s.pause("previous_outcome_not_verified");
                }
                return Ok(None);
            }
        }
        if eligible(rows, &q.pin, Some(&q.tenant)).is_none() {
            if let Some(s) = l.schedules.get_mut(&id) {
                s.pause("account_changed");
            }
            return Ok(None);
        }
        if l.records.iter().any(|r| active(&r.job)) || !pool_available(l, true) {
            return Ok(None);
        }
        let jid = Uuid::new_v4().to_string();
        let worker = Uuid::new_v4().to_string();
        admit_with_class(
            l,
            rows,
            now,
            jid.clone(),
            q.actor,
            vec![q.pin],
            worker.clone(),
            true,
        )?;
        if let Some(record) = l.records.last_mut().filter(|r| r.job.id == jid) {
            record.accelerated = q.next_run_ms.is_some_and(|at| now < at);
        }
        let Some(q) = l.schedules.get_mut(&id) else {
            return Ok(None);
        };
        q.expired_success_ms = None;
        q.last_job = Some(jid.clone());
        q.next_run_ms = Some(now + q.interval_minutes * 60_000);
        q.policy_revision += 1;
        Ok(Some((jid, worker)))
    }
    pub(super) async fn tick(s: &AppState) -> anyhow::Result<()> {
        if let Some((id, worker)) = tx(s, choose).await? {
            work(s, id, worker).await?;
        }
        Ok(())
    }
    fn eligible<'a>(
        rows: &'a [AccountView],
        p: &Pin,
        tenant: Option<&str>,
    ) -> Option<&'a AccountView> {
        rows.iter().find(|a| {
            a.id() == p.id
                && a.usage_revision() == p.revision
                && a.generation() == p.generation
                && a.status() == Status::Active
                && a.credential_present()
                && a.dispatch_eligible()
                && tenant.is_none_or(|t| a.tenant_id() == t)
        })
    }
    fn active(j: &Job) -> bool {
        matches!(j.phase, Phase::Running | Phase::CancelRequested)
    }
    fn recover(r: &mut Record, now: u64) {
        if !active(&r.job) || now < r.lease_until.min(r.job.deadline_ms) {
            return;
        }
        for i in &mut r.job.items {
            match i.status {
                State::Queued => i.mark(State::Skipped, Some("not_started")),
                State::Running => i.mark(State::Unknown, Some("interrupted")),
                _ => {}
            }
        }
        r.job.phase = Phase::Interrupted;
        r.job.revision += 1;
    }
    fn cancel_record(r: &mut Record) {
        if r.job.phase != Phase::Running {
            return;
        }
        for i in &mut r.job.items {
            if i.status == State::Queued {
                i.mark(State::Skipped, Some("cancelled_before_start"));
            }
        }
        r.job.phase = if r.job.items.iter().any(|i| i.status == State::Running) {
            Phase::CancelRequested
        } else {
            Phase::Stopped
        };
        r.job.revision += 1;
    }
    fn public(r: &mut Record, rows: &[AccountView]) -> Job {
        let mut changed = false;
        for i in &mut r.job.items {
            if matches!(
                i.status,
                State::Succeeded | State::Unsupported | State::Failed
            ) && eligible(rows, &i.pin, Some(&r.tenant)).is_none()
            {
                i.mark(State::Skipped, Some("account_changed"));
                changed = true;
            }
        }
        if changed {
            r.job.revision += 1;
        }
        r.job.clone()
    }
    fn confirmed(r: &Record) -> bool {
        r.scheduled
            && r.job.phase == Phase::Completed
            && r.job.items.len() == 1
            && r.job.items[0].status == State::Succeeded
    }
    fn expire(ledger: &mut Ledger, now: u64) {
        ledger.records.retain(|r| {
            if now < r.job.created_at_ms.saturating_add(DAY) {
                return true;
            }
            if confirmed(r) && ledger.pacing.is_some_and(|s| s.idle_throttle_enabled) {
                let id = &r.job.items[0].pin.id;
                if let Some(q) = ledger
                    .schedules
                    .get_mut(id)
                    .filter(|q| q.enabled && q.last_job.as_ref() == Some(&r.job.id))
                {
                    q.expired_success_ms = Some(r.job.created_at_ms);
                }
            }
            false
        });
    }
    async fn tx<R, F>(state: &AppState, f: F) -> anyhow::Result<R>
    where
        R: Send + 'static,
        F: FnOnce(&mut Ledger, &[AccountView], u64) -> anyhow::Result<R> + Send + 'static,
    {
        let store = state.alert_store.clone();
        tokio::task::spawn_blocking(move || {
            provider_accounts::usage_job_transaction(
                &store,
                KEY,
                move |prev: Option<Ledger>, rows| {
                    let mut ledger = prev.unwrap_or_default();
                    let now = now_ms();
                    for r in &mut ledger.records {
                        recover(r, now);
                    }
                    expire(&mut ledger, now);
                    let v = f(&mut ledger, &rows, now)?;
                    Ok((ledger, v))
                },
            )
        })
        .await?
    }
    fn admit(
        ledger: &mut Ledger,
        rows: &[AccountView],
        now: u64,
        id: String,
        actor: String,
        pins: Vec<Pin>,
        claim: String,
    ) -> anyhow::Result<(Job, bool)> {
        admit_with_class(ledger, rows, now, id, actor, pins, claim, false)
    }
    #[allow(clippy::too_many_arguments)]
    fn admit_with_class(
        ledger: &mut Ledger,
        rows: &[AccountView],
        now: u64,
        id: String,
        actor: String,
        pins: Vec<Pin>,
        claim: String,
        scheduled: bool,
    ) -> anyhow::Result<(Job, bool)> {
        if let Some(r) = ledger.records.iter_mut().find(|r| r.job.id == id) {
            anyhow::ensure!(r.actor == actor, Fault::Missing);
            anyhow::ensure!(
                r.job.items.iter().map(|i| &i.pin).eq(pins.iter()),
                Fault::Conflict
            );
            return Ok((public(r, rows), false));
        }
        let tenant = eligible(rows, &pins[0], None)
            .ok_or(Fault::Conflict)?
            .tenant_id()
            .to_owned();
        anyhow::ensure!(
            pins.iter()
                .all(|p| eligible(rows, p, Some(&tenant)).is_some()),
            Fault::Conflict
        );
        anyhow::ensure!(
            !ledger.records.iter().any(|r| active(&r.job)),
            Fault::Conflict
        );
        anyhow::ensure!(pool_available(ledger, scheduled), Fault::Full);
        let job = Job {
            id,
            revision: 1,
            phase: Phase::Running,
            created_at_ms: now,
            deadline_ms: now + DEADLINE,
            items: pins
                .into_iter()
                .map(|pin| Item {
                    pin,
                    status: State::Queued,
                    reason: None,
                    balance: None,
                    unit: None,
                })
                .collect(),
        };
        ledger.records.push(Record {
            scheduled,
            accelerated: false,
            actor,
            tenant,
            worker: claim,
            lease_until: now + LEASE,
            job: job.clone(),
            daily: Default::default(),
        });
        Ok((job, true))
    }
    pub(super) async fn start(state: AppState, actor: String, input: Input) -> Reply {
        let id = input.idempotency_key;
        let pins = input.accounts;
        let mut unique = HashSet::new();
        if !canonical(&id)
            || pins.is_empty()
            || pins.len() > CAP
            || pins.iter().any(|p| {
                !canonical(&p.id)
                    || p.revision == 0
                    || p.generation == 0
                    || !unique.insert(p.id.clone())
            })
        {
            return Err(map(Fault::Invalid.into()));
        }
        let worker = Uuid::new_v4().to_string();
        let claim = worker.clone();
        let (job, fresh) = tx(&state, move |ledger, rows, now| {
            admit(ledger, rows, now, id, actor, pins, claim)
        })
        .await
        .map_err(map)?;
        if fresh {
            let id = job.id.clone();
            tokio::spawn(async move {
                if work(&state, id, worker).await.is_err() {
                    tracing::warn!("usage worker stopped before its receipt could be committed");
                }
            });
        }
        ok_data(serde_json::json!({"job":job}))
    }
    pub(super) async fn get(state: AppState, actor: String, id: String, cancel: bool) -> Reply {
        if !canonical(&id) {
            return Err(map(Fault::Invalid.into()));
        }
        let job = tx(&state, move |ledger, rows, _| {
            let r = ledger
                .records
                .iter_mut()
                .find(|r| r.job.id == id && r.actor == actor)
                .ok_or(Fault::Missing)?;
            if cancel {
                cancel_record(r);
            }
            Ok(public(r, rows))
        })
        .await
        .map_err(map)?;
        ok_data(serde_json::json!({"job":job}))
    }
    fn claim_next(
        r: &mut Record,
        rows: &[AccountView],
        now: u64,
    ) -> anyhow::Result<Option<AccountView>> {
        if r.job.phase != Phase::Running {
            return Ok(None);
        }
        anyhow::ensure!(
            !r.job.items.iter().any(|i| i.status == State::Running),
            Fault::Conflict
        );
        for i in &mut r.job.items {
            if i.status != State::Queued {
                continue;
            }
            r.job.revision += 1;
            if let Some(a) = eligible(rows, &i.pin, Some(&r.tenant)) {
                i.mark(State::Running, None);
                r.lease_until = now + LEASE;
                return Ok(Some(a.clone()));
            }
            i.mark(State::Skipped, Some("account_changed"));
        }
        r.job.phase = Phase::Completed;
        r.job.revision += 1;
        Ok(None)
    }
    fn finish(
        r: &mut Record,
        rows: &[AccountView],
        now: u64,
        account_id: &str,
        outcome: Option<UsageReceipt>,
        daily: Option<Value>,
    ) -> anyhow::Result<()> {
        if !active(&r.job) {
            return Ok(());
        }
        let i = r
            .job
            .items
            .iter_mut()
            .find(|i| i.pin.id == account_id && i.status == State::Running)
            .ok_or(Fault::Conflict)?;
        let account = eligible(rows, &i.pin, Some(&r.tenant));
        if account.is_none() {
            i.mark(State::Skipped, Some("account_changed"));
        } else if let Some(ob) = outcome {
            if ob.supported {
                if let (Some(a), Some(row)) = (account, daily) {
                    let checked = ob.checked_at_ms;
                    if row["checked_at_ms"].as_u64() == Some(checked)
                        && row["started_at_ms"].as_u64() == Some(ob.started_at_ms)
                        && ob.started_at_ms >= r.job.created_at_ms
                        && daily_history::matches(
                            &row,
                            a.id(),
                            a.tenant_id(),
                            a.provider(),
                            a.generation(),
                            now,
                            daily_history::slot(checked),
                        )
                    {
                        r.daily.insert(account_id.to_owned(), row);
                    }
                }
                i.mark(State::Succeeded, None);
                i.balance = ob.balance;
                i.unit = ob.unit;
            } else if ob.reason.as_deref() == Some("provider_usage_query_unsupported") {
                i.mark(State::Unsupported, ob.reason.as_deref());
            } else if ob.reason.as_deref() == Some("timeout") {
                i.mark(State::Unknown, Some("timeout"));
            } else {
                i.mark(State::Failed, ob.reason.as_deref());
            }
        } else {
            i.mark(State::Unknown, Some("timeout"));
        }
        r.job.revision += 1;
        r.lease_until = now + LEASE;
        if r.job.phase == Phase::CancelRequested {
            r.job.phase = Phase::Stopped;
        } else if !r.job.items.iter().any(|i| i.status == State::Queued) {
            r.job.phase = Phase::Completed;
        }
        Ok(())
    }
    /// Read-only: do not renew leases, prune/modify jobs, poll providers, or
    /// reveal another administrator's manual or scheduled job receipts.
    pub(in super::super) fn recent_daily(
        store: &crate::storage::FileStore,
        account: &AccountView,
        actor: &str,
        now: u64,
    ) -> anyhow::Result<Vec<Value>> {
        let Some(ledger) = store.get::<Ledger>(KEY)? else {
            return Ok(Vec::new());
        };
        let mut rows = Vec::new();
        for r in ledger.records {
            if r.actor != actor
                || r.tenant != account.tenant_id()
                || now < r.job.created_at_ms
                || now >= r.job.created_at_ms.saturating_add(DAY)
                || !r.job.items.iter().any(|i| {
                    i.status == State::Succeeded
                        && eligible(std::slice::from_ref(account), &i.pin, Some(&r.tenant))
                            .is_some()
                })
            {
                continue;
            }
            if let Some(row) = r.daily.get(account.id()) {
                if let Some(checked) = row["checked_at_ms"].as_u64() {
                    if row["started_at_ms"]
                        .as_u64()
                        .is_some_and(|s| s >= r.job.created_at_ms)
                        && daily_history::matches(
                            row,
                            account.id(),
                            account.tenant_id(),
                            account.provider(),
                            account.generation(),
                            now,
                            daily_history::slot(checked),
                        )
                    {
                        rows.push(row.clone());
                    }
                }
            }
        }
        Ok(rows)
    }
    async fn work(state: &AppState, id: String, worker: String) -> anyhow::Result<()> {
        let store = state.alert_store.clone();
        loop {
            let (jid, token) = (id.clone(), worker.clone());
            let account = tx(state, move |ledger, rows, now| {
                let r = ledger
                    .records
                    .iter_mut()
                    .find(|r| r.job.id == jid && r.worker == token)
                    .ok_or(Fault::Missing)?;
                claim_next(r, rows, now)
            })
            .await?;
            let Some(account) = account else {
                return Ok(());
            };
            let started = now_ms();
            let response = tokio::time::timeout(
                std::time::Duration::from_secs(20),
                query_single_account_usage(store.as_ref(), &account, UsageRead::SingleAttempt),
            )
            .await;
            let checked = now_ms();
            let timed_out = response.is_err();
            let value=response.unwrap_or_else(|_|serde_json::json!({
                "account_id":account.id(),"provider":account.provider(),"supported":false,"reason":"timeout"
            }));
            let (jid, token) = (id.clone(), worker.clone());
            let account_id = account.id().to_owned();
            let mut daily = None;
            let outcome = (!timed_out).then(|| {
                // Never count an absent/malformed reading or misattribute a
                // receipt. A known unsupported response needs no usage object.
                let valid = value["account_id"].as_str() == Some(account.id())
                    && value["provider"].as_str() == Some(account.provider())
                    && value["supported"]
                        .as_bool()
                        .is_some_and(|s| !s || value["usage"].is_object());
                if valid {
                    let receipt =
                        UsageReceipt::project(account.generation(), started, checked, &value);
                    daily = window_readings::daily_usage(
                        &value["usage"],
                        account.id(),
                        account.tenant_id(),
                        account.provider(),
                        &receipt,
                    );
                    receipt
                } else {
                    UsageReceipt::project(
                        account.generation(),
                        0,
                        0,
                        &serde_json::json!({"supported":false,"reason":"query_failed"}),
                    )
                }
            });
            let publish = tx(state, move |ledger, rows, now| {
                let r = ledger
                    .records
                    .iter_mut()
                    .find(|r| r.job.id == jid && r.worker == token)
                    .ok_or(Fault::Missing)?;
                let running = r.job.phase == Phase::Running;
                finish(r, rows, now, &account_id, outcome, daily)?;
                Ok(running
                    && r.job
                        .items
                        .iter()
                        .any(|item| item.pin.id == account_id && item.status != State::Skipped))
            })
            .await?;
            // Publish only after the lease and current identity were checked
            // and the result committed. A slow earlier read must lose.
            if publish {
                let snapshot_store = store.clone();
                tokio::task::spawn_blocking(move || {
                    save_usage_receipt(&snapshot_store, &account, started, checked, &value)
                })
                .await?;
            }
        }
    }
    #[cfg(test)]
    mod tests {
        use super::*;
        use crate::storage::FileStore;
        use serde_json::json;
        const FIRST: &str = "00000000-0000-4000-8000-000000000001";
        const SECOND: &str = "00000000-0000-4000-8000-000000000002";
        const JOB: &str = "00000000-0000-4000-8000-000000000011";
        fn pin(id: &str) -> Pin {
            Pin {
                id: id.into(),
                revision: 1,
                generation: 1,
            }
        }
        fn fixture(store: &FileStore, rev: u64) {
            let accounts:Vec<_>=[FIRST,SECOND].into_iter().map(|id| {
                let g=if id==FIRST{rev}else{1};
                json!({"id":id,"tenant_id":"test","provider":"offline","channel_id":"",
                    "source_lock":{"id":"offline-plugin","version":"1.0.0","target":"wasm32-unknown-unknown","archive_sha256":"a".repeat(64),"catalog_sha256":"b".repeat(64),"archive_bytes":12},
                    "revision":g,"generation":g,"status":"active","credential":{"version":g,"generation":g,"updated_at_ms":1,"expires_at_ms":null},"created_at_ms":1,"updated_at_ms":1})
            }).collect();
            store
                .put(
                    "plugin_provider_accounts:v1",
                    &json!({"schema":1,"accounts":accounts}),
                )
                .unwrap();
        }
        fn transaction<R, F>(store: &FileStore, f: F) -> anyhow::Result<R>
        where
            R: Send + 'static,
            F: FnOnce(&mut Ledger, &[AccountView]) -> anyhow::Result<R> + Send + 'static,
        {
            provider_accounts::usage_job_transaction(
                store,
                KEY,
                move |old: Option<Ledger>, rows| {
                    let mut ledger = old.unwrap_or_default();
                    let out = f(&mut ledger, &rows)?;
                    Ok((ledger, out))
                },
            )
        }
        #[test]
        fn a_new_draft_can_use_only_an_exact_supported_account_interval() {
            assert_eq!(initial_minutes(900), 15);
            assert_eq!(initial_minutes(5400), 90);
            assert_eq!(initial_minutes(43_200), 720);
            for seconds in [0, 600, 901, 86_400] {
                assert_eq!(initial_minutes(seconds), 60);
            }
        }
        fn recurring(id: &str, minutes: u64) -> Schedule {
            Schedule {
                pin: pin(id),
                actor: "actor".into(),
                tenant: "test".into(),
                policy_revision: 1,
                enabled: true,
                interval_minutes: minutes,
                next_run_ms: Some(100),
                last_job: None,
                expired_success_ms: None,
                reason: None,
            }
        }
        #[test]
        fn query_opt_out_blocks_enable_but_never_blocks_disable() {
            let dir = tempfile::tempdir().unwrap();
            let store = FileStore::open(dir.path().to_owned()).unwrap();
            fixture(&store, 1);
            let mut book = store
                .get::<Value>("plugin_provider_accounts:v1")
                .unwrap()
                .unwrap();
            book["accounts"][0]["settings"] =
                json!({"usage_query":{"enabled":false,"interval":5400}});
            store.put("plugin_provider_accounts:v1", &book).unwrap();
            transaction(&store, |l, rows| {
                let policy = |ledger: &mut Ledger, change| {
                    account_policy(
                        ledger,
                        rows,
                        100,
                        true,
                        "actor".into(),
                        FIRST.into(),
                        change,
                    )
                };
                let view = policy(l, None)?;
                assert_eq!(view["query_enabled"], false);
                assert_eq!(view["interval_minutes"], 90);
                let change = |enabled, rev| {
                    Some(Change {
                        expected_revision: 1,
                        expected_generation: 1,
                        expected_policy_revision: rev,
                        enabled,
                        interval_minutes: 60,
                    })
                };
                assert!(policy(l, change(true, 0)).is_err());
                assert!(l.schedules.is_empty());
                l.schedules.insert(FIRST.into(), recurring(FIRST, 60));
                assert!(choose(l, rows, 101)?.is_none());
                let disabled = policy(l, change(false, 1))?;
                assert_eq!(disabled["enabled"], false);
                assert!(disabled["next_run_ms"].is_null());
                assert!(l.records.is_empty());
                Ok(())
            })
            .unwrap();
        }
        #[test]
        fn pacing_staggers_authorized_peers_and_respects_the_fixed_reservation() {
            let dir = tempfile::tempdir().unwrap();
            let store = FileStore::open(dir.path().to_owned()).unwrap();
            fixture(&store, 1);
            transaction(&store, |l, rows| {
                l.pacing = Some(UsageScheduleSettings {
                    active_recheck_enabled: true,
                    shared_egress_stagger_enabled: true,
                    shared_egress_stagger_seconds: 90,
                    shared_egress_idle_min_minutes: 75,
                    ..Default::default()
                });
                assert!(choose(l, rows, 100)?.is_none());
                l.schedules.insert(FIRST.into(), recurring(FIRST, 15));
                l.schedules.insert(SECOND.into(), recurring(SECOND, 60));
                assert!(!pacing::has_headroom(l));
                assert!(choose(l, rows, 100)?.is_some());
                let r = &mut l.records[0];
                assert!(claim_next(r, rows, 101)?.is_some());
                let receipt = UsageReceipt::project(
                    1,
                    101,
                    102,
                    &json!({"supported":true,"usage":{"balance":5}}),
                );
                finish(r, rows, 102, FIRST, Some(receipt), None)?;
                assert_eq!(
                    pacing::next(l, rows, &l.schedules[FIRST], 103),
                    Some(4_500_100)
                );
                assert_eq!(
                    pacing::next(l, rows, &l.schedules[SECOND], 103),
                    Some(90_100)
                );
                assert!(choose(l, rows, 90_099)?.is_none());
                Ok(())
            })
            .unwrap();
            transaction(&store, |l, rows| {
                assert!(choose(l, rows, 90_100)?.is_some());
                assert_eq!(l.records[1].job.items[0].pin.id, SECOND);
                Ok(())
            })
            .unwrap();
        }
        #[test]
        fn day_long_idle_floor_survives_retention_only_after_success() {
            let dir = tempfile::tempdir().unwrap();
            let store = FileStore::open(dir.path().to_owned()).unwrap();
            fixture(&store, 1);
            transaction(&store, |l, rows| {
                l.pacing = Some(UsageScheduleSettings {
                    idle_min_interval_minutes: 1440,
                    ..Default::default()
                });
                l.schedules.insert(FIRST.into(), recurring(FIRST, 60));
                assert!(choose(l, rows, 100)?.is_some());
                let r = &mut l.records[0];
                assert!(claim_next(r, rows, 101)?.is_some());
                let receipt =
                    UsageReceipt::project(1, 101, 102, &json!({"supported":true,"usage":{}}));
                finish(r, rows, 102, FIRST, Some(receipt), None)?;
                assert!(choose(l, rows, DAY + 99)?.is_none());
                expire(l, DAY + 100);
                assert!(l.records.is_empty());
                assert!(choose(l, rows, DAY + 100)?.is_some());
                assert!(l.schedules[FIRST].expired_success_ms.is_none());
                expire(l, DAY * 2 + 100);
                assert!(choose(l, rows, DAY * 2 + 100)?.is_none());
                assert_eq!(
                    l.schedules[FIRST].reason.as_deref(),
                    Some("previous_outcome_not_verified")
                );
                Ok(())
            })
            .unwrap();
        }
        #[test]
        fn scheduled_claim_persists_without_catchup_or_uncertain_retry() {
            let dir = tempfile::tempdir().unwrap();
            let first = FileStore::open(dir.path().to_owned()).unwrap();
            fixture(&first, 1);
            transaction(&first, |l, rows| {
                assert!(choose(l, rows, 1)?.is_none());
                l.schedules.insert(
                    FIRST.into(),
                    Schedule {
                        pin: pin(FIRST),
                        actor: "actor".into(),
                        tenant: "test".into(),
                        policy_revision: 1,
                        enabled: true,
                        interval_minutes: 15,
                        next_run_ms: Some(100),
                        last_job: None,
                        expired_success_ms: None,
                        reason: None,
                    },
                );
                assert!(choose(l, rows, 99)?.is_none());
                assert!(choose(l, rows, 200)?.is_some());
                assert_eq!(l.schedules[FIRST].next_run_ms, Some(900200));
                assert!(l.records[0].scheduled);
                assert!(!schedule_budget(l, SECOND, 15));
                assert!(schedule_budget(l, SECOND, 60));
                let duplicate = l.records[0].clone();
                let saturated = Ledger {
                    records: vec![duplicate; MAX_RECORDS],
                    ..Ledger::default()
                };
                assert!(!pool_available(&saturated, true));
                assert!(pool_available(&saturated, false));
                assert_eq!(l.records.len(), 1);
                let r = &mut l.records[0];
                assert!(claim_next(r, rows, 201)?.is_some());
                Ok(())
            })
            .unwrap();
            drop(first);
            let reopened = FileStore::open(dir.path().to_owned()).unwrap();
            transaction(&reopened, |l, rows| {
                recover(&mut l.records[0], 1000000);
                assert!(choose(l, rows, 1000000)?.is_none());
                assert!(!l.schedules[FIRST].enabled);
                assert_eq!(l.records.len(), 1);
                assert_eq!(l.records[0].job.items[0].status, State::Unknown);
                Ok(())
            })
            .unwrap();
        }
        #[test]
        fn scheduled_dispatch_stops_at_rotated_or_disabled_account() {
            let dir = tempfile::tempdir().unwrap();
            let store = FileStore::open(dir.path().to_owned()).unwrap();
            fixture(&store, 2);
            transaction(&store, |l, rows| {
                l.schedules.insert(
                    FIRST.into(),
                    Schedule {
                        pin: pin(FIRST),
                        actor: "actor".into(),
                        tenant: "test".into(),
                        policy_revision: 1,
                        enabled: false,
                        interval_minutes: 15,
                        next_run_ms: Some(1),
                        last_job: None,
                        expired_success_ms: None,
                        reason: None,
                    },
                );
                assert!(choose(l, rows, 2)?.is_none());
                l.schedules.get_mut(FIRST).unwrap().enabled = true;
                assert!(choose(l, rows, 3)?.is_none());
                assert_eq!(
                    l.schedules[FIRST].reason.as_deref(),
                    Some("account_changed")
                );
                assert!(l.records.is_empty());
                Ok(())
            })
            .unwrap();
        }
        fn create(l: &mut Ledger, a: &[AccountView]) -> anyhow::Result<bool> {
            Ok(admit(
                l,
                a,
                10,
                JOB.into(),
                "actor".into(),
                vec![pin(FIRST), pin(SECOND)],
                "worker".into(),
            )?
            .1)
        }
        #[test]
        fn concurrent_handles_admit_once_and_restart_does_not_replay_running_item() {
            let dir = tempfile::tempdir().unwrap();
            let first = FileStore::open(dir.path().to_owned()).unwrap();
            fixture(&first, 1);
            let second = FileStore::open(dir.path().to_owned()).unwrap();
            let t = std::thread::spawn(move || transaction(&second, create).unwrap());
            let a = transaction(&first, create).unwrap();
            assert_ne!(a, t.join().unwrap());
            transaction(&first, |l, rows| {
                assert!(admit(
                    l,
                    rows,
                    12,
                    JOB.into(),
                    "other".into(),
                    vec![pin(FIRST)],
                    "other".into()
                )
                .is_err());
                let r = &mut l.records[0];
                assert_eq!(claim_next(r, rows, 20)?.unwrap().id(), FIRST);
                assert!(claim_next(r, rows, 21).is_err());
                cancel_record(r);
                assert_eq!(r.job.phase, Phase::CancelRequested);
                assert_eq!(r.job.items[1].status, State::Skipped);
                Ok(())
            })
            .unwrap();
            drop(first);
            let reopened = FileStore::open(dir.path().to_owned()).unwrap();
            transaction(&reopened, |l, rows| {
                let r = &mut l.records[0];
                recover(r, 20 + LEASE);
                assert_eq!(r.job.phase, Phase::Interrupted);
                assert_eq!(r.job.items[0].status, State::Unknown);
                assert!(claim_next(r, rows, 21 + LEASE)?.is_none());
                Ok(())
            })
            .unwrap();
        }
        #[test]
        fn cancel_waits_for_running_item_and_no_opaque_payload_reaches_receipt() {
            let dir = tempfile::tempdir().unwrap();
            let store = FileStore::open(dir.path().to_owned()).unwrap();
            fixture(&store, 1);
            transaction(&store,|l,rows|{create(l,rows)?;let r=&mut l.records[0];claim_next(r,rows,21)?;
                cancel_record(r);let rev=r.job.revision;cancel_record(r);assert_eq!(r.job.revision,rev);
                let ob=UsageReceipt::project(1,22,23,&json!({"supported":true,"usage":{"balance":12,"unit":"credits","secret":"private-marker"}}));
                finish(r,rows,24,FIRST,Some(ob),None)?;assert_eq!(r.job.phase,Phase::Stopped);
                assert_eq!(r.job.items[0].balance,Some(12.into()));assert_eq!(r.job.items[1].status,State::Skipped);
                assert!(!serde_json::to_string(&r.job)?.contains("private-marker"));Ok(())}).unwrap();
            fixture(&store, 2);
            transaction(&store, |l, rows| {
                let j = public(&mut l.records[0], rows);
                assert!(j.items[0].balance.is_none());
                assert_eq!(j.items[0].status, State::Skipped);
                Ok(())
            })
            .unwrap();
        }
        #[test]
        fn scheduled_windows_are_atomic_scoped_and_ordered_by_start() {
            let dir = tempfile::tempdir().unwrap();
            let store = FileStore::open(dir.path().to_owned()).unwrap();
            fixture(&store, 1);
            let account = transaction(&store, |_, rows| {
                Ok(eligible(rows, &pin(FIRST), Some("test")).unwrap().clone())
            })
            .unwrap();
            let winner = json!({"account_id":FIRST,"provider":"offline","supported":true,
                "usage":{"balance":0,"windows":[{"window":"weekly","remainingPercent":100,
                "label":"private-marker","group":"private-marker"}]}});
            let summary = UsageReceipt::project(1, 30, 32, &winner);
            let snapshot = || {
                store
                    .get::<UsageReceipt>(&usage_receipt_key(FIRST))
                    .unwrap()
                    .unwrap()
            };
            let detail = || {
                store
                    .get::<window_readings::WindowReceipt>(&window_readings::key(FIRST))
                    .unwrap()
                    .unwrap()
            };
            save_usage_receipt(&store, &account, 30, 32, &winner);
            assert!(snapshot() == summary);
            assert_eq!(detail().matching(&summary)[0]["remainingPercent"], 100);
            assert!(!serde_json::to_string(&detail())
                .unwrap()
                .contains("private-marker"));
            let mut stale = winner.clone();
            stale["usage"]["windows"][0]["remainingPercent"] = json!(0);
            save_usage_receipt(&store, &account, 20, 40, &stale);
            assert!(snapshot() == summary);
            assert_eq!(detail().matching(&summary)[0]["remainingPercent"], 100);
            let mut wrong = stale.clone();
            wrong["account_id"] = json!(SECOND);
            save_usage_receipt(&store, &account, 50, 51, &wrong);
            assert!(snapshot() == summary);
            let timeout = json!({"account_id":FIRST,"provider":"offline","supported":false,"reason":"timeout"});
            save_usage_receipt(&store, &account, 55, 56, &timeout);
            assert!(!snapshot().supported);
            assert!(detail().matching(&summary).is_empty());
            fixture(&store, 2);
            save_usage_receipt(&store, &account, 60, 62, &winner);
            assert!(!snapshot().supported);
        }
        #[test]
        fn history_only_joins_committed_actor_scoped_job_days() {
            let dir = tempfile::tempdir().unwrap();
            let store = FileStore::open(dir.path().to_owned()).unwrap();
            fixture(&store, 1);
            let (account, other) = transaction(&store, |l, rows| {
                create(l, rows)?;
                let account = claim_next(&mut l.records[0], rows, 21)?.unwrap();
                let other = eligible(rows, &pin(SECOND), Some("test")).unwrap().clone();
                Ok((account, other))
            })
            .unwrap();
            let publish = |l: &mut Ledger, rows: &[AccountView]| -> anyhow::Result<()> {
                let result = json!({"supported":true, "usage":{"opaque":"private-marker",
                    "windows":[{"window":"daily","used":0,"resetsAt":100,"unit":"credits"}]}});
                let ob = UsageReceipt::project(1, 22, 23, &result);
                let daily =
                    window_readings::daily_usage(&result["usage"], FIRST, "test", "offline", &ob);
                finish(&mut l.records[0], rows, 24, FIRST, Some(ob), daily)
            };
            let rollback: anyhow::Result<()> = transaction(&store, move |l, rows| {
                publish(l, rows)?;
                anyhow::bail!("simulated rollback")
            });
            assert!(rollback.is_err());
            assert!(recent_daily(&store, &account, "actor", 25)
                .unwrap()
                .is_empty());
            transaction(&store, publish).unwrap();
            let zero = recent_daily(&store, &account, "actor", 25).unwrap();
            assert_eq!(zero.len(), 1);
            assert_eq!(zero[0]["used"], 0);
            assert!(!zero[0].to_string().contains("private-marker"));
            assert!(recent_daily(&store, &account, "other", 25)
                .unwrap()
                .is_empty());
            assert!(recent_daily(&store, &other, "actor", 25)
                .unwrap()
                .is_empty());
            assert!(recent_daily(&store, &account, "actor", 10 + DAY)
                .unwrap()
                .is_empty());
            assert_eq!(
                recent_daily(&store, &account, "actor", 9 + DAY)
                    .unwrap()
                    .len(),
                1
            );
            fixture(&store, 2);
            let rotated = transaction(&store, |_, rows| {
                Ok(rows.iter().find(|a| a.id() == FIRST).unwrap().clone())
            })
            .unwrap();
            assert!(recent_daily(&store, &rotated, "actor", 25)
                .unwrap()
                .is_empty());
        }
        #[test]
        fn uncommitted_result_is_not_reissued_or_presented_as_success() {
            let dir = tempfile::tempdir().unwrap();
            let store = FileStore::open(dir.path().to_owned()).unwrap();
            fixture(&store, 1);
            transaction(&store, |l, rows| {
                create(l, rows)?;
                claim_next(&mut l.records[0], rows, 21)?;
                Ok(())
            })
            .unwrap();
            let write: anyhow::Result<()> = transaction(&store, |l, rows| {
                let receipt = UsageReceipt::project(
                    1,
                    21,
                    22,
                    &json!({"supported":true,"usage":{"balance":19}}),
                );
                finish(&mut l.records[0], rows, 22, FIRST, Some(receipt), None)?;
                anyhow::bail!("simulated receipt transaction failure");
            });
            assert!(write.is_err());
            transaction(&store, |l, rows| {
                let r = &mut l.records[0];
                assert_eq!(r.job.items[0].status, State::Running);
                assert!(r.job.items[0].balance.is_none());
                recover(r, 21 + LEASE);
                assert_eq!(r.job.items[0].status, State::Unknown);
                assert_eq!(r.job.items[1].status, State::Skipped);
                assert!(claim_next(r, rows, 22 + LEASE)?.is_none());
                Ok(())
            })
            .unwrap();
        }
        #[test]
        fn late_result_after_rotation_fails_closed_and_unsupported_is_not_zero() {
            let dir = tempfile::tempdir().unwrap();
            let store = FileStore::open(dir.path().to_owned()).unwrap();
            fixture(&store, 1);
            transaction(&store, |l, rows| {
                create(l, rows)?;
                claim_next(&mut l.records[0], rows, 23)?;
                Ok(())
            })
            .unwrap();
            fixture(&store, 2);
            transaction(&store, |l, rows| {
                let r = &mut l.records[0];
                let result = UsageReceipt::project(
                    1,
                    23,
                    24,
                    &json!({"supported":true,"usage":{"balance":200}}),
                );
                finish(r, rows, 24, FIRST, Some(result), None)?;
                assert_eq!(r.job.items[0].status, State::Skipped);
                assert!(r.job.items[0].balance.is_none());
                claim_next(r, rows, 25)?;
                let unsupported = UsageReceipt::project(
                    1,
                    25,
                    26,
                    &json!({"supported":false,"reason":"provider_usage_query_unsupported"}),
                );
                finish(r, rows, 26, SECOND, Some(unsupported), None)?;
                assert_eq!(r.job.items[1].status, State::Unsupported);
                assert!(r.job.items[1].balance.is_none());
                assert_eq!(r.job.phase, Phase::Completed);
                Ok(())
            })
            .unwrap();
        }
    }
}
