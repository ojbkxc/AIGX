//! Process-local async manual check-in batch job state.
//!
//! One async job may run at a time. A job is a background task that walks a
//! reviewed selection, reuses the existing per-account fences/ledger, stops
//! dispatching new accounts when cancelled or when the time budget expires,
//! and keeps the latest receipt for status polling until the next job starts.
//!
//! The receipt is display/progress metadata only. It never contains fences,
//! credentials or runtime authority, and it never reports an unconfirmed or
//! failed account as a successful check-in.

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures::stream::{self, StreamExt};
use serde::Serialize;

use super::checkin::ManualFence;

/// Manual batch time budget (aligned with Agent2API `MANUAL_BATCH_BUDGET`).
pub(crate) const MANUAL_BATCH_BUDGET: Duration = Duration::from_secs(45);

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum BatchPhase {
    Running,
    Stopping,
    Completed,
    Cancelled,
    Deadline,
}

impl BatchPhase {
    fn active(self) -> bool {
        matches!(self, Self::Running | Self::Stopping)
    }
}

/// Frontend contract (`Async c heckinProgress.tsx` `BatchReceipt`) uses
/// camelCase fields. `revision` is a monotonic compare-and-set fence for stop.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BatchReceipt {
    pub(crate) id: String,
    pub(crate) revision: u64,
    pub(crate) phase: BatchPhase,
    pub(crate) settled: bool,
    pub(crate) total: usize,
    pub(crate) done: usize,
    pub(crate) failed: usize,
    pub(crate) remaining_seconds: u64,
    pub(crate) manual_account_ids: Vec<String>,
}

#[derive(Clone, Debug)]
pub(crate) enum BatchRow {
    Excluded,
    Dispatch {
        account_id: String,
        fence: ManualFence,
    },
}

/// Result of one dispatched row. `success` must come from real check-in
/// evidence (`checked_in`), never from HTTP completion. `manual` marks
/// accounts that need an administrator to verify the outcome.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct BatchStepResult {
    pub(crate) success: bool,
    pub(crate) manual: bool,
}

