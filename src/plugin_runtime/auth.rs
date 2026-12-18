//! Provider login / renewal / model-sync runner contract for the account and
//! routing bridges.
//!
//! Method names and payload shapes align with Agent2API v3.7.2 plus the pinned
//! `agent2api-provider-protocol` v3.4.0 contract:
//! - `login.start` / `login.poll` / `login.submit` / `login.callback` /
//!   `login.cancel` / `login.interaction`;
//! - `token.ensure` / `token.refresh` / `token.expiring`;
//! - `models.list` / `models.refresh`;
//! - `account.normalize` / `account.view` / `account.identity`.
//!
//! Security invariants:
//! - the caller must hold a [`PinnedLease`] for the exact plugin id/version,
//!   and may fence the SHA-256 of the pinned package;
//! - the worker process receives no credentials or account store handles; the
//!   caller's server-side [`HostBridge`](super::HostBridge) mediates every
//!   host call and resolves credential references;
//! - a cancelled or timed-out call propagates through [`CancelHandle`] and the
//!   supervisor kills the worker; callers must still check
//!   [`ProviderAuthBinding::commit_allowed`] before persisting a late result.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::registry::PinnedLease;
use super::{
    failure_code, validate_request, CancelHandle, InvocationContext, InvocationRequest,
    RuntimeFailure,
};

pub const METHOD_LOGIN_START: &str = "login.start";
pub const METHOD_LOGIN_POLL: &str = "login.poll";
pub const METHOD_LOGIN_SUBMIT: &str = "login.submit";
pub const METHOD_LOGIN_CALLBACK: &str = "login.callback";
pub const METHOD_LOGIN_CANCEL: &str = "login.cancel";
pub const METHOD_LOGIN_INTERACTION: &str = "login.interaction";
pub const METHOD_TOKEN_ENSURE: &str = "token.ensure";
pub const METHOD_TOKEN_REFRESH: &str = "token.refresh";
pub const METHOD_TOKEN_EXPIRING: &str = "token.expiring";
pub const METHOD_MODELS_LIST: &str = "models.list";
pub const METHOD_MODELS_REFRESH: &str = "models.refresh";
pub const METHOD_ACCOUNT_NORMALIZE: &str = "account.normalize";
pub const METHOD_ACCOUNT_VIEW: &str = "account.view";
pub const METHOD_ACCOUNT_IDENTITY: &str = "account.identity";
pub const METHOD_CHECKIN_CLAIM: &str = "checkin.claim";
pub const METHOD_CLAIM: &str = "claim";
pub const METHOD_CLAIM_STATUS: &str = "claim.status";
pub const METHOD_USAGE_QUERY: &str = "usage.query";

/// Exact provider methods exposed through [`invoke_provider_auth`]. Routing
/// methods (`conversation`, `classify`, ...) are intentionally excluded.
pub const PROVIDER_AUTH_METHODS: &[&str] = &[
    METHOD_LOGIN_START,
    METHOD_LOGIN_POLL,
    METHOD_LOGIN_SUBMIT,
    METHOD_LOGIN_CALLBACK,
    METHOD_LOGIN_CANCEL,
    METHOD_LOGIN_INTERACTION,
    METHOD_TOKEN_ENSURE,
    METHOD_TOKEN_REFRESH,
    METHOD_TOKEN_EXPIRING,
    METHOD_MODELS_LIST,
    METHOD_MODELS_REFRESH,
    METHOD_ACCOUNT_NORMALIZE,
    METHOD_ACCOUNT_VIEW,
    METHOD_ACCOUNT_IDENTITY,
];

/// Upstream checkin methods exposed through [`invoke_provider_checkin`].
pub const PROVIDER_CHECKIN_METHODS: &[&str] = &[
    METHOD_CHECKIN_CLAIM,
    METHOD_CLAIM,
    METHOD_CLAIM_STATUS,
    METHOD_USAGE_QUERY,
];

/// Read-only methods suitable for verification: calling these never performs a
/// checkin/claim side effect. `checkin.claim` is deliberately excluded.
pub const PROVIDER_CHECKIN_READONLY_METHODS: &[&str] = &[METHOD_CLAIM_STATUS, METHOD_USAGE_QUERY];

