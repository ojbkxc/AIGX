//! Bounded, administrator-owned durable connectivity receipts.
//! Only an explicit creation request starts work. Persisting the claim before
//! dispatch means a lost worker cannot be resumed/retried from storage.
use super::error_response;
#[cfg(not(feature = "sqlite-kv"))]
use super::verify_admin;
#[cfg(feature = "sqlite-kv")]
use super::{channel_matches, run_model_test, Channel, ModelTestRequest, MIN_TEST_TIMEOUT_SECS};
use super::{default_stream, AppState};
#[cfg(feature = "sqlite-kv")]
use crate::api::admin::common::verify_admin_principal;
use axum::extract::Path;
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Deserialize;
#[cfg(feature = "sqlite-kv")]
use serde::Serialize;
#[cfg(feature = "sqlite-kv")]
use serde_json::json;
use serde_json::Value;
#[cfg(feature = "sqlite-kv")]
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

type Reply = Result<Json<Value>, (StatusCode, Json<Value>)>;
#[cfg(feature = "sqlite-kv")]
const MAX_ITEMS: usize = 12;
#[cfg(feature = "sqlite-kv")]
const MAX_JOBS: usize = 16;
#[cfg(feature = "sqlite-kv")]
const RETENTION_MS: i64 = 24 * 60 * 60 * 1000;
#[cfg(feature = "sqlite-kv")]
const MAX_TIMEOUT: u64 = 60;

#[cfg_attr(not(feature = "sqlite-kv"), allow(dead_code))]
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateJob {
    request_id: String,
    items: Vec<Target>,
    #[serde(default = "default_stream")]
    stream: bool,
    timeout_secs: Option<u64>,
}

#[cfg_attr(not(feature = "sqlite-kv"), allow(dead_code))]
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "sqlite-kv", derive(Serialize))]
#[serde(deny_unknown_fields)]
struct Target {
    provider: String,
    model: String,
}

#[cfg(feature = "sqlite-kv")]
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Running,
    Stopping,
    Completed,
    Cancelled,
    Interrupted,
}
#[cfg(feature = "sqlite-kv")]
impl Phase {
    fn active(&self) -> bool {
        matches!(self, Self::Running | Self::Stopping)
    }
}

#[cfg(feature = "sqlite-kv")]
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum RowStatus {
    Queued,
    Running,
    Ok,
    Fail,
    Skipped,
    Unknown,
}

#[cfg(feature = "sqlite-kv")]
#[derive(Clone, Debug, Deserialize, Serialize)]
struct JobItem {
    target: Target,
    // Kept with the receipt to enforce the original channel choice, never used
    // to resume a job. No credentials, prompt, output or raw upstream error.
    #[serde(skip_serializing_if = "Option::is_none")]
    channel_id: Option<String>,
    status: RowStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    http_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ttfb_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<String>,
}

#[cfg(feature = "sqlite-kv")]
#[derive(Clone, Debug, Deserialize, Serialize)]
struct Job {
    id: String,
    request_id: String,
    owner: String,
    phase: Phase,
    created_at_ms: i64,
    deadline_at_ms: i64,
    stream: bool,
    timeout_secs: u64,
    items: Vec<JobItem>,
}
#[cfg(feature = "sqlite-kv")]
impl Job {
    fn expire(&mut self, now: i64) {
        if self.phase.active() && now >= self.deadline_at_ms {
            self.phase = Phase::Interrupted;
            for row in &mut self.items {
                match row.status {
                    RowStatus::Running => row.status = RowStatus::Unknown,
                    RowStatus::Queued => row.status = RowStatus::Skipped,
                    _ => {}
                }
            }
        }
    }

    fn stop(&mut self) {
        if self.phase == Phase::Running {
            self.phase = Phase::Stopping;
            for row in &mut self.items {
                if row.status == RowStatus::Queued {
                    row.status = RowStatus::Skipped;
                }
            }
        }
        self.finish();
    }

    fn finish(&mut self) {
        if self
            .items
            .iter()
            .all(|row| !matches!(row.status, RowStatus::Queued | RowStatus::Running))
        {
            self.phase = match self.phase {
                Phase::Running => Phase::Completed,
                Phase::Stopping => Phase::Cancelled,
                phase => phase,
            };
        }
    }

