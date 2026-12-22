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

use std::collections::HashSet;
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
pub const METHOD_ADMIN_ACTION: &str = "admin.action";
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
    METHOD_ADMIN_ACTION,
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
#[serde(deny_unknown_fields)]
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
    if super::has_untrusted_egress_override(params) {
        return Err(RuntimeFailure::forbidden(
            "provider egress override is not supported",
        ));
    }
    if method == METHOD_ADMIN_ACTION {
        let Some(object) = params.as_object() else {
            return Err(RuntimeFailure::new(
                failure_code::INVALID_REQUEST,
                "admin.action params must be a JSON object",
                false,
            ));
        };
        let Some(action) = object
            .get("action")
            .and_then(Value::as_str)
            .filter(|action| {
                !action.is_empty() && action.len() <= 128 && !action.chars().any(char::is_control)
            })
        else {
            return Err(RuntimeFailure::new(
                failure_code::INVALID_REQUEST,
                "admin.action requires a valid action name",
                false,
            ));
        };
        if action.starts_with("login.sms.") {
            let flow = object.get("flow").and_then(Value::as_str);
            if !flow.is_some_and(|flow| {
                !flow.is_empty() && flow.len() <= 256 && !flow.chars().any(char::is_control)
            }) {
                return Err(RuntimeFailure::new(
                    failure_code::INVALID_REQUEST,
                    "login.sms actions require a flow id",
                    false,
                ));
            }
        }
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
    let flow = call
        .params
        .get("flow")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let session = call
        .params
        .get("session")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let client_stream = call.params.get("client_stream").and_then(Value::as_bool);
    let codearts_refresh = call.method == METHOD_TOKEN_REFRESH;
    let publish_catalog = matches!(
        call.method.as_str(),
        METHOD_MODELS_LIST | METHOD_MODELS_REFRESH
    );
    let publish_provider = call
        .params
        .get("provider")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            call.binding
                .plugin_id
                .strip_prefix("agent2api-wasm-")
                .unwrap_or(call.binding.plugin_id.as_str())
                .to_string()
        });
    let publish_account = call
        .params
        .get("account")
        .and_then(Value::as_str)
        .filter(|account| !account.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| call.binding.account_id.clone());
    let request = InvocationRequest::new(call.method.clone(), call.params, call.timeout)
        .with_context(InvocationContext {
            tenant_id: call.binding.tenant_id.clone(),
            account_id: call.binding.account_id.clone(),
            account_generation: call.binding.account_generation,
            source_lock: call.binding.source_lock.clone(),
            flow,
            session,
            client_stream,
            codearts_refresh,
            invocation_id: uuid::Uuid::new_v4().to_string(),
        });
    let request = match call.cancel {
        Some(cancel) => request.with_cancel(cancel),
        None => request,
    };
    validate_request(&request)?;
    let result = lease.invoke(request).await?;
    if publish_catalog {
        super::catalog_store::publish_models_result(&publish_provider, &publish_account, &result);
    }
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

/// One selectable option of an interactive login field.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderInteractionOption {
    pub value: String,
    pub label: String,
}

/// One validated interactive login field (A2A `Interaction.fields` item).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderInteractionField {
    pub key: String,
    pub label: String,
    /// Wire field `type`, restricted to `text` or `select`.
    pub kind: String,
    pub secret: bool,
    pub optional: bool,
    pub options: Vec<ProviderInteractionOption>,
}

/// Validated interactive login step. Captcha/QR content is intentionally not
/// exposed here; only their presence is reported.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderLoginInteraction {
    pub id: String,
    pub title: String,
    pub message: String,
    pub fields: Vec<ProviderInteractionField>,
    pub has_captcha: bool,
    pub has_qr: bool,
}

fn interaction_protocol_error() -> RuntimeFailure {
    RuntimeFailure::protocol("login interaction shape is invalid")
}