/// Request-scoped binding for one provider auth/renewal/model-sync call.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderAuthBinding {
    pub tenant_id: String,
    pub account_id: String,
    pub account_generation: u64,
    pub plugin_id: String,
    pub plugin_version: String,
    /// Optional pinned package SHA-256 (64 hex chars). For production runners
    /// bind `ProcessRunner::with_package_digest(archive_sha256)` so this matches
    /// the P2 source lock; otherwise it matches the runner's module/script digest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_sha256: Option<String>,
    /// Opaque caller-side source-lock identity; carried for audit/fencing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_lock: Option<String>,
}

impl ProviderAuthBinding {
    fn validate(&self, method: &str) -> Result<(), RuntimeFailure> {
        let clean = |value: &str, max: usize| {
            !value.is_empty() && value.len() <= max && !value.chars().any(char::is_control)
        };
        if self.tenant_id.len() > 128 || self.tenant_id.chars().any(char::is_control) {
            return Err(RuntimeFailure::new(
                failure_code::INVALID_REQUEST,
                "auth binding tenant_id is invalid",
                false,
            ));
        }
        if self.account_id.len() > 128
            || self.account_id.chars().any(char::is_control)
            || (self.account_id.is_empty() && method_requires_account(method))
        {
            return Err(RuntimeFailure::new(
                failure_code::INVALID_REQUEST,
                "auth binding account_id is invalid",
                false,
            ));
        }
        if !clean(&self.plugin_id, 128) || !clean(&self.plugin_version, 64) {
            return Err(RuntimeFailure::new(
                failure_code::INVALID_REQUEST,
                "auth binding plugin id/version is invalid",
                false,
            ));
        }
        if let Some(digest) = &self.package_sha256 {
            if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(RuntimeFailure::new(
                    failure_code::INVALID_REQUEST,
                    "auth binding package_sha256 must be 64 hex characters",
                    false,
                ));
            }
        }
        if let Some(lock) = &self.source_lock {
            if lock.is_empty() || lock.len() > 256 || lock.chars().any(char::is_control) {
                return Err(RuntimeFailure::new(
                    failure_code::INVALID_REQUEST,
                    "auth binding source_lock is invalid",
                    false,
                ));
            }
        }
        Ok(())
    }

    /// Late-result fence: a result may be committed only when the account has
    /// not been revoked and its generation still matches this binding.
    pub fn commit_allowed(&self, current_generation: u64, revoked: bool) -> bool {
        !revoked && self.account_generation == current_generation
    }
}

fn method_requires_account(method: &str) -> bool {
    matches!(
        method,
        METHOD_TOKEN_ENSURE
            | METHOD_TOKEN_REFRESH
            | METHOD_TOKEN_EXPIRING
            | METHOD_MODELS_LIST
            | METHOD_MODELS_REFRESH
            | METHOD_ACCOUNT_VIEW
            | METHOD_ACCOUNT_IDENTITY
            | METHOD_CHECKIN_CLAIM
            | METHOD_CLAIM
            | METHOD_CLAIM_STATUS
            | METHOD_USAGE_QUERY
    )
}

fn validate_auth_params(method: &str, params: &Value) -> Result<(), RuntimeFailure> {
    if params.as_object().is_none() && !params.is_null() {
        return Err(RuntimeFailure::new(
            failure_code::INVALID_REQUEST,
            "provider auth params must be a JSON object or null",
            false,
        ));
    }
    if matches!(
        method,
        METHOD_LOGIN_POLL
            | METHOD_LOGIN_SUBMIT
            | METHOD_LOGIN_CALLBACK
            | METHOD_LOGIN_CANCEL
            | METHOD_LOGIN_INTERACTION
    ) {
        let flow = params.get("flow").and_then(Value::as_str);
        if !flow.is_some_and(|flow| {
            !flow.is_empty() && flow.len() <= 256 && !flow.chars().any(char::is_control)
        }) {
            return Err(RuntimeFailure::new(
                failure_code::INVALID_REQUEST,
                "login method requires a flow id",
                false,
            ));
        }
    }
    Ok(())
}

/// One bound provider auth/renewal invocation.
#[derive(Clone, Debug)]
pub struct ProviderAuthCall {
    pub binding: ProviderAuthBinding,
    pub method: String,
    pub params: Value,
    pub timeout: Duration,
    pub cancel: Option<CancelHandle>,
}