    fn public(&self) -> Value {
        let mut value = serde_json::to_value(self).expect("job is JSON serializable");
        if let Some(obj) = value.as_object_mut() {
            obj.remove("owner");
            obj.remove("request_id");
            if let Some(items) = obj.get_mut("items").and_then(Value::as_array_mut) {
                for row in items {
                    if let Some(row) = row.as_object_mut() {
                        if let Some(Value::Object(target)) = row.remove("target") {
                            row.extend(target);
                        }
                    }
                }
            }
        }
        value
    }

    fn same_request(&self, body: &CreateJob, timeout_secs: u64) -> bool {
        self.stream == body.stream
            && self.timeout_secs == timeout_secs
            && self
                .items
                .iter()
                .map(|row| &row.target)
                .eq(body.items.iter())
    }
}

#[cfg(feature = "sqlite-kv")]
fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[cfg(feature = "sqlite-kv")]
fn validate(body: &CreateJob) -> Result<u64, &'static str> {
    if uuid::Uuid::parse_str(&body.request_id)
        .map(|id| id.to_string() != body.request_id)
        .unwrap_or(true)
    {
        return Err("request_id must be a canonical UUID");
    }
    if body.items.is_empty() || body.items.len() > MAX_ITEMS {
        return Err("Expected 1–12 model targets");
    }
    let mut seen = std::collections::HashSet::new();
    for target in &body.items {
        if target.provider.is_empty()
            || target.provider.len() > 64
            || target.provider != target.provider.trim()
            || target.model.is_empty()
            || target.model.len() > 1024
            || target.model != target.model.trim()
            || !seen.insert((target.provider.as_str(), target.model.to_ascii_lowercase()))
        {
            return Err("Invalid or duplicate model target");
        }
    }
    let timeout = body.timeout_secs.unwrap_or(30);
    if !(MIN_TEST_TIMEOUT_SECS..=MAX_TIMEOUT).contains(&timeout) {
        return Err("Job timeout_secs must be 10–60");
    }
    Ok(timeout)
}

fn unsupported() -> (StatusCode, Json<Value>) {
    error_response(
        "Durable model connectivity jobs require SQLite storage",
        StatusCode::SERVICE_UNAVAILABLE,
    )
}

#[cfg(feature = "sqlite-kv")]
mod enabled {
    use super::*;
    use crate::storage::FileStore;
    const KEY: &str = "model_test:durable_jobs:v1";

    fn store(state: &AppState) -> Result<Arc<FileStore>, (StatusCode, Json<Value>)> {
        let store = state.scheduled_task_store.clone();
        if store.with_sqlite(|_| ()).is_none() {
            return Err(unsupported());
        }
        Ok(store)
    }

    fn storage_error() -> (StatusCode, Json<Value>) {
        error_response(
            "Model test job store unavailable",
            StatusCode::SERVICE_UNAVAILABLE,
        )
    }

    fn fail_not_found() -> (StatusCode, Json<Value>) {
        error_response("Model test job not found", StatusCode::NOT_FOUND)
    }

    fn prepare(jobs: &mut Vec<Job>, now: i64) {
        for job in jobs.iter_mut() {
            job.expire(now);
        }
        jobs.retain(|job| job.created_at_ms.saturating_add(RETENTION_MS) > now);
    }

    // One snapshot, one SQLite BEGIN IMMEDIATE transaction. Never launch from
    // an uncommitted row. Never overwrite a running/unknown result on replay.
    pub(super) fn edit(
        store: &FileStore,
        f: impl FnOnce(&mut Vec<Job>) + Send + 'static,
    ) -> anyhow::Result<Vec<Job>> {
        store.mutate_with_writes(KEY, move |current: Option<Vec<Job>>| {
            let mut jobs = current.unwrap_or_default();
            prepare(&mut jobs, now_ms());
            f(&mut jobs);
            Ok((jobs, Vec::new()))
        })
    }

    pub(super) fn admit(jobs: &mut Vec<Job>, candidate: Job) {
        if jobs.len() >= MAX_JOBS
            || jobs.iter().any(|old| {
                (old.owner == candidate.owner && old.request_id == candidate.request_id)
                    || old.phase.active()
            })
        {
            return;
        }
        jobs.push(candidate);
    }

