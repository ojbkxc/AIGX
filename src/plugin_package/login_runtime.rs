//! Runtime-backed server adapter for provider account login and renewal.
//!
//! [`RuntimeLoginDriver`] implements [`ProviderLoginDriver`] by acquiring a
//! pinned lease for the account's source-lock plugin id and invoking the
//! plugin-runtime provider-auth methods (`login.start`, `login.poll`,
//! `login.submit`, `login.cancel`, `token.refresh`) through
//! `plugin_runtime::invoke_provider_auth`.
//!
//! Security boundary:
//! - the lease must be an Agent/Web Wasm provider with the exact source-lock
//!   version and archive SHA-256 digest;
//! - `ProviderAuthBinding` carries tenant/account/generation, plugin
//!   id/version, `package_sha256 = archive_sha256` and the canonical
//!   source-lock evidence when it fits the binding's 256-byte limit;
//! - runtime flow ids stay in the server-side session context, never in
//!   browser responses;
//! - credential material and form values never enter error text or logs;
//! - outer cancellation and timeouts are bridged to the runtime
//!   [`CancelHandle`] (and, where a flow id is known, a short best-effort
//!   `login.cancel`), while `ProviderLoginDriver` itself has no separate
//!   cancel entrypoint: callers cancel via the request `CancelSignal` and/or
//!   dropping the in-flight future.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Map, Value};
use uuid::Uuid;

use super::provider_accounts::{
    decode_login_context, encode_login_context, parse_callback_input, source_lock_evidence,
    CancelSignal, ChallengeKind, CredentialMaterial, DriverError, DriverStep, FlowAccount,
    LoginAction, LoginChallenge, LoginDriverStart, LoginDriverStep, LoginField,
    ProviderLoginDriver, RenewalDriverRequest,
};
use super::source_match::source_locks::Lock;
use crate::plugin_runtime::auth::{
    parse_login_interaction, ProviderLoginInteraction, METHOD_LOGIN_CALLBACK, METHOD_LOGIN_CANCEL,
    METHOD_LOGIN_POLL, METHOD_LOGIN_START, METHOD_LOGIN_SUBMIT, METHOD_TOKEN_REFRESH,
};
use crate::plugin_runtime::{
    build_runtime_account_record, failure_code, global_registry, invoke_provider_auth,
    parse_login_poll, parse_login_start, renewal_token_from_result, CancelHandle, PinnedLease,
    ProviderAuthBinding, ProviderAuthCall, ProviderAuthOutcome, ProviderLoginPoll, RunnerRegistry,
};

/// Per-call runtime invocation timeout. Kept slightly below the outer flow
/// timeout (`FLOW_DRIVER_TIMEOUT`, 120 s) so a stuck worker returns a fixed
/// `timeout` driver failure after cancelling its handle.
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(110);
/// Bounded wait for an in-flight invocation to observe the cancel handle.
const CANCEL_ACK_TIMEOUT: Duration = Duration::from_millis(250);
/// Best-effort `login.cancel` timeout after an outer cancellation.
const LOGIN_CANCEL_TIMEOUT: Duration = Duration::from_millis(750);
const MAX_FLOW_LEN: usize = 256;
const MAX_INSTRUCTIONS_CHARS: usize = 1024;
const MAX_POLL_AFTER_MS: u32 = 60_000;
const MAX_BINDING_SOURCE_LOCK_BYTES: usize = 256;
const MAX_CREDENTIAL_BYTES: usize = 512 * 1024;
const MAX_INTERACTION_FIELDS: usize = 16;
const MAX_FIELD_KEY_LEN: usize = 32;
const MAX_FIELD_LABEL_CHARS: usize = 128;
const FALLBACK_INSTRUCTIONS: &str = "Continue authorization in the upstream provider.";

/// Production login/renewal driver backed by the process-wide pinned runner
/// registry. Registration is unconditional; without a ready runner for the
/// exact plugin version/digest every call fails closed with a fixed
/// `DriverError` (`not_ready` / `forbidden`), never a fabricated success.
pub(crate) struct RuntimeLoginDriver {
    registry: RunnerRegistry,
    timeout: Duration,
}

impl RuntimeLoginDriver {
    pub(crate) fn new() -> Self {
        Self {
            registry: global_registry().clone(),
            timeout: DEFAULT_TIMEOUT,
        }
    }

    #[cfg(test)]
    fn for_test(registry: RunnerRegistry, timeout: Duration) -> Self {
        Self { registry, timeout }
    }

    fn acquire_lease(&self, account: &FlowAccount) -> Result<PinnedLease, DriverError> {
        let lock = &account.source_lock;
        let lease = self
            .registry
            .acquire(lock.id())
            .map_err(|failure| DriverError::new(driver_code(&failure.code)))?;
        if !lease.family().is_wasm_provider() || lease.version() != lock.version() {
            return Err(DriverError::new("forbidden"));
        }
        let digest_matches = lease
            .package_digest()
            .is_some_and(|actual| actual.eq_ignore_ascii_case(lock.archive_sha256()));
        if !digest_matches {
            return Err(DriverError::new("forbidden"));
        }
        Ok(lease)
    }

    fn binding_for(account: &FlowAccount) -> ProviderAuthBinding {
        let lock = &account.source_lock;
        ProviderAuthBinding {
            tenant_id: account.tenant_id.clone(),
            account_id: account.account_id.clone(),
            account_generation: account.expected_generation,
            plugin_id: lock.id().to_owned(),
            plugin_version: lock.version().to_owned(),
            package_sha256: Some(lock.archive_sha256().to_owned()),
            source_lock: binding_source_lock(lock),
        }
    }

    /// Runs one bound provider-auth call with real cancellation/timeout
    /// bridging. `Ok(None)` means the call was cancelled (outer signal or the
    /// runtime reported `cancelled`); `Ok(Some(_))` is a completed result.
    async fn run_auth_call(
        &self,
        account: &FlowAccount,
        lease: &PinnedLease,
        method: &str,
        params: Value,
        cancel: &CancelSignal,
        cancel_flow: Option<&str>,
    ) -> Result<Option<ProviderAuthOutcome>, DriverError> {
        if cancel.is_cancelled() {
            return Ok(None);
        }
        let binding = Self::binding_for(account);
        let runtime_cancel = CancelHandle::new();
        let _guard = CancelOnDropHandle(runtime_cancel.clone());
        let call = ProviderAuthCall::new(binding.clone(), method, params, self.timeout)
            .with_cancel(runtime_cancel.clone());
        let invoke = invoke_provider_auth(lease, call);
        tokio::pin!(invoke);
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                runtime_cancel.cancel();
                let _ = tokio::time::timeout(CANCEL_ACK_TIMEOUT, invoke.as_mut()).await;
                if let Some(flow) = cancel_flow {
                    self.best_effort_login_cancel(lease, &binding, flow).await;
                }
                return Ok(None);
            }
            _ = tokio::time::sleep(self.timeout) => {
                runtime_cancel.cancel();
                let _ = tokio::time::timeout(CANCEL_ACK_TIMEOUT, invoke.as_mut()).await;
                return Err(DriverError::new("timeout"));
            }
            result = invoke.as_mut() => result,
        };
        match result {
            Ok(outcome) => Ok(Some(outcome)),
            Err(failure) if failure.code == failure_code::CANCELLED => Ok(None),
            Err(failure) => Err(DriverError::new(driver_code(&failure.code))),
        }
    }

    async fn best_effort_login_cancel(
        &self,
        lease: &PinnedLease,
        binding: &ProviderAuthBinding,
        flow: &str,
    ) {
        if !valid_flow(flow) {
            return;
        }
        let call = ProviderAuthCall::new(
            binding.clone(),
            METHOD_LOGIN_CANCEL,
            json!({"flow": flow}),
            LOGIN_CANCEL_TIMEOUT,
        );
        let _ = tokio::time::timeout(
            LOGIN_CANCEL_TIMEOUT + CANCEL_ACK_TIMEOUT,
            invoke_provider_auth(lease, call),
        )
        .await;
    }
}

/// Cancels the runtime handle synchronously if the adapter future is dropped
/// mid-await (outer timeout, cancellation or caller disconnect).
struct CancelOnDropHandle(CancelHandle);

impl Drop for CancelOnDropHandle {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

/// Canonical evidence for `ProviderAuthBinding::source_lock`.
///
/// The runtime binding rejects evidence longer than 256 bytes or containing
/// control characters. Typical source locks fit, but a long plugin
/// id/version can exceed that; in that case the optional evidence is omitted
/// (`None`) and the existing dispatch semantics apply. Lease plugin
/// id/version and the archive SHA-256 digest are still enforced independently
/// by [`RuntimeLoginDriver::acquire_lease`] and `invoke_provider_auth`.
pub(crate) fn binding_source_lock(lock: &Lock) -> Option<String> {
    let evidence = source_lock_evidence(lock);
    (!evidence.is_empty()
        && evidence.len() <= MAX_BINDING_SOURCE_LOCK_BYTES
        && !evidence.chars().any(char::is_control))
    .then_some(evidence)
}

fn valid_flow(flow: &str) -> bool {
    !flow.is_empty() && flow.len() <= MAX_FLOW_LEN && !flow.chars().any(char::is_control)
}

fn driver_code(code: &str) -> &'static str {
    match code {
        failure_code::INVALID_REQUEST => "invalid_request",
        failure_code::FORBIDDEN => "forbidden",
        failure_code::NOT_READY => "not_ready",
        failure_code::TIMEOUT => "timeout",
        failure_code::CANCELLED => "cancelled",
        failure_code::FUEL_EXHAUSTED => "fuel_exhausted",
        failure_code::MEMORY_LIMIT => "memory_limit",
        failure_code::STACK_OVERFLOW => "stack_overflow",
        failure_code::GUEST_TRAP => "guest_trap",
        failure_code::PROTOCOL => "protocol",
        failure_code::WORKER_CRASHED => "worker_crashed",
        failure_code::HOST_CALL => "host_call",
        failure_code::HOST_MISSING => "host_missing",
        failure_code::BLOCKED => "blocked",
        "invalid_credentials" => "invalid_credentials",
        "challenge_expired" => "challenge_expired",
        "upstream_denied" => "upstream_denied",
        "upstream_unavailable" => "upstream_unavailable",
        "unsupported" => "unsupported",
        _ => "login_failed",
    }
}

