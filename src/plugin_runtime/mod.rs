//! Isolated, on-demand plugin runtime and A2A v3.7.2 compatibility surface.
//!
//! Scope of this module:
//! - permission policy with deny-by-default capabilities, origins and roots;
//! - bounded resource limits, process isolation and IPC handshake/heartbeat;
//! - real wasmtime/QuickJS execution engines with host-call mediation;
//! - version-pinned runner registry and crash/failure isolation.
//!
//! It is deliberately not wired into customer routing yet: plugin center and
//! model routing consume [`registry::PinnedLease`] / [`InvocationRequest`] in a
//! later wave. Native gateway requests never touch this module.
//!
//! Original package bytes for Agent2API v3.7.2 are not present in this
//! repository; [`compat`] records that blocker instead of substituting a
//! synthetic package as original-package evidence.

#![allow(dead_code)] // Runner API is consumed by plugin center/routing in the next wave; tests exercise it now.

use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Notify;

/// A plugin/driver may carry a legacy null proxy marker, but its JSON cannot
/// grant egress authority. Do not silently issue a default-route request
/// when a caller explicitly requested a different route.
fn has_untrusted_egress_override(params: &Value) -> bool {
    const RESERVED: [&str; 5] = [
        "proxy",
        "proxy_ref",
        "proxyRef",
        "egress_profile",
        "egressProfile",
    ];
    RESERVED
        .iter()
        .any(|key| params.get(*key).is_some_and(|value| !value.is_null()))
}

pub mod assembly;
pub mod auth;
pub mod catalog_store;
pub mod codearts_host;
pub mod collector;
pub mod compat;
pub mod desktop_credentials;
pub mod host;
pub mod host_pow;
pub mod host_protocol;
pub mod ipc;
pub mod limits;
mod magpie_identity_contract;
mod magpie_session;
mod manifest_declarations;
pub mod policy;
mod provider_checkin_evidence;
pub mod registry;
pub mod supervisor;
pub mod task;
#[cfg(feature = "sqlite-kv")]
pub mod transport;
pub mod wasm;

#[allow(unused_imports)]
pub use assembly::{
    activate_runner, build_runtime_account_record, drain_runner, install_approved_provider_runner,
    install_approved_provider_runner_global, install_approved_runner,
    install_approved_runner_global, provider_host_bridge, remove_runner, sealed_account_resolver,
    uninstall_runner, AccountResolvingHostBridge, ApprovedRunnerInstall, ArtifactSource,
    InstalledRunner, RuntimeAccountResolver, SealedAccountResolver, SealedProviderAccountBook,
};
#[allow(unused_imports)]
pub use auth::{
    invoke_provider_auth, invoke_provider_checkin, invoke_provider_checkin_readonly,
    parse_checkin_report, parse_login_interaction, parse_login_poll, parse_login_start,
    parse_models_list, renewal_token_from_result, CheckinClaimDecision, ProviderAuthBinding,
    ProviderAuthCall, ProviderAuthOutcome, ProviderCheckinOutcome, ProviderCheckinReport,
    ProviderInteractionField, ProviderInteractionOption, ProviderLoginInteraction,
    ProviderLoginPoll, ProviderLoginStart,
};
#[allow(unused_imports)]
pub use catalog_store::{
    catalog_snapshot, provider_catalog, publish_models_result, save_catalog_snapshot,
    save_provider_catalog,
};
#[allow(unused_imports)]
pub use collector::{CollectorHost, PathGuard};
#[allow(unused_imports)]
pub use host::{
    install_task_notify_delivery, task_captcha_broker, task_notify_configured, CtxLog, DenyHost,
    HostBridge, HostCallRequest, HostFailure, PendingTaskCaptcha, ProviderHost, TaskCaptchaBroker,
    TaskHost, TaskNotifyDelivery,
};
#[allow(unused_imports)]
pub use ipc::{FrameLimits, IpcFrame};
#[allow(unused_imports)]
pub use limits::ResourceLimits;
#[allow(unused_imports)]
pub use policy::{OriginRule, PermissionPolicy, PolicyError, RootRule};
#[allow(unused_imports)]
pub use registry::{
    global_registry, DrainOutcome, PinnedLease, PluginRunner, RunnerDescriptor, RunnerHealth,
    RunnerRegistry, RunnerState, UninstallOutcome,
};
#[allow(unused_imports)]
pub use supervisor::ProcessRunner;
pub(crate) use supervisor::{run_worker, worker_mode};
#[allow(unused_imports)]
pub use wasm::{parse_provider_http_metadata, ProviderHttpErrorMetadata, PROVIDER_HTTP_PREFIX};