    pub(super) fn cancel_owned(jobs: &mut [Job], id: &str, owner: &str) {
        if let Some(job) = jobs
            .iter_mut()
            .find(|job| job.id == id && job.owner == owner)
        {
            job.stop();
        }
    }

    pub(super) async fn list(state: AppState, headers: HeaderMap) -> Reply {
        let (_, owner, _, _) = verify_admin_principal(&state, &headers).await?;
        let store = store(&state)?;
        let mut jobs: Vec<Job> = store
            .get(KEY)
            .map_err(|_| storage_error())?
            .unwrap_or_default();
        prepare(&mut jobs, now_ms());
        let jobs: Vec<Value> = jobs
            .iter()
            .rev()
            .filter(|job| job.owner == owner)
            .map(Job::public)
            .collect();
        Ok(Json(json!({"success": true, "data": {"jobs": jobs}})))
    }

    pub(super) async fn create(state: AppState, headers: HeaderMap, body: CreateJob) -> Reply {
        let (_, owner, _, _) = verify_admin_principal(&state, &headers).await?;
        let store = store(&state)?;
        let timeout_secs =
            validate(&body).map_err(|message| error_response(message, StatusCode::BAD_REQUEST))?;
        // Pin the existing direct-channel selection now. This does not build a
        // bridge, retrieve a key, refresh a catalog, or contact any provider.
        let available_channels = state.channel_store.list();
        let mut snapshots = Vec::with_capacity(body.items.len());
        let items: Vec<JobItem> = body
            .items
            .iter()
            .map(|target| {
                let mut channels = available_channels
                    .iter()
                    .filter(|ch| channel_matches(ch, &target.provider, &target.model));
                let first = channels.next();
                let ambiguous = channels.next().is_some();
                let channel = if ambiguous { None } else { first };
                let status = if channel.is_some() {
                    RowStatus::Queued
                } else {
                    RowStatus::Skipped
                };
                snapshots.push(channel.cloned());
                JobItem {
                    target: target.clone(),
                    error_code: if ambiguous {
                        Some("ambiguous_source".into())
                    } else if channel.is_none() {
                        Some("no_source".into())
                    } else {
                        None
                    },
                    channel_id: channel.as_ref().map(|ch| ch.id.clone()),
                    status,
                    http_status: None,
                    duration_ms: None,
                    ttfb_ms: None,
                }
            })
            .collect();
        let now = now_ms();
        let mut job = Job {
            id: uuid::Uuid::new_v4().to_string(),
            request_id: body.request_id.to_string(),
            owner: owner.clone(),
            phase: Phase::Running,
            created_at_ms: now,
            // A bounded total dispatch budget plus grace for the final in-flight
            // receipt. An expired claim is never reclaimed for execution.
            deadline_at_ms: now + (items.len() as i64 * timeout_secs as i64 + 180) * 1000,
            stream: body.stream,
            timeout_secs,
            items,
        };
        job.finish();
        let candidate = job.clone();
        let jobs = edit(&store, move |jobs| admit(jobs, candidate)).map_err(|_| storage_error())?;
        let existing = jobs
            .iter()
            .find(|old| old.owner == owner && old.request_id == job.request_id);
        let Some(existing) = existing else {
            return Err(error_response(
                "A model test is active, or the retained daily job limit has been reached",
                StatusCode::CONFLICT,
            ));
        };
        if !existing.same_request(&body, timeout_secs) {
            return Err(error_response(
                "Request ID is already bound to different targets/options",
                StatusCode::CONFLICT,
            ));
        }
        if existing.id == job.id && job.phase.active() {
            // Headers (including the authenticated session) live only in this
            // bounded worker's memory. Each dispatch repeats the existing
            // administrator gate. No bearer/session is written to the store.
            let launch = existing.clone();
            tokio::spawn(async move {
                execute_job(state, headers, store, launch, snapshots).await;
            });
        }
        Ok(Json(json!({"success": true, "data": existing.public()})))
    }