fn sanitize_text(value: &str, max_chars: usize) -> String {
    value
        .chars()
        .map(|ch| {
            if ch.is_control() && ch != '\n' && ch != '\t' {
                ' '
            } else {
                ch
            }
        })
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_owned()
}

fn challenge_instructions(instructions: &str, url: &str) -> String {
    let text = sanitize_text(instructions, MAX_INSTRUCTIONS_CHARS);
    if !text.is_empty() {
        return text;
    }
    let url = sanitize_text(url, MAX_INSTRUCTIONS_CHARS);
    if url.is_empty() {
        return FALLBACK_INSTRUCTIONS.to_owned();
    }
    format!("Open {url} to authorize the account.")
        .chars()
        .take(MAX_INSTRUCTIONS_CHARS)
        .collect()
}

fn sanitize_field_label(label: &str, key: &str) -> String {
    let cleaned: String = label
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .take(MAX_FIELD_LABEL_CHARS)
        .collect::<String>()
        .trim()
        .to_owned();
    if cleaned.is_empty() {
        key.chars().take(MAX_FIELD_LABEL_CHARS).collect()
    } else {
        cleaned
    }
}

fn interaction_instructions(title: &str, message: &str, url: &str, hint: Option<&str>) -> String {
    let mut parts = Vec::new();
    for raw in [title, message, url] {
        let cleaned = sanitize_text(raw, MAX_INSTRUCTIONS_CHARS);
        if !cleaned.is_empty() {
            parts.push(cleaned);
        }
    }
    if let Some(hint) = hint {
        let cleaned = sanitize_text(hint, MAX_INSTRUCTIONS_CHARS);
        if !cleaned.is_empty() {
            parts.push(cleaned);
        }
    }
    if parts.is_empty() {
        return FALLBACK_INSTRUCTIONS.to_owned();
    }
    parts
        .join("\n")
        .chars()
        .take(MAX_INSTRUCTIONS_CHARS)
        .collect()
}

/// Maps a parsed A2A interaction to a structured login challenge plus the
/// sealed context carrying the flow and interaction id. Keys must satisfy the
/// strict `LoginField` charset/length rules; anything else fails closed as a
/// protocol error.
fn interaction_challenge(
    flow: &str,
    interaction: &ProviderLoginInteraction,
    url: &str,
    hint: Option<&str>,
) -> Result<(LoginChallenge, String), DriverError> {
    if interaction.fields.len() > MAX_INTERACTION_FIELDS {
        return Err(DriverError::new("protocol"));
    }
    let mut seen = HashSet::new();
    let mut fields = Vec::with_capacity(interaction.fields.len());
    for field in &interaction.fields {
        let key = field.key.as_str();
        let key_ok = (1..=MAX_FIELD_KEY_LEN).contains(&key.len())
            && key
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_');
        if !key_ok || !seen.insert(key.to_owned()) {
            return Err(DriverError::new("protocol"));
        }
        fields.push(LoginField {
            name: key.to_owned(),
            label: sanitize_field_label(&field.label, key),
            secret: field.secret,
            required: !field.optional,
        });
    }
    let kind = if fields.is_empty() {
        ChallengeKind::AwaitingAuthorization
    } else {
        ChallengeKind::Form
    };
    let instructions =
        interaction_instructions(&interaction.title, &interaction.message, url, hint);
    let context = encode_login_context(flow, Some(interaction.id.as_str()));
    Ok((
        LoginChallenge {
            kind,
            instructions,
            fields,
            poll_after_ms: None,
        },
        context,
    ))
}

fn map_poll_outcome(
    outcome: &ProviderAuthOutcome,
    account: &FlowAccount,
    flow: &str,
    current_interaction: Option<&str>,
) -> Result<DriverStep, DriverError> {
    match parse_login_poll(&outcome.result)
        .map_err(|failure| DriverError::new(driver_code(&failure.code)))?
    {
        ProviderLoginPoll::Pending { hint } => {
            if let Some(value) = outcome
                .result
                .get("interaction")
                .filter(|value| !value.is_null())
            {
                let interaction = parse_login_interaction(value)
                    .map_err(|failure| DriverError::new(driver_code(&failure.code)))?;
                let (challenge, context) =
                    interaction_challenge(flow, &interaction, "", hint.as_deref())?;
                return Ok(DriverStep::Challenge { challenge, context });
            }
            let instructions = hint
                .as_deref()
                .map(|text| sanitize_text(text, MAX_INSTRUCTIONS_CHARS))
                .filter(|text| !text.is_empty())
                .unwrap_or_else(|| "Waiting for upstream authorization.".to_owned());
            Ok(DriverStep::Challenge {
                challenge: LoginChallenge {
                    kind: ChallengeKind::AwaitingCallback,
                    instructions,
                    fields: Vec::new(),
                    poll_after_ms: None,
                },
                context: encode_login_context(flow, current_interaction),
            })
        }
        ProviderLoginPoll::Done {
            account: material_value,
        } => {
            let (credential, expires_at_ms) = normalized_login_material(account, &material_value)?;
            Ok(DriverStep::Authorized {
                credential,
                expires_at_ms,
            })
        }
        ProviderLoginPoll::Failed { .. } => Ok(DriverStep::Failed {
            code: "login_failed".to_owned(),
        }),
    }
}

/// Normalizes a `login.poll` / `login.submit` Done account through the
/// runtime account-record contract (`{id, provider, identity, secret, public}`)
/// so the sealed store and runtime resolver can consume it later. Errors are
/// fixed strings and never include credential material.
fn normalized_login_material(
    account: &FlowAccount,
    materials: &Value,
) -> Result<(CredentialMaterial, Option<u64>), DriverError> {
    let encoded = serde_json::to_string(materials).map_err(|_| DriverError::new("protocol"))?;
    let record = build_runtime_account_record(&account.account_id, &account.provider, &encoded)
        .map_err(|_| DriverError::new("protocol"))?;
    let serialized = serde_json::to_string(&record).map_err(|_| DriverError::new("protocol"))?;
    if serialized.is_empty() || serialized.len() > MAX_CREDENTIAL_BYTES || serialized.contains('\0')
    {
        return Err(DriverError::new("protocol"));
    }
    let expires_at_ms = materials
        .get("expires_at_ms")
        .and_then(Value::as_u64)
        .filter(|value| *value > 0);
    Ok((CredentialMaterial::new(serialized), expires_at_ms))
}

fn apply_refreshed_token(secret: &mut Value, token: &str) {
    match secret {
        Value::String(existing) if !existing.is_empty() => {
            *secret = Value::String(token.to_owned());
        }
        Value::Object(map) => {
            let mut replaced = false;
            for key in ["accessToken", "access_token", "token"] {
                if map.get(key).is_some_and(Value::is_string) {
                    map.insert(key.to_owned(), Value::String(token.to_owned()));
                    replaced = true;
                }
            }
            if !replaced {
                map.insert("token".to_owned(), Value::String(token.to_owned()));
            }
        }
        _ => {
            *secret = json!({"token": token});
        }
    }
}

/// Merges a refreshed token into the existing normalized account record,
/// preserving public/identity and unrelated secret fields (for example
/// refresh tokens). Legacy raw credentials are upgraded into a normalized
/// record instead of failing the renewal.
fn renewed_credential(
    account: &FlowAccount,
    existing: &str,
    token: &str,
) -> Result<CredentialMaterial, DriverError> {
    let mut record = match serde_json::from_str::<Value>(existing) {
        Ok(Value::Object(map)) => map,
        _ => Map::new(),
    };
    record.insert("id".to_owned(), Value::String(account.account_id.clone()));
    record.insert(
        "provider".to_owned(),
        Value::String(account.provider.clone()),
    );
    let mut secret = record.remove("secret").unwrap_or_default();
    apply_refreshed_token(&mut secret, token);
    record.insert("secret".to_owned(), secret);
    if !record.get("public").is_some_and(Value::is_object) {
        record.insert("public".to_owned(), Value::Object(Map::new()));
    }
    let encoded =
        serde_json::to_string(&Value::Object(record)).map_err(|_| DriverError::new("protocol"))?;
    let normalized = build_runtime_account_record(&account.account_id, &account.provider, &encoded)
        .map_err(|_| DriverError::new("protocol"))?;
    let serialized =
        serde_json::to_string(&normalized).map_err(|_| DriverError::new("protocol"))?;
    if serialized.is_empty() || serialized.len() > MAX_CREDENTIAL_BYTES || serialized.contains('\0')
    {
        return Err(DriverError::new("protocol"));
    }
    Ok(CredentialMaterial::new(serialized))
}

#[async_trait]
impl ProviderLoginDriver for RuntimeLoginDriver {
    async fn start_login(&self, request: LoginDriverStart) -> Result<DriverStep, DriverError> {
        let LoginDriverStart { account, cancel } = request;
        if cancel.is_cancelled() {
            return Ok(DriverStep::Cancelled);
        }
        let lease = self.acquire_lease(&account)?;
        let generated_flow = Uuid::new_v4().to_string();
        let params = json!({
            "provider": account.provider.as_str(),
            "flow": generated_flow.as_str(),
            "account": account.account_id.as_str(),
            "method": "browser",
            "payload": {},
            "interaction": null,
            "proxy": null,
            "proxy_override": null,
        });
        let Some(outcome) = self
            .run_auth_call(
                &account,
                &lease,
                METHOD_LOGIN_START,
                params,
                &cancel,
                Some(generated_flow.as_str()),
            )
            .await?
        else {
            return Ok(DriverStep::Cancelled);
        };
        let started = parse_login_start(&outcome.result)
            .map_err(|failure| DriverError::new(driver_code(&failure.code)))?;
        if !valid_flow(&started.flow) {
            return Err(DriverError::new("protocol"));
        }
        if let Some(value) = outcome
            .result
            .get("interaction")
            .filter(|value| !value.is_null())
        {
            let interaction = parse_login_interaction(value)
                .map_err(|failure| DriverError::new(driver_code(&failure.code)))?;
            let (challenge, context) =
                interaction_challenge(&started.flow, &interaction, &started.url, None)?;
            return Ok(DriverStep::Challenge { challenge, context });
        }
        let instructions = challenge_instructions(&started.instructions, &started.url);
        let poll_after_ms = if started.poll_interval_ms == 0 {
            None
        } else {
            Some(started.poll_interval_ms.min(u64::from(MAX_POLL_AFTER_MS)) as u32)
        };
        Ok(DriverStep::Challenge {
            challenge: LoginChallenge {
                kind: ChallengeKind::AwaitingAuthorization,
                instructions,
                fields: Vec::new(),
                poll_after_ms,
            },
            context: encode_login_context(&started.flow, None),
        })
    }

