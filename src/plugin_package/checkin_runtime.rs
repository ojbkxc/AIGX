//! Thin adapter wiring [`super::checkin::CheckinHost`] to the isolated plugin
//! runtime's provider check-in boundary (`plugin_runtime::invoke_provider_checkin*`).
//!
//! The scheduler owns the durable daily ledger and shared admission; this
//! adapter owns only mapping one admitted attempt into the version-pinned
//! runner call:
//! - acquire a lease for the exact plugin version and package digest. The
//!   digest is the approved package archive SHA-256 (`archive_sha256`), so
//!   the integration layer must construct `ProcessRunner` with
//!   `with_package_digest(archive_sha256)`; otherwise the lease exposes the
//!   inner module digest and this adapter correctly fails closed;
//! - bridge timeout/cancellation into the runner's cancel handle;
//! - send one `checkin.claim`; map Confirmed/Rejected/Indeterminate strictly;
//! - never call `checkin.claim` from `verify` (read-only `claim.status` only);
//! - transport/timeout/cancel/worker/parse failures and late results past the
//!   generation/revocation fence are always Indeterminate/Unknown, never success.
//!
//! Account credentials never travel in params. The runtime passes
//! `InvocationContext { account_id, account_generation, .. }` to the parent-side
//! `HostBridge`, which must resolve the account record from its server-side
//! store; a plugin without a granted account fails closed as Indeterminate.
//! Runner installation uses `plugin_runtime::install_approved_runner` and
//! `plugin_runtime::provider_host_bridge(policy, resolver)` together with
//! `plugin_runtime::RuntimeAccountResolver` / `SealedAccountResolver` /
//! `sealed_account_resolver`; the runtime bridge enforces provider family,
//! `accounts.cas.v1`, generation fencing and keeps `account.update`/`state.*`
//! unimplemented.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use crate::plugin_package::checkin::{
    CheckinHost, HostContext, UpstreamOutcome, VerificationOutcome,
};
use crate::plugin_runtime::auth::{METHOD_CHECKIN_CLAIM, METHOD_CLAIM_STATUS};
use crate::plugin_runtime::{
    global_registry, invoke_provider_checkin, invoke_provider_checkin_readonly,
    parse_checkin_report, CancelHandle, CheckinClaimDecision, PinnedLease, ProviderAuthBinding,
    ProviderAuthCall, RunnerRegistry, RunnerState,
};

const TENANT_ID: &str = "default";
/// Short bounded wait for the runner to acknowledge a cancellation before the
/// scheduler returns Indeterminate; the cancel handle already fired.
const CANCEL_ACK_MS: u64 = 250;

/// Production host backed by the process-wide pinned runner registry. It is
/// unavailable until a ready Agent/Web Wasm runner for the exact plugin
/// version/digest is installed; nothing is fabricated without one.
pub(crate) struct RuntimeCheckinHost {
    registry: RunnerRegistry,
}

impl RuntimeCheckinHost {
    pub(crate) fn new() -> Self {
        Self {
            registry: global_registry().clone(),
        }
    }

    #[cfg(test)]
    fn with_registry(registry: RunnerRegistry) -> Self {
        Self { registry }
    }

    fn ready_lease(&self, context: &HostContext) -> Option<PinnedLease> {
        let lease = self.registry.acquire(&context.plugin_id).ok()?;
        if !lease.family().is_wasm_provider() {
            return None;
        }
        if lease.version() != context.plugin_version {
            return None;
        }
        let digest = lease.package_digest()?;
        if !digest.eq_ignore_ascii_case(&context.package_digest) {
            return None;
        }
        Some(lease)
    }