    pub(super) async fn cancel(state: AppState, headers: HeaderMap, id: String) -> Reply {
        let (_, owner, _, _) = verify_admin_principal(&state, &headers).await?;
        let store = store(&state)?;
        let target_id = id.clone();
        let target_owner = owner.clone();
        let jobs = edit(&store, move |jobs| {
            cancel_owned(jobs, &target_id, &target_owner)
        })
        .map_err(|_| storage_error())?;
        let job = jobs
            .iter()
            .find(|job| job.id == id && job.owner == owner)
            .ok_or_else(fail_not_found)?;
        Ok(Json(json!({"success": true, "data": job.public()})))
    }

    async fn execute_job(
        state: AppState,
        headers: HeaderMap,
        store: Arc<FileStore>,
        job: Job,
        snapshots: Vec<Option<Channel>>,
    ) {
        let started = Instant::now();
        let budget = Duration::from_secs(job.items.len() as u64 * job.timeout_secs + 30);
        for (index, snapshot) in snapshots.into_iter().enumerate() {
            if started.elapsed() + Duration::from_secs(job.timeout_secs + 5) > budget
                || now_ms() + (job.timeout_secs as i64 + 90) * 1000 >= job.deadline_at_ms
                || !matches!(verify_admin_principal(&state, &headers).await, Ok((_, ref actor, _, _)) if actor == &job.owner)
            {
                let id = job.id.clone();
                let _ = edit(&store, move |jobs| {
                    if let Some(job) = jobs.iter_mut().find(|j| j.id == id && j.phase.active()) {
                        job.phase = Phase::Interrupted;
                        for row in &mut job.items {
                            if row.status == RowStatus::Queued {
                                row.status = RowStatus::Skipped;
                            }
                            if row.status == RowStatus::Running {
                                row.status = RowStatus::Unknown;
                            }
                        }
                    }
                });
                break;
            }
            let id = job.id.clone();
            // Only this creator knows how to execute the claim. Cancellation,
            // expiry or prior dispatch prevents claiming the next item.
            let claimed_once = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let claim_flag = Arc::clone(&claimed_once);
            let claimed = edit(&store, move |jobs| {
                if let Some(job) = jobs
                    .iter_mut()
                    .find(|j| j.id == id && j.phase == Phase::Running)
                {
                    if job.items[index].status == RowStatus::Queued {
                        job.items[index].status = RowStatus::Running;
                        claim_flag.store(true, std::sync::atomic::Ordering::Release);
                    }
                }
            });
            let Ok(jobs) = claimed else {
                break;
            };
            let Some(current) = jobs
                .iter()
                .find(|j| j.id == job.id && j.phase == Phase::Running)
            else {
                break;
            };
            let item = &current.items[index];
            if !claimed_once.load(std::sync::atomic::Ordering::Acquire)
                || item.status != RowStatus::Running
            {
                continue;
            }
            let input = ModelTestRequest {
                provider: item.target.provider.clone(),
                model: item.target.model.clone(),
                channel_id: item.channel_id.clone(),
                prompt: None,
                system_prompt: None,
                reasoning_effort: None,
                stream: job.stream,
                protocol: None,
                proxy: None,
                node: None,
                timeout_secs: Some(json!(job.timeout_secs)),
                account_id: None,
                model_id: None,
                public_model: None,
                test_id: None,
                images: None,
                size: None,
            };
            let current_channel = input
                .channel_id
                .as_deref()
                .and_then(|id| state.channel_store.get(id));
            // Exact full configuration comparison in worker memory only. If
            // changed, do not send anything; never fetch credentials/config
            // again between validating and building the test bridge.
            let validated = snapshot.as_ref().zip(current_channel.as_ref()).and_then(|(old, current)| {
                let same = matches!((serde_json::to_value(old), serde_json::to_value(current)), (Ok(a), Ok(b)) if a == b);
                (same && channel_matches(old, &input.provider, &input.model)).then_some(old)
            });
            let receipt = if let Some(channel) = validated {
                redact_receipt(
                    run_model_test(state.clone(), headers.clone(), input, Some(channel)).await,
                )
            } else {
                Receipt {
                    status: RowStatus::Skipped,
                    http_status: None,
                    duration_ms: None,
                    ttfb_ms: None,
                    error_code: Some("source_changed".into()),
                }
            };
            let id = job.id.clone();
            if edit(&store, move |jobs| {
                if let Some(job) = jobs.iter_mut().find(|j| j.id == id && j.phase.active()) {
                    let row = &mut job.items[index];
                    if row.status == RowStatus::Running {
                        row.status = receipt.status;
                        row.http_status = receipt.http_status;
                        row.duration_ms = receipt.duration_ms;
                        row.ttfb_ms = receipt.ttfb_ms;
                        row.error_code = receipt.error_code;
                    }
                    job.finish();
                }
            })
            .is_err()
            {
                break;
            }
        }
    }
}