impl ProviderAuthCall {
    pub fn new(
        binding: ProviderAuthBinding,
        method: impl Into<String>,
        params: Value,
        timeout: Duration,
    ) -> Self {
        Self {
            binding,
            method: method.into(),
            params,
            timeout,
            cancel: None,
        }
    }

    pub fn with_cancel(mut self, cancel: CancelHandle) -> Self {
        self.cancel = Some(cancel);
        self
    }
}

#[derive(Clone, Debug)]
pub struct ProviderAuthOutcome {
    pub binding: ProviderAuthBinding,
    pub method: String,
    pub result: Value,
}

impl ProviderAuthOutcome {
    pub fn commit_allowed(&self, current_generation: u64, revoked: bool) -> bool {
        self.binding.commit_allowed(current_generation, revoked)
    }
}

/// Execute one provider auth/renewal/model-sync method on a pinned lease.
///
/// The caller owns the server-side [`HostBridge`](super::HostBridge) bound to
/// the runner; returned values may contain credential material (for example a
/// `login.poll` account or a refreshed token) and must be persisted/redacted
/// server-side, never logged or returned to browsers.
pub async fn invoke_provider_auth(
    lease: &PinnedLease,
    call: ProviderAuthCall,
) -> Result<ProviderAuthOutcome, RuntimeFailure> {
    invoke_bound(lease, call, PROVIDER_AUTH_METHODS).await
}

/// Execute one upstream checkin/claim/status method on a pinned lease.
///
/// Callers must invoke this only after their shared admission/dedupe ledger
/// admits the attempt and must never auto-retry an uncertain result. A
/// transport/timeout/cancel/worker error should be mapped to Indeterminate by
/// the scheduler; a returned [`ProviderCheckinReport`] maps through
/// [`ProviderCheckinReport::claim_decision`].
pub async fn invoke_provider_checkin(
    lease: &PinnedLease,
    call: ProviderAuthCall,
) -> Result<ProviderAuthOutcome, RuntimeFailure> {
    invoke_bound(lease, call, PROVIDER_CHECKIN_METHODS).await
}

/// Execute only read-only checkin status/usage methods; never claims.
pub async fn invoke_provider_checkin_readonly(
    lease: &PinnedLease,
    call: ProviderAuthCall,
) -> Result<ProviderAuthOutcome, RuntimeFailure> {
    invoke_bound(lease, call, PROVIDER_CHECKIN_READONLY_METHODS).await
}

async fn invoke_bound(
    lease: &PinnedLease,
    call: ProviderAuthCall,
    allowed_methods: &[&str],
) -> Result<ProviderAuthOutcome, RuntimeFailure> {
    if !allowed_methods.contains(&call.method.as_str()) {
        return Err(RuntimeFailure::new(
            failure_code::INVALID_REQUEST,
            format!("unsupported provider method {}", call.method),
            false,
        ));
    }
    call.binding.validate(&call.method)?;
    validate_auth_params(&call.method, &call.params)?;
    if !lease.family().is_wasm_provider() {
        return Err(RuntimeFailure::forbidden(
            "provider auth requires an Agent/Web Wasm runner",
        ));
    }
    if lease.plugin_id() != call.binding.plugin_id || lease.version() != call.binding.plugin_version
    {
        return Err(RuntimeFailure::forbidden(
            "pinned lease does not match the auth binding plugin version",
        ));
    }
    if let Some(expected) = &call.binding.package_sha256 {
        let matches = lease
            .package_digest()
            .is_some_and(|actual| actual.eq_ignore_ascii_case(expected));
        if !matches {
            return Err(RuntimeFailure::forbidden(
                "pinned package digest does not match the auth source lock",
            ));
        }
    }
    if call.cancel.as_ref().is_some_and(CancelHandle::is_cancelled) {
        return Err(RuntimeFailure::cancelled());
    }
    let request = InvocationRequest::new(call.method.clone(), call.params, call.timeout)
        .with_context(InvocationContext {
            tenant_id: call.binding.tenant_id.clone(),
            account_id: call.binding.account_id.clone(),
            account_generation: call.binding.account_generation,
            source_lock: call.binding.source_lock.clone(),
        });
    let request = match call.cancel {
        Some(cancel) => request.with_cancel(cancel),
        None => request,
    };
    validate_request(&request)?;
    let result = lease.invoke(request).await?;
    Ok(ProviderAuthOutcome {
        binding: call.binding,
        method: call.method,
        result,
    })
}