    /// Builds the runtime binding from the mapped provider account identity.
    /// Pre-enrollment ids and credential material never reach the runner.
    fn binding(context: &HostContext) -> Option<ProviderAuthBinding> {
        if context.provider_account_id.is_empty()
            || context.provider_account_id.len() > 128
            || context.provider_account_id.chars().any(char::is_control)
            || context.account_generation == 0
        {
            return None;
        }
        let tenant_id = if context.tenant_id.is_empty() {
            TENANT_ID.to_owned()
        } else {
            context.tenant_id.clone()
        };
        Some(ProviderAuthBinding {
            tenant_id,
            account_id: context.provider_account_id.clone(),
            account_generation: context.account_generation,
            plugin_id: context.plugin_id.clone(),
            plugin_version: context.plugin_version.clone(),
            package_sha256: Some(context.package_digest.clone()),
            source_lock: context.source_lock.clone(),
        })
    }
}

/// Cancels the runtime handle if the adapter future is dropped mid-await
/// (outer timeout or caller disconnect).
struct CancelOnDropHandle(CancelHandle);

impl Drop for CancelOnDropHandle {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

#[async_trait::async_trait]
impl CheckinHost for RuntimeCheckinHost {
    fn available(&self) -> bool {
        self.registry.status().iter().any(|descriptor| {
            descriptor.family.is_wasm_provider() && descriptor.state == RunnerState::Ready
        })
    }

    fn ready_for(&self, plugin_id: &str, plugin_version: &str, package_digest: &str) -> bool {
        let listed = self
            .registry
            .versions(plugin_id)
            .into_iter()
            .any(|descriptor| {
                descriptor.plugin_id == plugin_id
                    && descriptor.version == plugin_version
                    && descriptor.family.is_wasm_provider()
                    && descriptor.state == RunnerState::Ready
            });
        if !listed {
            return false;
        }
        match self.registry.acquire(plugin_id) {
            Ok(lease) => {
                lease.family().is_wasm_provider()
                    && lease.version() == plugin_version
                    && lease
                        .package_digest()
                        .is_some_and(|digest| digest.eq_ignore_ascii_case(package_digest))
            }
            Err(_) => false,
        }
    }

    async fn claim(&self, context: &HostContext) -> UpstreamOutcome {
        if !context.account_active || context.cancel.is_cancelled() {
            return UpstreamOutcome::Indeterminate;
        }
        let Some(binding) = Self::binding(context) else {
            return UpstreamOutcome::Indeterminate;
        };
        let Some(lease) = self.ready_lease(context) else {
            return UpstreamOutcome::Indeterminate;
        };
        let runtime_cancel = CancelHandle::new();
        let _cancel_guard = CancelOnDropHandle(runtime_cancel.clone());
        let call = ProviderAuthCall::new(
            binding,
            METHOD_CHECKIN_CLAIM,
            json!({"account": context.provider_account_id}),
            Duration::from_millis(context.timeout_ms),
        )
        .with_cancel(runtime_cancel.clone());
        let invoke = invoke_provider_checkin(&lease, call);
        tokio::pin!(invoke);
        let result = tokio::select! {
            result = invoke.as_mut() => result,
            _ = context.cancel.cancelled() => {
                runtime_cancel.cancel();
                let _ = tokio::time::timeout(
                    Duration::from_millis(CANCEL_ACK_MS),
                    invoke.as_mut(),
                )
                .await;
                return UpstreamOutcome::Indeterminate;
            }
        };
        let Ok(outcome) = result else {
            return UpstreamOutcome::Indeterminate;
        };
        if !outcome.commit_allowed(context.account_generation, !context.account_active) {
            return UpstreamOutcome::Indeterminate;
        }
        let Ok(report) = parse_checkin_report(&outcome.result) else {
            return UpstreamOutcome::Indeterminate;
        };
        match report.claim_decision() {
            CheckinClaimDecision::Confirmed { .. } => UpstreamOutcome::Confirmed,
            CheckinClaimDecision::Rejected { .. } => UpstreamOutcome::Rejected,
            CheckinClaimDecision::Captcha { .. } => UpstreamOutcome::Captcha,
            CheckinClaimDecision::Indeterminate { .. } => UpstreamOutcome::Indeterminate,
        }
    }