#[cfg(feature = "sqlite-kv")]
struct Receipt {
    status: RowStatus,
    http_status: Option<u16>,
    duration_ms: Option<u64>,
    ttfb_ms: Option<u64>,
    error_code: Option<String>,
}

#[cfg(feature = "sqlite-kv")]
fn redact_receipt(result: Reply) -> Receipt {
    let Ok(Json(value)) = result else {
        return Receipt {
            status: RowStatus::Skipped,
            http_status: None,
            duration_ms: None,
            ttfb_ms: None,
            error_code: Some("request_rejected".into()),
        };
    };
    let data = &value["data"];
    let success = data["ok"].as_bool() == Some(true) && data["error"].is_null();
    let http_status = if success {
        Some(200)
    } else {
        data["status"]
            .as_u64()
            .and_then(|n| u16::try_from(n).ok())
            .filter(|n| (100..=599).contains(n))
    };
    let error_code = if success {
        None
    } else {
        Some(
            if data["error_code"].as_str() == Some("routing_cooldown") {
                "routing_cooldown"
            } else {
                "test_failed"
            }
            .into(),
        )
    };
    Receipt {
        status: if success {
            RowStatus::Ok
        } else {
            RowStatus::Fail
        },
        http_status,
        duration_ms: data["duration_ms"].as_u64(),
        ttfb_ms: data["ttfb_ms"].as_u64(),
        error_code,
    }
}

pub async fn handle_list_model_test_jobs(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Reply {
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::list(state, headers).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        verify_admin(&state, &headers).await?;
        Err(unsupported())
    }
}

pub async fn handle_create_model_test_job(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CreateJob>,
) -> Reply {
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::create(state, headers, body).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = body;
        verify_admin(&state, &headers).await?;
        Err(unsupported())
    }
}

pub async fn handle_cancel_model_test_job(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Reply {
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::cancel(state, headers, id).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = id;
        verify_admin(&state, &headers).await?;
        Err(unsupported())
    }
}

#[cfg(all(test, feature = "sqlite-kv"))]
mod tests {
    use super::*;

    fn fixture() -> Job {
        Job {
            id: "job".into(),
            request_id: uuid::Uuid::new_v4().to_string(),
            owner: "admin-1".into(),
            phase: Phase::Running,
            created_at_ms: 1,
            deadline_at_ms: 1000,
            stream: true,
            timeout_secs: 30,
            items: ["a", "b", "c"]
                .into_iter()
                .map(|model| JobItem {
                    target: Target {
                        provider: "openai_compatible".into(),
                        model: model.into(),
                    },
                    channel_id: Some("channel-id".into()),
                    status: RowStatus::Queued,
                    http_status: None,
                    duration_ms: None,
                    ttfb_ms: None,
                    error_code: None,
                })
                .collect(),
        }
    }

    #[test]
    fn bounded_request_does_not_accept_duplicate_target_or_extended_auth_options() {
        let mut body = CreateJob {
            request_id: uuid::Uuid::new_v4().to_string(),
            items: fixture().items.into_iter().map(|row| row.target).collect(),
            stream: false,
            timeout_secs: Some(30),
        };
        assert_eq!(validate(&body), Ok(30));
        body.timeout_secs = Some(61);
        assert!(validate(&body).is_err());
        body.timeout_secs = Some(30);
        body.items[1].model = "A".into();
        assert!(validate(&body).is_err());
        let extra = json!({"request_id": body.request_id, "items": [{"provider":"p","model":"m","proxy":"arbitrary"}]});
        assert!(serde_json::from_value::<CreateJob>(extra).is_err());
    }