/// `login.start` result shape from the pinned A2A provider protocol.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ProviderLoginStart {
    pub flow: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub instructions: String,
    #[serde(default)]
    pub poll_interval_ms: u64,
    #[serde(default)]
    pub external_browser: bool,
    #[serde(default)]
    pub allowed_hosts: Vec<String>,
}

/// `login.poll` / `login.submit` / `login.callback` result shape.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum ProviderLoginPoll {
    Pending {
        #[serde(default)]
        hint: Option<String>,
    },
    Done {
        /// Normalized account `{secret, public, identity, ...}`; server-side only.
        account: Value,
    },
    Failed {
        message: String,
    },
}

pub fn parse_login_start(result: &Value) -> Result<ProviderLoginStart, RuntimeFailure> {
    serde_json::from_value(result.clone())
        .map_err(|_| RuntimeFailure::protocol("login.start result shape is invalid"))
}

pub fn parse_login_poll(result: &Value) -> Result<ProviderLoginPoll, RuntimeFailure> {
    serde_json::from_value(result.clone())
        .map_err(|_| RuntimeFailure::protocol("login poll result shape is invalid"))
}

/// Extract a renewed token from either contract shape seen in pinned A2A:
/// a JSON string (gateway RPC expectation) or `{ "token": "..." }`.
pub fn renewal_token_from_result(result: &Value) -> Result<String, RuntimeFailure> {
    let token = result
        .as_str()
        .or_else(|| result.get("token").and_then(Value::as_str))
        .filter(|token| !token.trim().is_empty());
    token.map(str::to_string).ok_or_else(|| {
        RuntimeFailure::protocol("renewal result must be a token string or {\"token\"}")
    })
}

/// `checkin.claim` outcome values from the pinned provider protocol.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderCheckinOutcome {
    Claimed,
    Done,
    Ineligible,
    Inactive,
    Captcha,
    Failed,
}

/// `checkin.claim` result shape from the pinned provider protocol.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ProviderCheckinReport {
    pub outcome: ProviderCheckinOutcome,
    #[serde(default)]
    pub credit: Option<String>,
    #[serde(default)]
    pub streak: Option<u32>,
    #[serde(default)]
    pub message: Option<String>,
}

/// Neutral decision shape schedulers can map to their own claim outcome.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "decision", rename_all = "snake_case")]
pub enum CheckinClaimDecision {
    Confirmed {
        #[serde(default)]
        credit: Option<String>,
        #[serde(default)]
        message: Option<String>,
    },
    Rejected {
        code: String,
        message: String,
        retryable: bool,
    },
    /// Transport/timeout/cancel/worker failures are always indeterminate and
    /// must not trigger an automatic replay of a side-effecting claim.
    Indeterminate { code: String, message: String },
}

pub fn parse_checkin_report(result: &Value) -> Result<ProviderCheckinReport, RuntimeFailure> {
    serde_json::from_value(result.clone())
        .map_err(|_| RuntimeFailure::protocol("checkin report shape is invalid"))
}