    async fn verify(&self, context: &HostContext) -> VerificationOutcome {
        if !context.account_active || context.cancel.is_cancelled() {
            return VerificationOutcome::Unknown;
        }
        let Some(binding) = Self::binding(context) else {
            return VerificationOutcome::Unknown;
        };
        let Some(lease) = self.ready_lease(context) else {
            return VerificationOutcome::Unknown;
        };
        let runtime_cancel = CancelHandle::new();
        let _cancel_guard = CancelOnDropHandle(runtime_cancel.clone());
        let call = ProviderAuthCall::new(
            binding,
            METHOD_CLAIM_STATUS,
            json!({"account": context.provider_account_id}),
            Duration::from_millis(context.timeout_ms),
        )
        .with_cancel(runtime_cancel.clone());
        let invoke = invoke_provider_checkin_readonly(&lease, call);
        tokio::pin!(invoke);
        let result = tokio::select! {
            result = invoke.as_mut() => result,
            _ = context.cancel.cancelled() => {
                runtime_cancel.cancel();
                let _ = tokio::time::timeout(
                    Duration::from_millis(CANCEL_ACK_MS),
                    invoke.as_mut(),
                )
                .await;
                return VerificationOutcome::Unknown;
            }
        };
        let Ok(outcome) = result else {
            return VerificationOutcome::Unknown;
        };
        if !outcome.commit_allowed(context.account_generation, !context.account_active) {
            return VerificationOutcome::Unknown;
        }
        parse_claim_status(&outcome.result)
    }
}

/// Installs the real runtime-backed host during bootstrap. Registration is
/// inert until a pinned provider runner is active, so `available()` stays
/// false (and no daily slot is spent) when no runtime is configured.
pub(crate) fn install_runtime_host() {
    crate::plugin_package::checkin::install_host(Arc::new(RuntimeCheckinHost::new()));
}

/// Conservative parser for read-only `claim.status` results. Only explicit
/// checked-in evidence maps to `CheckedIn`; availability/unknown fields are
/// `Unknown` and can never be reported as a successful check-in.
pub(crate) fn parse_claim_status(result: &Value) -> VerificationOutcome {
    // A negative result can authorize a missed-slot check-in. Never infer it
    // from pending work, an error envelope, or contradictory aliases.
    if ["success", "ok"]
        .iter()
        .any(|key| result.get(*key).is_some_and(|v| v.as_bool() != Some(true)))
        || result.get("error").is_some_and(|v| !v.is_null())
    {
        return VerificationOutcome::Unknown;
    }
    let mut evidence = None;
    for key in [
        "checked_in",
        "checkedIn",
        "is_checked_in",
        "claimed",
        "status",
        "outcome",
    ] {
        let Some(value) = result.get(key) else {
            continue;
        };
        let checked = match key {
            "status" | "outcome" => match value.as_str() {
                Some("checked_in" | "checked-in" | "checked" | "claimed" | "done") => true,
                Some("not_checked_in" | "not-checked-in" | "not_claimed" | "unclaimed") => false,
                _ => return VerificationOutcome::Unknown,
            },
            _ => match value.as_bool() {
                Some(checked) => checked,
                None => return VerificationOutcome::Unknown,
            },
        };
        if evidence
            .replace(checked)
            .is_some_and(|previous| previous != checked)
        {
            return VerificationOutcome::Unknown;
        }
    }
    match evidence {
        Some(true) => VerificationOutcome::CheckedIn,
        Some(false) => VerificationOutcome::NotCheckedIn,
        None => VerificationOutcome::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Instant;

    use crate::plugin_package::checkin::HostCancel;
    use crate::plugin_runtime::{
        EventSender, InvocationRequest, PluginFamily, PluginRunner, RuntimeFailure,
    };

    const PACKAGE_DIGEST: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    struct FakeRunner {
        claim: std::sync::Mutex<Result<Value, RuntimeFailure>>,
        status: std::sync::Mutex<Result<Value, RuntimeFailure>>,
        seen: std::sync::Mutex<Vec<(String, Value, bool)>>,
        wait_for_cancel: AtomicBool,
        cancel_seen: AtomicBool,
    }

    impl FakeRunner {
        fn new() -> Self {
            Self {
                claim: std::sync::Mutex::new(Ok(json!({
                    "outcome": "claimed",
                    "credit": "+5",
                    "message": "ok"
                }))),
                status: std::sync::Mutex::new(Ok(json!({"checked_in": true}))),
                seen: std::sync::Mutex::new(Vec::new()),
                wait_for_cancel: AtomicBool::new(false),
                cancel_seen: AtomicBool::new(false),
            }
        }

        fn set_claim(&self, outcome: &str) {
            *self.claim.lock().unwrap() = Ok(json!({"outcome": outcome}));
        }

        fn set_claim_report(&self, report: Value) {
            *self.claim.lock().unwrap() = Ok(report);
        }
    }

    #[async_trait::async_trait]
    impl PluginRunner for FakeRunner {
        fn family(&self) -> PluginFamily {
            PluginFamily::AgentWasm
        }

        fn package_digest(&self) -> Option<String> {
            Some(PACKAGE_DIGEST.to_owned())
        }

        async fn invoke(
            &self,
            request: InvocationRequest,
            _events: Option<EventSender>,
        ) -> Result<Value, RuntimeFailure> {
            self.seen.lock().unwrap().push((
                request.method.clone(),
                request.params.clone(),
                request.cancel.is_some(),
            ));
            if self.wait_for_cancel.load(Ordering::SeqCst) && request.method == METHOD_CHECKIN_CLAIM
            {
                if let Some(cancel) = request.cancel.clone() {
                    let started = Instant::now();
                    while !cancel.is_cancelled() {
                        if started.elapsed() > Duration::from_secs(5) {
                            return Err(RuntimeFailure::timed_out());
                        }
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                    self.cancel_seen.store(true, Ordering::SeqCst);
                    return Err(RuntimeFailure::cancelled());
                }
            }
            match request.method.as_str() {
                METHOD_CHECKIN_CLAIM => self.claim.lock().unwrap().clone(),
                METHOD_CLAIM_STATUS => self.status.lock().unwrap().clone(),
                _ => Ok(json!({"ok": true})),
            }
        }
    }

    fn registry_with(runner: Arc<FakeRunner>) -> RunnerRegistry {
        let registry = RunnerRegistry::new();
        registry
            .install("demo-provider", "0.1.0", 1, runner)
            .unwrap();
        registry.activate("demo-provider", "0.1.0", 1).unwrap();
        registry
    }

    fn context() -> HostContext {
        HostContext {
            account_id: "pre-enroll-1".to_owned(),
            provider_account_id: "account-1".to_owned(),
            tenant_id: "default".to_owned(),
            source_lock: Some(
                "[\"demo-provider\",\"0.1.0\",\"wasm32-unknown-unknown\",\"cd\",\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",123]"
                    .to_owned(),
            ),
            plugin_id: "demo-provider".to_owned(),
            plugin_version: "0.1.0".to_owned(),
            package_digest: PACKAGE_DIGEST.to_owned(),
            account_generation: 5,
            account_active: true,
            timeout_ms: 5_000,
            cancel: HostCancel::new(),
        }
    }

    #[tokio::test]
    async fn claim_maps_runner_reports_and_never_fabricates_success() {
        let runner = Arc::new(FakeRunner::new());
        let host = RuntimeCheckinHost::with_registry(registry_with(runner.clone()));
        let context = context();

        let claimed = host.claim(&context).await;
        assert_eq!(claimed, UpstreamOutcome::Confirmed);
        {
            let seen = runner.seen.lock().unwrap();
            assert_eq!(seen.len(), 1);
            assert_eq!(seen[0].0, METHOD_CHECKIN_CLAIM);
            assert_eq!(seen[0].1, json!({"account": "account-1"}));
            assert!(seen[0].2, "runtime cancel handle must be attached");
        }

        runner.set_claim("done");
        assert_eq!(host.claim(&context).await, UpstreamOutcome::Confirmed);
        // Captcha stays distinguishable from a generic upstream rejection and
        // raw challenge material from the plugin report never leaks.
        runner.set_claim("captcha");
        assert_eq!(host.claim(&context).await, UpstreamOutcome::Captcha);
        runner.set_claim_report(json!({
            "outcome": "captcha",
            "message": "raw captcha token=session-secret https://captcha.example/challenge",
            "captcha": {"gt": "raw-captcha-payload"}
        }));
        let captcha = host.claim(&context).await;
        assert_eq!(captcha, UpstreamOutcome::Captcha);
        let serialized = serde_json::to_string(&captcha).unwrap();
        assert!(!serialized.contains("secret"));
        assert!(!serialized.contains("captcha.example"));
        assert!(!serialized.contains("raw-captcha-payload"));
        runner.set_claim("failed");
        assert_eq!(host.claim(&context).await, UpstreamOutcome::Rejected);
        runner.set_claim("unknown");
        assert_eq!(host.claim(&context).await, UpstreamOutcome::Indeterminate);

        *runner.claim.lock().unwrap() = Err(RuntimeFailure::new("worker_crashed", "boom", true));
        assert_eq!(host.claim(&context).await, UpstreamOutcome::Indeterminate);
    }

    #[tokio::test]
    async fn wrong_version_digest_or_inactive_account_never_calls_runner() {
        let runner = Arc::new(FakeRunner::new());
        let host = RuntimeCheckinHost::with_registry(registry_with(runner.clone()));

        let mut wrong_version = context();
        wrong_version.plugin_version = "0.2.0".to_owned();
        assert_eq!(
            host.claim(&wrong_version).await,
            UpstreamOutcome::Indeterminate
        );

        let mut wrong_digest = context();
        wrong_digest.package_digest = "b".repeat(64);
        assert_eq!(
            host.claim(&wrong_digest).await,
            UpstreamOutcome::Indeterminate
        );

        let mut inactive = context();
        inactive.account_active = false;
        assert_eq!(host.claim(&inactive).await, UpstreamOutcome::Indeterminate);

        assert!(runner.seen.lock().unwrap().is_empty());

        let context = context();
        let other_digest = "b".repeat(64);
        assert!(host.ready_for("demo-provider", "0.1.0", PACKAGE_DIGEST));
        assert!(!host.ready_for("demo-provider", "0.2.0", PACKAGE_DIGEST));
        assert!(!host.ready_for("demo-provider", "0.1.0", &other_digest));
        assert!(!host.ready_for("missing-provider", "0.1.0", PACKAGE_DIGEST));
        assert_eq!(host.verify(&context).await, VerificationOutcome::CheckedIn);
        {
            let seen = runner.seen.lock().unwrap();
            assert_eq!(seen.len(), 1);
            assert_eq!(seen[0].0, METHOD_CLAIM_STATUS);
        }
    }

    #[test]
    fn claim_status_requires_unambiguous_evidence() {
        for result in [
            json!({"status":"pending"}),
            json!({"checked_in":false,"status":"pending"}),
            json!({"checked_in":false,"claimed":true}),
            json!({"status":"claimed","outcome":"unclaimed"}),
            json!({"checkedIn":"false","claimed":false}),
            json!({"checked_in":false,"success":false}),
            json!({"error":"timeout","status":"not_checked_in"}),
        ] {
            assert_eq!(
                parse_claim_status(&result),
                VerificationOutcome::Unknown,
                "{result}"
            );
        }
        assert_eq!(
            parse_claim_status(&json!({"checkedIn":false,"status":"unclaimed"})),
            VerificationOutcome::NotCheckedIn
        );
        assert_eq!(
            parse_claim_status(&json!({"is_checked_in":true,"outcome":"done"})),
            VerificationOutcome::CheckedIn
        );
    }

    #[tokio::test]
    async fn verify_is_read_only_and_unknown_never_becomes_success() {
        let runner = Arc::new(FakeRunner::new());
        let host = RuntimeCheckinHost::with_registry(registry_with(runner.clone()));
        let context = context();

        *runner.status.lock().unwrap() = Ok(json!({"checked_in": true}));
        assert_eq!(host.verify(&context).await, VerificationOutcome::CheckedIn);
        *runner.status.lock().unwrap() = Ok(json!({"checked_in": false}));
        assert_eq!(
            host.verify(&context).await,
            VerificationOutcome::NotCheckedIn
        );
        *runner.status.lock().unwrap() = Ok(json!({"available": true}));
        assert_eq!(host.verify(&context).await, VerificationOutcome::Unknown);
        *runner.status.lock().unwrap() = Err(RuntimeFailure::new("timeout", "timed out", true));
        assert_eq!(host.verify(&context).await, VerificationOutcome::Unknown);

        let seen = runner.seen.lock().unwrap();
        assert_eq!(seen.len(), 4);
        assert!(seen.iter().all(|entry| entry.0 == METHOD_CLAIM_STATUS));
        assert!(seen.iter().all(|entry| entry.2));
    }

    #[tokio::test]
    async fn cancellation_bridges_to_runtime_handle_and_is_indeterminate() {
        let runner = Arc::new(FakeRunner::new());
        runner.wait_for_cancel.store(true, Ordering::SeqCst);
        let host = RuntimeCheckinHost::with_registry(registry_with(runner.clone()));
        let ctx = context();
        let cancel = ctx.cancel.clone();
        let trigger = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            cancel.cancel();
        });
        let result = host.claim(&ctx).await;
        assert_eq!(result, UpstreamOutcome::Indeterminate);
        assert!(
            runner.cancel_seen.load(Ordering::SeqCst),
            "runtime cancel handle must be cancelled"
        );
        trigger.await.unwrap();
        let stopped = tokio::time::timeout(Duration::from_secs(2), async {
            while !ctx.cancel.is_cancelled() {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        })
        .await;
        assert!(stopped.is_ok());

        // Pre-cancelled context never reaches the runner.
        let before = runner.seen.lock().unwrap().len();
        let cancelled = context();
        cancelled.cancel.cancel();
        assert_eq!(host.claim(&cancelled).await, UpstreamOutcome::Indeterminate);
        assert_eq!(host.verify(&cancelled).await, VerificationOutcome::Unknown);
        assert_eq!(runner.seen.lock().unwrap().len(), before);
    }

    #[tokio::test]
    async fn binding_and_params_use_mapped_provider_account_never_pre_enrollment_id() {
        let runner = Arc::new(FakeRunner::new());
        let host = RuntimeCheckinHost::with_registry(registry_with(runner.clone()));

        let mut unmapped = context();
        unmapped.provider_account_id.clear();
        assert_eq!(host.claim(&unmapped).await, UpstreamOutcome::Indeterminate);
        assert_eq!(host.verify(&unmapped).await, VerificationOutcome::Unknown);
        let mut zero_generation = context();
        zero_generation.account_generation = 0;
        assert_eq!(
            host.claim(&zero_generation).await,
            UpstreamOutcome::Indeterminate
        );
        assert_eq!(
            host.verify(&zero_generation).await,
            VerificationOutcome::Unknown
        );
        assert!(runner.seen.lock().unwrap().is_empty());

        let ctx = context();
        let binding = RuntimeCheckinHost::binding(&ctx).expect("mapped binding");
        assert_eq!(binding.account_id, "account-1");
        assert_eq!(binding.tenant_id, "default");
        assert_eq!(binding.account_generation, 5);
        assert_eq!(binding.source_lock, ctx.source_lock);
        assert_ne!(binding.account_id, ctx.account_id);

        assert_eq!(host.claim(&ctx).await, UpstreamOutcome::Confirmed);
        assert_eq!(host.verify(&ctx).await, VerificationOutcome::CheckedIn);
        let seen = runner.seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0].0, METHOD_CHECKIN_CLAIM);
        assert_eq!(seen[0].1, json!({"account": "account-1"}));
        assert_eq!(seen[1].0, METHOD_CLAIM_STATUS);
        assert_eq!(seen[1].1, json!({"account": "account-1"}));
        assert!(seen
            .iter()
            .all(|entry| !entry.1.to_string().contains("pre-enroll-1")));
    }
}