fn models_list_protocol_error() -> RuntimeFailure {
    RuntimeFailure::protocol("models.list result shape is invalid")
}

fn has_no_control_chars(value: &str) -> bool {
    !value.chars().any(char::is_control)
}

fn has_only_keys(object: &serde_json::Map<String, Value>, allowed: &[&str]) -> bool {
    object.keys().all(|key| allowed.contains(&key.as_str()))
}

/// Strictly validate an A2A `Interaction` shape returned by `login.poll` /
/// `login.submit` / `login.callback` / `login.interaction`.
///
/// Rejects unknown fields, duplicate or dangerous keys (`__proto__`,
/// `constructor`, `prototype`), malformed options and oversized values. Only
/// `has_captcha`/`has_qr` presence flags are returned for captcha/QR objects;
/// their content is never surfaced.
pub fn parse_login_interaction(value: &Value) -> Result<ProviderLoginInteraction, RuntimeFailure> {
    let err = interaction_protocol_error;
    let Some(object) = value.as_object() else {
        return Err(err());
    };
    if !has_only_keys(
        object,
        &["id", "title", "message", "fields", "captcha", "qr"],
    ) {
        return Err(err());
    }
    let id = match object.get("id") {
        Some(Value::String(id))
            if !id.is_empty() && id.len() <= 128 && has_no_control_chars(id) =>
        {
            id.clone()
        }
        _ => return Err(err()),
    };
    let title = match object.get("title") {
        Some(Value::String(title)) if title.len() <= 256 => title.clone(),
        _ => return Err(err()),
    };
    let message = match object.get("message") {
        None => String::new(),
        Some(Value::String(message)) if message.len() <= 8192 => message.clone(),
        _ => return Err(err()),
    };
    let fields = match object.get("fields") {
        None => Vec::new(),
        Some(Value::Array(items)) if items.len() <= 16 => {
            let mut seen = HashSet::new();
            let mut fields = Vec::with_capacity(items.len());
            for item in items {
                let Some(field) = item.as_object() else {
                    return Err(err());
                };
                if !has_only_keys(
                    field,
                    &["key", "label", "type", "secret", "optional", "options"],
                ) {
                    return Err(err());
                }
                let key = match field.get("key") {
                    Some(Value::String(key))
                        if !key.is_empty()
                            && key.len() <= 64
                            && key.bytes().all(|byte| {
                                byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-')
                            })
                            && !matches!(
                                key.as_str(),
                                "__proto__" | "constructor" | "prototype"
                            ) =>
                    {
                        if !seen.insert(key.clone()) {
                            return Err(err());
                        }
                        key.clone()
                    }
                    _ => return Err(err()),
                };
                let label = match field.get("label") {
                    Some(Value::String(label)) if label.len() <= 256 => label.clone(),
                    _ => return Err(err()),
                };
                let kind = match field.get("type") {
                    Some(Value::String(kind)) if matches!(kind.as_str(), "text" | "select") => {
                        kind.clone()
                    }
                    _ => return Err(err()),
                };
                let secret = match field.get("secret") {
                    None => false,
                    Some(Value::Bool(secret)) => *secret,
                    _ => return Err(err()),
                };
                let optional = match field.get("optional") {
                    None => false,
                    Some(Value::Bool(optional)) => *optional,
                    _ => return Err(err()),
                };
                let options = match field.get("options") {
                    None => Vec::new(),
                    Some(Value::Array(items)) if items.len() <= 64 => {
                        let mut options = Vec::with_capacity(items.len());
                        for item in items {
                            let Some(option) = item.as_object() else {
                                return Err(err());
                            };
                            if !has_only_keys(option, &["value", "label"]) {
                                return Err(err());
                            }
                            let value = match option.get("value") {
                                Some(Value::String(value)) if value.len() <= 1024 => value.clone(),
                                _ => return Err(err()),
                            };
                            let label = match option.get("label") {
                                Some(Value::String(label)) if label.len() <= 256 => label.clone(),
                                _ => return Err(err()),
                            };
                            options.push(ProviderInteractionOption { value, label });
                        }
                        options
                    }
                    _ => return Err(err()),
                };
                if kind == "select" && options.is_empty() {
                    return Err(err());
                }
                fields.push(ProviderInteractionField {
                    key,
                    label,
                    kind,
                    secret,
                    optional,
                    options,
                });
            }
            fields
        }
        _ => return Err(err()),
    };
    let has_captcha = match object.get("captcha") {
        None | Some(Value::Null) => false,
        Some(Value::Object(_)) => true,
        _ => return Err(err()),
    };
    let has_qr = match object.get("qr") {
        None | Some(Value::Null) => false,
        Some(Value::Object(_)) => true,
        _ => return Err(err()),
    };
    Ok(ProviderLoginInteraction {
        id,
        title,
        message,
        fields,
        has_captcha,
        has_qr,
    })
}