    async fn step_login(&self, request: LoginDriverStep) -> Result<DriverStep, DriverError> {
        let LoginDriverStep {
            account,
            context,
            action,
            form_values,
            callback_url,
            cancel,
        } = request;
        if cancel.is_cancelled() {
            return Ok(DriverStep::Cancelled);
        }
        let decoded =
            decode_login_context(&context).map_err(|_| DriverError::new("invalid_request"))?;
        let flow = decoded.flow;
        let interaction = decoded.interaction;
        let lease = self.acquire_lease(&account)?;
        let (method, params) = match action {
            LoginAction::Submit => (
                METHOD_LOGIN_SUBMIT,
                json!({
                    "flow": flow.as_str(),
                    "interaction": interaction.as_deref(),
                    "inputs": form_values,
                    "captcha": null,
                }),
            ),
            LoginAction::Poll => (METHOD_LOGIN_POLL, json!({"flow": flow.as_str()})),
            LoginAction::Callback => {
                let raw = callback_url
                    .as_deref()
                    .ok_or_else(|| DriverError::new("invalid_request"))?;
                let callback = parse_callback_input(raw, &flow)
                    .map_err(|_| DriverError::new("invalid_request"))?;
                (
                    METHOD_LOGIN_CALLBACK,
                    json!({
                        "flow": flow.as_str(),
                        "code": callback.code,
                        "url": callback.url,
                    }),
                )
            }
        };
        let Some(outcome) = self
            .run_auth_call(
                &account,
                &lease,
                method,
                params,
                &cancel,
                Some(flow.as_str()),
            )
            .await?
        else {
            return Ok(DriverStep::Cancelled);
        };
        map_poll_outcome(&outcome, &account, &flow, interaction.as_deref())
    }

    async fn renew(&self, request: RenewalDriverRequest) -> Result<DriverStep, DriverError> {
        let RenewalDriverRequest {
            account,
            credential,
            cancel,
        } = request;
        if cancel.is_cancelled() {
            return Ok(DriverStep::Cancelled);
        }
        let lease = self.acquire_lease(&account)?;
        // `token.refresh` receives the stable account id; the plugin resolves
        // credential material server-side through the `account.get` host call
        // (never through invocation params). `token.ensure` is not tried as an
        // automatic fallback because refresh may rotate refresh tokens.
        let params = json!({"account": account.account_id.as_str()});
        let Some(outcome) = self
            .run_auth_call(
                &account,
                &lease,
                METHOD_TOKEN_REFRESH,
                params,
                &cancel,
                None,
            )
            .await?
        else {
            return Ok(DriverStep::Cancelled);
        };
        let token = renewal_token_from_result(&outcome.result)
            .map_err(|failure| DriverError::new(driver_code(&failure.code)))?;
        let credential = renewed_credential(&account, &credential, &token)?;
        Ok(DriverStep::Authorized {
            credential,
            expires_at_ms: None,
        })
    }
}

