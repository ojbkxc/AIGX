//! Explicit administrator-initiated usage jobs. No timer starts or retries a job.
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

#[cfg(feature = "sqlite-kv")]
mod job {
    use super::*;
    use crate::plugin_package::provider_accounts::{AccountView, Status};
    use std::collections::HashSet;
    use uuid::Uuid;

    const KEY: &str = "plugin:provider-usage-jobs:v1";
    const CAP: usize = 32;
    const MAX_RECORDS: usize = 128;
    const DAY: u64 = 86_400_000;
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
        actor: String,
        tenant: String,
        worker: String,
        lease_until: u64,
        job: Job,
    }
    #[derive(Default, Deserialize, Serialize)]
    struct Ledger {
        records: Vec<Record>,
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
                    ledger
                        .records
                        .retain(|r| now < r.job.created_at_ms.saturating_add(DAY));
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
        anyhow::ensure!(ledger.records.len() < MAX_RECORDS, Fault::Full);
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
            actor,
            tenant,
            worker: claim,
            lease_until: now + LEASE,
            job: job.clone(),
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
        if eligible(rows, &i.pin, Some(&r.tenant)).is_none() {
            i.mark(State::Skipped, Some("account_changed"));
        } else if let Some(ob) = outcome {
            if ob.supported {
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
    async fn work(state: &AppState, id: String, worker: String) -> anyhow::Result<()> {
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
            let response = tokio::time::timeout(
                std::time::Duration::from_secs(20),
                query_single_account_usage(&account),
            )
            .await;
            let (jid, token) = (id.clone(), worker.clone());
            let account_id = account.id().to_owned();
            let outcome = response.ok().map(|value| {
                // Never count an absent/malformed reading or misattribute a
                // receipt. A known unsupported response needs no usage object.
                let valid = value["account_id"].as_str() == Some(account.id())
                    && value["provider"].as_str() == Some(account.provider())
                    && value["supported"]
                        .as_bool()
                        .is_some_and(|s| !s || value["usage"].is_object());
                if valid {
                    UsageReceipt::project(account.generation(), 0, 0, &value)
                } else {
                    UsageReceipt::project(
                        account.generation(),
                        0,
                        0,
                        &serde_json::json!({"supported":false,"reason":"query_failed"}),
                    )
                }
            });
            tx(state, move |ledger, rows, now| {
                let r = ledger
                    .records
                    .iter_mut()
                    .find(|r| r.job.id == jid && r.worker == token)
                    .ok_or(Fault::Missing)?;
                finish(r, rows, now, &account_id, outcome)
            })
            .await?;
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
                finish(r,rows,24,FIRST,Some(ob))?;assert_eq!(r.job.phase,Phase::Stopped);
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
                finish(&mut l.records[0], rows, 22, FIRST, Some(receipt))?;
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
                finish(r, rows, 24, FIRST, Some(result))?;
                assert_eq!(r.job.items[0].status, State::Skipped);
                assert!(r.job.items[0].balance.is_none());
                claim_next(r, rows, 25)?;
                let unsupported = UsageReceipt::project(
                    1,
                    25,
                    26,
                    &json!({"supported":false,"reason":"provider_usage_query_unsupported"}),
                );
                finish(r, rows, 26, SECOND, Some(unsupported))?;
                assert_eq!(r.job.items[1].status, State::Unsupported);
                assert!(r.job.items[1].balance.is_none());
                assert_eq!(r.job.phase, Phase::Completed);
                Ok(())
            })
            .unwrap();
        }
    }
}
