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

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Map, Value};
use uuid::Uuid;

#[cfg(test)]
use super::provider_accounts::LoginStartOptions;
use super::provider_accounts::{
    credential_expiry_ms, decode_login_context, encode_login_context,
    encode_login_context_with_sms, parse_callback_input, source_lock_evidence, CancelSignal,
    ChallengeKind, CredentialMaterial, DriverError, DriverStep, FlowAccount, ImportDriverRequest,
    ImportSource, LoginAction, LoginCallbackInput, LoginCaptchaChallenge, LoginChallenge,
    LoginDriverStart, LoginDriverStep, LoginField, LoginFieldOption, LoginFileSpec,
    LoginManagedStep, LoginMethodInfo, LoginMethodKind, LoginMethodPrompt, LoginMethodsRequest,
    LoginPromptsRequest, LoginQrChallenge, LoginSmsConfig, LoginSmsCountryCode, LoginSmsState,
    ProviderLoginDriver, RenewalDriverRequest,
};
use super::source_match::source_locks::Lock;
use crate::plugin_runtime::auth::{
    parse_login_interaction, ProviderLoginInteraction, METHOD_ACCOUNT_NORMALIZE,
    METHOD_LOGIN_CALLBACK, METHOD_LOGIN_CANCEL, METHOD_LOGIN_POLL, METHOD_LOGIN_START,
    METHOD_LOGIN_SUBMIT, METHOD_TOKEN_REFRESH,
};
use crate::plugin_runtime::{
    build_runtime_account_record, failure_code, global_registry, invoke_provider_auth,
    parse_login_poll, parse_login_start, parse_provider_http_metadata, CancelHandle, PinnedLease,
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
const MAX_SMS_COUNTRY_CODES: usize = 32;
const MAX_SMS_TICKET_BYTES: usize = 8 * 1024;
const MAX_LOGIN_METHODS: usize = 16;
const MAX_LOGIN_PROMPTS: usize = 32;
const SMS_MAX_VERIFY_ATTEMPTS: u8 = 5;
const METHOD_ADMIN_ACTION: &str = "admin.action";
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
        self.run_auth_call_raw(account, lease, method, params, cancel, cancel_flow)
            .await
            .map_err(|failure| classify_provider_failure(&failure))
    }

    async fn run_auth_call_raw(
        &self,
        account: &FlowAccount,
        lease: &PinnedLease,
        method: &str,
        params: Value,
        cancel: &CancelSignal,
        cancel_flow: Option<&str>,
    ) -> Result<Option<ProviderAuthOutcome>, crate::plugin_runtime::RuntimeFailure> {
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
                    super::login_loopback::forget_flow(flow);
                    self.best_effort_login_cancel(lease, &binding, flow).await;
                }
                return Ok(None);
            }
            _ = tokio::time::sleep(self.timeout) => {
                runtime_cancel.cancel();
                let _ = tokio::time::timeout(CANCEL_ACK_TIMEOUT, invoke.as_mut()).await;
                return Err(crate::plugin_runtime::RuntimeFailure::new(
                    failure_code::TIMEOUT,
                    "timeout",
                    true,
                ));
            }
            result = invoke.as_mut() => result,
        };
        match result {
            Ok(outcome) => Ok(Some(outcome)),
            Err(failure) if failure.code == failure_code::CANCELLED => Ok(None),
            Err(failure) => Err(failure),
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

/// Map a runtime failure to a driver error. Structured `provider_http:<json>`
/// errors (v3.7.4 error envelope) are classified by provider code/status so a
/// plugin 400 becomes `invalid_request` instead of `host_call`.
fn classify_provider_failure(failure: &crate::plugin_runtime::RuntimeFailure) -> DriverError {
    if let Some(metadata) = parse_provider_http_metadata(&failure.code) {
        if let Some(code) = metadata.code.as_deref() {
            let mapped = driver_code(code);
            if mapped != "login_failed" {
                return DriverError::new(mapped);
            }
        }
        let mapped = match metadata.status {
            400 | 404 | 422 => "invalid_request",
            401 => "invalid_credentials",
            403 => "upstream_denied",
            408 | 429 | 500..=599 => "upstream_unavailable",
            _ => "login_failed",
        };
        return DriverError::new(mapped);
    }
    DriverError::new(driver_code(&failure.code))
}

/// Detects legacy WASM provider plugins that do not implement
/// `admin.action("auth.methods")` (aligned with Agent2API `plugin_host/rpc.rs`).
/// Network, auth, trap, protocol and readiness errors are never swallowed.
fn is_unimplemented_auth_methods(failure: &crate::plugin_runtime::RuntimeFailure) -> bool {
    if failure.code == "unsupported" {
        return true;
    }
    let http_status = parse_provider_http_metadata(&failure.code).map(|meta| meta.status);
    if http_status == Some(501) {
        return true;
    }
    let msg = failure.message.to_lowercase();
    let has_marker = [
        "没有实现管理动作",
        "不认识管理动作",
        "不支持管理动作",
        "unknown action",
        "unsupported action",
        "not implemented",
        "method not found",
        "unimplemented",
    ]
    .iter()
    .any(|marker| msg.contains(marker));
    if !has_marker {
        return false;
    }
    msg.contains("auth.methods")
        || msg.contains("admin.action")
        || matches!(http_status, Some(404 | 500 | 501))
        || failure.code == failure_code::HOST_CALL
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

fn now_ms() -> u64 {
    u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(0)
}

fn sms_step() -> String {
    format!("step_{}", Uuid::new_v4().simple())
}

fn sms_instructions(config: &LoginSmsConfig) -> String {
    let label = sanitize_text(&config.phone_label, MAX_INSTRUCTIONS_CHARS);
    let label = if label.is_empty() {
        "phone number".to_owned()
    } else {
        label
    };
    format!("Sign in with SMS using {label}.")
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

fn challenge_instructions(instructions: &str, url: &str, allowed_hosts: &[String]) -> String {
    let text = sanitize_text(instructions, MAX_INSTRUCTIONS_CHARS);
    if !text.is_empty() {
        // Device grants may provide a short code in the instructions and a
        // separate verification URL. Preserve the complete link as inert text;
        // never append a query, fragment, user info or a truncated URL.
        let fits = text.chars().count() + 1 + url.chars().count() <= MAX_INSTRUCTIONS_CHARS;
        if fits
            && !text.contains(url)
            && !url.chars().any(char::is_whitespace)
            && !url.chars().any(char::is_control)
            && url::Url::parse(url).is_ok_and(|target| {
                target.scheme() == "https"
                    && target.username().is_empty()
                    && target.password().is_none()
                    && target.query().is_none()
                    && target.fragment().is_none()
                    && target.port().is_none()
                    && target.host_str().is_some_and(|host| {
                        allowed_hosts
                            .iter()
                            .any(|allowed| host.eq_ignore_ascii_case(allowed))
                    })
            })
        {
            return format!("{text}\n{url}");
        }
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
fn safe_challenge_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if (trimmed.starts_with("https://")
        || trimmed.starts_with("http://127.0.0.1")
        || trimmed.starts_with("http://localhost"))
        && trimmed.len() <= 2048
        && !trimmed.chars().any(char::is_control)
    {
        Some(trimmed.to_owned())
    } else {
        None
    }
}

fn parse_callback_input_opt(value: Option<&Value>) -> Option<LoginCallbackInput> {
    match value.and_then(Value::as_str) {
        Some("code") => Some(LoginCallbackInput::Code),
        Some("url") => Some(LoginCallbackInput::Url),
        _ => None,
    }
}

/// Strictly validates a captcha challenge object using `"type"` (NOT legacy `"kind"`).
/// Invalid/unknown shapes return `None` so callers keep the method disabled without
/// projecting unvalidated upstream config fields.
fn parse_captcha_challenge(value: &Value) -> Option<LoginCaptchaChallenge> {
    let obj = value.as_object()?;
    let kind = obj.get("type").and_then(Value::as_str)?.trim();
    if !matches!(kind, "geetest" | "alicom4" | "aliyun" | "external") {
        return None;
    }
    let config = match obj.get("config") {
        Some(Value::Object(cfg)) => Value::Object(cfg.clone()),
        _ => {
            let mut copy = Map::new();
            for (k, v) in obj {
                if k != "type" {
                    copy.insert(k.clone(), v.clone());
                }
            }
            Value::Object(copy)
        }
    };
    let parsed = LoginCaptchaChallenge {
        kind: kind.to_owned(),
        config,
    };
    parsed.valid().then_some(parsed)
}

fn render_qr_svg(text: &str) -> Option<String> {
    if text.is_empty() || text.len() > 450 {
        return None;
    }
    let code = qrcode::QrCode::new(text.as_bytes()).ok()?;
    let svg = code
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(220, 220)
        .dark_color(qrcode::render::svg::Color("#111827"))
        .light_color(qrcode::render::svg::Color("#ffffff"))
        .build();
    (svg.len() <= 64 * 1024 && svg.starts_with("<svg")).then_some(svg)
}

fn parse_qr_challenge(value: &Value) -> Option<LoginQrChallenge> {
    let obj = value.as_object()?;
    let text = obj
        .get("text")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 2048 && !s.contains('\0'))
        .map(ToOwned::to_owned);
    let image_data_url = obj
        .get("imageDataUrl")
        .or_else(|| obj.get("image_data_url"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|u| {
            u.len() <= 192 * 1024
                && (u.starts_with("data:image/png;base64,")
                    || u.starts_with("data:image/jpeg;base64,")
                    || u.starts_with("data:image/webp;base64,"))
        })
        .map(ToOwned::to_owned);
    let svg = text.as_deref().and_then(render_qr_svg);
    let url = obj
        .get("url")
        .and_then(Value::as_str)
        .and_then(safe_challenge_url);
    let hint = obj
        .get("hint")
        .and_then(Value::as_str)
        .map(|s| sanitize_text(s, 512))
        .filter(|s| !s.is_empty());
    let qr = LoginQrChallenge {
        text,
        image_data_url,
        svg,
        url,
        hint,
    };
    qr.valid().then_some(qr)
}

fn parse_managed_step(value: &Value) -> Option<LoginManagedStep> {
    let obj = value.as_object()?;
    let state = obj.get("state").and_then(Value::as_str)?.trim();
    if !matches!(
        state,
        "preparing" | "ready" | "processing" | "saving" | "saved" | "unconfirmed"
    ) {
        return None;
    }
    let remaining_ms = obj
        .get("remainingMs")
        .or_else(|| obj.get("remaining_ms"))
        .and_then(Value::as_u64);
    let message = obj
        .get("message")
        .and_then(Value::as_str)
        .map(|s| sanitize_text(s, 512))
        .filter(|s| !s.is_empty());
    let can_save = obj
        .get("canSave")
        .or_else(|| obj.get("can_save"))
        .and_then(Value::as_bool)
        .unwrap_or(state == "ready");
    let step = LoginManagedStep {
        state: state.to_owned(),
        remaining_ms,
        message,
        can_save,
    };
    step.valid().then_some(step)
}

/// protocol error.
fn interaction_challenge(
    flow: &str,
    interaction: &ProviderLoginInteraction,
    raw_interaction: Option<&Value>,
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
        let mut options = Vec::new();
        if field.kind == "select" {
            let mut values = HashSet::new();
            for option in &field.options {
                if option.value.is_empty()
                    || option.value.len() > 1024
                    || option.value.chars().any(char::is_control)
                    || !values.insert(option.value.as_str())
                {
                    return Err(DriverError::new("protocol"));
                }
                options.push(LoginFieldOption {
                    value: option.value.clone(),
                    label: sanitize_field_label(&option.label, &option.value),
                });
            }
            if options.is_empty() {
                return Err(DriverError::new("protocol"));
            }
        }
        fields.push(LoginField {
            name: key.to_owned(),
            label: sanitize_field_label(&field.label, key),
            secret: field.secret,
            required: !field.optional,
            options,
        });
    }
    let qr = raw_interaction
        .and_then(|v| v.get("qr"))
        .filter(|v| !v.is_null())
        .and_then(parse_qr_challenge);
    let captcha = raw_interaction
        .and_then(|v| v.get("captcha"))
        .filter(|v| !v.is_null())
        .and_then(parse_captcha_challenge);
    let managed = raw_interaction
        .and_then(|v| v.get("managed"))
        .filter(|v| !v.is_null())
        .and_then(parse_managed_step);
    let kind = if managed.is_some() && fields.is_empty() {
        ChallengeKind::Managed
    } else if qr.is_some() && fields.is_empty() {
        ChallengeKind::Qr
    } else if !fields.is_empty() || captcha.is_some() {
        ChallengeKind::Form
    } else {
        ChallengeKind::AwaitingAuthorization
    };
    let instructions =
        interaction_instructions(&interaction.title, &interaction.message, url, hint);
    let auth_url = safe_challenge_url(url);
    let safe_hint = hint
        .map(|s| sanitize_text(s, MAX_INSTRUCTIONS_CHARS))
        .filter(|s| !s.is_empty());
    let poll_after_ms = if matches!(kind, ChallengeKind::Qr | ChallengeKind::Managed) {
        Some(1500)
    } else {
        None
    };
    let context = encode_login_context(flow, Some(interaction.id.as_str()));
    Ok((
        LoginChallenge {
            kind,
            instructions,
            fields,
            poll_after_ms,
            sms: None,
            auth_url,
            user_code: None,
            callback_input: None,
            qr,
            captcha,
            managed,
            retryable: None,
            hint: safe_hint,
            next_url: None,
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
    let raw = &outcome.result;
    match parse_login_poll(raw).map_err(|failure| DriverError::new(driver_code(&failure.code)))? {
        ProviderLoginPoll::Pending { hint } => {
            if let Some(value) = raw.get("interaction").filter(|value| !value.is_null()) {
                let interaction = parse_login_interaction(value)
                    .map_err(|failure| DriverError::new(driver_code(&failure.code)))?;
                let (challenge, context) =
                    interaction_challenge(flow, &interaction, Some(value), "", hint.as_deref())?;
                return Ok(DriverStep::Challenge { challenge, context });
            }
            let instructions = hint
                .as_deref()
                .map(|text| sanitize_text(text, MAX_INSTRUCTIONS_CHARS))
                .filter(|text| !text.is_empty())
                .unwrap_or_else(|| "Waiting for upstream authorization.".to_owned());
            let qr = raw
                .get("qr")
                .filter(|v| !v.is_null())
                .and_then(parse_qr_challenge);
            let captcha = raw
                .get("captcha")
                .filter(|v| !v.is_null())
                .and_then(parse_captcha_challenge);
            let managed = raw
                .get("managed")
                .filter(|v| !v.is_null())
                .and_then(parse_managed_step);
            let next_url = raw
                .get("nextUrl")
                .or_else(|| raw.get("next_url"))
                .and_then(Value::as_str)
                .and_then(safe_challenge_url);
            let auth_url = raw
                .get("authUrl")
                .or_else(|| raw.get("url"))
                .and_then(Value::as_str)
                .and_then(safe_challenge_url);
            let user_code = raw
                .get("userCode")
                .or_else(|| raw.get("user_code"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
                .map(ToOwned::to_owned);
            let callback_input = parse_callback_input_opt(
                raw.get("callbackInput")
                    .or_else(|| raw.get("callback_input")),
            );
            let retryable = raw.get("retryable").and_then(Value::as_bool);
            let safe_hint = hint
                .as_deref()
                .map(|text| sanitize_text(text, MAX_INSTRUCTIONS_CHARS))
                .filter(|text| !text.is_empty());
            let kind = if managed.is_some() {
                ChallengeKind::Managed
            } else if qr.is_some() {
                ChallengeKind::Qr
            } else if captcha.is_some() {
                ChallengeKind::Form
            } else {
                ChallengeKind::AwaitingCallback
            };
            let poll_after_ms = if matches!(kind, ChallengeKind::Qr | ChallengeKind::Managed) {
                Some(1500)
            } else {
                raw.get("pollIntervalMs")
                    .or_else(|| raw.get("poll_interval_ms"))
                    .and_then(Value::as_u64)
                    .filter(|ms| *ms > 0)
                    .map(|ms| ms.min(u64::from(MAX_POLL_AFTER_MS)) as u32)
            };
            Ok(DriverStep::Challenge {
                challenge: LoginChallenge {
                    kind,
                    instructions,
                    fields: Vec::new(),
                    poll_after_ms,
                    sms: None,
                    auth_url,
                    user_code,
                    callback_input,
                    qr,
                    captcha,
                    managed,
                    retryable,
                    hint: safe_hint,
                    next_url,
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
    let expires_at_ms = credential_expiry_ms(materials);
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

fn normalized_credential_from_secret(
    account: &FlowAccount,
    existing: &str,
    secret: Value,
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

/// Merges a refreshed token into the existing normalized account record,
/// preserving public/identity and unrelated secret fields (for example
/// refresh tokens). Legacy raw credentials are upgraded into a normalized
/// record instead of failing the renewal.
fn renewed_credential(
    account: &FlowAccount,
    existing: &str,
    token: &str,
) -> Result<CredentialMaterial, DriverError> {
    let mut secret = serde_json::from_str::<Value>(existing)
        .ok()
        .and_then(|record| record.get("secret").cloned())
        .unwrap_or_default();
    apply_refreshed_token(&mut secret, token);
    normalized_credential_from_secret(account, existing, secret)
}

/// Accepts the renewal result shapes used by pinned A2A providers:
/// - a token string or `{"token": "..."}` wrapper;
/// - a normalized account object (`{"secret": ..., "public": ...}`);
/// - a full secret object (for example `{"accessToken": ..., "refreshToken":
///   ...}`) returned by plugins that rotate more than one field.
///
/// Only server-side credential material is returned; errors never include
/// result content.
fn renewal_result_material(
    account: &FlowAccount,
    existing: &str,
    result: &Value,
) -> Result<(CredentialMaterial, Option<u64>), DriverError> {
    if let Some(token) = result.as_str() {
        if token.trim().is_empty() {
            return Err(DriverError::new("protocol"));
        }
        return Ok((renewed_credential(account, existing, token)?, None));
    }
    let Some(object) = result.as_object() else {
        return Err(DriverError::new("protocol"));
    };
    if object.get("secret").is_some() {
        let (credential, expires_at_ms) = normalized_login_material(account, result)?;
        return Ok((credential, expires_at_ms));
    }
    if object.len() == 1 {
        if let Some(token) = object.get("token").and_then(Value::as_str) {
            if token.trim().is_empty() {
                return Err(DriverError::new("protocol"));
            }
            return Ok((renewed_credential(account, existing, token)?, None));
        }
    }
    if object.is_empty() {
        return Err(DriverError::new("protocol"));
    }
    let expires_at_ms = credential_expiry_ms(result);
    let credential = normalized_credential_from_secret(account, existing, result.clone())?;
    Ok((credential, expires_at_ms))
}

#[async_trait]
impl ProviderLoginDriver for RuntimeLoginDriver {
    async fn start_login(&self, request: LoginDriverStart) -> Result<DriverStep, DriverError> {
        let LoginDriverStart {
            account,
            cancel,
            start,
        } = request;
        if cancel.is_cancelled() {
            return Ok(DriverStep::Cancelled);
        }
        let lease = self.acquire_lease(&account)?;
        let external_loopback =
            account.provider == "raccoon" && start.mode.as_deref() == Some("external");
        let locale_for_methods = start.locale.clone();
        if let Some(index) = start.method_index {
            match self
                .fetch_login_methods(&account, &lease, locale_for_methods.as_deref(), &cancel)
                .await
            {
                Ok(Some(methods)) => {
                    let method = methods
                        .iter()
                        .find(|method| method.method_index == index)
                        .ok_or_else(|| DriverError::new("invalid_request"))?;
                    if method.unavailable_reason.is_some() {
                        return Err(DriverError::new("unsupported"));
                    }
                    match method.kind {
                        LoginMethodKind::Sms => {
                            let config = method
                                .sms
                                .clone()
                                .ok_or_else(|| DriverError::new("protocol"))?;
                            return start_sms_login(index, config, &cancel);
                        }
                        LoginMethodKind::Api | LoginMethodKind::Desktop => {
                            return Err(DriverError::new("unsupported"));
                        }
                        LoginMethodKind::Oauth => {}
                    }
                }
                Ok(None) => return Err(DriverError::new("unsupported")),
                Err(error) if error.code == "cancelled" => return Ok(DriverStep::Cancelled),
                Err(error) => return Err(error),
            }
        }
        let generated_flow = Uuid::new_v4().to_string();
        let mut payload = Map::new();
        if let Some(index) = start.method_index {
            payload.insert("methodIndex".to_owned(), json!(index));
        }
        if start.inputs.is_object() {
            payload.insert("inputs".to_owned(), start.inputs);
        }
        if let Some(mode) = start.mode {
            payload.insert("mode".to_owned(), json!(mode));
        }
        if let Some(locale) = start.locale {
            payload.insert("locale".to_owned(), json!(locale));
        }
        if external_loopback {
            // Raccoon external web login requires a loopback callbackOrigin
            // (http://127.0.0.1:<port>); the listener captures the redirect so
            // the next poll is fulfilled through login.callback.
            let Some(origin) = super::login_loopback::register_flow(&generated_flow) else {
                return Err(DriverError::new("login_failed"));
            };
            payload.insert("callbackOrigin".to_owned(), json!(origin));
        }
        let payload = if payload.is_empty() {
            json!({})
        } else {
            Value::Object(payload)
        };
        let params = json!({
            "provider": account.provider.as_str(),
            "flow": generated_flow.as_str(),
            "account": account.account_id.as_str(),
            "method": "browser",
            "payload": payload,
            "interaction": null,
            "proxy": null,
            "proxy_override": null,
        });
        let outcome = match self
            .run_auth_call(
                &account,
                &lease,
                METHOD_LOGIN_START,
                params,
                &cancel,
                Some(generated_flow.as_str()),
            )
            .await
        {
            Ok(Some(outcome)) => outcome,
            Ok(None) => {
                super::login_loopback::forget_flow(&generated_flow);
                return Ok(DriverStep::Cancelled);
            }
            Err(error) => {
                super::login_loopback::forget_flow(&generated_flow);
                return Err(error);
            }
        };
        let started = match parse_login_start(&outcome.result) {
            Ok(started) => started,
            Err(failure) => {
                super::login_loopback::forget_flow(&generated_flow);
                return Err(DriverError::new(driver_code(&failure.code)));
            }
        };
        if !valid_flow(&started.flow) {
            super::login_loopback::forget_flow(&generated_flow);
            return Err(DriverError::new("protocol"));
        }
        if external_loopback && started.flow != generated_flow {
            super::login_loopback::forget_flow(&generated_flow);
        }
        if let Some(value) = outcome
            .result
            .get("interaction")
            .filter(|value| !value.is_null())
        {
            super::login_loopback::forget_flow(&started.flow);
            let interaction = parse_login_interaction(value)
                .map_err(|failure| DriverError::new(driver_code(&failure.code)))?;
            let (challenge, context) = interaction_challenge(
                &started.flow,
                &interaction,
                Some(value),
                &started.url,
                None,
            )?;
            return Ok(DriverStep::Challenge { challenge, context });
        }
        let instructions =
            challenge_instructions(&started.instructions, &started.url, &started.allowed_hosts);
        let poll_after_ms = if started.poll_interval_ms == 0 {
            None
        } else {
            Some(started.poll_interval_ms.min(u64::from(MAX_POLL_AFTER_MS)) as u32)
        };
        let raw = &outcome.result;
        let auth_url = safe_challenge_url(&started.url);
        let user_code = raw
            .get("userCode")
            .or_else(|| raw.get("user_code"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
            .map(ToOwned::to_owned);
        let callback_input = parse_callback_input_opt(
            raw.get("callbackInput")
                .or_else(|| raw.get("callback_input")),
        );
        let qr = raw
            .get("qr")
            .filter(|v| !v.is_null())
            .and_then(parse_qr_challenge);
        let captcha = raw
            .get("captcha")
            .filter(|v| !v.is_null())
            .and_then(parse_captcha_challenge);
        let managed = raw
            .get("managed")
            .filter(|v| !v.is_null())
            .and_then(parse_managed_step);
        let next_url = raw
            .get("nextUrl")
            .or_else(|| raw.get("next_url"))
            .and_then(Value::as_str)
            .and_then(safe_challenge_url);
        let retryable = raw.get("retryable").and_then(Value::as_bool);
        let kind = if managed.is_some() {
            ChallengeKind::Managed
        } else if qr.is_some() {
            ChallengeKind::Qr
        } else if captcha.is_some() {
            ChallengeKind::Form
        } else {
            ChallengeKind::AwaitingAuthorization
        };
        Ok(DriverStep::Challenge {
            challenge: LoginChallenge {
                kind,
                instructions,
                fields: Vec::new(),
                poll_after_ms,
                sms: None,
                auth_url,
                user_code,
                callback_input,
                qr,
                captcha,
                managed,
                retryable,
                hint: None,
                next_url,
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
            captcha,
            cancel,
        } = request;
        if cancel.is_cancelled() {
            return Ok(DriverStep::Cancelled);
        }
        let decoded =
            decode_login_context(&context).map_err(|_| DriverError::new("invalid_request"))?;
        let flow = decoded.flow;
        let interaction = decoded.interaction;
        let sms_state = decoded.sms;
        if cancel.is_cancelled() {
            super::login_loopback::forget_flow(&flow);
            return Ok(DriverStep::Cancelled);
        }
        let lease = self.acquire_lease(&account)?;
        if matches!(
            action,
            LoginAction::SmsSend | LoginAction::SmsVerify | LoginAction::SmsChangePhone
        ) {
            let state = sms_state.ok_or_else(|| DriverError::new("invalid_request"))?;
            return self
                .step_sms_login(
                    &account,
                    &lease,
                    &flow,
                    &state,
                    action,
                    &form_values,
                    captcha.as_ref(),
                    &cancel,
                )
                .await;
        }
        let (method, params) = match action {
            LoginAction::Submit => (
                METHOD_LOGIN_SUBMIT,
                json!({
                    "flow": flow.as_str(),
                    "interaction": interaction.as_deref(),
                    "inputs": form_values,
                    "captcha": captcha.unwrap_or(Value::Null),
                }),
            ),
            LoginAction::Poll => {
                // A captured external-login callback (Raccoon mode=external
                // loopback listener) is fulfilled through login.callback
                // instead of a plain poll.
                if let Some(captured) = super::login_loopback::take_callback(&flow) {
                    match parse_callback_input(&captured, &flow) {
                        Ok(callback) => (
                            METHOD_LOGIN_CALLBACK,
                            json!({
                                "flow": flow.as_str(),
                                "code": callback.code,
                                "url": callback.url,
                            }),
                        ),
                        Err(_) => (METHOD_LOGIN_POLL, json!({"flow": flow.as_str()})),
                    }
                } else {
                    (METHOD_LOGIN_POLL, json!({"flow": flow.as_str()}))
                }
            }
            LoginAction::Callback => {
                let raw = callback_url
                    .as_deref()
                    .ok_or_else(|| DriverError::new("invalid_request"))?;
                super::login_loopback::forget_flow(&flow);
                match parse_callback_input(raw, &flow) {
                    Ok(callback) => (
                        METHOD_LOGIN_CALLBACK,
                        json!({
                            "flow": flow.as_str(),
                            "code": callback.code,
                            "url": callback.url,
                        }),
                    ),
                    Err(_) => {
                        let trimmed = raw.trim();
                        let looks_like_url = trimmed.contains("://")
                            || trimmed.starts_with('/')
                            || trimmed.contains('?')
                            || trimmed.contains('&');
                        if trimmed.is_empty()
                            || looks_like_url
                            || trimmed.len() > 4096
                            || trimmed.chars().any(char::is_control)
                        {
                            return Err(DriverError::new("invalid_request"));
                        }
                        (
                            METHOD_LOGIN_CALLBACK,
                            json!({
                                "flow": flow.as_str(),
                                "code": trimmed,
                                "url": Value::Null,
                            }),
                        )
                    }
                }
            }
            LoginAction::SmsSend | LoginAction::SmsVerify | LoginAction::SmsChangePhone => {
                return Err(DriverError::new("invalid_request"));
            }
        };
        let outcome = match self
            .run_auth_call(
                &account,
                &lease,
                method,
                params,
                &cancel,
                Some(flow.as_str()),
            )
            .await
        {
            Ok(Some(outcome)) => outcome,
            Ok(None) => {
                super::login_loopback::forget_flow(&flow);
                return Ok(DriverStep::Cancelled);
            }
            Err(error) => {
                super::login_loopback::forget_flow(&flow);
                return Err(error);
            }
        };
        let mapped = map_poll_outcome(&outcome, &account, &flow, interaction.as_deref());
        if matches!(
            &mapped,
            Ok(DriverStep::Authorized { .. }) | Ok(DriverStep::Failed { .. })
        ) {
            super::login_loopback::forget_flow(&flow);
        }
        mapped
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
        let (credential, expires_at_ms) =
            renewal_result_material(&account, &credential, &outcome.result)?;
        Ok(DriverStep::Authorized {
            credential,
            expires_at_ms,
        })
    }

    async fn login_methods(
        &self,
        request: LoginMethodsRequest,
    ) -> Result<Vec<LoginMethodInfo>, DriverError> {
        let LoginMethodsRequest {
            account,
            locale,
            cancel,
        } = request;
        if cancel.is_cancelled() {
            return Err(DriverError::new("cancelled"));
        }
        let lease = self.acquire_lease(&account)?;
        match self
            .fetch_login_methods(&account, &lease, locale.as_deref(), &cancel)
            .await?
        {
            Some(methods) => Ok(methods),
            None => Err(DriverError::new("unsupported")),
        }
    }

    async fn refresh_login_prompts(
        &self,
        request: LoginPromptsRequest,
    ) -> Result<Vec<LoginMethodPrompt>, DriverError> {
        let LoginPromptsRequest {
            account,
            method_index,
            inputs,
            locale,
            cancel,
        } = request;
        if cancel.is_cancelled() {
            return Err(DriverError::new("cancelled"));
        }
        let lease = self.acquire_lease(&account)?;
        let params = json!({
            "provider": account.provider.as_str(),
            "account": "",
            "action": "auth.prompts",
            "payload": {
                "methodIndex": method_index,
                "inputs": inputs,
                "locale": locale.as_deref().unwrap_or("zh-CN"),
            },
        });
        let Some(outcome) = self
            .run_auth_call(&account, &lease, METHOD_ADMIN_ACTION, params, &cancel, None)
            .await?
        else {
            return Err(DriverError::new("cancelled"));
        };
        let raw_prompts = outcome
            .result
            .get("prompts")
            .cloned()
            .unwrap_or(outcome.result);
        let raw: Vec<RawLoginPrompt> =
            serde_json::from_value(raw_prompts).map_err(|_| DriverError::new("protocol"))?;
        parse_raw_prompts(raw)
    }

    async fn import_account(
        &self,
        request: ImportDriverRequest,
    ) -> Result<DriverStep, DriverError> {
        let ImportDriverRequest {
            account,
            source,
            cancel,
        } = request;
        if cancel.is_cancelled() {
            return Ok(DriverStep::Cancelled);
        }
        let lease = self.acquire_lease(&account)?;
        let source = match source {
            ImportSource::Manual {
                method_index,
                inputs,
            } => {
                let methods = self
                    .fetch_login_methods(&account, &lease, None, &cancel)
                    .await?
                    .ok_or_else(|| DriverError::new("unsupported"))?;
                let method = methods
                    .iter()
                    .find(|method| method.method_index == method_index)
                    .ok_or_else(|| DriverError::new("invalid_request"))?;
                if method.kind != LoginMethodKind::Api || method.unavailable_reason.is_some() {
                    return Err(DriverError::new("unsupported"));
                }
                let mut payload = Map::new();
                payload.insert("methodIndex".to_owned(), json!(method_index));
                if inputs.is_object() {
                    payload.insert("inputs".to_owned(), inputs);
                }
                json!({"kind": "manual", "payload": Value::Object(payload)})
            }
            ImportSource::Desktop => {
                // The A2A desktop source has no method index. A fresh declaration
                // must therefore identify exactly one unambiguous, available method.
                let methods = self
                    .fetch_login_methods(&account, &lease, None, &cancel)
                    .await?
                    .ok_or_else(|| DriverError::new("unsupported"))?;
                let mut desktop = methods
                    .iter()
                    .filter(|method| method.kind == LoginMethodKind::Desktop);
                let selected = desktop
                    .next()
                    .ok_or_else(|| DriverError::new("unsupported"))?;
                if selected.unavailable_reason.is_some() || desktop.next().is_some() {
                    return Err(DriverError::new("unsupported"));
                }
                json!({"kind": "desktop"})
            }
            ImportSource::FileText {
                method_index,
                content,
                file_name,
                bundle_password,
                inputs,
            } => {
                let resolved_content = if let Ok(parsed) = serde_json::from_str::<Value>(&content) {
                    if super::zcode_import::is_sealed_bundle(&parsed) {
                        let opened = super::zcode_import::open_sealed_bundle(
                            &parsed,
                            bundle_password.as_deref().unwrap_or(""),
                        )
                        .map_err(|_| DriverError::new("invalid_request"))?;
                        serde_json::to_string(&opened).map_err(|_| DriverError::new("protocol"))?
                    } else {
                        content
                    }
                } else {
                    content
                };
                let mut payload = Map::new();
                if let Some(idx) = method_index {
                    payload.insert("methodIndex".to_owned(), json!(idx));
                }
                if let Some(name) = file_name {
                    payload.insert("fileName".to_owned(), json!(name));
                }
                let mut merged_inputs = match inputs {
                    Value::Object(map) => map,
                    _ => Map::new(),
                };
                if let Some(idx) = method_index {
                    if let Ok(Some(methods)) = self
                        .fetch_login_methods(&account, &lease, None, &cancel)
                        .await
                    {
                        if let Some(field) = methods
                            .iter()
                            .find(|m| m.method_index == idx)
                            .and_then(|m| m.file.as_ref())
                            .map(|f| f.field.clone())
                        {
                            merged_inputs
                                .entry(field)
                                .or_insert_with(|| Value::String(resolved_content.clone()));
                        }
                    }
                }
                payload.insert("content".to_owned(), json!(resolved_content));
                if !merged_inputs.is_empty() {
                    payload.insert("inputs".to_owned(), Value::Object(merged_inputs));
                }
                json!({"kind": "file", "payload": Value::Object(payload)})
            }
            ImportSource::FileBase64 {
                method_index,
                content_b64,
                file_name,
                bundle_password,
                inputs,
            } => {
                let mut payload = Map::new();
                if let Some(idx) = method_index {
                    payload.insert("methodIndex".to_owned(), json!(idx));
                }
                if let Some(name) = file_name {
                    payload.insert("fileName".to_owned(), json!(name));
                }
                if let Some(pw) = bundle_password {
                    if !pw.is_empty() {
                        payload.insert("bundlePassword".to_owned(), json!(pw));
                    }
                }
                payload.insert("authFileB64".to_owned(), json!(content_b64));
                if inputs.is_object() {
                    payload.insert("inputs".to_owned(), inputs);
                }
                json!({"kind": "file", "payload": Value::Object(payload)})
            }
            ImportSource::Guest {
                method_index,
                inputs,
            } => {
                let mut payload = Map::new();
                if let Some(idx) = method_index {
                    payload.insert("methodIndex".to_owned(), json!(idx));
                }
                if inputs.is_object() {
                    payload.insert("inputs".to_owned(), inputs);
                }
                json!({"kind": "guest", "payload": Value::Object(payload)})
            }
        };
        let params = json!({
            "provider": account.provider.as_str(),
            "source": source,
            "name": null,
            "proxy": null,
        });
        let Some(outcome) = self
            .run_auth_call(
                &account,
                &lease,
                METHOD_ACCOUNT_NORMALIZE,
                params,
                &cancel,
                None,
            )
            .await?
        else {
            return Ok(DriverStep::Cancelled);
        };
        let (credential, expires_at_ms) = normalized_login_material(&account, &outcome.result)?;
        Ok(DriverStep::Authorized {
            credential,
            expires_at_ms,
        })
    }
}

impl RuntimeLoginDriver {
    /// Calls A2A `admin.action` with `action = "auth.methods"` and parses the
    /// result into a validated, inert metadata projection. Returns `Ok(None)`
    /// when the action is explicitly unsupported or returns no declaration.
    /// An explicit method index must not fall back to legacy login.
    async fn fetch_login_methods(
        &self,
        account: &FlowAccount,
        lease: &PinnedLease,
        locale: Option<&str>,
        cancel: &CancelSignal,
    ) -> Result<Option<Vec<LoginMethodInfo>>, DriverError> {
        if cancel.is_cancelled() {
            return Err(DriverError::new("cancelled"));
        }
        let params = json!({
            "provider": account.provider.as_str(),
            "account": "",
            "action": "auth.methods",
            "payload": {"locale": locale.unwrap_or("zh-CN")},
        });
        let outcome = match self
            .run_auth_call_raw(account, lease, METHOD_ADMIN_ACTION, params, cancel, None)
            .await
        {
            Ok(Some(outcome)) => outcome,
            Ok(None) => return Err(DriverError::new("cancelled")),
            Err(ref failure) if is_unimplemented_auth_methods(failure) => return Ok(None),
            Err(failure) => return Err(classify_provider_failure(&failure)),
        };
        if outcome.result.is_null() {
            return Ok(None);
        }
        parse_login_methods(&outcome.result).map(Some)
    }

    #[allow(clippy::too_many_arguments)]
    async fn step_sms_login(
        &self,
        account: &FlowAccount,
        lease: &PinnedLease,
        flow: &str,
        state: &LoginSmsState,
        action: LoginAction,
        values: &BTreeMap<String, String>,
        captcha: Option<&Value>,
        cancel: &CancelSignal,
    ) -> Result<DriverStep, DriverError> {
        let now = now_ms();
        match action {
            LoginAction::SmsChangePhone => {
                let mut next = state.clone();
                next.phone.clear();
                next.ticket.clear();
                next.sent = false;
                next.retry_at_ms = 0;
                next.expires_at_ms = 0;
                next.verify_attempts = 0;
                next.message.clear();
                next.challenge = state.config.challenge.clone();
                next.step = sms_step();
                let context = encode_login_context_with_sms(flow, None, &next)
                    .map_err(|_| DriverError::new("protocol"))?;
                Ok(DriverStep::Challenge {
                    challenge: sms_challenge(&next, now),
                    context,
                })
            }
            LoginAction::SmsSend => {
                let phone = values.get("phone").map(|v| v.trim()).unwrap_or("");
                let country = if state.config.country_codes.is_empty() {
                    ""
                } else {
                    values.get("country_code").map(|v| v.trim()).unwrap_or("")
                };
                if !state.config.valid_phone(phone, country) {
                    return Err(DriverError::new("invalid_request"));
                }
                if state.sent && now < state.retry_at_ms {
                    return Err(DriverError::new("invalid_request"));
                }
                let payload = json!({
                    "methodIndex": state.method_index,
                    "phone": phone,
                    "countryCode": country,
                    "ticket": state.ticket_value(),
                    "captcha": captcha.cloned().unwrap_or(Value::Null),
                });
                let params = json!({
                    "provider": account.provider.as_str(),
                    "account": "",
                    "flow": flow,
                    "action": "login.sms.send",
                    "payload": payload,
                });
                let Some(outcome) = self
                    .run_auth_call(
                        account,
                        lease,
                        METHOD_ADMIN_ACTION,
                        params,
                        cancel,
                        Some(flow),
                    )
                    .await?
                else {
                    return Ok(DriverStep::Cancelled);
                };
                let send: SmsSendResult = serde_json::from_value(outcome.result)
                    .map_err(|_| DriverError::new("protocol"))?;
                let (ticket, retry_after_seconds, expires_after_seconds) = match send {
                    SmsSendResult::Sent {
                        ticket,
                        retry_after_seconds,
                        expires_after_seconds,
                    } => {
                        if !(1..=3600).contains(&retry_after_seconds)
                            || !(30..=900).contains(&expires_after_seconds)
                            || !ticket.is_object()
                        {
                            return Err(DriverError::new("protocol"));
                        }
                        (ticket, retry_after_seconds, expires_after_seconds)
                    }
                    SmsSendResult::Captcha { ticket, challenge } => {
                        let parsed_challenge = parse_captcha_challenge(&challenge)
                            .ok_or_else(|| DriverError::new("unsupported"))?;
                        let mut next = state.clone();
                        next.phone = phone.to_owned();
                        next.country_code = country.to_owned();
                        if ticket.is_object() {
                            let ticket_text = serde_json::to_string(&ticket)
                                .map_err(|_| DriverError::new("protocol"))?;
                            if ticket_text.len() > MAX_SMS_TICKET_BYTES {
                                return Err(DriverError::new("protocol"));
                            }
                            next.ticket = ticket_text;
                        }
                        next.challenge = Some(parsed_challenge);
                        next.step = sms_step();
                        let context = encode_login_context_with_sms(flow, None, &next)
                            .map_err(|_| DriverError::new("protocol"))?;
                        return Ok(DriverStep::Challenge {
                            challenge: sms_challenge(&next, now),
                            context,
                        });
                    }
                };
                let ticket_text =
                    serde_json::to_string(&ticket).map_err(|_| DriverError::new("protocol"))?;
                if ticket_text.len() > MAX_SMS_TICKET_BYTES {
                    return Err(DriverError::new("protocol"));
                }
                let mut next = state.clone();
                next.phone = phone.to_owned();
                next.country_code = country.to_owned();
                next.ticket = ticket_text;
                next.sent = true;
                next.retry_at_ms = now.saturating_add(retry_after_seconds.saturating_mul(1000));
                next.expires_at_ms = now.saturating_add(
                    expires_after_seconds
                        .min(state.config.expires_after_seconds)
                        .saturating_mul(1000),
                );
                next.verify_attempts = 0;
                next.message.clear();
                next.challenge = None;
                next.step = sms_step();
                let context = encode_login_context_with_sms(flow, None, &next)
                    .map_err(|_| DriverError::new("protocol"))?;
                Ok(DriverStep::Challenge {
                    challenge: sms_challenge(&next, now),
                    context,
                })
            }
            LoginAction::SmsVerify => {
                if !state.sent
                    || now >= state.expires_at_ms
                    || state.verify_attempts >= SMS_MAX_VERIFY_ATTEMPTS
                {
                    return Err(DriverError::new("challenge_expired"));
                }
                let code = values.get("code").map(|v| v.trim()).unwrap_or("");
                if !state.config.valid_code(code) {
                    return Err(DriverError::new("invalid_request"));
                }
                if values
                    .get("phone")
                    .is_some_and(|phone| phone.trim() != state.phone)
                    || values
                        .get("country_code")
                        .is_some_and(|country| country.trim() != state.country_code)
                {
                    return Err(DriverError::new("invalid_request"));
                }
                let payload = json!({
                    "methodIndex": state.method_index,
                    "phone": state.phone,
                    "countryCode": state.country_code,
                    "ticket": state.ticket_value(),
                    "code": code,
                    "captcha": captcha.cloned().unwrap_or(Value::Null),
                });
                let params = json!({
                    "provider": account.provider.as_str(),
                    "account": "",
                    "flow": flow,
                    "action": "login.sms.verify",
                    "payload": payload,
                });
                let Some(outcome) = self
                    .run_auth_call(
                        account,
                        lease,
                        METHOD_ADMIN_ACTION,
                        params,
                        cancel,
                        Some(flow),
                    )
                    .await?
                else {
                    return Ok(DriverStep::Cancelled);
                };
                if outcome.result.get("status").and_then(Value::as_str) == Some("captcha") {
                    let raw_challenge = outcome
                        .result
                        .get("challenge")
                        .ok_or_else(|| DriverError::new("unsupported"))?;
                    let parsed_challenge = parse_captcha_challenge(raw_challenge)
                        .ok_or_else(|| DriverError::new("unsupported"))?;
                    let mut next = state.clone();
                    if let Some(ticket) = outcome.result.get("ticket").filter(|t| t.is_object()) {
                        let ticket_text = serde_json::to_string(ticket)
                            .map_err(|_| DriverError::new("protocol"))?;
                        if ticket_text.len() > MAX_SMS_TICKET_BYTES {
                            return Err(DriverError::new("protocol"));
                        }
                        next.ticket = ticket_text;
                    }
                    next.challenge = Some(parsed_challenge);
                    next.step = sms_step();
                    let context = encode_login_context_with_sms(flow, None, &next)
                        .map_err(|_| DriverError::new("protocol"))?;
                    return Ok(DriverStep::Challenge {
                        challenge: sms_challenge(&next, now),
                        context,
                    });
                }
                let (credential, expires_at_ms) =
                    normalized_login_material(account, &outcome.result)?;
                Ok(DriverStep::Authorized {
                    credential,
                    expires_at_ms,
                })
            }
            _ => Err(DriverError::new("invalid_request")),
        }
    }
}

#[allow(dead_code)]
#[derive(serde::Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
enum SmsSendResult {
    Sent {
        ticket: Value,
        #[serde(rename = "retryAfterSeconds")]
        retry_after_seconds: u64,
        #[serde(rename = "expiresAfterSeconds")]
        expires_after_seconds: u64,
    },
    Captcha {
        #[serde(default)]
        ticket: Value,
        #[serde(default)]
        challenge: Value,
    },
}

fn sms_challenge(state: &LoginSmsState, now: u64) -> LoginChallenge {
    let public = state.public_challenge(now);
    let captcha = public.challenge.clone();
    LoginChallenge {
        kind: ChallengeKind::Sms,
        instructions: sms_instructions(&state.config),
        fields: Vec::new(),
        poll_after_ms: None,
        sms: Some(public),
        auth_url: None,
        user_code: None,
        callback_input: None,
        qr: None,
        captcha,
        managed: None,
        retryable: None,
        hint: None,
        next_url: None,
    }
}

fn start_sms_login(
    method_index: u64,
    config: LoginSmsConfig,
    cancel: &CancelSignal,
) -> Result<DriverStep, DriverError> {
    if cancel.is_cancelled() {
        return Ok(DriverStep::Cancelled);
    }
    if !config.valid() {
        return Err(DriverError::new("protocol"));
    }
    let flow = format!("sms_{}", Uuid::new_v4().simple());
    let now = now_ms();
    let initial_challenge = config.challenge.clone();
    let state = LoginSmsState {
        method_index,
        country_code: config
            .country_codes
            .first()
            .map(|code| code.value.clone())
            .unwrap_or_default(),
        config,
        phone: String::new(),
        ticket: String::new(),
        sent: false,
        retry_at_ms: 0,
        expires_at_ms: 0,
        verify_attempts: 0,
        message: String::new(),
        step: sms_step(),
        challenge: initial_challenge,
    };
    let context = encode_login_context_with_sms(&flow, None, &state)
        .map_err(|_| DriverError::new("protocol"))?;
    Ok(DriverStep::Challenge {
        challenge: sms_challenge(&state, now),
        context,
    })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawLoginMethods {
    methods: Vec<RawLoginMethod>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawLoginMethod {
    method_index: u64,
    #[serde(rename = "type")]
    kind: String,
    label: String,
    #[serde(default)]
    instructions: Option<String>,
    #[serde(default)]
    unavailable_reason: Option<String>,
    #[serde(default)]
    prompts: Vec<RawLoginPrompt>,
    #[serde(default)]
    dynamic_prompts: bool,
    #[serde(default)]
    local_only: bool,
    #[serde(default)]
    desktop_only: bool,
    #[serde(default)]
    manual_callback: bool,
    #[serde(default)]
    embedded_only: bool,
    #[serde(default)]
    callback_input: Option<String>,
    #[serde(default)]
    browser_mode: Option<String>,
    #[serde(default)]
    sms: Option<RawLoginSmsConfig>,
    #[serde(default)]
    file: Option<Value>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawLoginPrompt {
    // Missing means unconditional. A present null/malformed condition is invalid.
    #[serde(default, deserialize_with = "read_prompt_condition")]
    when: Option<super::provider_accounts::LoginPromptCondition>,
    key: String,
    #[serde(rename = "type", default)]
    kind: String,
    label: String,
    #[serde(default)]
    placeholder: String,
    #[serde(default)]
    optional: bool,
    #[serde(default)]
    secret: bool,
    #[serde(rename = "default", default)]
    default_value: Option<String>,
    #[serde(default)]
    options: Vec<RawLoginOption>,
}

fn read_prompt_condition<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<super::provider_accounts::LoginPromptCondition>, D::Error> {
    serde::Deserialize::deserialize(deserializer).map(Some)
}

#[derive(serde::Deserialize)]
struct RawLoginOption {
    value: String,
    label: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawLoginSmsConfig {
    phone_label: String,
    #[serde(default)]
    phone_placeholder: String,
    #[serde(default)]
    country_codes: Vec<RawLoginCountryCode>,
    phone_min_length: u32,
    phone_max_length: u32,
    code_min_length: u32,
    code_max_length: u32,
    resend_after_seconds: u64,
    expires_after_seconds: u64,
    #[serde(default)]
    challenge: Option<Value>,
}

#[derive(serde::Deserialize)]
struct RawLoginCountryCode {
    value: String,
    label: String,
}

fn parse_raw_prompts(
    raw_prompts: Vec<RawLoginPrompt>,
) -> Result<Vec<LoginMethodPrompt>, DriverError> {
    if raw_prompts.len() > MAX_LOGIN_PROMPTS {
        return Err(DriverError::new("protocol"));
    }
    let mut prompts = Vec::with_capacity(raw_prompts.len());
    for prompt in raw_prompts {
        let label = sanitize_text(&prompt.label, 128);
        if label.is_empty() {
            return Err(DriverError::new("protocol"));
        }
        let placeholder = sanitize_text(&prompt.placeholder, 128);
        let options = match prompt.kind.as_str() {
            "" | "text" => Vec::new(),
            "select" => {
                if prompt.options.is_empty() || prompt.options.len() > 64 {
                    return Err(DriverError::new("protocol"));
                }
                let mut seen = HashSet::new();
                let mut options = Vec::with_capacity(prompt.options.len());
                for option in prompt.options {
                    let option_label = sanitize_text(&option.label, 128);
                    if option.value.is_empty()
                        || option.value.len() > 1024
                        || option.value.chars().any(char::is_control)
                        || option_label.is_empty()
                        || !seen.insert(option.value.clone())
                    {
                        return Err(DriverError::new("protocol"));
                    }
                    options.push(LoginFieldOption {
                        value: option.value,
                        label: option_label,
                    });
                }
                options
            }
            _ => return Err(DriverError::new("protocol")),
        };
        let default = prompt.default_value.filter(|_| !prompt.secret);
        if let Some(value) = &default {
            if value.len() > 8192
                || value.contains('\0')
                || (!options.is_empty() && !options.iter().any(|option| &option.value == value))
            {
                return Err(DriverError::new("protocol"));
            }
        }
        prompts.push(LoginMethodPrompt {
            when: prompt.when,
            key: prompt.key,
            label,
            placeholder,
            secret: prompt.secret,
            optional: prompt.optional,
            default_value: default,
            options,
        });
    }
    Ok(prompts)
}

fn parse_login_file_spec(
    file: &Value,
    kind: LoginMethodKind,
    raw_prompts: &[RawLoginPrompt],
) -> Option<LoginFileSpec> {
    if kind != LoginMethodKind::Api {
        return None;
    }
    let object = file.as_object()?;
    if object.len() != 4 {
        return None;
    }
    let binary = object.get("binary")?.as_bool()?;
    let max_bytes = object.get("maxBytes")?.as_u64()?;
    if !(8192..=16 * 1024 * 1024).contains(&max_bytes) {
        return None;
    }
    let accept = object.get("accept")?.as_str()?.trim();
    if accept.is_empty() {
        return None;
    }
    let field = object.get("field")?.as_str()?.trim();
    if !binary {
        let matches_prompt = raw_prompts.iter().any(|prompt| {
            prompt.key == field
                && prompt.kind == "text"
                && prompt.secret
                && prompt.when.is_none()
                && prompt.options.is_empty()
        });
        if !matches_prompt {
            return None;
        }
    }
    let spec = LoginFileSpec {
        field: field.to_owned(),
        accept: accept.to_owned(),
        max_bytes,
        binary,
    };
    spec.valid().then_some(spec)
}

fn parse_login_methods(value: &Value) -> Result<Vec<LoginMethodInfo>, DriverError> {
    let normalized = if value.is_array() {
        json!({"methods": value})
    } else {
        value.clone()
    };
    let raw: RawLoginMethods =
        serde_json::from_value(normalized).map_err(|_| DriverError::new("protocol"))?;
    if raw.methods.len() > MAX_LOGIN_METHODS {
        return Err(DriverError::new("protocol"));
    }
    let mut indices = HashSet::new();
    let mut methods = Vec::with_capacity(raw.methods.len());
    for raw_method in raw.methods {
        let mut kind = match raw_method.kind.as_str() {
            "oauth" => LoginMethodKind::Oauth,
            "api" => LoginMethodKind::Api,
            "sms" => LoginMethodKind::Sms,
            "desktop" => LoginMethodKind::Desktop,
            _ => return Err(DriverError::new("protocol")),
        };
        let browser_mode = match raw_method.browser_mode.as_deref() {
            None => None,
            Some(mode) if matches!(mode, "choice" | "external" | "plugin" | "none") => {
                Some(mode.to_owned())
            }
            Some(_) => return Err(DriverError::new("protocol")),
        };
        if raw_method.local_only
            && browser_mode.as_deref() == Some("none")
            && kind != LoginMethodKind::Sms
        {
            kind = LoginMethodKind::Desktop;
        }
        let callback_input = match raw_method.callback_input.as_deref() {
            None | Some("url") => LoginCallbackInput::Url,
            Some("code") => LoginCallbackInput::Code,
            Some(_) => return Err(DriverError::new("protocol")),
        };
        let file_spec = raw_method
            .file
            .as_ref()
            .and_then(|file| parse_login_file_spec(file, kind, &raw_method.prompts));
        let prompts = parse_raw_prompts(raw_method.prompts)?;
        let (sms, unsupported_sms_challenge) = match raw_method.sms {
            Some(raw_sms) => {
                if raw_sms.country_codes.len() > MAX_SMS_COUNTRY_CODES {
                    return Err(DriverError::new("protocol"));
                }
                let (challenge, unsupported) = match raw_sms.challenge.as_ref() {
                    None => (None, false),
                    Some(raw_ch) => match parse_captcha_challenge(raw_ch) {
                        Some(parsed) => (Some(parsed), false),
                        None => (None, true),
                    },
                };
                let country_codes = raw_sms
                    .country_codes
                    .into_iter()
                    .map(|code| LoginSmsCountryCode {
                        value: code.value,
                        label: sanitize_text(&code.label, 128),
                    })
                    .collect();
                (
                    Some(LoginSmsConfig {
                        phone_label: sanitize_text(&raw_sms.phone_label, 256),
                        phone_placeholder: sanitize_text(&raw_sms.phone_placeholder, 256),
                        country_codes,
                        phone_min_length: raw_sms.phone_min_length,
                        phone_max_length: raw_sms.phone_max_length,
                        code_min_length: raw_sms.code_min_length,
                        code_max_length: raw_sms.code_max_length,
                        resend_after_seconds: raw_sms.resend_after_seconds,
                        expires_after_seconds: raw_sms.expires_after_seconds,
                        challenge,
                    }),
                    unsupported,
                )
            }
            None => (None, false),
        };
        let label = sanitize_text(&raw_method.label, 256);
        if label.is_empty() {
            return Err(DriverError::new("protocol"));
        }
        let mut instructions = raw_method
            .instructions
            .map(|text| sanitize_text(&text, MAX_INSTRUCTIONS_CHARS))
            .filter(|text| !text.is_empty());
        let mut unavailable_reason = match raw_method.unavailable_reason {
            Some(text) => {
                let text = sanitize_text(&text, MAX_INSTRUCTIONS_CHARS);
                if text.is_empty() {
                    return Err(DriverError::new("protocol"));
                }
                Some(text)
            }
            None => None,
        };
        // Keep sibling methods discoverable. Reject unknown/legacy challenge
        // shapes (e.g. `kind` instead of validated `type`) without projecting
        // their unvalidated payload.
        if unsupported_sms_challenge {
            unavailable_reason.get_or_insert_with(|| {
                "Required SMS human verification is not supported by this host.".to_owned()
            });
        }
        if raw_method.embedded_only {
            unavailable_reason.get_or_insert_with(|| {
                "Required embedded browser is not supported by this host.".to_owned()
            });
        }
        if raw_method.file.is_some() && unavailable_reason.is_none() {
            if let Some(ref spec) = file_spec {
                if !spec.binary {
                    // Keep the text-paste instruction alongside the file upload spec.
                    instructions = Some(
                        "Paste credential text only (up to 8192 bytes); or upload a credential file."
                            .to_owned(),
                    );
                }
            } else {
                unavailable_reason = Some("File import is not supported by this panel.".to_owned());
            }
        }
        let method = LoginMethodInfo {
            method_index: raw_method.method_index,
            kind,
            label,
            instructions,
            unavailable_reason,
            prompts,
            dynamic_prompts: raw_method.dynamic_prompts,
            file: file_spec,
            local_only: raw_method.local_only,
            embedded_only: raw_method.embedded_only,
            desktop_only: raw_method.desktop_only,
            manual_callback: raw_method.manual_callback,
            callback_input,
            browser_mode,
            sms,
        };
        if !method.valid() || !indices.insert(method.method_index) {
            return Err(DriverError::new("protocol"));
        }
        methods.push(method);
    }
    Ok(methods)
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
        ProviderAccountBook, ProviderAccounts, Refusal, Status, StepInput,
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
        echo_start_flow: AtomicBool,
        polls: Mutex<VecDeque<Result<Value, RuntimeFailure>>>,
        submits: Mutex<VecDeque<Result<Value, RuntimeFailure>>>,
        callbacks: Mutex<VecDeque<Result<Value, RuntimeFailure>>>,
        admin_actions: Mutex<VecDeque<Result<Value, RuntimeFailure>>>,
        normalize: Mutex<Result<Value, RuntimeFailure>>,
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
                admin_actions: Mutex::new(VecDeque::new()),
                normalize: Mutex::new(Ok(json!({}))),
                refresh: Mutex::new(Ok(json!("refreshed-token-default"))),
                seen: Mutex::new(Vec::new()),
                echo_start_flow: AtomicBool::new(false),
                wait_for_cancel: AtomicBool::new(false),
                cancel_seen: AtomicBool::new(false),
            }
        }

        fn echo_start_flow(&self) {
            self.echo_start_flow.store(true, Ordering::SeqCst);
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

        fn push_admin_action(&self, result: Result<Value, RuntimeFailure>) {
            self.admin_actions.lock().unwrap().push_back(result);
        }

        fn set_normalize(&self, result: Result<Value, RuntimeFailure>) {
            *self.normalize.lock().unwrap() = result;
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
                METHOD_LOGIN_START => {
                    let mut result = self.start.lock().unwrap().clone();
                    if self.echo_start_flow.load(Ordering::SeqCst) {
                        if let Some(flow) = request.params.get("flow").and_then(Value::as_str) {
                            if let Ok(value) = &mut result {
                                if let Some(map) = value.as_object_mut() {
                                    map.insert("flow".to_owned(), json!(flow));
                                }
                            }
                        }
                    }
                    result
                }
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
                METHOD_ADMIN_ACTION => self
                    .admin_actions
                    .lock()
                    .unwrap()
                    .pop_front()
                    .unwrap_or_else(|| Ok(Value::Null)),
                METHOD_ACCOUNT_NORMALIZE => self.normalize.lock().unwrap().clone(),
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
            json!("Open the provider page\nhttps://example.test/login")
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
                    captcha: None,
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
                    captcha: None,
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
                            options: Vec::new(),
                        }],
                        poll_after_ms: None,
                        sms: None,
                        auth_url: None,
                        user_code: None,
                        callback_input: None,
                        qr: None,
                        captcha: None,
                        managed: None,
                        retryable: None,
                        hint: None,
                        next_url: None,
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
                    captcha: None,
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
                            options: Vec::new(),
                        }],
                        poll_after_ms: None,
                        sms: None,
                        auth_url: None,
                        user_code: None,
                        callback_input: None,
                        qr: None,
                        captcha: None,
                        managed: None,
                        retryable: None,
                        hint: None,
                        next_url: None,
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
                    captcha: None,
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
                captcha: None,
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
                start: LoginStartOptions::default(),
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
                start: LoginStartOptions::default(),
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
                start: LoginStartOptions::default(),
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
                captcha: None,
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
                start: LoginStartOptions::default(),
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
                start: LoginStartOptions::default(),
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
                captcha: None,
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
                start: LoginStartOptions::default(),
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

    #[test]
    fn device_grant_instructions_retain_only_a_separate_approved_clean_link() {
        let hosts = vec!["example.test".to_owned()];
        let hint = "Enter ABCD in the provider's browser.";
        let link = "https://example.test/device";
        assert_eq!(
            challenge_instructions(hint, link, &hosts),
            format!("{hint}\n{link}")
        );
        for url in [
            "https://other.test/device",
            "https://example.test/path?code=fixture",
            "https://example.test/device#fixture",
            "https://user@example.test/device",
        ] {
            assert_eq!(challenge_instructions(hint, url, &hosts), hint);
        }
        let hint_with_link = format!("{hint} {link}");
        assert_eq!(
            challenge_instructions(&hint_with_link, link, &hosts),
            hint_with_link
        );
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
                start: LoginStartOptions::default(),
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
                start: LoginStartOptions::default(),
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
                start: LoginStartOptions::default(),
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
                captcha: None,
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
                captcha: None,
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
                captcha: None,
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
                start: LoginStartOptions::default(),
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
                start: LoginStartOptions::default(),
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
                captcha: None,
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
                captcha: None,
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
                captcha: None,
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
                start: LoginStartOptions::default(),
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
                start: LoginStartOptions::default(),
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
                start: LoginStartOptions::default(),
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
                        sms: None,
                        auth_url: None,
                        user_code: None,
                        callback_input: None,
                        qr: None,
                        captcha: None,
                        managed: None,
                        retryable: None,
                        hint: None,
                        next_url: None,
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
                    captcha: None,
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
                        sms: None,
                        auth_url: None,
                        user_code: None,
                        callback_input: None,
                        qr: None,
                        captcha: None,
                        managed: None,
                        retryable: None,
                        hint: None,
                        next_url: None,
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
                        captcha: None,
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
                    captcha: None,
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
                            options: Vec::new(),
                        }],
                        poll_after_ms: None,
                        sms: None,
                        auth_url: None,
                        user_code: None,
                        callback_input: None,
                        qr: None,
                        captcha: None,
                        managed: None,
                        retryable: None,
                        hint: None,
                        next_url: None,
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
                    captcha: None,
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
                captcha: None,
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
                captcha: None,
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
                captcha: None,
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
                captcha: None,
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

    fn loomy_auth_methods_json() -> Value {
        json!({
            "methods": [
                {
                    "methodIndex": 0,
                    "type": "sms",
                    "label": "SMS",
                    "sms": {
                        "phoneLabel": "Phone",
                        "phonePlaceholder": "11 digits",
                        "countryCodes": [{"value": "86", "label": "+86 Mainland China"}],
                        "phoneMinLength": 11,
                        "phoneMaxLength": 11,
                        "codeMinLength": 4,
                        "codeMaxLength": 8,
                        "resendAfterSeconds": 60,
                        "expiresAfterSeconds": 300
                    }
                },
                {
                    "methodIndex": 1,
                    "type": "api",
                    "label": "Import JSON",
                    "prompts": [{
                        "key": "text",
                        "type": "text",
                        "label": "Credentials JSON",
                        "placeholder": "",
                        "optional": false,
                        "secret": true
                    }]
                },
                {
                    "methodIndex": 2,
                    "type": "oauth",
                    "label": "Local sign-in",
                    "localOnly": true,
                    "browserMode": "none",
                    "prompts": []
                }
            ]
        })
    }

    fn normalized_account_json(account_id: &str, token: &str) -> Value {
        json!({
            "id": account_id,
            "provider": "provider-a",
            "identity": "sms-user",
            "secret": {"accessToken": token},
            "public": {"name": "sms"},
            "expires_at_ms": 123_000
        })
    }

    #[test]
    fn conditional_prompts_require_an_earlier_declared_select_value() {
        let mut metadata = json!({"methods":[{"methodIndex":0,"type":"oauth","label":"Web","prompts":[
            {"key":"mode","type":"select","label":"Mode","options":[{"value":"enterprise","label":"Enterprise"}]},
            {"key":"region","label":"Region","when":{"key":"mode","op":"eq","value":"enterprise"}}
        ]}]});
        let methods = parse_login_methods(&metadata).unwrap();
        assert_eq!(
            serde_json::to_value(&methods[0]).unwrap()["prompts"][1]["when"],
            metadata["methods"][0]["prompts"][1]["when"]
        );
        for bad in [
            Value::Null,
            json!({"key":"region","op":"eq","value":"enterprise"}),
            json!({"key":"mode","op":"ne","value":"enterprise"}),
            json!({"key":"mode","op":"eq","value":"unknown"}),
            json!({"key":"mode","op":"eq","value":"enterprise","expr":"extra"}),
        ] {
            metadata["methods"][0]["prompts"][1]["when"] = bad;
            assert!(parse_login_methods(&metadata).is_err());
        }
    }

    #[test]
    fn parse_login_methods_projects_provider_metadata_safely() {
        let methods = parse_login_methods(&loomy_auth_methods_json()).unwrap();
        assert_eq!(methods.len(), 3);
        assert_eq!(methods[0].method_index, 0);
        assert_eq!(methods[0].kind, LoginMethodKind::Sms);
        let sms = methods[0].sms.as_ref().unwrap();
        assert_eq!(sms.phone_label, "Phone");
        assert_eq!(sms.country_codes[0].value, "86");
        assert_eq!(sms.phone_min_length, 11);
        assert_eq!(methods[1].kind, LoginMethodKind::Api);
        assert_eq!(methods[1].prompts[0].key, "text");
        assert!(methods[1].prompts[0].secret);
        assert_eq!(methods[2].kind, LoginMethodKind::Desktop);
        assert_eq!(methods[2].browser_mode.as_deref(), Some("none"));

        let array = parse_login_methods(&json!([
            {
                "methodIndex": 5,
                "type": "oauth",
                "label": "Browser",
                "browserMode": "choice",
                "manualCallback": true,
                "callbackInput": "url",
                "prompts": [{
                    "key": "region",
                    "type": "select",
                    "label": "Region",
                    "options": [{"value": "cn", "label": "China"}]
                }]
            }
        ]))
        .unwrap();
        assert_eq!(array.len(), 1);
        assert_eq!(array[0].method_index, 5);
        assert_eq!(array[0].kind, LoginMethodKind::Oauth);
        assert_eq!(array[0].browser_mode.as_deref(), Some("choice"));
        assert_eq!(array[0].prompts[0].options[0].value, "cn");

        let bad_cases = [
            json!({"methods": [{"methodIndex": 0, "type": "oauth", "label": "A"}, {"methodIndex": 0, "type": "oauth", "label": "B"}]}),
            json!({"methods": [{"methodIndex": 0, "type": "unknown", "label": "A"}]}),
            json!({"methods": [{"methodIndex": 0, "type": "sms", "label": "SMS"}]}),
            json!({"methods": [{"methodIndex": 0, "type": "sms", "label": "SMS", "sms": {
                "phoneLabel": "Phone", "phonePlaceholder": "", "countryCodes": [],
                "phoneMinLength": 0, "phoneMaxLength": 11, "codeMinLength": 4, "codeMaxLength": 8,
                "resendAfterSeconds": 60, "expiresAfterSeconds": 300
            }}]}),
            json!({"methods": [{"methodIndex": 0, "type": "oauth", "label": "A", "callbackInput": "code"}]}),
            json!({"methods": [{"methodIndex": 0, "type": "oauth", "label": "A", "prompts": [{
                "key": "__proto__", "type": "text", "label": "Bad"
            }]}]}),
            json!({"methods": [{"methodIndex": 0, "type": "oauth", "label": "A", "prompts": [{
                "key": "region", "type": "select", "label": "Region", "options": []
            }]}]}),
        ];
        for bad in bad_cases {
            assert!(parse_login_methods(&bad).is_err(), "expected reject: {bad}");
        }
        let too_many = json!({
            "methods": (0..17).map(|index| json!({"methodIndex": index, "type": "oauth", "label": "A"})).collect::<Vec<_>>()
        });
        assert!(parse_login_methods(&too_many).is_err());
    }

    #[test]
    fn zcode_text_paste_requires_a_matching_unconditional_secret_field() {
        let descriptor = json!({"field":"credentialJson","accept":".json,.zsb,.txt","maxBytes":262144,"binary":false});
        let entry = json!({"type":"api","methodIndex":2,"label":"Import","file":descriptor,
            "prompts":[{"key":"credentialJson","type":"text","label":"JSON","secret":true}]});
        let project = |method: Value| parse_login_methods(&json!([method])).unwrap().remove(0);
        let valid = project(entry.clone());
        assert!(valid.unavailable_reason.is_none());
        assert!(valid.instructions.unwrap().contains("8192 bytes"));
        let mut binary_entry = entry.clone();
        binary_entry["file"]["binary"] = json!(true);
        let binary_valid = project(binary_entry);
        assert!(binary_valid.unavailable_reason.is_none());
        assert!(binary_valid.file.as_ref().is_some_and(|spec| spec.binary));
        for (key, value) in [
            ("field", json!("absent")),
            ("unknown", json!(true)),
            ("maxBytes", json!(100)),
        ] {
            let mut bad = entry.clone();
            bad["file"][key] = value;
            assert!(project(bad).unavailable_reason.is_some());
        }
        let mut missing = entry.clone();
        missing["prompts"] = json!([]);
        assert!(project(missing).unavailable_reason.is_some());
        let mut upstream = entry;
        upstream["unavailableReason"] = json!("Unavailable upstream");
        assert_eq!(
            project(upstream).unavailable_reason.as_deref(),
            Some("Unavailable upstream")
        );
    }

    #[test]
    fn required_host_capabilities_disable_only_the_affected_login_method() {
        let mut metadata = loomy_auth_methods_json();
        metadata["methods"][0]["sms"]["challenge"] =
            json!({"kind":"alicom4","captchaId":"not-projected"});
        metadata["methods"].as_array_mut().unwrap().push(json!({
            "methodIndex":6,"type":"oauth","label":"Browser code","browserMode":"plugin",
            "embeddedOnly":true,"manualCallback":true,"callbackInput":"code"
        }));
        let methods = parse_login_methods(&metadata).unwrap();
        assert_eq!(methods.len(), 4);
        assert!(methods[0].unavailable_reason.is_some());
        assert!(methods[1].unavailable_reason.is_none());
        assert!(methods[3].unavailable_reason.is_some());
        assert!(!serde_json::to_string(&methods)
            .unwrap()
            .contains("not-projected"));
    }

    #[test]
    fn renewal_result_material_accepts_token_wrapper_account_and_secret_shapes() {
        let account = flow_account();
        let existing = json!({
            "id": "account-1",
            "provider": "provider-a",
            "identity": "user-1",
            "secret": {"accessToken": "old", "refreshToken": "refresh-1"},
            "public": {"name": "original"}
        })
        .to_string();
        let (credential, expires_at_ms) =
            renewal_result_material(&account, &existing, &json!("new-token")).unwrap();
        assert!(expires_at_ms.is_none());
        let text = credential.as_str().to_owned();
        assert!(text.contains("\"accessToken\":\"new-token\""));
        assert!(text.contains("\"refreshToken\":\"refresh-1\""));
        assert!(text.contains("\"name\":\"original\""));

        let (credential, _) =
            renewal_result_material(&account, &existing, &json!({"token": "wrapped-token"}))
                .unwrap();
        assert!(credential.as_str().contains("wrapped-token"));
        assert!(credential.as_str().contains("refresh-1"));

        let normalized = json!({
            "id": "account-1",
            "provider": "provider-a",
            "identity": "user-2",
            "secret": {"accessToken": "account-token", "refreshToken": "refresh-2"},
            "public": {"name": "renamed"},
            "expiresAt": 1_800_000_000u64
        });
        let (credential, expires_at_ms) =
            renewal_result_material(&account, &existing, &normalized).unwrap();
        assert_eq!(expires_at_ms, Some(1_800_000_000_000));
        assert!(credential.as_str().contains("account-token"));
        assert!(credential.as_str().contains("refresh-2"));

        let secret = json!({
            "accessToken": "secret-token",
            "refreshToken": "refresh-3",
            "expiresAtMs": 1_800_000_000_001u64
        });
        let (credential, expires_at_ms) =
            renewal_result_material(&account, &existing, &secret).unwrap();
        assert_eq!(expires_at_ms, Some(1_800_000_000_001));
        let text = credential.as_str().to_owned();
        assert!(text.contains("secret-token"));
        assert!(text.contains("refresh-3"));

        for bad in [json!(""), json!({}), json!(null), json!({"token": ""})] {
            assert!(
                renewal_result_material(&account, &existing, &bad).is_err(),
                "expected reject: {bad}"
            );
        }
    }

    async fn runtime_test_account(
        runner: &Arc<LoginTestRunner>,
        dir: &tempfile::TempDir,
    ) -> (Arc<FileStore>, String) {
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
        let _ = runner;
        (store, account_id)
    }

    #[tokio::test]
    async fn selected_method_requires_available_metadata_before_login_start() {
        let runner = Arc::new(LoginTestRunner::new());
        let driver =
            RuntimeLoginDriver::for_test(registry_with(runner.clone()), Duration::from_secs(2));
        for (response, expected) in [
            (Value::Null, "unsupported"),
            (json!({"methods":[]}), "invalid_request"),
            (
                json!({"methods":[{"methodIndex":4,"type":"oauth","label":"Browser","unavailableReason":"Disabled"}]}),
                "unsupported",
            ),
            (json!({"methods":"malformed"}), "protocol"),
        ] {
            runner.push_admin_action(Ok(response));
            let result = driver
                .start_login(LoginDriverStart {
                    account: flow_account(),
                    cancel: CancelSignal::new(),
                    start: LoginStartOptions {
                        method_index: Some(4),
                        ..Default::default()
                    },
                })
                .await;
            assert!(matches!(result, Err(error) if error.code == expected));
        }
        assert!(!runner
            .seen()
            .iter()
            .any(|call| call.method == METHOD_LOGIN_START));
    }

    #[tokio::test]
    async fn runtime_driver_sms_login_uses_admin_action_and_seals_ticket() {
        let dir = tempfile::tempdir().unwrap();
        let runner = Arc::new(LoginTestRunner::new());
        let (store, account_id) = runtime_test_account(&runner, &dir).await;
        let accounts = ProviderAccounts::new(&store, dir.path().to_path_buf()).unwrap();
        runner.push_admin_action(Ok(loomy_auth_methods_json()));
        runner.push_admin_action(Ok(json!({
            "status": "sent",
            "ticket": {"opaque": "ticket-marker-1"},
            "retryAfterSeconds": 60,
            "expiresAfterSeconds": 300
        })));
        runner.push_admin_action(Ok(normalized_account_json(
            &account_id,
            "sms-access-marker",
        )));
        let driver: Arc<dyn ProviderLoginDriver> = Arc::new(RuntimeLoginDriver::for_test(
            registry_with(runner.clone()),
            Duration::from_secs(2),
        ));
        let started = accounts
            .start_login_flow_with_options(
                "tenant-a",
                &account_id,
                ActionInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                },
                LoginStartOptions {
                    method_index: Some(0),
                    inputs: Value::Null,
                    mode: None,
                    locale: Some("en".to_owned()),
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
            LoginFlowResult::Authorized(_) => panic!("expected sms challenge"),
        };
        let session_json = serde_json::to_value(&session).unwrap();
        assert_eq!(session_json["challenge"]["kind"], json!("sms"));
        assert_eq!(
            session_json["challenge"]["sms"]["config"]["phoneLabel"],
            Value::Null
        );
        assert_eq!(
            session_json["challenge"]["sms"]["config"]["phone_label"],
            json!("Phone")
        );
        assert!(!session_json.to_string().contains("ticket-marker-1"));
        let session_id = session_json["id"].as_str().unwrap().to_owned();
        {
            let seen = runner.seen();
            assert_eq!(seen.len(), 1);
            assert_eq!(seen[0].method, METHOD_ADMIN_ACTION);
            assert_eq!(seen[0].params["action"], json!("auth.methods"));
            assert_eq!(seen[0].params["payload"]["locale"], json!("en"));
        }
        let sent = accounts
            .step_login_flow(
                "tenant-a",
                &account_id,
                &session_id,
                StepInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                    action: LoginAction::SmsSend,
                    form_values: BTreeMap::from([
                        ("phone".to_owned(), "13800138000".to_owned()),
                        ("country_code".to_owned(), "86".to_owned()),
                    ]),
                    callback_url: None,
                    captcha: None,
                },
                driver.clone(),
                FlowOptions {
                    now_ms: 1_200,
                    timeout: Duration::from_secs(2),
                },
            )
            .await
            .unwrap();
        let sent_session = match sent {
            LoginFlowResult::Challenge(session) => session,
            LoginFlowResult::Authorized(_) => panic!("expected sent challenge"),
        };
        let sent_json = serde_json::to_value(&sent_session).unwrap();
        assert_eq!(sent_json["challenge"]["sms"]["sent"], json!(true));
        assert_eq!(sent_json["challenge"]["sms"]["phone"], json!("13800138000"));
        assert!(!sent_json.to_string().contains("ticket-marker-1"));
        {
            let seen = runner.seen();
            assert_eq!(seen.len(), 2);
            assert_eq!(seen[1].method, METHOD_ADMIN_ACTION);
            assert_eq!(seen[1].params["action"], json!("login.sms.send"));
            let flow = seen[1].params["flow"].as_str().unwrap().to_owned();
            assert!(flow.starts_with("sms_"));
            assert_eq!(seen[1].params["payload"]["methodIndex"], json!(0));
            assert_eq!(seen[1].params["payload"]["phone"], json!("13800138000"));
            assert_eq!(seen[1].params["payload"]["countryCode"], json!("86"));
            assert_eq!(seen[1].params["payload"]["ticket"], Value::Null);
            assert_eq!(seen[1].params["payload"]["captcha"], Value::Null);
        }
        let verified = accounts
            .step_login_flow(
                "tenant-a",
                &account_id,
                &session_id,
                StepInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                    action: LoginAction::SmsVerify,
                    form_values: BTreeMap::from([("code".to_owned(), "123456".to_owned())]),
                    callback_url: None,
                    captcha: None,
                },
                driver,
                FlowOptions {
                    now_ms: 1_300,
                    timeout: Duration::from_secs(2),
                },
            )
            .await
            .unwrap();
        let view = match verified {
            LoginFlowResult::Authorized(view) => view,
            LoginFlowResult::Challenge(_) => panic!("expected sms authorization"),
        };
        assert_eq!(view.status(), Status::Active);
        assert_eq!(view.credential_expires_at_ms(), Some(123_000));
        let revealed = accounts
            .reveal_credential("tenant-a", &account_id, view.generation())
            .unwrap()
            .as_str()
            .to_owned();
        assert!(revealed.contains("sms-access-marker"));
        {
            let seen = runner.seen();
            assert_eq!(seen.len(), 3);
            assert_eq!(seen[2].method, METHOD_ADMIN_ACTION);
            assert_eq!(seen[2].params["action"], json!("login.sms.verify"));
            assert_eq!(seen[2].params["payload"]["code"], json!("123456"));
            assert_eq!(
                seen[2].params["payload"]["ticket"],
                json!({"opaque": "ticket-marker-1"})
            );
            assert_eq!(seen[2].params["flow"], seen[1].params["flow"]);
        }
    }

    #[tokio::test]
    async fn desktop_import_requires_a_unique_available_pinned_method() {
        let runner = Arc::new(LoginTestRunner::new());
        let driver =
            RuntimeLoginDriver::for_test(registry_with(runner.clone()), Duration::from_secs(2));
        let import = || {
            driver.import_account(ImportDriverRequest {
                account: flow_account(),
                source: ImportSource::Desktop,
                cancel: CancelSignal::new(),
            })
        };
        let mut disabled = loomy_auth_methods_json();
        disabled["methods"][2]["unavailableReason"] = json!("Unavailable");
        let mut ambiguous = loomy_auth_methods_json();
        let mut extra = ambiguous["methods"][2].clone();
        extra["methodIndex"] = json!(100);
        ambiguous["methods"].as_array_mut().unwrap().push(extra);
        for missing in [Value::Null, json!({"methods":[]}), disabled, ambiguous] {
            runner.push_admin_action(Ok(missing));
            assert!(matches!(import().await, Err(error) if error.code == "unsupported"));
        }
        assert!(!runner
            .seen()
            .iter()
            .any(|call| call.method == METHOD_ACCOUNT_NORMALIZE));
        runner.push_admin_action(Ok(loomy_auth_methods_json()));
        runner.set_normalize(Ok(normalized_account_json(
            &flow_account().account_id,
            "fixture-only",
        )));
        assert!(matches!(import().await, Ok(DriverStep::Authorized { .. })));
        let calls = runner.seen();
        let normalizations: Vec<_> = calls
            .iter()
            .filter(|call| call.method == METHOD_ACCOUNT_NORMALIZE)
            .collect();
        assert_eq!(normalizations.len(), 1);
        assert_eq!(
            normalizations[0].params["source"],
            json!({"kind":"desktop"})
        );
    }

    #[tokio::test]
    async fn runtime_driver_lists_methods_forwards_start_options_and_imports() {
        let dir = tempfile::tempdir().unwrap();
        let runner = Arc::new(LoginTestRunner::new());
        let (store, account_id) = runtime_test_account(&runner, &dir).await;
        let accounts = ProviderAccounts::new(&store, dir.path().to_path_buf()).unwrap();
        let driver = Arc::new(RuntimeLoginDriver::for_test(
            registry_with(runner.clone()),
            Duration::from_secs(2),
        ));

        runner.push_admin_action(Ok(loomy_auth_methods_json()));
        let methods = driver
            .login_methods(LoginMethodsRequest {
                account: FlowAccount {
                    account_id: account_id.clone(),
                    ..flow_account()
                },
                locale: Some("en".to_owned()),
                cancel: CancelSignal::new(),
            })
            .await
            .unwrap();
        assert_eq!(methods.len(), 3);
        assert_eq!(methods[0].kind, LoginMethodKind::Sms);

        // OAuth start forwards methodIndex/inputs/mode/locale after auth.methods.
        runner.push_admin_action(Ok(json!({"methods": [{
            "methodIndex": 0, "type": "oauth", "label": "Browser"
        }]})));
        runner.set_start(Ok(json!({
            "flow": "flow-opt-1",
            "url": "https://example.test/login",
            "instructions": "Open the provider page",
            "poll_interval_ms": 1500,
            "external_browser": true,
            "allowed_hosts": ["example.test"]
        })));
        let started = accounts
            .start_login_flow_with_options(
                "tenant-a",
                &account_id,
                ActionInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                },
                LoginStartOptions {
                    method_index: Some(0),
                    inputs: json!({"region": "cn"}),
                    mode: Some("external".to_owned()),
                    locale: Some("en".to_owned()),
                },
                driver.clone(),
                FlowOptions {
                    now_ms: 1_400,
                    timeout: Duration::from_secs(2),
                },
            )
            .await
            .unwrap();
        let session = match started {
            LoginFlowResult::Challenge(session) => session,
            LoginFlowResult::Authorized(_) => panic!("expected oauth challenge"),
        };
        {
            let seen = runner.seen();
            let start = seen
                .iter()
                .find(|call| call.method == METHOD_LOGIN_START)
                .expect("login.start call");
            assert_eq!(start.params["payload"]["methodIndex"], json!(0));
            assert_eq!(start.params["payload"]["inputs"], json!({"region": "cn"}));
            assert_eq!(start.params["payload"]["mode"], json!("external"));
            assert_eq!(start.params["payload"]["locale"], json!("en"));
        }
        let session_id = serde_json::to_value(&session).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        accounts
            .cancel_session(
                "tenant-a",
                &account_id,
                &session_id,
                ActionInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                },
                1_450,
            )
            .unwrap();

        // Import checks the pinned API method before handing inputs to account.normalize.
        runner.push_admin_action(Ok(loomy_auth_methods_json()));
        runner.set_normalize(Ok(normalized_account_json(
            &account_id,
            "import-access-marker",
        )));
        let imported = accounts
            .import_credential_flow(
                "tenant-a",
                &account_id,
                ActionInput {
                    expected_revision: 1,
                    actor: "fixture-admin".to_owned(),
                },
                ImportSource::Manual {
                    method_index: 1,
                    inputs: json!({"text": "{\"token\":\"x\"}"}),
                },
                driver,
                FlowOptions {
                    now_ms: 1_500,
                    timeout: Duration::from_secs(2),
                },
            )
            .await
            .unwrap();
        let view = match imported {
            LoginFlowResult::Authorized(view) => view,
            LoginFlowResult::Challenge(_) => panic!("expected import authorization"),
        };
        assert_eq!(view.status(), Status::Active);
        {
            let seen = runner.seen();
            let normalize = seen
                .iter()
                .find(|call| call.method == METHOD_ACCOUNT_NORMALIZE)
                .expect("account.normalize call");
            assert_eq!(normalize.params["provider"], json!("provider-a"));
            assert_eq!(normalize.params["source"]["kind"], json!("manual"));
            assert_eq!(
                normalize.params["source"]["payload"]["methodIndex"],
                json!(1)
            );
            assert_eq!(
                normalize.params["source"]["payload"]["inputs"]["text"],
                json!("{\"token\":\"x\"}")
            );
        }
    }

    #[tokio::test]
    async fn runtime_driver_raccoon_external_injects_loopback_and_auto_callback() {
        use std::io::{Read as _, Write as _};
        let runner = Arc::new(LoginTestRunner::new());
        runner.echo_start_flow();
        runner.set_start(Ok(json!({
            "flow": "ignored",
            "url": "https://xiaohuanxiong.com/authorize?redirect=x",
            "instructions": "",
            "poll_interval_ms": 0,
            "external_browser": true,
            "allowed_hosts": ["xiaohuanxiong.com"]
        })));
        runner.push_callback(Ok(json!({
            "state": "done",
            "account": {
                "id": "account-1",
                "provider": "raccoon",
                "identity": "raccoon-identity",
                "secret": {"accessToken": "raccoon-secret"},
                "public": {"name": "raccoon"},
                "expires_at_ms": 99_000
            }
        })));
        let driver =
            RuntimeLoginDriver::for_test(registry_with(runner.clone()), Duration::from_secs(2));
        let mut account = flow_account();
        account.provider = "raccoon".to_owned();
        let started = driver
            .start_login(LoginDriverStart {
                account: account.clone(),
                cancel: CancelSignal::new(),
                start: LoginStartOptions {
                    mode: Some("external".to_owned()),
                    ..Default::default()
                },
            })
            .await
            .unwrap();
        let context = match started {
            DriverStep::Challenge { context, .. } => context,
            _ => panic!("expected awaiting authorization challenge"),
        };
        let (flow, callback_origin) = {
            let seen = runner.seen();
            assert_eq!(seen.len(), 1);
            let start = &seen[0];
            assert_eq!(start.method, METHOD_LOGIN_START);
            assert_eq!(start.params["provider"], json!("raccoon"));
            assert_eq!(start.params["payload"]["mode"], json!("external"));
            let origin = start.params["payload"]["callbackOrigin"]
                .as_str()
                .unwrap()
                .to_owned();
            assert!(origin.starts_with("http://127.0.0.1:"), "{origin}");
            let flow = start.params["flow"].as_str().unwrap().to_owned();
            (flow, origin)
        };
        assert_eq!(context, flow);
        // Simulate the browser redirect hitting the loopback callback listener.
        let port = callback_origin
            .rsplit(':')
            .next()
            .unwrap()
            .parse::<u16>()
            .unwrap();
        let target = format!("/api/session/login/remote-callback?state={flow}&code=raccoon-code");
        let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let _ = stream.write_all(
            format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        );
        let mut response = String::new();
        let _ = stream.read_to_string(&mut response);
        assert!(response.starts_with("HTTP/1.1 200 OK"), "{response}");
        // Poll consumes the captured callback and invokes login.callback.
        let step = driver
            .step_login(LoginDriverStep {
                account,
                context,
                action: LoginAction::Poll,
                form_values: BTreeMap::new(),
                callback_url: None,
                cancel: CancelSignal::new(),
                captcha: None,
            })
            .await
            .unwrap();
        match step {
            DriverStep::Authorized { credential, .. } => {
                assert!(credential.as_str().contains("raccoon-secret"));
            }
            _ => panic!("expected authorized step"),
        }
        let seen = runner.seen();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[1].method, METHOD_LOGIN_CALLBACK);
        assert_eq!(seen[1].params["flow"], json!(flow));
        assert_eq!(seen[1].params["code"], json!("raccoon-code"));
        assert_eq!(
            seen[1].params["url"],
            json!(format!("http://127.0.0.1:{port}{target}"))
        );
    }

    #[tokio::test]
    async fn runtime_driver_maps_provider_http_400_to_invalid_request() {
        let runner = Arc::new(LoginTestRunner::new());
        runner.set_start(Err(RuntimeFailure::new(
            format!(
                "provider_http:{}",
                json!({
                    "status": 400,
                    "code": null,
                    "upstreamCode": null,
                    "resetAt": null,
                    "credentialScope": null
                })
            ),
            "invalid phone number",
            false,
        )));
        let driver = RuntimeLoginDriver::for_test(registry_with(runner), Duration::from_secs(2));
        let error = driver
            .start_login(LoginDriverStart {
                account: flow_account(),
                cancel: CancelSignal::new(),
                start: LoginStartOptions::default(),
            })
            .await
            .err()
            .expect("invalid phone number must fail login start");
        assert_eq!(error.code, "invalid_request");
    }

    #[tokio::test]
    async fn login_methods_maps_unimplemented_admin_action_to_unsupported() {
        for failure in [
            RuntimeFailure::new(
                failure_code::HOST_CALL,
                "没有实现管理动作: auth.methods",
                false,
            ),
            RuntimeFailure::new(
                failure_code::HOST_CALL,
                "unknown action auth.methods",
                false,
            ),
            RuntimeFailure::new(
                format!(
                    "provider_http:{}",
                    json!({
                        "status": 501,
                        "code": null,
                        "upstreamCode": null,
                        "resetAt": null,
                        "credentialScope": null
                    })
                ),
                "not implemented",
                false,
            ),
        ] {
            let runner = Arc::new(LoginTestRunner::new());
            runner.push_admin_action(Err(failure));
            let driver =
                RuntimeLoginDriver::for_test(registry_with(runner), Duration::from_secs(2));
            let err = driver
                .login_methods(LoginMethodsRequest {
                    account: flow_account(),
                    locale: Some("zh-CN".to_owned()),
                    cancel: CancelSignal::new(),
                })
                .await
                .expect_err("legacy plugin without auth.methods should report unsupported");
            assert_eq!(err.code, "unsupported");
        }

        // Real runtime / HTTP errors must NOT be swallowed as unsupported.
        let runner = Arc::new(LoginTestRunner::new());
        runner.push_admin_action(Err(RuntimeFailure::new(
            format!(
                "provider_http:{}",
                json!({
                    "status": 403,
                    "code": null,
                    "upstreamCode": null,
                    "resetAt": null,
                    "credentialScope": null
                })
            ),
            "forbidden",
            false,
        )));
        let driver = RuntimeLoginDriver::for_test(registry_with(runner), Duration::from_secs(2));
        let err = driver
            .login_methods(LoginMethodsRequest {
                account: flow_account(),
                locale: Some("zh-CN".to_owned()),
                cancel: CancelSignal::new(),
            })
            .await
            .expect_err("HTTP 403 must not become unsupported");
        assert_eq!(err.code, "upstream_denied");
    }
}