/// Installs the runtime-backed login/renewal driver during bootstrap. It is
/// installed unconditionally; when no pinned provider runner is active every
/// admin login/step/renewal call fails closed with `not_ready` (HTTP
/// `plugin_login_failed` 409), never a fabricated authorization.
pub(crate) fn install_runtime_login_driver() {
    let driver: Arc<dyn ProviderLoginDriver> = Arc::new(RuntimeLoginDriver::new());
    super::provider_accounts::install_login_driver(Some(driver));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{BTreeMap, VecDeque};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use async_trait::async_trait;
    use serde_json::json;

    use crate::plugin_package::provider_accounts::{
        ActionInput, BeginInput, CreateInput, FlowError, FlowOptions, LoginField, LoginFlowResult,
        ProviderAccountBook, ProviderAccounts, Refusal, StepInput,
    };
    use crate::plugin_runtime::{
        EventSender, InvocationContext, InvocationRequest, PluginFamily, PluginRunner,
        RuntimeFailure,
    };
    use crate::storage::FileStore;

    const PLUGIN_ID: &str = "agent2api-wasm-runtime-login";
    const PLUGIN_VERSION: &str = "1.2.3";

    fn archive_digest() -> String {
        "a".repeat(64)
    }

    fn source_lock_json() -> Value {
        json!({
            "id": PLUGIN_ID,
            "version": PLUGIN_VERSION,
            "target": "wasm32-unknown-unknown",
            "catalog_sha256": "c".repeat(64),
            "archive_sha256": archive_digest(),
            "archive_bytes": 4096,
        })
    }

    fn source_lock() -> Lock {
        serde_json::from_value(source_lock_json()).unwrap()
    }

    fn flow_account() -> FlowAccount {
        FlowAccount {
            tenant_id: "tenant-a".to_owned(),
            account_id: "account-1".to_owned(),
            channel_id: "channel-a".to_owned(),
            provider: "provider-a".to_owned(),
            source_lock: source_lock(),
            expected_revision: 1,
            expected_generation: 7,
        }
    }

    fn text_interaction_field(key: &str, label: &str, secret: bool, optional: bool) -> Value {
        json!({
            "type": "text",
            "key": key,
            "label": label,
            "secret": secret,
            "optional": optional,
            "options": []
        })
    }

    fn interaction_json(id: &str, title: &str, message: &str, fields: Vec<Value>) -> Value {
        json!({
            "id": id,
            "title": title,
            "message": message,
            "fields": fields,
        })
    }

    #[derive(Clone)]
    struct SeenCall {
        method: String,
        params: Value,
        has_cancel: bool,
        context: Option<InvocationContext>,
    }

    #[allow(clippy::type_complexity)]
    struct LoginTestRunner {
        family: PluginFamily,
        digest: Option<String>,
        start: Mutex<Result<Value, RuntimeFailure>>,
        polls: Mutex<VecDeque<Result<Value, RuntimeFailure>>>,
        submits: Mutex<VecDeque<Result<Value, RuntimeFailure>>>,
        callbacks: Mutex<VecDeque<Result<Value, RuntimeFailure>>>,
        refresh: Mutex<Result<Value, RuntimeFailure>>,
        seen: Mutex<Vec<SeenCall>>,
        wait_for_cancel: AtomicBool,
        cancel_seen: AtomicBool,
    }

    impl LoginTestRunner {
        fn new() -> Self {
            Self {
                family: PluginFamily::AgentWasm,
                digest: Some(archive_digest()),
                start: Mutex::new(Ok(json!({
                    "flow": "flow-1",
                    "url": "https://example.test/login",
                    "instructions": "Open the provider page",
                    "poll_interval_ms": 1500,
                    "external_browser": true,
                    "allowed_hosts": ["example.test"]
                }))),
                polls: Mutex::new(VecDeque::new()),
                submits: Mutex::new(VecDeque::new()),
                callbacks: Mutex::new(VecDeque::new()),
                refresh: Mutex::new(Ok(json!("refreshed-token-default"))),
                seen: Mutex::new(Vec::new()),
                wait_for_cancel: AtomicBool::new(false),
                cancel_seen: AtomicBool::new(false),
            }
        }

        fn with_digest(mut self, digest: Option<String>) -> Self {
            self.digest = digest;
            self
        }

        fn with_family(mut self, family: PluginFamily) -> Self {
            self.family = family;
            self
        }

        fn push_poll(&self, result: Result<Value, RuntimeFailure>) {
            self.polls.lock().unwrap().push_back(result);
        }

        fn push_submit(&self, result: Result<Value, RuntimeFailure>) {
            self.submits.lock().unwrap().push_back(result);
        }

        fn push_callback(&self, result: Result<Value, RuntimeFailure>) {
            self.callbacks.lock().unwrap().push_back(result);
        }

        fn set_start(&self, result: Result<Value, RuntimeFailure>) {
            *self.start.lock().unwrap() = result;
        }

        fn set_refresh(&self, result: Result<Value, RuntimeFailure>) {
            *self.refresh.lock().unwrap() = result;
        }

        fn wait_for_cancel(&self) {
            self.wait_for_cancel.store(true, Ordering::SeqCst);
        }

        fn seen(&self) -> Vec<SeenCall> {
            self.seen.lock().unwrap().clone()
        }
    }

    #[async_trait]
    impl PluginRunner for LoginTestRunner {
        fn family(&self) -> PluginFamily {
            self.family
        }

        fn package_digest(&self) -> Option<String> {
            self.digest.clone()
        }

        async fn invoke(
            &self,
            request: InvocationRequest,
            _events: Option<EventSender>,
        ) -> Result<Value, RuntimeFailure> {
            self.seen.lock().unwrap().push(SeenCall {
                method: request.method.clone(),
                params: request.params.clone(),
                has_cancel: request.cancel.is_some(),
                context: request.context.clone(),
            });
            if self.wait_for_cancel.load(Ordering::SeqCst) && request.method != METHOD_LOGIN_CANCEL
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
                METHOD_LOGIN_START => self.start.lock().unwrap().clone(),
                METHOD_LOGIN_POLL => self
                    .polls
                    .lock()
                    .unwrap()
                    .pop_front()
                    .unwrap_or_else(|| Ok(json!({"state": "pending"}))),
                METHOD_LOGIN_SUBMIT => self
                    .submits
                    .lock()
                    .unwrap()
                    .pop_front()
                    .unwrap_or_else(|| Ok(json!({"state": "pending"}))),
                METHOD_LOGIN_CALLBACK => self
                    .callbacks
                    .lock()
                    .unwrap()
                    .pop_front()
                    .unwrap_or_else(|| Ok(json!({"state": "pending"}))),
                METHOD_TOKEN_REFRESH => self.refresh.lock().unwrap().clone(),
                METHOD_LOGIN_CANCEL => Ok(Value::Null),
                _ => Ok(Value::Null),
            }
        }
    }

    fn registry_with(runner: Arc<LoginTestRunner>) -> RunnerRegistry {
        let registry = RunnerRegistry::new();
        registry
            .install_and_activate(PLUGIN_ID, PLUGIN_VERSION, 1, runner)
            .unwrap();
        registry
    }

    #[tokio::test]
    async fn runtime_driver_start_poll_authorized_through_flow() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_path_buf()).unwrap());
        store
            .put(
                "plugin_source_locks:v1",
                &json!({"schema": 1, "entries": [source_lock_json()]}),
            )
            .unwrap();
        let accounts = ProviderAccounts::new(&store, dir.path().to_path_buf()).unwrap();
        let created = accounts
            .create(
                CreateInput {
                    tenant_id: Some("tenant-a".to_owned()),
                    channel_id: "channel-a".to_owned(),
                    provider: "provider-a".to_owned(),
                    source_lock: source_lock(),
                    pre_enroll_account_id: None,
                },
                "fixture-admin".to_owned(),
                1_000,
            )
            .unwrap();
        let account_id = serde_json::to_value(&created).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let expected_evidence = source_lock_evidence(&source_lock());
        let runner = Arc::new(LoginTestRunner::new());
        runner.push_poll(Ok(json!({"state": "pending", "hint": "scan the code"})));
        runner.push_poll(Ok(json!({
            "state": "done",
            "account": {
                "id": account_id.as_str(),
                "provider": "provider-a",
                "identity": "tenant-identity",
                "secret": {"accessToken": "done-secret-marker"},
                "public": {"name": "runtime-account"},
                "expires_at_ms": 88_000
            }
        })));
        let driver: Arc<dyn ProviderLoginDriver> = Arc::new(RuntimeLoginDriver::for_test(
            registry_with(runner.clone()),
            Duration::from_secs(2),
        ));
        let started = accounts
            .start_login_flow(
                "tenant-a",
                &account_id,
                ActionInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                },
                driver.clone(),
                FlowOptions {
                    now_ms: 1_100,
                    timeout: Duration::from_secs(2),
                },
            )
            .await
            .unwrap();
        let session = match started {
            LoginFlowResult::Challenge(session) => session,
            LoginFlowResult::Authorized(_) => panic!("expected await challenge"),
        };
        let session_json = serde_json::to_value(&session).unwrap();
        let session_id = session_json["id"].as_str().unwrap().to_owned();
        assert_eq!(
            session_json["challenge"]["kind"],
            json!("awaiting_authorization")
        );
        assert_eq!(
            session_json["challenge"]["instructions"],
            json!("Open the provider page")
        );
        assert_eq!(session_json["challenge"]["poll_after_ms"], json!(1500));
        let session_text = session_json.to_string();
        assert!(!session_text.contains("flow-1"));
        assert!(!session_text.contains("done-secret-marker"));
        {
            let seen = runner.seen();
            assert_eq!(seen.len(), 1);
            assert_eq!(seen[0].method, METHOD_LOGIN_START);
            assert!(seen[0].has_cancel);
            assert_eq!(seen[0].params["provider"], json!("provider-a"));
            assert_eq!(seen[0].params["account"], json!(account_id.as_str()));
            assert_eq!(seen[0].params["method"], json!("browser"));
            assert_eq!(seen[0].params["payload"], json!({}));
            assert!(seen[0].params["flow"]
                .as_str()
                .is_some_and(|flow| !flow.is_empty()));
            let context = seen[0].context.as_ref().unwrap();
            assert_eq!(context.tenant_id, "tenant-a");
            assert_eq!(context.account_id, account_id);
            assert_eq!(context.account_generation, 1);
            assert_eq!(
                context.source_lock.as_deref(),
                Some(expected_evidence.as_str())
            );
        }

        let pending = accounts
            .step_login_flow(
                "tenant-a",
                &account_id,
                &session_id,
                StepInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                    action: LoginAction::Poll,
                    form_values: BTreeMap::new(),
                    callback_url: None,
                },
                driver.clone(),
                FlowOptions {
                    now_ms: 1_200,
                    timeout: Duration::from_secs(2),
                },
            )
            .await
            .unwrap();
        let pending_json = match pending {
            LoginFlowResult::Challenge(session) => serde_json::to_value(&session).unwrap(),
            LoginFlowResult::Authorized(_) => panic!("expected pending callback challenge"),
        };
        assert_eq!(
            pending_json["challenge"]["kind"],
            json!("awaiting_callback")
        );
        assert_eq!(
            pending_json["challenge"]["instructions"],
            json!("scan the code")
        );
        assert!(!pending_json.to_string().contains("flow-1"));

        let authorized = accounts
            .step_login_flow(
                "tenant-a",
                &account_id,
                &session_id,
                StepInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                    action: LoginAction::Poll,
                    form_values: BTreeMap::new(),
                    callback_url: None,
                },
                driver,
                FlowOptions {
                    now_ms: 1_300,
                    timeout: Duration::from_secs(2),
                },
            )
            .await
            .unwrap();
        let authorized_json = match authorized {
            LoginFlowResult::Authorized(view) => serde_json::to_value(&view).unwrap(),
            LoginFlowResult::Challenge(_) => panic!("expected authorized account"),
        };
        assert_eq!(authorized_json["status"], json!("active"));
        assert_eq!(authorized_json["generation"], json!(2));
        assert_eq!(authorized_json["revision"], json!(2));
        assert_eq!(authorized_json["credential"]["present"], json!(true));
        assert_eq!(
            authorized_json["credential"]["expires_at_ms"],
            json!(88_000)
        );
        let authorized_text = authorized_json.to_string();
        assert!(!authorized_text.contains("done-secret-marker"));
        assert!(!authorized_text.contains("flow-1"));

        let seen = runner.seen();
        assert_eq!(seen.len(), 3);
        assert_eq!(seen[1].method, METHOD_LOGIN_POLL);
        assert_eq!(seen[1].params, json!({"flow": "flow-1"}));
        assert!(seen[1].has_cancel);
        assert_eq!(
            seen[1].context.as_ref().unwrap().source_lock.as_deref(),
            Some(expected_evidence.as_str())
        );
        assert_eq!(seen[2].method, METHOD_LOGIN_POLL);

        let book = ProviderAccountBook::new(store.clone(), dir.path().to_path_buf());
        let material = book
            .sealed_credential_material_at("tenant-a", &account_id, 2, 1_400)
            .unwrap();
        let record: Value = serde_json::from_str(&material).unwrap();
        assert_eq!(record["id"], json!(account_id.as_str()));
        assert_eq!(record["provider"], json!("provider-a"));
        assert_eq!(record["identity"], json!("tenant-identity"));
        assert_eq!(
            record["secret"],
            json!({"accessToken": "done-secret-marker"})
        );
        assert_eq!(record["public"], json!({"name": "runtime-account"}));
    }

    #[tokio::test]
    async fn runtime_driver_form_submit_uses_login_submit_without_leaking_inputs() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_path_buf()).unwrap());
        store
            .put(
                "plugin_source_locks:v1",
                &json!({"schema": 1, "entries": [source_lock_json()]}),
            )
            .unwrap();
        let accounts = ProviderAccounts::new(&store, dir.path().to_path_buf()).unwrap();
        let created = accounts
            .create(
                CreateInput {
                    tenant_id: Some("tenant-a".to_owned()),
                    channel_id: "channel-a".to_owned(),
                    provider: "provider-a".to_owned(),
                    source_lock: source_lock(),
                    pre_enroll_account_id: None,
                },
                "fixture-admin".to_owned(),
                1_000,
            )
            .unwrap();
        let account_id = serde_json::to_value(&created).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let session = accounts
            .begin_login(
                "tenant-a",
                &account_id,
                BeginInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                    challenge: LoginChallenge {
                        kind: ChallengeKind::Form,
                        instructions: "Enter the one-time code".to_owned(),
                        fields: vec![LoginField {
                            name: "otp".to_owned(),
                            label: "One-time code".to_owned(),
                            secret: true,
                            required: true,
                        }],
                        poll_after_ms: None,
                    },
                    context: "flow-form-1".to_owned(),
                    ttl_ms: 60_000,
                },
                1_100,
            )
            .unwrap();
        let session_id = serde_json::to_value(&session).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let expected_evidence = source_lock_evidence(&source_lock());
        let runner = Arc::new(LoginTestRunner::new());
        runner.push_submit(Ok(json!({
            "state": "done",
            "account": {
                "id": account_id.as_str(),
                "provider": "provider-a",
                "identity": "form-identity",
                "secret": {"accessToken": "form-secret-marker"},
                "public": {"name": "form-account"}
            }
        })));
        let driver: Arc<dyn ProviderLoginDriver> = Arc::new(RuntimeLoginDriver::for_test(
            registry_with(runner.clone()),
            Duration::from_secs(2),
        ));
        let result = accounts
            .step_login_flow(
                "tenant-a",
                &account_id,
                &session_id,
                StepInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                    action: LoginAction::Submit,
                    form_values: BTreeMap::from([("otp".to_owned(), "654321".to_owned())]),
                    callback_url: None,
                },
                driver,
                FlowOptions {
                    now_ms: 1_200,
                    timeout: Duration::from_secs(2),
                },
            )
            .await
            .unwrap();
        let view_json = match result {
            LoginFlowResult::Authorized(view) => serde_json::to_value(&view).unwrap(),
            LoginFlowResult::Challenge(_) => panic!("expected authorized account"),
        };
        assert_eq!(view_json["status"], json!("active"));
        assert_eq!(view_json["generation"], json!(2));
        let view_text = view_json.to_string();
        assert!(!view_text.contains("654321"));
        assert!(!view_text.contains("form-secret-marker"));
        assert!(!view_text.contains("flow-form-1"));

        let seen = runner.seen();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].method, METHOD_LOGIN_SUBMIT);
        assert_eq!(
            seen[0].params,
            json!({
                "flow": "flow-form-1",
                "interaction": null,
                "inputs": {"otp": "654321"},
                "captcha": null
            })
        );
        assert!(seen[0].has_cancel);
        let context = seen[0].context.as_ref().unwrap();
        assert_eq!(context.tenant_id, "tenant-a");
        assert_eq!(context.account_id, account_id);
        assert_eq!(context.account_generation, 1);
        assert_eq!(
            context.source_lock.as_deref(),
            Some(expected_evidence.as_str())
        );

        let book = ProviderAccountBook::new(store.clone(), dir.path().to_path_buf());
        let material = book
            .sealed_credential_material_at("tenant-a", &account_id, 2, 1_300)
            .unwrap();
        let record: Value = serde_json::from_str(&material).unwrap();
        assert_eq!(
            record["secret"],
            json!({"accessToken": "form-secret-marker"})
        );
        assert_eq!(record["identity"], json!("form-identity"));
        assert_eq!(record["public"], json!({"name": "form-account"}));
    }

    #[tokio::test]
    async fn runtime_driver_renew_replaces_token_and_preserves_account_fields() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_path_buf()).unwrap());
        store
            .put(
                "plugin_source_locks:v1",
                &json!({"schema": 1, "entries": [source_lock_json()]}),
            )
            .unwrap();
        let accounts = ProviderAccounts::new(&store, dir.path().to_path_buf()).unwrap();
        let created = accounts
            .create(
                CreateInput {
                    tenant_id: Some("tenant-a".to_owned()),
                    channel_id: "channel-a".to_owned(),
                    provider: "provider-a".to_owned(),
                    source_lock: source_lock(),
                    pre_enroll_account_id: None,
                },
                "fixture-admin".to_owned(),
                1_000,
            )
            .unwrap();
        let account_id = serde_json::to_value(&created).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let session = accounts
            .begin_login(
                "tenant-a",
                &account_id,
                BeginInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                    challenge: LoginChallenge {
                        kind: ChallengeKind::Form,
                        instructions: "Enter the one-time code".to_owned(),
                        fields: vec![LoginField {
                            name: "otp".to_owned(),
                            label: "One-time code".to_owned(),
                            secret: true,
                            required: true,
                        }],
                        poll_after_ms: None,
                    },
                    context: "flow-renew-1".to_owned(),
                    ttl_ms: 60_000,
                },
                1_100,
            )
            .unwrap();
        let session_id = serde_json::to_value(&session).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let expected_evidence = source_lock_evidence(&source_lock());
        let runner = Arc::new(LoginTestRunner::new());
        runner.push_submit(Ok(json!({
            "state": "done",
            "account": {
                "id": account_id.as_str(),
                "provider": "provider-a",
                "identity": "renew-identity",
                "secret": {
                    "accessToken": "old-access-marker",
                    "refreshToken": "keep-refresh-marker"
                },
                "public": {"name": "renew-account"}
            }
        })));
        let driver: Arc<dyn ProviderLoginDriver> = Arc::new(RuntimeLoginDriver::for_test(
            registry_with(runner.clone()),
            Duration::from_secs(2),
        ));
        let activated = accounts
            .step_login_flow(
                "tenant-a",
                &account_id,
                &session_id,
                StepInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                    action: LoginAction::Submit,
                    form_values: BTreeMap::from([("otp".to_owned(), "111111".to_owned())]),
                    callback_url: None,
                },
                driver.clone(),
                FlowOptions {
                    now_ms: 1_200,
                    timeout: Duration::from_secs(2),
                },
            )
            .await
            .unwrap();
        assert!(matches!(activated, LoginFlowResult::Authorized(_)));

        runner.set_refresh(Ok(json!({"token": "renewed-token-marker"})));
        let renewed = accounts
            .renew_flow(
                "tenant-a",
                &account_id,
                ActionInput {
                    expected_revision: 2,
                    actor: "fixture-admin".to_owned(),
                },
                driver,
                FlowOptions {
                    now_ms: 2_000,
                    timeout: Duration::from_secs(2),
                },
            )
            .await
            .unwrap();
        let renewed_json = serde_json::to_value(&renewed).unwrap();
        assert_eq!(renewed_json["status"], json!("active"));
        assert_eq!(renewed_json["generation"], json!(3));
        assert_eq!(renewed_json["revision"], json!(3));
        assert!(!renewed_json.to_string().contains("renewed-token-marker"));

        let seen = runner.seen();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[1].method, METHOD_TOKEN_REFRESH);
        assert_eq!(seen[1].params, json!({"account": account_id.as_str()}));
        assert!(seen[1].has_cancel);
        let context = seen[1].context.as_ref().unwrap();
        assert_eq!(context.tenant_id, "tenant-a");
        assert_eq!(context.account_id, account_id);
        assert_eq!(context.account_generation, 2);
        assert_eq!(
            context.source_lock.as_deref(),
            Some(expected_evidence.as_str())
        );

        let book = ProviderAccountBook::new(store.clone(), dir.path().to_path_buf());
        let material = book
            .sealed_credential_material_at("tenant-a", &account_id, 3, 2_100)
            .unwrap();
        let record: Value = serde_json::from_str(&material).unwrap();
        assert_eq!(record["id"], json!(account_id.as_str()));
        assert_eq!(record["provider"], json!("provider-a"));
        assert_eq!(record["identity"], json!("renew-identity"));
        assert_eq!(record["public"], json!({"name": "renew-account"}));
        assert_eq!(
            record["secret"],
            json!({
                "accessToken": "renewed-token-marker",
                "refreshToken": "keep-refresh-marker"
            })
        );
        assert!(book
            .sealed_credential_material_at("tenant-a", &account_id, 2, 2_100)
            .is_err());
    }

    #[tokio::test]
    async fn runtime_driver_cancel_and_timeout_bridge_to_runtime_cancel_handle() {
        let runner = Arc::new(LoginTestRunner::new());
        runner.wait_for_cancel();
        let driver =
            RuntimeLoginDriver::for_test(registry_with(runner.clone()), Duration::from_secs(2));
        let cancel = CancelSignal::new();
        let trigger = cancel.clone();
        let cancel_task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            trigger.cancel();
        });
        let result = tokio::time::timeout(
            Duration::from_secs(3),
            driver.step_login(LoginDriverStep {
                account: flow_account(),
                context: "flow-cancel-1".to_owned(),
                action: LoginAction::Poll,
                form_values: BTreeMap::new(),
                cancel,
                callback_url: None,
            }),
        )
        .await
        .expect("cancel path must not hang");
        assert!(matches!(result, Ok(DriverStep::Cancelled)));
        cancel_task.await.unwrap();
        assert!(runner.cancel_seen.load(Ordering::SeqCst));
        let seen = runner.seen();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0].method, METHOD_LOGIN_POLL);
        assert!(seen[0].has_cancel);
        assert_eq!(seen[1].method, METHOD_LOGIN_CANCEL);
        assert_eq!(seen[1].params, json!({"flow": "flow-cancel-1"}));

        let pre = CancelSignal::new();
        pre.cancel();
        let before = runner.seen().len();
        let started = driver
            .start_login(LoginDriverStart {
                account: flow_account(),
                cancel: pre.clone(),
            })
            .await;
        assert!(matches!(started, Ok(DriverStep::Cancelled)));
        let renewed = driver
            .renew(RenewalDriverRequest {
                account: flow_account(),
                credential: "raw".to_owned(),
                cancel: pre,
            })
            .await;
        assert!(matches!(renewed, Ok(DriverStep::Cancelled)));
        assert_eq!(runner.seen().len(), before);

        let timeout_runner = Arc::new(LoginTestRunner::new());
        timeout_runner.wait_for_cancel();
        let timeout_driver = RuntimeLoginDriver::for_test(
            registry_with(timeout_runner.clone()),
            Duration::from_millis(40),
        );
        let timed = tokio::time::timeout(
            Duration::from_secs(3),
            timeout_driver.start_login(LoginDriverStart {
                account: flow_account(),
                cancel: CancelSignal::new(),
            }),
        )
        .await
        .expect("timeout path must not hang");
        let error = timed.err().expect("timeout must fail closed");
        assert_eq!(error.code, "timeout");
        assert!(timeout_runner.cancel_seen.load(Ordering::SeqCst));
        let seen = timeout_runner.seen();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].method, METHOD_LOGIN_START);
        assert!(seen[0].has_cancel);
    }

    #[tokio::test]
    async fn runtime_driver_lease_missing_version_digest_and_family_fail_closed() {
        let account = flow_account();
        let missing = RuntimeLoginDriver::for_test(RunnerRegistry::new(), Duration::from_secs(1));
        let error = missing
            .start_login(LoginDriverStart {
                account: account.clone(),
                cancel: CancelSignal::new(),
            })
            .await
            .err()
            .expect("missing runner must fail closed");
        assert_eq!(error.code, "not_ready");
        let error = missing
            .step_login(LoginDriverStep {
                account: account.clone(),
                context: "flow-1".to_owned(),
                action: LoginAction::Poll,
                form_values: BTreeMap::new(),
                cancel: CancelSignal::new(),
                callback_url: None,
            })
            .await
            .err()
            .expect("missing runner must fail closed");
        assert_eq!(error.code, "not_ready");
        let error = missing
            .renew(RenewalDriverRequest {
                account: account.clone(),
                credential: "raw".to_owned(),
                cancel: CancelSignal::new(),
            })
            .await
            .err()
            .expect("missing runner must fail closed");
        assert_eq!(error.code, "not_ready");

        let runner = Arc::new(LoginTestRunner::new());
        let registry = RunnerRegistry::new();
        registry
            .install_and_activate(PLUGIN_ID, "9.9.9", 1, runner.clone())
            .unwrap();
        let driver = RuntimeLoginDriver::for_test(registry, Duration::from_secs(1));
        let error = driver
            .start_login(LoginDriverStart {
                account: account.clone(),
                cancel: CancelSignal::new(),
            })
            .await
            .err()
            .expect("version mismatch must fail closed");
        assert_eq!(error.code, "forbidden");
        assert!(runner.seen().is_empty());

        let wrong_digest = Arc::new(LoginTestRunner::new().with_digest(Some("b".repeat(64))));
        let driver = RuntimeLoginDriver::for_test(
            registry_with(wrong_digest.clone()),
            Duration::from_secs(1),
        );
        let error = driver
            .start_login(LoginDriverStart {
                account: account.clone(),
                cancel: CancelSignal::new(),
            })
            .await
            .err()
            .expect("digest mismatch must fail closed");
        assert_eq!(error.code, "forbidden");
        assert!(wrong_digest.seen().is_empty());

        let no_digest = Arc::new(LoginTestRunner::new().with_digest(None));
        let driver =
            RuntimeLoginDriver::for_test(registry_with(no_digest.clone()), Duration::from_secs(1));
        let error = driver
            .renew(RenewalDriverRequest {
                account: account.clone(),
                credential: "raw".to_owned(),
                cancel: CancelSignal::new(),
            })
            .await
            .err()
            .expect("missing digest must fail closed");
        assert_eq!(error.code, "forbidden");
        assert!(no_digest.seen().is_empty());

        let task = Arc::new(LoginTestRunner::new().with_family(PluginFamily::QuickJsTask));
        let driver =
            RuntimeLoginDriver::for_test(registry_with(task.clone()), Duration::from_secs(1));
        let error = driver
            .step_login(LoginDriverStep {
                account,
                context: "flow-1".to_owned(),
                action: LoginAction::Poll,
                form_values: BTreeMap::new(),
                cancel: CancelSignal::new(),
                callback_url: None,
            })
            .await
            .err()
            .expect("non-provider family must fail closed");
        assert_eq!(error.code, "forbidden");
        assert!(task.seen().is_empty());
    }

    #[tokio::test]
    async fn runtime_driver_omits_oversized_source_lock_evidence_without_bypassing_fences() {
        let mut long_lock = source_lock_json();
        long_lock["id"] = json!("p".repeat(100));
        long_lock["version"] = json!("v".repeat(40));
        let lock: Lock = serde_json::from_value(long_lock).unwrap();
        let evidence = source_lock_evidence(&lock);
        assert!(
            evidence.len() > 256,
            "fixture evidence must exceed the binding limit: {}",
            evidence.len()
        );
        let account = FlowAccount {
            tenant_id: "tenant-a".to_owned(),
            account_id: "account-1".to_owned(),
            channel_id: "channel-a".to_owned(),
            provider: "provider-a".to_owned(),
            source_lock: lock.clone(),
            expected_revision: 1,
            expected_generation: 7,
        };
        let runner = Arc::new(LoginTestRunner::new());
        let registry = RunnerRegistry::new();
        registry
            .install_and_activate(lock.id(), lock.version(), 1, runner.clone())
            .unwrap();
        let driver = RuntimeLoginDriver::for_test(registry, Duration::from_secs(2));
        let started = driver
            .start_login(LoginDriverStart {
                account,
                cancel: CancelSignal::new(),
            })
            .await
            .unwrap();
        assert!(matches!(started, DriverStep::Challenge { .. }));
        let seen = runner.seen();
        assert_eq!(seen.len(), 1);
        let context = seen[0].context.as_ref().unwrap();
        assert_eq!(context.source_lock, None);
        assert_eq!(context.tenant_id, "tenant-a");
        assert_eq!(context.account_id, "account-1");
    }

    #[tokio::test]
    async fn runtime_driver_sanitizes_start_challenge_and_clamps_poll_interval() {
        let runner = Arc::new(LoginTestRunner::new());
        runner.set_start(Ok(json!({
            "flow": "flow-text",
            "url": "",
            "instructions": "line\u{0000}break\nsecond",
            "poll_interval_ms": 0,
            "external_browser": false,
            "allowed_hosts": []
        })));
        let driver =
            RuntimeLoginDriver::for_test(registry_with(runner.clone()), Duration::from_secs(1));
        let step = driver
            .start_login(LoginDriverStart {
                account: flow_account(),
                cancel: CancelSignal::new(),
            })
            .await
            .unwrap();
        match step {
            DriverStep::Challenge { challenge, context } => {
                assert_eq!(context, "flow-text");
                assert_eq!(challenge.kind, ChallengeKind::AwaitingAuthorization);
                assert_eq!(challenge.instructions, "line break\nsecond");
                assert!(challenge.fields.is_empty());
                assert_eq!(challenge.poll_after_ms, None);
            }
            _ => panic!("expected challenge"),
        }

        runner.set_start(Ok(json!({
            "flow": "flow-url",
            "url": "https://example.test/login",
            "instructions": "",
            "poll_interval_ms": 90_000,
            "external_browser": true,
            "allowed_hosts": ["example.test"]
        })));
        let step = driver
            .start_login(LoginDriverStart {
                account: flow_account(),
                cancel: CancelSignal::new(),
            })
            .await
            .unwrap();
        match step {
            DriverStep::Challenge { challenge, context } => {
                assert_eq!(context, "flow-url");
                assert_eq!(
                    challenge.instructions,
                    "Open https://example.test/login to authorize the account."
                );
                assert_eq!(challenge.poll_after_ms, Some(60_000));
            }
            _ => panic!("expected challenge"),
        }

        runner.set_start(Ok(json!({"flow": "", "instructions": "x"})));
        let error = driver
            .start_login(LoginDriverStart {
                account: flow_account(),
                cancel: CancelSignal::new(),
            })
            .await
            .err()
            .expect("empty flow id must fail closed");
        assert_eq!(error.code, "protocol");
    }

    #[tokio::test]
    async fn runtime_driver_failures_never_leak_credentials_or_form_values() {
        let runner = Arc::new(LoginTestRunner::new());
        let driver =
            RuntimeLoginDriver::for_test(registry_with(runner.clone()), Duration::from_secs(1));
        let secret_marker = "credential-leak-marker-7c";
        let form_marker = "form-input-leak-marker-7d";
        runner.push_submit(Err(RuntimeFailure::new(
            "worker_crashed",
            format!("{secret_marker} {form_marker}"),
            true,
        )));
        let error = driver
            .step_login(LoginDriverStep {
                account: flow_account(),
                context: "flow-error-1".to_owned(),
                action: LoginAction::Submit,
                form_values: BTreeMap::from([("otp".to_owned(), form_marker.to_owned())]),
                cancel: CancelSignal::new(),
                callback_url: None,
            })
            .await
            .err()
            .expect("runtime worker failure must fail closed");
        assert_eq!(error.code, "worker_crashed");
        assert!(!error.code.contains(secret_marker));
        assert!(!error.code.contains(form_marker));

        runner.push_poll(Ok(json!({
            "state": "failed",
            "message": format!("{secret_marker} {form_marker}")
        })));
        let failed = driver
            .step_login(LoginDriverStep {
                account: flow_account(),
                context: "flow-error-1".to_owned(),
                action: LoginAction::Poll,
                form_values: BTreeMap::new(),
                cancel: CancelSignal::new(),
                callback_url: None,
            })
            .await
            .unwrap();
        match failed {
            DriverStep::Failed { code } => {
                assert_eq!(code, "login_failed");
                assert!(!code.contains(secret_marker));
                assert!(!code.contains(form_marker));
            }
            _ => panic!("expected failed step"),
        }

        runner.push_poll(Ok(json!({
            "state": "done",
            "account": {
                "id": "someone-else",
                "secret": {"accessToken": secret_marker},
                "public": {}
            }
        })));
        let error = driver
            .step_login(LoginDriverStep {
                account: flow_account(),
                context: "flow-error-1".to_owned(),
                action: LoginAction::Poll,
                form_values: BTreeMap::new(),
                cancel: CancelSignal::new(),
                callback_url: None,
            })
            .await
            .err()
            .expect("mismatched account material must fail closed");
        assert_eq!(error.code, "protocol");
        assert!(!error.code.contains(secret_marker));

        runner.set_start(Ok(json!({"not": "a start result"})));
        let error = driver
            .start_login(LoginDriverStart {
                account: flow_account(),
                cancel: CancelSignal::new(),
            })
            .await
            .err()
            .expect("malformed start result must fail closed");
        assert_eq!(error.code, "protocol");

        runner.set_refresh(Err(RuntimeFailure::new(
            "host_call",
            "renewal-secret-marker detail",
            true,
        )));
        let error = driver
            .renew(RenewalDriverRequest {
                account: flow_account(),
                credential: serde_json::to_string(&json!({
                    "id": "account-1",
                    "provider": "provider-a",
                    "identity": "identity",
                    "secret": {"accessToken": "old-marker"},
                    "public": {}
                }))
                .unwrap(),
                cancel: CancelSignal::new(),
            })
            .await
            .err()
            .expect("renewal failure must fail closed");
        assert_eq!(error.code, "host_call");
        assert!(!error.code.contains("renewal-secret-marker"));

        runner.set_refresh(Ok(json!(null)));
        let error = driver
            .renew(RenewalDriverRequest {
                account: flow_account(),
                credential: "raw-legacy-token".to_owned(),
                cancel: CancelSignal::new(),
            })
            .await
            .err()
            .expect("missing renewal token must fail closed");
        assert_eq!(error.code, "protocol");
    }

    #[tokio::test]
    async fn runtime_driver_interaction_start_submit_and_poll_transitions() {
        let runner = Arc::new(LoginTestRunner::new());
        runner.set_start(Ok(json!({
            "flow": "flow-inter-1",
            "url": "https://example.test/login",
            "instructions": "fallback instructions",
            "poll_interval_ms": 0,
            "external_browser": false,
            "allowed_hosts": [],
            "interaction": interaction_json(
                "interaction-1",
                "Approve sign-in",
                "Enter the verification code",
                vec![
                    text_interaction_field("otp", "One-time code", true, false),
                    json!({
                        "type": "select",
                        "key": "method",
                        "label": "Delivery method",
                        "secret": false,
                        "optional": true,
                        "options": [{"value": "sms", "label": "SMS"}]
                    }),
                ]
            )
        })));
        runner.push_submit(Ok(json!({
            "state": "pending",
            "interaction": interaction_json(
                "interaction-2",
                "Two-factor step",
                "Enter your PIN",
                vec![text_interaction_field("pin", "PIN", true, false)]
            )
        })));
        runner.push_submit(Ok(
            json!({"state": "pending", "hint": "waiting for browser"}),
        ));
        runner.push_poll(Ok(json!({
            "state": "pending",
            "interaction": interaction_json(
                "interaction-3",
                "Final approval",
                "Approve on device",
                vec![text_interaction_field("approve", "Approval code", false, false)]
            )
        })));
        let driver =
            RuntimeLoginDriver::for_test(registry_with(runner.clone()), Duration::from_secs(2));

        let started = driver
            .start_login(LoginDriverStart {
                account: flow_account(),
                cancel: CancelSignal::new(),
            })
            .await
            .unwrap();
        let (challenge, context) = match started {
            DriverStep::Challenge { challenge, context } => (challenge, context),
            _ => panic!("expected interaction challenge"),
        };
        assert_eq!(challenge.kind, ChallengeKind::Form);
        assert_eq!(challenge.poll_after_ms, None);
        assert_eq!(challenge.fields.len(), 2);
        assert_eq!(challenge.fields[0].name, "otp");
        assert_eq!(challenge.fields[0].label, "One-time code");
        assert!(challenge.fields[0].secret);
        assert!(challenge.fields[0].required);
        assert_eq!(challenge.fields[1].name, "method");
        assert!(!challenge.fields[1].secret);
        assert!(!challenge.fields[1].required);
        assert!(challenge.instructions.contains("Approve sign-in"));
        assert!(challenge
            .instructions
            .contains("Enter the verification code"));
        assert!(challenge
            .instructions
            .contains("https://example.test/login"));
        let decoded = decode_login_context(&context).unwrap();
        assert_eq!(decoded.flow, "flow-inter-1");
        assert_eq!(decoded.interaction.as_deref(), Some("interaction-1"));

        let submitted = driver
            .step_login(LoginDriverStep {
                account: flow_account(),
                context: context.clone(),
                action: LoginAction::Submit,
                form_values: BTreeMap::from([
                    ("otp".to_owned(), "123456".to_owned()),
                    ("method".to_owned(), "sms".to_owned()),
                ]),
                callback_url: None,
                cancel: CancelSignal::new(),
            })
            .await
            .unwrap();
        let (second_challenge, second_context) = match submitted {
            DriverStep::Challenge { challenge, context } => (challenge, context),
            _ => panic!("expected second interaction challenge"),
        };
        assert_eq!(second_challenge.kind, ChallengeKind::Form);
        assert_eq!(second_challenge.fields.len(), 1);
        assert_eq!(second_challenge.fields[0].name, "pin");
        let decoded_second = decode_login_context(&second_context).unwrap();
        assert_eq!(decoded_second.flow, "flow-inter-1");
        assert_eq!(decoded_second.interaction.as_deref(), Some("interaction-2"));
        {
            let seen = runner.seen();
            assert_eq!(seen.len(), 2);
            assert_eq!(seen[1].method, METHOD_LOGIN_SUBMIT);
            assert_eq!(seen[1].params["flow"], json!("flow-inter-1"));
            assert_eq!(seen[1].params["interaction"], json!("interaction-1"));
            assert_eq!(
                seen[1].params["inputs"],
                json!({"otp": "123456", "method": "sms"})
            );
            assert_eq!(seen[1].params["captcha"], Value::Null);
        }

        let callback_wait = driver
            .step_login(LoginDriverStep {
                account: flow_account(),
                context: second_context,
                action: LoginAction::Submit,
                form_values: BTreeMap::from([("pin".to_owned(), "999999".to_owned())]),
                callback_url: None,
                cancel: CancelSignal::new(),
            })
            .await
            .unwrap();
        let (wait_challenge, wait_context) = match callback_wait {
            DriverStep::Challenge { challenge, context } => (challenge, context),
            _ => panic!("expected awaiting callback challenge"),
        };
        assert_eq!(wait_challenge.kind, ChallengeKind::AwaitingCallback);
        let decoded_wait = decode_login_context(&wait_context).unwrap();
        assert_eq!(decoded_wait.flow, "flow-inter-1");
        assert_eq!(decoded_wait.interaction.as_deref(), Some("interaction-2"));

        let polled = driver
            .step_login(LoginDriverStep {
                account: flow_account(),
                context: wait_context,
                action: LoginAction::Poll,
                form_values: BTreeMap::new(),
                callback_url: None,
                cancel: CancelSignal::new(),
            })
            .await
            .unwrap();
        match polled {
            DriverStep::Challenge { challenge, context } => {
                assert_eq!(challenge.kind, ChallengeKind::Form);
                assert_eq!(challenge.fields[0].name, "approve");
                let decoded_poll = decode_login_context(&context).unwrap();
                assert_eq!(decoded_poll.flow, "flow-inter-1");
                assert_eq!(decoded_poll.interaction.as_deref(), Some("interaction-3"));
            }
            _ => panic!("expected polled interaction challenge"),
        }
        let seen = runner.seen();
        assert_eq!(seen.len(), 4);
        assert_eq!(seen[2].method, METHOD_LOGIN_SUBMIT);
        assert_eq!(seen[2].params["interaction"], json!("interaction-2"));
        assert_eq!(seen[3].method, METHOD_LOGIN_POLL);
        assert_eq!(seen[3].params, json!({"flow": "flow-inter-1"}));
    }

    #[tokio::test]
    async fn runtime_driver_interaction_challenge_validates_keys_and_clamps_text() {
        let runner = Arc::new(LoginTestRunner::new());
        runner.set_start(Ok(json!({
            "flow": "flow-invalid-key",
            "interaction": interaction_json(
                "i-bad",
                "Title",
                "Message",
                vec![text_interaction_field("Bad-Key", "Bad", false, false)]
            )
        })));
        let driver =
            RuntimeLoginDriver::for_test(registry_with(runner.clone()), Duration::from_secs(1));
        let error = driver
            .start_login(LoginDriverStart {
                account: flow_account(),
                cancel: CancelSignal::new(),
            })
            .await
            .err()
            .expect("invalid interaction key must fail closed");
        assert_eq!(error.code, "protocol");

        let long_title = "T".repeat(200);
        let long_message = "M".repeat(900);
        let long_label = "L".repeat(200);
        runner.set_start(Ok(json!({
            "flow": "flow-long-label",
            "interaction": interaction_json(
                "i-long",
                long_title.as_str(),
                long_message.as_str(),
                vec![text_interaction_field(
                    "otp",
                    long_label.as_str(),
                    true,
                    false
                )]
            )
        })));
        let step = driver
            .start_login(LoginDriverStart {
                account: flow_account(),
                cancel: CancelSignal::new(),
            })
            .await
            .unwrap();
        match step {
            DriverStep::Challenge { challenge, context } => {
                assert_eq!(challenge.kind, ChallengeKind::Form);
                assert_eq!(challenge.instructions.chars().count(), 1024);
                assert_eq!(challenge.fields[0].label.chars().count(), 128);
                let decoded = decode_login_context(&context).unwrap();
                assert_eq!(decoded.flow, "flow-long-label");
                assert_eq!(decoded.interaction.as_deref(), Some("i-long"));
            }
            _ => panic!("expected interaction challenge"),
        }

        runner.set_start(Ok(json!({
            "flow": "flow-bad-interaction",
            "interaction": {"id": "", "title": "x"}
        })));
        let error = driver
            .start_login(LoginDriverStart {
                account: flow_account(),
                cancel: CancelSignal::new(),
            })
            .await
            .err()
            .expect("malformed interaction must fail closed");
        assert_eq!(error.code, "protocol");
    }

    #[tokio::test]
    async fn runtime_driver_callback_url_validation_and_login_callback_flow() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_path_buf()).unwrap());
        store
            .put(
                "plugin_source_locks:v1",
                &json!({"schema": 1, "entries": [source_lock_json()]}),
            )
            .unwrap();
        let accounts = ProviderAccounts::new(&store, dir.path().to_path_buf()).unwrap();
        let created = accounts
            .create(
                CreateInput {
                    tenant_id: Some("tenant-a".to_owned()),
                    channel_id: "channel-a".to_owned(),
                    provider: "provider-a".to_owned(),
                    source_lock: source_lock(),
                    pre_enroll_account_id: None,
                },
                "fixture-admin".to_owned(),
                1_000,
            )
            .unwrap();
        let account_id = serde_json::to_value(&created).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let expected_evidence = source_lock_evidence(&source_lock());
        let session = accounts
            .begin_login(
                "tenant-a",
                &account_id,
                BeginInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                    challenge: LoginChallenge {
                        kind: ChallengeKind::AwaitingCallback,
                        instructions: "Complete authorization in the browser".to_owned(),
                        fields: Vec::new(),
                        poll_after_ms: None,
                    },
                    context: "flow-cb-1".to_owned(),
                    ttl_ms: 60_000,
                },
                1_100,
            )
            .unwrap();
        let session_id = serde_json::to_value(&session).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let runner = Arc::new(LoginTestRunner::new());
        runner.push_callback(Ok(json!({
            "state": "done",
            "account": {
                "id": account_id.as_str(),
                "provider": "provider-a",
                "identity": "cb-identity",
                "secret": {"accessToken": "cb-secret-marker"},
                "public": {"name": "cb-account"}
            }
        })));
        let driver: Arc<dyn ProviderLoginDriver> = Arc::new(RuntimeLoginDriver::for_test(
            registry_with(runner.clone()),
            Duration::from_secs(2),
        ));
        let url = "https://app.example/callback?code=cb-code-marker&state=flow-cb-1";
        let result = accounts
            .step_login_flow(
                "tenant-a",
                &account_id,
                &session_id,
                StepInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                    action: LoginAction::Callback,
                    form_values: BTreeMap::new(),
                    callback_url: Some(url.to_owned()),
                },
                driver.clone(),
                FlowOptions {
                    now_ms: 1_200,
                    timeout: Duration::from_secs(2),
                },
            )
            .await
            .unwrap();
        let view_json = match result {
            LoginFlowResult::Authorized(view) => serde_json::to_value(&view).unwrap(),
            LoginFlowResult::Challenge(_) => panic!("expected authorized account"),
        };
        assert_eq!(view_json["status"], json!("active"));
        assert_eq!(view_json["generation"], json!(2));
        let view_text = view_json.to_string();
        assert!(!view_text.contains("cb-code-marker"));
        assert!(!view_text.contains(url));
        assert!(!view_text.contains("cb-secret-marker"));
        let seen = runner.seen();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].method, METHOD_LOGIN_CALLBACK);
        assert_eq!(
            seen[0].params,
            json!({"flow": "flow-cb-1", "code": "cb-code-marker", "url": url})
        );
        assert!(seen[0].has_cancel);
        let context = seen[0].context.as_ref().unwrap();
        assert_eq!(context.tenant_id, "tenant-a");
        assert_eq!(context.account_id, account_id);
        assert_eq!(context.account_generation, 1);
        assert_eq!(
            context.source_lock.as_deref(),
            Some(expected_evidence.as_str())
        );
        let book = ProviderAccountBook::new(store.clone(), dir.path().to_path_buf());
        let material = book
            .sealed_credential_material_at("tenant-a", &account_id, 2, 1_300)
            .unwrap();
        let record: Value = serde_json::from_str(&material).unwrap();
        assert_eq!(record["secret"], json!({"accessToken": "cb-secret-marker"}));

        // Input validation rejects malformed callbacks before any runner call.
        let other = accounts
            .create(
                CreateInput {
                    tenant_id: Some("tenant-a".to_owned()),
                    channel_id: "channel-a".to_owned(),
                    provider: "provider-a".to_owned(),
                    source_lock: source_lock(),
                    pre_enroll_account_id: None,
                },
                "fixture-admin".to_owned(),
                1_400,
            )
            .unwrap();
        let other_id = serde_json::to_value(&other).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let other_session = accounts
            .begin_login(
                "tenant-a",
                &other_id,
                BeginInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                    challenge: LoginChallenge {
                        kind: ChallengeKind::AwaitingCallback,
                        instructions: "Complete authorization in the browser".to_owned(),
                        fields: Vec::new(),
                        poll_after_ms: None,
                    },
                    context: "flow-cb-2".to_owned(),
                    ttl_ms: 60_000,
                },
                1_500,
            )
            .unwrap();
        let other_session_id = serde_json::to_value(&other_session).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let seen_before = runner.seen().len();
        let bad_marker = "callback-input-marker-zz";
        for callback in [
            None,
            Some(String::new()),
            Some(format!(
                "https://app.example/cb?code={bad_marker}&state=other-flow"
            )),
            Some(format!(
                "https://app.example/cb?code={bad_marker}&state=flow-cb-2&state=flow-cb-2"
            )),
            Some(format!(
                "http://evil.example/cb?code={bad_marker}&state=flow-cb-2"
            )),
            Some(format!(
                "javascript:alert(1)?code={bad_marker}&state=flow-cb-2"
            )),
            Some("https://app.example/cb?state=flow-cb-2".to_owned()),
        ] {
            let error = accounts
                .step_login_flow(
                    "tenant-a",
                    &other_id,
                    &other_session_id,
                    StepInput {
                        expected_revision: 1,
                        actor: "fixture-admin".to_owned(),
                        action: LoginAction::Callback,
                        form_values: BTreeMap::new(),
                        callback_url: callback,
                    },
                    driver.clone(),
                    FlowOptions {
                        now_ms: 1_600,
                        timeout: Duration::from_secs(2),
                    },
                )
                .await
                .err()
                .expect("invalid callback input must be refused");
            assert!(matches!(error, FlowError::Refusal(Refusal::Input)));
            assert!(!format!("{error:?}").contains(bad_marker));
        }
        let with_values = accounts
            .step_login_flow(
                "tenant-a",
                &other_id,
                &other_session_id,
                StepInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                    action: LoginAction::Callback,
                    form_values: BTreeMap::from([("otp".to_owned(), "1".to_owned())]),
                    callback_url: Some("https://app.example/cb?code=x&state=flow-cb-2".to_owned()),
                },
                driver.clone(),
                FlowOptions {
                    now_ms: 1_610,
                    timeout: Duration::from_secs(2),
                },
            )
            .await
            .err()
            .expect("callback must reject form values");
        assert!(matches!(with_values, FlowError::Refusal(Refusal::Input)));

        // Callback is only valid while the session awaits a callback, not a form.
        let form_account = accounts
            .create(
                CreateInput {
                    tenant_id: Some("tenant-a".to_owned()),
                    channel_id: "channel-a".to_owned(),
                    provider: "provider-a".to_owned(),
                    source_lock: source_lock(),
                    pre_enroll_account_id: None,
                },
                "fixture-admin".to_owned(),
                1_620,
            )
            .unwrap();
        let form_id = serde_json::to_value(&form_account).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let form_session = accounts
            .begin_login(
                "tenant-a",
                &form_id,
                BeginInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                    challenge: LoginChallenge {
                        kind: ChallengeKind::Form,
                        instructions: "Enter the code".to_owned(),
                        fields: vec![LoginField {
                            name: "otp".to_owned(),
                            label: "One-time code".to_owned(),
                            secret: true,
                            required: true,
                        }],
                        poll_after_ms: None,
                    },
                    context: "flow-form-cb".to_owned(),
                    ttl_ms: 60_000,
                },
                1_630,
            )
            .unwrap();
        let form_session_id = serde_json::to_value(&form_session).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let wrong_phase = accounts
            .step_login_flow(
                "tenant-a",
                &form_id,
                &form_session_id,
                StepInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                    action: LoginAction::Callback,
                    form_values: BTreeMap::new(),
                    callback_url: Some(
                        "https://app.example/cb?code=x&state=flow-form-cb".to_owned(),
                    ),
                },
                driver,
                FlowOptions {
                    now_ms: 1_640,
                    timeout: Duration::from_secs(2),
                },
            )
            .await
            .err()
            .expect("callback in form phase must be refused");
        assert!(matches!(wrong_phase, FlowError::Refusal(Refusal::Input)));
        assert_eq!(runner.seen().len(), seen_before);
    }

    #[tokio::test]
    async fn runtime_driver_callback_pure_code_loopback_pending_and_failed() {
        let runner = Arc::new(LoginTestRunner::new());
        runner.push_callback(Ok(json!({
            "state": "done",
            "account": {
                "id": "account-1",
                "provider": "provider-a",
                "identity": "direct-cb-identity",
                "secret": {"accessToken": "direct-cb-secret"},
                "public": {}
            }
        })));
        runner.push_callback(Ok(json!({
            "state": "pending",
            "interaction": interaction_json(
                "cb-interaction",
                "Next step",
                "Provide the callback code",
                vec![text_interaction_field("code", "Code", true, false)]
            )
        })));
        runner.push_callback(Ok(json!({
            "state": "failed",
            "message": "direct-cb-secret-marker callback-code-marker"
        })));
        let expected_evidence = source_lock_evidence(&source_lock());
        let driver =
            RuntimeLoginDriver::for_test(registry_with(runner.clone()), Duration::from_secs(2));

        let authorized = driver
            .step_login(LoginDriverStep {
                account: flow_account(),
                context: "flow-direct-cb".to_owned(),
                action: LoginAction::Callback,
                form_values: BTreeMap::new(),
                callback_url: Some("plain-code-marker".to_owned()),
                cancel: CancelSignal::new(),
            })
            .await
            .unwrap();
        assert!(matches!(authorized, DriverStep::Authorized { .. }));

        let loopback_url =
            "http://127.0.0.1:1455/callback?code=loop-code-marker&state=flow-direct-cb";
        let pending = driver
            .step_login(LoginDriverStep {
                account: flow_account(),
                context: "flow-direct-cb".to_owned(),
                action: LoginAction::Callback,
                form_values: BTreeMap::new(),
                callback_url: Some(loopback_url.to_owned()),
                cancel: CancelSignal::new(),
            })
            .await
            .unwrap();
        match pending {
            DriverStep::Challenge { challenge, context } => {
                assert_eq!(challenge.kind, ChallengeKind::Form);
                assert_eq!(challenge.fields[0].name, "code");
                let decoded = decode_login_context(&context).unwrap();
                assert_eq!(decoded.flow, "flow-direct-cb");
                assert_eq!(decoded.interaction.as_deref(), Some("cb-interaction"));
            }
            _ => panic!("expected pending interaction challenge"),
        }

        let failed = driver
            .step_login(LoginDriverStep {
                account: flow_account(),
                context: "flow-direct-cb".to_owned(),
                action: LoginAction::Callback,
                form_values: BTreeMap::new(),
                callback_url: Some("plain-code-marker".to_owned()),
                cancel: CancelSignal::new(),
            })
            .await
            .unwrap();
        match failed {
            DriverStep::Failed { code } => {
                assert_eq!(code, "login_failed");
                assert!(!code.contains("direct-cb-secret-marker"));
                assert!(!code.contains("callback-code-marker"));
            }
            _ => panic!("expected failed callback step"),
        }

        let seen_before = runner.seen().len();
        let error = driver
            .step_login(LoginDriverStep {
                account: flow_account(),
                context: "flow-direct-cb".to_owned(),
                action: LoginAction::Callback,
                form_values: BTreeMap::new(),
                callback_url: Some(
                    "https://app.example/cb?code=callback-error-marker&state=wrong-state"
                        .to_owned(),
                ),
                cancel: CancelSignal::new(),
            })
            .await
            .err()
            .expect("mismatched callback state must fail closed");
        assert_eq!(error.code, "invalid_request");
        assert!(!error.code.contains("callback-error-marker"));
        assert_eq!(runner.seen().len(), seen_before);

        let seen = runner.seen();
        assert_eq!(seen.len(), 3);
        assert_eq!(seen[0].method, METHOD_LOGIN_CALLBACK);
        assert_eq!(
            seen[0].params,
            json!({"flow": "flow-direct-cb", "code": "plain-code-marker", "url": "plain-code-marker"})
        );
        let context = seen[0].context.as_ref().unwrap();
        assert_eq!(context.tenant_id, "tenant-a");
        assert_eq!(context.account_id, "account-1");
        assert_eq!(context.account_generation, 7);
        assert_eq!(
            context.source_lock.as_deref(),
            Some(expected_evidence.as_str())
        );
        assert_eq!(seen[1].method, METHOD_LOGIN_CALLBACK);
        assert_eq!(
            seen[1].params,
            json!({
                "flow": "flow-direct-cb",
                "code": "loop-code-marker",
                "url": loopback_url
            })
        );
        assert_eq!(seen[2].method, METHOD_LOGIN_CALLBACK);
    }
}
