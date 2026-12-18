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

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use crate::plugin_package::checkin::{
    CheckinHost, HostContext, UpstreamOutcome, VerificationOutcome,
};
use crate::plugin_runtime::auth::{METHOD_CHECKIN_CLAIM, METHOD_CLAIM_STATUS};
use crate::plugin_runtime::{
    global_registry, invoke_provider_checkin, invoke_provider_checkin_readonly,
    parse_checkin_report, CancelHandle, CheckinClaimDecision, HostBridge, HostCallRequest,
    HostFailure, InvocationContext, PermissionPolicy, PinnedLease, ProviderAuthBinding,
    ProviderAuthCall, ProviderHost, RunnerRegistry, RunnerState,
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

    fn binding(context: &HostContext) -> ProviderAuthBinding {
        ProviderAuthBinding {
            tenant_id: TENANT_ID.to_owned(),
            account_id: context.account_id.clone(),
            account_generation: context.account_generation,
            plugin_id: context.plugin_id.clone(),
            plugin_version: context.plugin_version.clone(),
            package_sha256: Some(context.package_digest.clone()),
            source_lock: None,
        }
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
        let Some(lease) = self.ready_lease(context) else {
            return UpstreamOutcome::Indeterminate;
        };
        let runtime_cancel = CancelHandle::new();
        let _cancel_guard = CancelOnDropHandle(runtime_cancel.clone());
        let call = ProviderAuthCall::new(
            Self::binding(context),
            METHOD_CHECKIN_CLAIM,
            json!({"account": context.account_id}),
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
            CheckinClaimDecision::Indeterminate { .. } => UpstreamOutcome::Indeterminate,
        }
    }

    async fn verify(&self, context: &HostContext) -> VerificationOutcome {
        if !context.account_active || context.cancel.is_cancelled() {
            return VerificationOutcome::Unknown;
        }
        let Some(lease) = self.ready_lease(context) else {
            return VerificationOutcome::Unknown;
        };
        let runtime_cancel = CancelHandle::new();
        let _cancel_guard = CancelOnDropHandle(runtime_cancel.clone());
        let call = ProviderAuthCall::new(
            Self::binding(context),
            METHOD_CLAIM_STATUS,
            json!({"account": context.account_id}),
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

/// Server-side account lookup for the runtime's `account.get` host call.
/// Implementations own the sealed credential store and must return a record
/// only when the account is active and still matches `account_generation`;
/// revoked/stale/missing accounts return `None` (fail closed). The normalized
/// record should carry `{id, provider, identity, secret, public}` (with
/// provider/public fields such as `public.userAgent`) as expected by A2A
/// `store_get` consumers.
#[allow(dead_code)] // Installed by the provider-runner/account-store integration.
pub(crate) trait CheckinAccountRecords: Send + Sync {
    fn resolve_account(&self, context: &InvocationContext) -> Option<Value>;
}

/// Dynamic host bridge for provider runners: resolves `account.get` from the
/// per-invocation context instead of a runner-wide fixed account, and
/// delegates every other host call (clock/http/stream/log) to the inner
/// [`ProviderHost`]. `account.update` and `state.*` stay unimplemented so the
/// plugin cannot bypass the host account-store CAS/generation fences.
/// Credentials stay in the parent process and never enter worker params or
/// logs.
#[allow(dead_code)] // Installed by the provider-runner/account-store integration.
pub(crate) struct AccountResolvingHostBridge {
    inner: Arc<dyn HostBridge>,
    accounts: Arc<dyn CheckinAccountRecords>,
}

#[allow(dead_code)] // Used by the runner install integration and tests.
impl AccountResolvingHostBridge {
    pub(crate) fn new(
        inner: Arc<dyn HostBridge>,
        accounts: Arc<dyn CheckinAccountRecords>,
    ) -> Self {
        Self { inner, accounts }
    }
}

#[async_trait::async_trait]
impl HostBridge for AccountResolvingHostBridge {
    async fn call(&self, request: HostCallRequest) -> Result<Value, HostFailure> {
        match request.method.as_str() {
            "account.get" => {
                let Some(context) = request.context.as_ref() else {
                    return Err(HostFailure::forbidden(
                        "account.get requires an invocation context",
                    ));
                };
                self.accounts.resolve_account(context).ok_or_else(|| {
                    HostFailure::forbidden("no active account record for this invocation")
                })
            }
            "account.update" => Err(HostFailure::unimplemented(
                "account updates require the host account store CAS",
            )),
            _ => self.inner.call(request).await,
        }
    }
}

/// Ready-to-install bridge for a provider runner: runtime provider host
/// methods plus per-invocation account resolution from the account store.
#[allow(dead_code)] // Used by the provider-runner install integration.
pub(crate) fn provider_host_bridge(
    policy: Arc<PermissionPolicy>,
    accounts: Arc<dyn CheckinAccountRecords>,
) -> Arc<dyn HostBridge> {
    Arc::new(AccountResolvingHostBridge::new(
        Arc::new(ProviderHost::new(policy)),
        accounts,
    ))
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
    if let Some(checked) = result
        .get("checked_in")
        .or_else(|| result.get("checkedIn"))
        .or_else(|| result.get("is_checked_in"))
        .or_else(|| result.get("claimed"))
        .and_then(Value::as_bool)
    {
        return if checked {
            VerificationOutcome::CheckedIn
        } else {
            VerificationOutcome::NotCheckedIn
        };
    }
    let status = result
        .get("status")
        .or_else(|| result.get("outcome"))
        .and_then(Value::as_str);
    match status {
        Some("checked_in" | "checked-in" | "checked" | "claimed" | "done") => {
            VerificationOutcome::CheckedIn
        }
        Some("not_checked_in" | "not-checked-in" | "not_claimed" | "unclaimed" | "pending") => {
            VerificationOutcome::NotCheckedIn
        }
        _ => VerificationOutcome::Unknown,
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
            account_id: "account-1".to_owned(),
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
        runner.set_claim("captcha");
        assert_eq!(host.claim(&context).await, UpstreamOutcome::Rejected);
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

    struct StaticRecords;

    impl CheckinAccountRecords for StaticRecords {
        fn resolve_account(&self, context: &InvocationContext) -> Option<Value> {
            (context.account_id == "account-1" && context.account_generation == 5).then(|| {
                json!({
                    "id": "account-1",
                    "provider": "demo-provider",
                    "identity": "account-1",
                    "secret": "s",
                    "public": {"name": "demo", "userAgent": "agent"},
                })
            })
        }
    }

    #[tokio::test]
    async fn account_bridge_resolves_by_invocation_context_only() {
        use crate::plugin_runtime::DenyHost;

        let bridge = AccountResolvingHostBridge::new(Arc::new(DenyHost), Arc::new(StaticRecords));
        let context = InvocationContext {
            tenant_id: "default".to_owned(),
            account_id: "account-1".to_owned(),
            account_generation: 5,
            source_lock: None,
        };
        let got = bridge
            .call(HostCallRequest::new("account.get", json!({})).with_context(context.clone()))
            .await
            .unwrap();
        assert_eq!(got["identity"], "account-1");

        assert!(bridge
            .call(HostCallRequest::new("account.get", json!({})))
            .await
            .is_err());

        let mut stale = context;
        stale.account_generation = 4;
        assert!(bridge
            .call(HostCallRequest::new("account.get", json!({})).with_context(stale),)
            .await
            .is_err());

        // Non-account methods delegate to the inner bridge (DenyHost here).
        assert!(bridge
            .call(HostCallRequest::new("http.open", json!({})))
            .await
            .is_err());
        assert!(bridge
            .call(HostCallRequest::new("account.update", json!({})))
            .await
            .is_err());
    }
}