    #[test]
    fn cancellation_preserves_in_flight_and_terminal_receipts() {
        let mut job = fixture();
        job.items[0].status = RowStatus::Ok;
        job.items[1].status = RowStatus::Running;
        job.stop();
        assert_eq!(job.phase, Phase::Stopping);
        assert_eq!(job.items[0].status, RowStatus::Ok);
        assert_eq!(job.items[1].status, RowStatus::Running);
        assert_eq!(job.items[2].status, RowStatus::Skipped);
        job.items[1].status = RowStatus::Fail;
        job.finish();
        assert_eq!(job.phase, Phase::Cancelled);
    }

    #[test]
    fn expiry_marks_unconfirmed_work_unknown_not_failed_or_retriable() {
        let mut job = fixture();
        job.items[0].status = RowStatus::Ok;
        job.items[1].status = RowStatus::Running;
        job.expire(999);
        assert_eq!(job.phase, Phase::Running);
        job.expire(1000);
        assert_eq!(job.phase, Phase::Interrupted);
        assert_eq!(job.items[0].status, RowStatus::Ok);
        assert_eq!(job.items[1].status, RowStatus::Unknown);
        assert_eq!(job.items[2].status, RowStatus::Skipped);
        job.stop();
        assert_eq!(job.phase, Phase::Interrupted);
    }

    #[test]
    fn durable_shape_roundtrips_but_public_view_removes_internal_identity() {
        let job = fixture();
        let encoded = serde_json::to_string(&job).unwrap();
        let restored: Job = serde_json::from_str(&encoded).unwrap();
        let public = restored.public();
        assert_eq!(public["items"][0]["provider"], "openai_compatible");
        assert_eq!(public["items"][0]["model"], "a");
        assert_eq!(public["items"][0]["channel_id"], "channel-id");
        assert!(public.get("owner").is_none());
        assert!(public.get("request_id").is_none());
    }

    #[test]
    fn sqlite_admission_replay_and_cancellation_are_owner_fenced() {
        let dir = tempfile::tempdir().unwrap();
        let first = crate::storage::FileStore::open(dir.path().to_path_buf()).unwrap();
        let second = crate::storage::FileStore::open(dir.path().to_path_buf()).unwrap();
        let mut job = fixture();
        job.created_at_ms = now_ms();
        job.deadline_at_ms = job.created_at_ms + 600_000;
        let initial = job.clone();
        let saved = enabled::edit(&first, move |jobs| enabled::admit(jobs, initial)).unwrap();
        assert_eq!(saved.len(), 1);
        let mut replay = job.clone();
        replay.id = "must-not-launch".into();
        let saved = enabled::edit(&second, move |jobs| enabled::admit(jobs, replay)).unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].id, "job");
        let mut competing = job.clone();
        competing.owner = "admin-2".into();
        competing.id = "competing".into();
        assert_eq!(
            enabled::edit(&second, move |jobs| enabled::admit(jobs, competing))
                .unwrap()
                .len(),
            1
        );
        let saved = enabled::edit(&second, |jobs| {
            enabled::cancel_owned(jobs, "job", "admin-2")
        })
        .unwrap();
        assert_eq!(saved[0].phase, Phase::Running);
        let saved =
            enabled::edit(&first, |jobs| enabled::cancel_owned(jobs, "job", "admin-1")).unwrap();
        assert_eq!(saved[0].phase, Phase::Cancelled);
        let mut replay = job;
        replay.id = "must-not-relaunch-after-cancel".into();
        let saved = enabled::edit(&second, move |jobs| enabled::admit(jobs, replay)).unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].id, "job");
    }

    #[test]
    fn receipt_only_accepts_safe_structured_outcomes() {
        let result = redact_receipt(Ok(Json(json!({"data": {
            "ok": false,
            "status": 429,
            "error_code": "arbitrary-provider-secret",
            "error": "private-body",
            "reply": "private-output",
            "duration_ms": 42
        }}))));
        assert_eq!(result.status, RowStatus::Fail);
        assert_eq!(result.http_status, Some(429));
        assert_eq!(result.duration_ms, Some(42));
        assert_eq!(result.error_code.as_deref(), Some("test_failed"));
        let malformed = redact_receipt(Ok(Json(json!({"data":{}}))));
        assert_eq!(malformed.status, RowStatus::Fail);
        assert_eq!(malformed.http_status, None);
    }
}