/// Pinned compatibility baseline used by manifests and docs.
///
/// This remains the Agent2API v3.7.2 ledger baseline exposed by
/// `compat::compatibility_ledger`; the policy/manifest validator is aligned
/// with v3.7.4 (see `docs/PLUGIN-COMPAT-RUNTIME.md`).
pub const A2A_COMPAT_BASELINE: &str = "Agent2API v3.7.2 d11b649bac0042cc5afbe8e0b36de5fedfd6f8db";

/// Plugin families that Agent2API v3.7.2 actually loads.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginFamily {
    AgentWasm,
    WebWasm,
    #[serde(rename = "quickjs_task")]
    QuickJsTask,
    LocalCollector,
    MagpieProviderScript,
}

impl PluginFamily {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AgentWasm => "agent_wasm",
            Self::WebWasm => "web_wasm",
            Self::QuickJsTask => "quickjs_task",
            Self::LocalCollector => "local_collector",
            Self::MagpieProviderScript => "magpie_provider_script",
        }
    }

    pub fn is_wasm_provider(self) -> bool {
        matches!(self, Self::AgentWasm | Self::WebWasm)
    }

    pub fn is_wasm(self) -> bool {
        matches!(self, Self::AgentWasm | Self::WebWasm | Self::LocalCollector)
    }
}

/// Stable failure code strings shared with the plugin bridge.
pub mod failure_code {
    pub const INVALID_REQUEST: &str = "invalid_request";
    pub const FORBIDDEN: &str = "forbidden";
    pub const NOT_READY: &str = "not_ready";
    pub const TIMEOUT: &str = "timeout";
    pub const CANCELLED: &str = "cancelled";
    pub const FUEL_EXHAUSTED: &str = "fuel_exhausted";
    pub const MEMORY_LIMIT: &str = "memory_limit";
    pub const STACK_OVERFLOW: &str = "stack_overflow";
    pub const GUEST_TRAP: &str = "guest_trap";
    pub const PROTOCOL: &str = "protocol";
    pub const TERMINATION_UNCONFIRMED: &str = "worker_termination_unconfirmed";
    pub const WORKER_CRASHED: &str = "worker_crashed";
    pub const HOST_CALL: &str = "host_call";
    pub const HOST_MISSING: &str = "host_missing";
    pub const BLOCKED: &str = "blocked";
    pub const CONFLICT: &str = "conflict";
}

/// Failure returned by any runner or lease call.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeFailure {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

// The private-custody acceptance binary exercises real custody and admission
// code without permitting plugin execution, even through an in-process engine.
// This feature has no environment bypass; release builds do not select it.
pub(crate) fn require_guest_execution_allowed() -> Result<(), RuntimeFailure> {
    if cfg!(feature = "custody-qa-inert")
        && option_env!("AIGX_BUILD_CUSTODY_QA") == Some("disabled-plugin-execution")
    {
        return Err(RuntimeFailure::forbidden(
            "plugin guest execution disabled in custody QA build",
        ));
    }
    Ok(())
}

impl RuntimeFailure {
    pub fn new(code: impl Into<String>, message: impl Into<String>, retryable: bool) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            retryable,
        }
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new(failure_code::FORBIDDEN, message, false)
    }

    pub fn not_ready(message: impl Into<String>) -> Self {
        Self::new(failure_code::NOT_READY, message, true)
    }

    pub fn timed_out() -> Self {
        Self::new(failure_code::TIMEOUT, "plugin invocation timed out", true)
    }

    pub fn cancelled() -> Self {
        Self::new(
            failure_code::CANCELLED,
            "plugin invocation was cancelled",
            true,
        )
    }

    pub fn protocol(message: impl Into<String>) -> Self {
        Self::new(failure_code::PROTOCOL, message, false)
    }
}

impl std::fmt::Display for RuntimeFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for RuntimeFailure {}

/// Cooperative cancellation handle. Dropping it does not cancel; calling
/// [`CancelHandle::cancel`] wakes waits and the supervisor kills the worker.
#[derive(Clone, Debug, Default)]
pub struct CancelHandle {
    flag: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

impl CancelHandle {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    pub async fn cancelled(&self) {
        loop {
            let notified = self.notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
            if self.is_cancelled() {
                return;
            }
        }
    }
}

/// Events emitted by a streaming invocation. The first four variants map to
/// the A2A data protocol states; `Terminated` is always last.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum InvocationEvent {
    /// Response headers were accepted by the plugin.
    Head { value: Value },
    /// Raw response bytes; caller decides SSE parsing/buffering.
    Chunk { data: Vec<u8> },
    /// Usage facts reported by the plugin (never billing authority).
    Usage { value: Value },
    /// Final structured result of the invocation.
    Output { value: Value },
    /// Explicit normal terminal event (never emitted before final output).
    Terminated,
}