/// Validate an A2A `models.list` result and return the ordered model ids.
///
/// Requires `meta.remote == true` and a non-negative integer
/// `meta.refreshed_at`; each model must be an object with a non-empty,
/// control-free `id` (<=512 bytes). Empty lists are allowed (callers decide
/// whether a provider legitimately has no models). Duplicate ids are preserved
/// in order for the caller/registry to validate.
pub fn parse_models_list(result: &Value) -> Result<Vec<String>, RuntimeFailure> {
    let err = models_list_protocol_error;
    let Some(object) = result.as_object() else {
        return Err(err());
    };
    let Some(models) = object.get("models").and_then(Value::as_array) else {
        return Err(err());
    };
    if models.len() > 4096 {
        return Err(err());
    }
    let Some(meta) = object.get("meta").and_then(Value::as_object) else {
        return Err(err());
    };
    if meta.get("remote").and_then(Value::as_bool) != Some(true) {
        return Err(err());
    }
    if !meta
        .get("refreshed_at")
        .and_then(Value::as_i64)
        .is_some_and(|at| at >= 0)
    {
        return Err(err());
    }
    parse_declared_model_ids(result)
}

/// Decode a provider list for inspection. Unlike `parse_models_list`, this
/// accepts a static array and makes no claim about freshness or provenance.
pub(crate) fn parse_declared_model_ids(result: &Value) -> Result<Vec<String>, RuntimeFailure> {
    let err = models_list_protocol_error;
    let models = result
        .as_array()
        .or_else(|| result.get("models").and_then(Value::as_array))
        .filter(|models| models.len() <= 4096)
        .ok_or_else(err)?;
    let mut ids = Vec::with_capacity(models.len());
    for model in models {
        let Some(model) = model.as_object() else {
            return Err(err());
        };
        let Some(id) = model.get("id").and_then(Value::as_str) else {
            return Err(err());
        };
        if id.trim().is_empty() || id.len() > 512 || !has_no_control_chars(id) {
            return Err(err());
        }
        ids.push(id.to_string());
    }
    Ok(ids)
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

/// Stable, sanitized error code for a check-in that requires human captcha
/// verification. Administrators only ever see this code (never raw payloads).
pub const CAPTCHA_REQUIRED_CODE: &str = "captcha_required";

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
    /// Upstream requires human verification (e.g. a captcha). Only the stable
    /// sanitized code and a fixed generic message leave this layer; raw
    /// captcha payloads, tokens, sessions, cookies and URLs are never carried,
    /// and the claim is never auto-solved or retried.
    Captcha { code: String, message: String },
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
            // Never surface the plugin-supplied message or payload: a captcha
            // report may embed raw challenge material. Keep only the stable
            // code and fixed sanitized text for manual handling.
            ProviderCheckinOutcome::Captcha => CheckinClaimDecision::Captcha {
                code: CAPTCHA_REQUIRED_CODE.into(),
                message: "upstream requires manual verification".into(),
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
    async fn explicit_untrusted_egress_never_reaches_provider_runner() {
        let runner = Arc::new(AuthTestRunner::new(Some(digest())));
        let registry = registry_with(runner.clone());
        let lease = registry.acquire("demo-provider").unwrap();
        for key in ["proxy", "proxyRef", "egress_profile"] {
            let mut params = json!({"method": "browser", "payload": {}});
            params[key] = json!("fixture-private-setting");
            let error = invoke_provider_auth(
                &lease,
                ProviderAuthCall::new(
                    binding("0.1.0", Some(digest())),
                    METHOD_LOGIN_START,
                    params,
                    Duration::from_secs(1),
                ),
            )
            .await
            .unwrap_err();
            assert_eq!(error.code, failure_code::FORBIDDEN);
            assert!(!error.message.contains("fixture-private-setting"));
        }
        assert!(runner.seen.lock().unwrap().is_empty());
        let mut raw = serde_json::to_value(binding("0.1.0", None)).unwrap();
        raw["egress_profile"] = json!("fixture");
        assert!(serde_json::from_value::<ProviderAuthBinding>(raw).is_err());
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
        assert_eq!(
            captcha.claim_decision(),
            CheckinClaimDecision::Captcha {
                code: CAPTCHA_REQUIRED_CODE.into(),
                message: "upstream requires manual verification".into(),
            }
        );
        // Raw captcha payloads/tokens/messages from the plugin never surface.
        let captcha_payload = parse_checkin_report(&json!({
            "outcome": "captcha",
            "message": "captcha token=secret-session-cookie https://challenge.example/x",
            "captcha": {"gt": "challenge-secret", "challenge": "raw-cookie-value"}
        }))
        .unwrap();
        let decision = captcha_payload.claim_decision();
        assert_eq!(
            decision,
            CheckinClaimDecision::Captcha {
                code: CAPTCHA_REQUIRED_CODE.into(),
                message: "upstream requires manual verification".into(),
            }
        );
        let serialized = serde_json::to_string(&decision).unwrap();
        assert!(serialized.contains("captcha_required"));
        assert!(!serialized.contains("secret"));
        assert!(!serialized.contains("cookie"));
        assert!(!serialized.contains("http"));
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
        assert!(validate_auth_params(METHOD_ADMIN_ACTION, &Value::Null).is_err());
        assert_eq!(
            PROVIDER_AUTH_METHODS,
            [
                "login.start",
                "login.poll",
                "login.submit",
                "login.callback",
                "login.cancel",
                "login.interaction",
                "admin.action",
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

    fn assert_interaction_protocol_error(value: Value) {
        let err = parse_login_interaction(&value).unwrap_err();
        assert_eq!(err.code, failure_code::PROTOCOL);
    }

    #[test]
    fn parse_login_interaction_accepts_valid_shapes_and_flags_captcha_qr() {
        let value = json!({
            "id": "step-1",
            "title": "Sign in",
            "message": "Enter credentials",
            "fields": [
                {"key": "username", "label": "Username", "type": "text"},
                {
                    "key": "region",
                    "label": "Region",
                    "type": "select",
                    "optional": true,
                    "options": [
                        {"value": "us", "label": "United States"},
                        {"value": "eu", "label": "Europe"}
                    ]
                },
                {"key": "password", "label": "Password", "type": "text", "secret": true}
            ]
        });
        let parsed = parse_login_interaction(&value).unwrap();
        assert_eq!(parsed.id, "step-1");
        assert_eq!(parsed.title, "Sign in");
        assert_eq!(parsed.message, "Enter credentials");
        assert!(!parsed.has_captcha);
        assert!(!parsed.has_qr);
        assert_eq!(parsed.fields.len(), 3);
        assert_eq!(parsed.fields[0].key, "username");
        assert_eq!(parsed.fields[0].kind, "text");
        assert!(!parsed.fields[0].secret);
        assert!(!parsed.fields[0].optional);
        assert!(parsed.fields[0].options.is_empty());
        assert_eq!(parsed.fields[1].key, "region");
        assert_eq!(parsed.fields[1].kind, "select");
        assert!(parsed.fields[1].optional);
        assert_eq!(
            parsed.fields[1].options,
            vec![
                ProviderInteractionOption {
                    value: "us".into(),
                    label: "United States".into()
                },
                ProviderInteractionOption {
                    value: "eu".into(),
                    label: "Europe".into()
                }
            ]
        );
        assert!(parsed.fields[2].secret);

        // Minimal interaction: defaults message/fields; null captcha/qr absent.
        let minimal = json!({"id": "x", "title": "T", "captcha": null, "qr": null});
        let parsed = parse_login_interaction(&minimal).unwrap();
        assert_eq!(parsed.message, "");
        assert!(parsed.fields.is_empty());
        assert!(!parsed.has_captcha);
        assert!(!parsed.has_qr);

        // Captcha/QR content is only reported as presence, never surfaced.
        let flagged = json!({
            "id": "flagged",
            "title": "Verify",
            "captcha": {
                "gt": "captcha-secret-marker",
                "challenge": "c",
                "success": true,
                "new_captcha": true
            },
            "qr": {
                "url": "https://example.com/qr?token=qr-secret-marker",
                "expiresAt": 123
            }
        });
        let parsed = parse_login_interaction(&flagged).unwrap();
        assert!(parsed.has_captcha);
        assert!(parsed.has_qr);
        assert!(parsed.fields.is_empty());
    }

    #[test]
    fn parse_login_interaction_rejects_unsafe_or_malformed_shapes() {
        let long_id = "a".repeat(129);
        let long_key = "k".repeat(65);
        let long_label = "l".repeat(257);
        let long_message = "m".repeat(8193);
        let long_option = "o".repeat(1025);
        let too_many_fields: Vec<Value> = (0..17)
            .map(|index| json!({"key": format!("k{index}"), "label": "L", "type": "text"}))
            .collect();
        let too_many_options: Vec<Value> = (0..65)
            .map(|index| json!({"value": format!("v{index}"), "label": "L"}))
            .collect();
        let cases = [
            json!("not-an-object"),
            json!([]),
            json!({"title": "T"}),
            json!({"id": "x"}),
            json!({"id": "", "title": "T"}),
            json!({"id": long_id, "title": "T"}),
            json!({"id": "bad\nid", "title": "T"}),
            json!({"id": "bad\u{0000}id", "title": "T"}),
            json!({"id": "x", "title": long_label.clone()}),
            json!({"id": "x", "title": "T", "message": 42}),
            json!({"id": "x", "title": "T", "message": long_message}),
            json!({"id": "x", "title": "T", "extra": 1}),
            json!({"id": "x", "title": "T", "fields": {}}),
            json!({"id": "x", "title": "T", "fields": too_many_fields}),
            json!({"id": "x", "title": "T", "fields": ["not-object"]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "", "label": "L", "type": "text"}]}),
            json!({"id": "x", "title": "T", "fields": [{"key": long_key, "label": "L", "type": "text"}]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "bad key", "label": "L", "type": "text"}]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "__proto__", "label": "L", "type": "text"}]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "constructor", "label": "L", "type": "text"}]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "prototype", "label": "L", "type": "text"}]}),
            json!({"id": "x", "title": "T", "fields": [
                {"key": "dup", "label": "L", "type": "text"},
                {"key": "dup", "label": "L", "type": "text"}
            ]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "k", "label": "L", "type": "text", "evil": true}]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "k", "label": "L", "type": "password"}]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "k", "label": long_label.clone(), "type": "text"}]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "k", "label": "L", "type": "text", "secret": "yes"}]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "k", "label": "L", "type": "text", "optional": 1}]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "k", "label": "L", "type": "select"}]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "k", "label": "L", "type": "select", "options": []}]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "k", "label": "L", "type": "select", "options": too_many_options}]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "k", "label": "L", "type": "select", "options": {}}]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "k", "label": "L", "type": "select", "options": ["bad"]}]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "k", "label": "L", "type": "select", "options": [{"value": "v"}]}]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "k", "label": "L", "type": "select", "options": [{"value": long_option, "label": "L"}]}]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "k", "label": "L", "type": "select", "options": [{"value": "v", "label": long_label.clone()}]}]}),
            json!({"id": "x", "title": "T", "fields": [{"key": "k", "label": "L", "type": "select", "options": [{"value": "v", "label": "L", "extra": 1}]}]}),
            json!({"id": "x", "title": "T", "captcha": "not-an-object"}),
            json!({"id": "x", "title": "T", "qr": "not-an-object"}),
        ];
        for value in cases {
            assert_interaction_protocol_error(value);
        }
    }

    fn assert_models_protocol_error(value: Value) {
        let err = parse_models_list(&value).unwrap_err();
        assert_eq!(err.code, failure_code::PROTOCOL);
    }

    #[test]
    fn parse_models_list_validates_shape_and_preserves_order() {
        let valid = json!({
            "models": [
                {"id": "model-b", "name": "Model B", "supportsToolCall": true},
                {"id": "model-a"},
                {"id": "model-b"}
            ],
            "meta": {"remote": true, "refreshed_at": 0},
            "extra": "allowed"
        });
        assert_eq!(
            parse_models_list(&valid).unwrap(),
            vec!["model-b", "model-a", "model-b"]
        );
        let empty = json!({"models": [], "meta": {"remote": true, "refreshed_at": 1700000000}});
        assert!(parse_models_list(&empty).unwrap().is_empty());
        let max_id = "m".repeat(512);
        let boundary = json!({
            "models": [{"id": max_id.clone()}],
            "meta": {"remote": true, "refreshed_at": 1}
        });
        assert_eq!(parse_models_list(&boundary).unwrap(), vec![max_id]);

        let long_id = "m".repeat(513);
        let too_many_models: Vec<Value> = (0..4097)
            .map(|index| json!({"id": format!("m{index}")}))
            .collect();
        let cases = [
            json!("not-an-object"),
            json!([]),
            json!({"meta": {"remote": true, "refreshed_at": 0}}),
            json!({"models": {}, "meta": {"remote": true, "refreshed_at": 0}}),
            json!({"models": too_many_models, "meta": {"remote": true, "refreshed_at": 0}}),
            json!({"models": ["not-an-object"], "meta": {"remote": true, "refreshed_at": 0}}),
            json!({"models": [{}], "meta": {"remote": true, "refreshed_at": 0}}),
            json!({"models": [{"id": 7}], "meta": {"remote": true, "refreshed_at": 0}}),
            json!({"models": [{"id": ""}], "meta": {"remote": true, "refreshed_at": 0}}),
            json!({"models": [{"id": "   "}], "meta": {"remote": true, "refreshed_at": 0}}),
            json!({"models": [{"id": long_id}], "meta": {"remote": true, "refreshed_at": 0}}),
            json!({"models": [{"id": "bad\nid"}], "meta": {"remote": true, "refreshed_at": 0}}),
            json!({"models": []}),
            json!({"models": [], "meta": []}),
            json!({"models": [], "meta": {"remote": false, "refreshed_at": 0}}),
            json!({"models": [], "meta": {"remote": "true", "refreshed_at": 0}}),
            json!({"models": [], "meta": {"refreshed_at": 0}}),
            json!({"models": [], "meta": {"remote": true, "refreshed_at": -1}}),
            json!({"models": [], "meta": {"remote": true, "refreshed_at": 1.5}}),
            json!({"models": [], "meta": {"remote": true, "refreshed_at": "0"}}),
            json!({"models": [], "meta": {"remote": true}}),
        ];
        for value in cases {
            assert_models_protocol_error(value);
        }
    }
}