pub(crate) type BatchStepFuture = Pin<Box<dyn Future<Output = BatchStepResult> + Send>>;
pub(crate) type BatchStep = Box<dyn Fn(String, ManualFence) -> BatchStepFuture + Send + Sync>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum BatchStartError {
    Busy,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum BatchStopError {
    NotFound,
    Conflict,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum StopReason {
    Cancelled,
    Deadline,
}

struct JobInner {
    id: String,
    revision: u64,
    phase: BatchPhase,
    settled: bool,
    total: usize,
    done: usize,
    failed: usize,
    manual_account_ids: Vec<String>,
    stop_reason: Option<StopReason>,
}

struct JobState {
    inner: Mutex<JobInner>,
    deadline: Instant,
}

impl JobState {
    fn new(id: String, total: usize, budget: Duration) -> Self {
        Self {
            inner: Mutex::new(JobInner {
                id,
                revision: 1,
                phase: BatchPhase::Running,
                settled: false,
                total,
                done: 0,
                failed: 0,
                manual_account_ids: Vec::new(),
                stop_reason: None,
            }),
            deadline: Instant::now() + budget,
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, JobInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn id(&self) -> String {
        self.lock().id.clone()
    }

    fn remaining_seconds(&self) -> u64 {
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        let millis = remaining.as_millis();
        u64::try_from(millis.saturating_add(999) / 1000).unwrap_or(u64::MAX)
    }

    fn snapshot(&self, inner: &JobInner) -> BatchReceipt {
        BatchReceipt {
            id: inner.id.clone(),
            revision: inner.revision,
            phase: inner.phase,
            settled: inner.settled,
            total: inner.total,
            done: inner.done,
            failed: inner.failed,
            remaining_seconds: if inner.phase.active() {
                self.remaining_seconds()
            } else {
                0
            },
            manual_account_ids: inner.manual_account_ids.clone(),
        }
    }

    fn receipt(&self) -> BatchReceipt {
        let inner = self.lock();
        self.snapshot(&inner)
    }

    fn is_active(&self) -> bool {
        !self.lock().settled
    }

    fn request_stop(&self, expected_revision: u64) -> Result<BatchReceipt, BatchStopError> {
        let mut inner = self.lock();
        if inner.phase != BatchPhase::Running || inner.revision != expected_revision {
            return Err(BatchStopError::Conflict);
        }
        inner.phase = BatchPhase::Stopping;
        inner.stop_reason = Some(StopReason::Cancelled);
        inner.revision = inner.revision.saturating_add(1);
        Ok(self.snapshot(&inner))
    }

    /// Called before dispatching a new account. Returns false when the job was
    /// cancelled or the budget is exhausted; the deadline transition is
    /// recorded here even if the timer task has not run yet.
    fn claim_dispatch(&self) -> bool {
        let mut inner = self.lock();
        if inner.phase != BatchPhase::Running {
            return false;
        }
        if Instant::now() >= self.deadline {
            inner.phase = BatchPhase::Deadline;
            inner.stop_reason = Some(StopReason::Deadline);
            inner.revision = inner.revision.saturating_add(1);
            return false;
        }
        true
    }

    fn mark_deadline(&self) {
        let mut inner = self.lock();
        if inner.phase == BatchPhase::Running {
            inner.phase = BatchPhase::Deadline;
            inner.stop_reason = Some(StopReason::Deadline);
            inner.revision = inner.revision.saturating_add(1);
        }
    }

    fn record_excluded(&self) {
        let mut inner = self.lock();
        if inner.done < inner.total {
            inner.done += 1;
            inner.revision = inner.revision.saturating_add(1);
        }
    }

    fn record_result(&self, account_id: &str, result: BatchStepResult) {
        let mut inner = self.lock();
        if inner.done >= inner.total {
            return;
        }
        inner.done += 1;
        if !result.success {
            inner.failed += 1;
        }
        if result.manual && !inner.manual_account_ids.iter().any(|id| id == account_id) {
            inner.manual_account_ids.push(account_id.to_owned());
        }
        inner.revision = inner.revision.saturating_add(1);
    }

    fn finish(&self) {
        let mut inner = self.lock();
        if inner.settled {
            return;
        }
        let next = match inner.phase {
            BatchPhase::Running => match inner.stop_reason {
                Some(StopReason::Deadline) => BatchPhase::Deadline,
                Some(StopReason::Cancelled) => BatchPhase::Cancelled,
                None => BatchPhase::Completed,
            },
            BatchPhase::Stopping => BatchPhase::Cancelled,
            BatchPhase::Completed | BatchPhase::Cancelled | BatchPhase::Deadline => inner.phase,
        };
        inner.phase = next;
        inner.settled = true;
        inner.revision = inner.revision.saturating_add(1);
    }
}

/// Single-instance registry of the latest async batch job.
#[derive(Default)]
pub(crate) struct BatchJobManager {
    latest: Mutex<Option<Arc<JobState>>>,
}

impl BatchJobManager {
    pub(crate) const fn new() -> Self {
        Self {
            latest: Mutex::new(None),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Arc<JobState>>> {
        self.latest
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn start(
        &self,
        rows: Vec<BatchRow>,
        budget: Duration,
        concurrency: usize,
        step: BatchStep,
    ) -> Result<BatchReceipt, BatchStartError> {
        let mut latest = self.lock();
        if latest.as_ref().is_some_and(|job| job.is_active()) {
            return Err(BatchStartError::Busy);
        }
        let total = rows.len();
        let job = Arc::new(JobState::new(
            uuid::Uuid::new_v4().to_string(),
            total,
            budget,
        ));
        let receipt = job.receipt();
        *latest = Some(job.clone());
        drop(latest);

        let concurrency = concurrency.clamp(1, 8);
        tokio::spawn(async move {
            let deadline = job.deadline;
            let timer_job = job.clone();
            let timer = tokio::spawn(async move {
                let delay = deadline.saturating_duration_since(Instant::now());
                tokio::time::sleep(delay).await;
                timer_job.mark_deadline();
            });
            let step = Arc::new(step);
            let _ = stream::iter(rows)
                .map(|row| {
                    let job = job.clone();
                    let step = step.clone();
                    async move {
                        match row {
                            BatchRow::Excluded => job.record_excluded(),
                            BatchRow::Dispatch { account_id, fence } => {
                                if !job.claim_dispatch() {
                                    return;
                                }
                                let result = step(account_id.clone(), fence).await;
                                job.record_result(&account_id, result);
                            }
                        }
                    }
                })
                .buffer_unordered(concurrency)
                .collect::<Vec<_>>()
                .await;
            timer.abort();
            job.finish();
        });
        Ok(receipt)
    }

    pub(crate) fn status(&self) -> Option<BatchReceipt> {
        let latest = self.lock();
        latest.as_ref().map(|job| job.receipt())
    }

    pub(crate) fn status_by_id(&self, id: &str) -> Option<BatchReceipt> {
        let latest = self.lock();
        latest
            .as_ref()
            .filter(|job| job.id() == id)
            .map(|job| job.receipt())
    }

    pub(crate) fn stop(
        &self,
        id: &str,
        expected_revision: u64,
    ) -> Result<BatchReceipt, BatchStopError> {
        let latest = self.lock();
        let Some(job) = latest.as_ref() else {
            return Err(BatchStopError::NotFound);
        };
        if job.id() != id {
            return Err(BatchStopError::NotFound);
        }
        job.request_stop(expected_revision)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    fn fence(id: &str) -> ManualFence {
        super::super::checkin::test_manual_fence(id)
    }

    fn dispatch(id: &str) -> BatchRow {
        BatchRow::Dispatch {
            account_id: id.to_owned(),
            fence: fence(id),
        }
    }

    fn fixed_step(success: bool, manual: bool, calls: Arc<AtomicUsize>) -> BatchStep {
        Box::new(move |_id, _fence| {
            let calls = calls.clone();
            Box::pin(async move {
                calls.fetch_add(1, Ordering::SeqCst);
                BatchStepResult { success, manual }
            })
        })
    }

    async fn wait_terminal(manager: &BatchJobManager) -> BatchReceipt {
        for _ in 0..400 {
            let receipt = manager.status().expect("job receipt");
            if receipt.settled {
                return receipt;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("batch job did not reach a terminal phase");
    }

    #[tokio::test]
    async fn empty_state_and_unknown_stop() {
        let manager = BatchJobManager::new();
        assert!(manager.status().is_none());
        assert!(manager.status_by_id("missing").is_none());
        assert_eq!(manager.stop("missing", 1), Err(BatchStopError::NotFound));
    }

    #[tokio::test]
    async fn start_status_and_single_instance_mutex() {
        let manager = BatchJobManager::new();
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        let calls = Arc::new(AtomicUsize::new(0));
        let started = Arc::new(AtomicUsize::new(0));
        let gate_step = gate.clone();
        let calls_step = calls.clone();
        let started_step = started.clone();
        let step: BatchStep = Box::new(move |_id, _fence| {
            let gate = gate_step.clone();
            let calls = calls_step.clone();
            let started = started_step.clone();
            Box::pin(async move {
                calls.fetch_add(1, Ordering::SeqCst);
                started.fetch_add(1, Ordering::SeqCst);
                let _permit = gate.acquire().await.unwrap();
                BatchStepResult {
                    success: true,
                    manual: false,
                }
            })
        });
        let receipt = manager
            .start(
                vec![dispatch("a"), dispatch("b")],
                MANUAL_BATCH_BUDGET,
                4,
                step,
            )
            .unwrap();
        assert!(!receipt.id.is_empty());
        assert_eq!(receipt.revision, 1);
        assert_eq!(receipt.phase, BatchPhase::Running);
        assert_eq!(receipt.total, 2);
        assert_eq!(receipt.done, 0);
        assert_eq!(receipt.failed, 0);
        assert!(receipt.remaining_seconds <= 45);
        assert!(receipt.manual_account_ids.is_empty());

        // A second async job is refused while the first is active.
        let calls_second = Arc::new(AtomicUsize::new(0));
        assert_eq!(
            manager.start(
                vec![dispatch("c")],
                MANUAL_BATCH_BUDGET,
                4,
                fixed_step(true, false, calls_second.clone())
            ),
            Err(BatchStartError::Busy)
        );
        assert_eq!(calls_second.load(Ordering::SeqCst), 0);

        let status = manager.status().unwrap();
        assert_eq!(status.id, receipt.id);
        assert_eq!(manager.status_by_id(&receipt.id).unwrap().id, receipt.id);
        assert!(manager.status_by_id("other-id").is_none());

        for _ in 0..100 {
            if started.load(Ordering::SeqCst) == 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        assert_eq!(started.load(Ordering::SeqCst), 2);
        gate.add_permits(2);
        let done = wait_terminal(&manager).await;
        assert_eq!(done.phase, BatchPhase::Completed);
        assert_eq!(done.done, 2);
        assert_eq!(done.failed, 0);
        assert_eq!(done.remaining_seconds, 0);
        assert!(done.revision > receipt.revision);
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // After a terminal phase, a new job may start and replaces the receipt.
        let calls_next = Arc::new(AtomicUsize::new(0));
        let next = manager
            .start(
                vec![dispatch("c")],
                MANUAL_BATCH_BUDGET,
                4,
                fixed_step(true, false, calls_next.clone()),
            )
            .unwrap();
        assert_ne!(next.id, receipt.id);
        assert!(manager.status_by_id(&receipt.id).is_none());
        let done = wait_terminal(&manager).await;
        assert_eq!(done.phase, BatchPhase::Completed);
        assert_eq!(done.id, next.id);
        assert_eq!(calls_next.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn stop_requires_revision_and_never_dispatches_new_accounts() {
        let manager = BatchJobManager::new();
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        let calls = Arc::new(AtomicUsize::new(0));
        let started = Arc::new(AtomicUsize::new(0));
        let gate_step = gate.clone();
        let calls_step = calls.clone();
        let started_step = started.clone();
        let step: BatchStep = Box::new(move |_id, _fence| {
            let gate = gate_step.clone();
            let calls = calls_step.clone();
            let started = started_step.clone();
            Box::pin(async move {
                calls.fetch_add(1, Ordering::SeqCst);
                started.fetch_add(1, Ordering::SeqCst);
                let _permit = gate.acquire().await.unwrap();
                BatchStepResult {
                    success: false,
                    manual: true,
                }
            })
        });
        let receipt = manager
            .start(
                vec![dispatch("a"), dispatch("b"), dispatch("c")],
                MANUAL_BATCH_BUDGET,
                1,
                step,
            )
            .unwrap();
        for _ in 0..100 {
            if started.load(Ordering::SeqCst) == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        assert_eq!(started.load(Ordering::SeqCst), 1);

        // Stale revision conflicts; the job stays running.
        assert_eq!(
            manager.stop(&receipt.id, receipt.revision + 1),
            Err(BatchStopError::Conflict)
        );
        assert_eq!(manager.status().unwrap().phase, BatchPhase::Running);

        let stopping = manager.stop(&receipt.id, receipt.revision).unwrap();
        assert_eq!(stopping.phase, BatchPhase::Stopping);
        assert_eq!(stopping.revision, receipt.revision + 1);
        assert_eq!(stopping.done, 0);
        // A second stop is refused because the phase is no longer running.
        assert_eq!(
            manager.stop(&receipt.id, stopping.revision),
            Err(BatchStopError::Conflict)
        );

        gate.add_permits(1);
        let done = wait_terminal(&manager).await;
        assert_eq!(done.phase, BatchPhase::Cancelled);
        assert_eq!(done.done, 1);
        assert_eq!(done.failed, 1);
        assert_eq!(done.manual_account_ids, vec!["a".to_owned()]);
        assert_eq!(done.remaining_seconds, 0);
        assert!(done.revision > stopping.revision);
        assert_eq!(calls.load(Ordering::SeqCst), 1, "no new account after stop");
        assert_eq!(
            manager.stop(&done.id, done.revision),
            Err(BatchStopError::Conflict)
        );
    }

    #[tokio::test]
    async fn deadline_marks_phase_and_skips_undispatched_accounts() {
        let manager = BatchJobManager::new();
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        let calls = Arc::new(AtomicUsize::new(0));
        let started = Arc::new(AtomicUsize::new(0));
        let gate_step = gate.clone();
        let calls_step = calls.clone();
        let started_step = started.clone();
        let step: BatchStep = Box::new(move |_id, _fence| {
            let gate = gate_step.clone();
            let calls = calls_step.clone();
            let started = started_step.clone();
            Box::pin(async move {
                calls.fetch_add(1, Ordering::SeqCst);
                started.fetch_add(1, Ordering::SeqCst);
                let _permit = gate.acquire().await.unwrap();
                BatchStepResult {
                    success: true,
                    manual: false,
                }
            })
        });
        let receipt = manager
            .start(
                vec![
                    dispatch("a"),
                    dispatch("b"),
                    dispatch("c"),
                    dispatch("d"),
                    dispatch("e"),
                ],
                Duration::from_millis(150),
                4,
                step,
            )
            .unwrap();
        for _ in 0..100 {
            if started.load(Ordering::SeqCst) == 4 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        assert_eq!(started.load(Ordering::SeqCst), 4);

        let mut deadline = None;
        for _ in 0..200 {
            let current = manager.status().unwrap();
            if current.phase == BatchPhase::Deadline {
                deadline = Some(current);
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let deadline = deadline.expect("deadline must mark the receipt while work is in flight");
        assert_eq!(deadline.remaining_seconds, 0);
        assert!(deadline.revision > receipt.revision);
        assert_eq!(deadline.done, 0);
        assert!(!deadline.settled);

        assert!(matches!(
            manager.start(
                vec![BatchRow::Excluded],
                Duration::from_secs(1),
                1,
                Box::new(|_, _| unreachable!("excluded rows do not dispatch")),
            ),
            Err(BatchStartError::Busy)
        ));

        gate.add_permits(4);
        // Deadline closes dispatch; settlement follows the last accepted result.
        let mut done = None;
        for _ in 0..400 {
            let current = manager.status().unwrap();
            if current.settled && current.done == 4 {
                done = Some(current);
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let done = done.expect("in-flight accounts must be recorded after the deadline");
        assert_eq!(done.phase, BatchPhase::Deadline);
        assert_eq!(done.total, 5);
        assert_eq!(done.done, 4);
        assert_eq!(done.failed, 0);
        assert_eq!(done.remaining_seconds, 0);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            4,
            "fifth row must not dispatch"
        );
        assert!(done.settled);
        assert_eq!(done.revision, deadline.revision + 5);
    }

    #[tokio::test]
    async fn failures_are_not_success_and_manual_ids_only_include_real_manual_outcomes() {
        let manager = BatchJobManager::new();
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_step = calls.clone();
        let step: BatchStep = Box::new(move |id, _fence| {
            let calls = calls_step.clone();
            Box::pin(async move {
                calls.fetch_add(1, Ordering::SeqCst);
                match id.as_str() {
                    "ok" => BatchStepResult {
                        success: true,
                        manual: false,
                    },
                    "verify" => BatchStepResult {
                        success: false,
                        manual: true,
                    },
                    _ => BatchStepResult {
                        success: false,
                        manual: false,
                    },
                }
            })
        });
        let receipt = manager
            .start(
                vec![
                    dispatch("ok"),
                    dispatch("verify"),
                    dispatch("rejected"),
                    BatchRow::Excluded,
                ],
                MANUAL_BATCH_BUDGET,
                4,
                step,
            )
            .unwrap();
        assert_eq!(receipt.total, 4);
        let done = wait_terminal(&manager).await;
        assert_eq!(done.phase, BatchPhase::Completed);
        assert_eq!(done.total, 4);
        assert_eq!(done.done, 4);
        assert_eq!(
            done.failed, 2,
            "rejected and manual failure are not success"
        );
        assert_eq!(done.manual_account_ids, vec!["verify".to_owned()]);
        assert!(done.done <= done.total);
        assert!(done.failed <= done.done);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            3,
            "excluded row is not dispatched"
        );
        // No automatic retry: each dispatched account ran exactly once.
        let terminal = done.revision;
        tokio::time::sleep(Duration::from_millis(20)).await;
        let after = manager.status().unwrap();
        assert_eq!(after.revision, terminal);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }
}