/// Per-invocation server-side context passed to host bridges. Contains only
/// tenant/account identifiers and fences; credentials are resolved by the
/// parent-side bridge from its own store and never cross the worker boundary.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct InvocationContext {
    #[serde(default)]
    pub tenant_id: String,
    #[serde(default)]
    pub account_id: String,
    #[serde(default)]
    pub account_generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_lock: Option<String>,
    /// Login flow id bound to the current invocation (state `scope:"login"` and
    /// CodeArts login flows).
    #[serde(default)]
    pub flow: String,
    /// Conversation/session id bound to the current invocation (state
    /// `scope:"conversation"`, conversation locks and protocol converters).
    #[serde(default)]
    pub session: String,
    /// Original client streaming flag for `request.context`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_stream: Option<bool>,
    /// Set only for host-initiated `token.refresh` calls; unlocks the
    /// host-mediated `credential.codearts.refresh` method for provider codearts.
    #[serde(default)]
    pub codearts_refresh: bool,
    /// Unique per-invocation id used to isolate host resources, converters,
    /// locks and one-shot refresh attempts.
    #[serde(default)]
    pub invocation_id: String,
}

/// Per-call options shared by in-process and process-isolated runners.
#[derive(Clone, Debug)]
pub struct InvocationRequest {
    pub method: String,
    pub params: Value,
    pub timeout: Duration,
    pub cancel: Option<CancelHandle>,
    pub context: Option<InvocationContext>,
}

impl InvocationRequest {
    pub fn new(method: impl Into<String>, params: Value, timeout: Duration) -> Self {
        Self {
            method: method.into(),
            params,
            timeout,
            cancel: None,
            context: None,
        }
    }

    pub fn with_cancel(mut self, cancel: CancelHandle) -> Self {
        self.cancel = Some(cancel);
        self
    }

    pub fn with_context(mut self, context: InvocationContext) -> Self {
        self.context = Some(context);
        self
    }
}

/// Streaming sink handed to a runner for `conversation` or task execution.
pub type EventSender = tokio::sync::mpsc::Sender<InvocationEvent>;

/// Compatibility validation hook used by tests: rejects empty method names and
/// enforces the shared timeout envelope before any process is spawned.
pub fn validate_request(request: &InvocationRequest) -> Result<(), RuntimeFailure> {
    if request.method.is_empty() || request.method.len() > 128 {
        return Err(RuntimeFailure::new(
            failure_code::INVALID_REQUEST,
            "plugin method name is empty or too long",
            false,
        ));
    }
    if request.timeout.is_zero()
        || request.timeout.as_millis() == 0
        || request.timeout > Duration::from_secs(300)
    {
        return Err(RuntimeFailure::new(
            failure_code::INVALID_REQUEST,
            "plugin invocation timeout must be within 1ms..=300s",
            false,
        ));
    }
    if request.params.as_object().is_none() && !request.params.is_null() {
        return Err(RuntimeFailure::new(
            failure_code::INVALID_REQUEST,
            "plugin invocation params must be a JSON object or null",
            false,
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn request_validation_rejects_oversized_or_null_methods() {
        let ok = InvocationRequest::new("ping", json!({}), Duration::from_secs(1));
        assert!(validate_request(&ok).is_ok());
        let null_params = InvocationRequest::new("init", Value::Null, Duration::from_secs(1));
        assert!(validate_request(&null_params).is_ok());
        let bad_method = InvocationRequest::new("", json!({}), Duration::from_secs(1));
        assert_eq!(
            validate_request(&bad_method).unwrap_err().code,
            failure_code::INVALID_REQUEST
        );
        let bad_timeout = InvocationRequest::new("ping", json!({}), Duration::from_secs(301));
        assert!(validate_request(&bad_timeout).is_err());
        let bad_params = InvocationRequest::new("ping", json!([1]), Duration::from_secs(1));
        assert!(validate_request(&bad_params).is_err());
    }

    #[tokio::test]
    async fn cancel_handle_is_latched_and_wakes_waiters() {
        let cancel = CancelHandle::new();
        assert!(!cancel.is_cancelled());
        let waiter = cancel.clone();
        let task = tokio::spawn(async move { waiter.cancelled().await });
        cancel.cancel();
        tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .expect("cancel wait did not wake")
            .unwrap();
        assert!(cancel.is_cancelled());
        // Already-cancelled handle resolves immediately.
        cancel.cancelled().await;
    }

    #[test]
    fn families_have_stable_wire_names() {
        assert_eq!(PluginFamily::AgentWasm.as_str(), "agent_wasm");
        assert!(PluginFamily::AgentWasm.is_wasm_provider());
        assert!(!PluginFamily::LocalCollector.is_wasm_provider());
        assert_eq!(
            serde_json::to_string(&PluginFamily::QuickJsTask).unwrap(),
            "\"quickjs_task\""
        );
    }
}