impl ProviderCheckinReport {
    pub fn claim_decision(&self) -> CheckinClaimDecision {
        match self.outcome {
            ProviderCheckinOutcome::Claimed => CheckinClaimDecision::Confirmed {
                credit: self.credit.clone(),
                message: self.message.clone(),
            },
            ProviderCheckinOutcome::Done => CheckinClaimDecision::Confirmed {
                credit: None,
                message: Some(
                    self.message
                        .clone()
                        .unwrap_or_else(|| "already_checked_in".to_string()),
                ),
            },
            ProviderCheckinOutcome::Ineligible => CheckinClaimDecision::Rejected {
                code: "ineligible".into(),
                message: self
                    .message
                    .clone()
                    .unwrap_or_else(|| "account is ineligible for checkin".into()),
                retryable: false,
            },
            ProviderCheckinOutcome::Inactive => CheckinClaimDecision::Rejected {
                code: "inactive".into(),
                message: self
                    .message
                    .clone()
                    .unwrap_or_else(|| "no active checkin campaign".into()),
                retryable: false,
            },
            ProviderCheckinOutcome::Captcha => CheckinClaimDecision::Rejected {
                code: "captcha".into(),
                message: self
                    .message
                    .clone()
                    .unwrap_or_else(|| "upstream requires manual verification".into()),
                retryable: false,
            },
            ProviderCheckinOutcome::Failed => CheckinClaimDecision::Rejected {
                code: "failed".into(),
                message: self
                    .message
                    .clone()
                    .unwrap_or_else(|| "upstream checkin failed".into()),
                retryable: true,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_runtime::{EventSender, PluginFamily, PluginRunner, RunnerRegistry};
    use async_trait::async_trait;
    use serde_json::json;
    use std::sync::{Arc, Mutex};

    #[allow(clippy::type_complexity)]
    struct AuthTestRunner {
        digest: Option<String>,
        seen: Mutex<Vec<(String, Value, bool, Option<InvocationContext>)>>,
    }

    impl AuthTestRunner {
        fn new(digest: Option<String>) -> Self {
            Self {
                digest,
                seen: Mutex::new(Vec::new()),
            }
        }
    }

    #[async_trait]
    impl PluginRunner for AuthTestRunner {
        fn family(&self) -> PluginFamily {
            PluginFamily::AgentWasm
        }

        fn package_digest(&self) -> Option<String> {
            self.digest.clone()
        }

        async fn invoke(
            &self,
            request: InvocationRequest,
            _events: Option<EventSender>,
        ) -> Result<Value, RuntimeFailure> {
            let cancelled = request
                .cancel
                .as_ref()
                .is_some_and(CancelHandle::is_cancelled);
            self.seen.lock().unwrap().push((
                request.method.clone(),
                request.params.clone(),
                request.cancel.is_some(),
                request.context.clone(),
            ));
            if cancelled {
                return Err(RuntimeFailure::cancelled());
            }
            match request.method.as_str() {
                METHOD_LOGIN_START => Ok(json!({
                    "flow": "flow-1",
                    "url": "https://example.com/login",
                    "instructions": "open browser",
                    "poll_interval_ms": 1500,
                    "external_browser": true,
                    "allowed_hosts": ["example.com"]
                })),
                METHOD_LOGIN_POLL => Ok(json!({"state": "pending", "hint": "scan"})),
                METHOD_TOKEN_REFRESH | METHOD_TOKEN_ENSURE => Ok(json!("token-abc")),
                METHOD_CHECKIN_CLAIM => Ok(json!({
                    "outcome": "claimed",
                    "credit": "+5",
                    "streak": 3,
                    "message": "ok"
                })),
                METHOD_CLAIM_STATUS => Ok(json!({"available": true})),
                METHOD_USAGE_QUERY => Ok(json!({"balance": 10})),
                _ => Ok(json!({"ok": true})),
            }
        }
    }

    fn binding(version: &str, digest: Option<String>) -> ProviderAuthBinding {
        ProviderAuthBinding {
            tenant_id: "tenant-1".into(),
            account_id: "account-1".into(),
            account_generation: 5,
            plugin_id: "demo-provider".into(),
            plugin_version: version.into(),
            package_sha256: digest,
            source_lock: Some("lock-1".into()),
        }
    }

    fn digest() -> String {
        "a".repeat(64)
    }

    fn registry_with(runner: Arc<AuthTestRunner>) -> RunnerRegistry {
        let registry = RunnerRegistry::new();
        registry
            .install("demo-provider", "0.1.0", 1, runner)
            .unwrap();
        registry.activate("demo-provider", "0.1.0", 1).unwrap();
        registry
    }

    #[tokio::test]
    async fn auth_calls_are_bound_to_pinned_lease_digest_and_cancel() {
        let runner = Arc::new(AuthTestRunner::new(Some(digest())));
        let registry = registry_with(runner.clone());
        let lease = registry.acquire("demo-provider").unwrap();

        let start = invoke_provider_auth(
            &lease,
            ProviderAuthCall::new(
                binding("0.1.0", Some(digest())),
                METHOD_LOGIN_START,
                json!({"method": "browser", "payload": {}, "proxy": null}),
                Duration::from_secs(5),
            ),
        )
        .await
        .unwrap();
        assert_eq!(start.method, METHOD_LOGIN_START);
        let parsed = parse_login_start(&start.result).unwrap();
        assert_eq!(parsed.flow, "flow-1");
        assert_eq!(parsed.poll_interval_ms, 1500);
        assert!(start.commit_allowed(5, false));
        assert!(!start.commit_allowed(4, false));
        assert!(!start.commit_allowed(5, true));

        let poll = invoke_provider_auth(
            &lease,
            ProviderAuthCall::new(
                binding("0.1.0", Some(digest())),
                METHOD_LOGIN_POLL,
                json!({"flow": "flow-1"}),
                Duration::from_secs(5),
            ),
        )
        .await
        .unwrap();
        assert_eq!(
            parse_login_poll(&poll.result).unwrap(),
            ProviderLoginPoll::Pending {
                hint: Some("scan".into())
            }
        );
        let done = parse_login_poll(&json!({
            "state": "done",
            "account": {"secret": {"token": "secret"}, "public": {"name": "a"}, "identity": "a"}
        }))
        .unwrap();
        assert!(matches!(done, ProviderLoginPoll::Done { .. }));

        let refresh = invoke_provider_auth(
            &lease,
            ProviderAuthCall::new(
                binding("0.1.0", Some(digest())),
                METHOD_TOKEN_REFRESH,
                json!({"account": {"id": "account-1"}}),
                Duration::from_secs(5),
            ),
        )
        .await
        .unwrap();
        assert_eq!(
            renewal_token_from_result(&refresh.result).unwrap(),
            "token-abc"
        );
        assert_eq!(
            renewal_token_from_result(&json!({"token": "from-object"})).unwrap(),
            "from-object"
        );
        assert!(renewal_token_from_result(&json!({"nope": true})).is_err());

        // Digest fence, version fence, method allowlist and flow validation.
        let err = invoke_provider_auth(
            &lease,
            ProviderAuthCall::new(
                binding("0.1.0", Some("b".repeat(64))),
                METHOD_LOGIN_POLL,
                json!({"flow": "flow-1"}),
                Duration::from_secs(5),
            ),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, failure_code::FORBIDDEN);
        let err = invoke_provider_auth(
            &lease,
            ProviderAuthCall::new(
                binding("0.2.0", Some(digest())),
                METHOD_LOGIN_POLL,
                json!({"flow": "flow-1"}),
                Duration::from_secs(5),
            ),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, failure_code::FORBIDDEN);
        let err = invoke_provider_auth(
            &lease,
            ProviderAuthCall::new(
                binding("0.1.0", Some(digest())),
                "conversation",
                json!({}),
                Duration::from_secs(5),
            ),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, failure_code::INVALID_REQUEST);
        let err = invoke_provider_auth(
            &lease,
            ProviderAuthCall::new(
                binding("0.1.0", Some(digest())),
                METHOD_LOGIN_POLL,
                json!({}),
                Duration::from_secs(5),
            ),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, failure_code::INVALID_REQUEST);

        // Pre-cancelled handle never reaches the runner.
        let before = runner.seen.lock().unwrap().len();
        let cancel = CancelHandle::new();
        cancel.cancel();
        let err = invoke_provider_auth(
            &lease,
            ProviderAuthCall::new(
                binding("0.1.0", Some(digest())),
                METHOD_TOKEN_REFRESH,
                json!({"account": {}}),
                Duration::from_secs(5),
            )
            .with_cancel(cancel),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, failure_code::CANCELLED);
        assert_eq!(runner.seen.lock().unwrap().len(), before);

        let live_cancel = CancelHandle::new();
        invoke_provider_auth(
            &lease,
            ProviderAuthCall::new(
                binding("0.1.0", Some(digest())),
                METHOD_TOKEN_REFRESH,
                json!({"account": {"id": "account-1"}}),
                Duration::from_secs(5),
            )
            .with_cancel(live_cancel),
        )
        .await
        .unwrap();
        let seen = runner.seen.lock().unwrap().clone();
        assert_eq!(seen.len(), 4);
        assert_eq!(seen[0].0, METHOD_LOGIN_START);
        assert_eq!(seen[3].0, METHOD_TOKEN_REFRESH);
        assert!(seen[3].2, "cancel handle must be attached to the request");
        let context = seen[0].3.as_ref().expect("invocation context");
        assert_eq!(context.account_id, "account-1");
        assert_eq!(context.account_generation, 5);
        assert_eq!(context.source_lock.as_deref(), Some("lock-1"));
    }

    #[tokio::test]
    async fn checkin_calls_require_account_and_readonly_verify_never_claims() {
        let runner = Arc::new(AuthTestRunner::new(Some(digest())));
        let registry = registry_with(runner.clone());
        let lease = registry.acquire("demo-provider").unwrap();
        let binding = binding("0.1.0", Some(digest()));

        let claimed = invoke_provider_checkin(
            &lease,
            ProviderAuthCall::new(
                binding.clone(),
                METHOD_CHECKIN_CLAIM,
                json!({"account": {"id": "account-1"}}),
                Duration::from_secs(5),
            ),
        )
        .await
        .unwrap();
        let report = parse_checkin_report(&claimed.result).unwrap();
        assert_eq!(report.outcome, ProviderCheckinOutcome::Claimed);
        assert_eq!(
            report.claim_decision(),
            CheckinClaimDecision::Confirmed {
                credit: Some("+5".into()),
                message: Some("ok".into()),
            }
        );

        let done = parse_checkin_report(&json!({"outcome": "done"})).unwrap();
        assert!(matches!(
            done.claim_decision(),
            CheckinClaimDecision::Confirmed { .. }
        ));
        let captcha = parse_checkin_report(&json!({"outcome": "captcha"})).unwrap();
        assert!(matches!(
            captcha.claim_decision(),
            CheckinClaimDecision::Rejected {
                retryable: false,
                ..
            }
        ));
        let failed = parse_checkin_report(&json!({"outcome": "failed", "message": "x"})).unwrap();
        assert!(matches!(
            failed.claim_decision(),
            CheckinClaimDecision::Rejected {
                retryable: true,
                ..
            }
        ));
        assert!(parse_checkin_report(&json!({"outcome": "unknown"})).is_err());

        // Read-only verification allows status/usage and never emits a claim.
        let before = runner.seen.lock().unwrap().len();
        let err = invoke_provider_checkin_readonly(
            &lease,
            ProviderAuthCall::new(
                binding.clone(),
                METHOD_CHECKIN_CLAIM,
                json!({"account": {"id": "account-1"}}),
                Duration::from_secs(5),
            ),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, failure_code::INVALID_REQUEST);
        let status = invoke_provider_checkin_readonly(
            &lease,
            ProviderAuthCall::new(
                binding.clone(),
                METHOD_CLAIM_STATUS,
                json!({"account": {"id": "account-1"}}),
                Duration::from_secs(5),
            ),
        )
        .await
        .unwrap();
        assert_eq!(status.result, json!({"available": true}));
        let seen = runner.seen.lock().unwrap().clone();
        assert_eq!(seen.len(), before + 1);
        assert_eq!(seen.last().unwrap().0, METHOD_CLAIM_STATUS);

        // Checkin methods require an account id in the binding.
        let mut no_account = binding;
        no_account.account_id.clear();
        let err = invoke_provider_checkin(
            &lease,
            ProviderAuthCall::new(
                no_account,
                METHOD_CHECKIN_CLAIM,
                json!({"account": {}}),
                Duration::from_secs(5),
            ),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, failure_code::INVALID_REQUEST);
    }

    #[test]
    fn binding_validation_rejects_malformed_or_accountless_requests() {
        let b = binding("0.1.0", Some(digest()));
        b.validate(METHOD_LOGIN_START).unwrap();
        assert!(binding("0.1.0", Some("xyz".into()))
            .validate(METHOD_LOGIN_START)
            .is_err());
        let mut no_account = binding("0.1.0", None);
        no_account.account_id.clear();
        no_account.validate(METHOD_LOGIN_START).unwrap();
        assert!(no_account.validate(METHOD_TOKEN_REFRESH).is_err());
        assert_eq!(
            PROVIDER_AUTH_METHODS,
            [
                "login.start",
                "login.poll",
                "login.submit",
                "login.callback",
                "login.cancel",
                "login.interaction",
                "token.ensure",
                "token.refresh",
                "token.expiring",
                "models.list",
                "models.refresh",
                "account.normalize",
                "account.view",
                "account.identity",
            ]
            .as_slice()
        );
    }
}
