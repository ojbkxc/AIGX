//! Integration assembly between approved plugin-center metadata, the pinned
//! runner registry, provider account storage and host bridges.
//!
//! This module is the only supported way to turn an approved package into a
//! runnable [`ProcessRunner`]:
//! - the approved `archive_sha256` and `module_sha256` must match the supplied
//!   package bytes/artifact paths (lowercase hex verified with SHA-256);
//! - the family policy must match the runner family and QuickJS task headers
//!   must match the approved policy/id/version;
//! - Magpie provider scripts have no pinned Bun host and stay `blocked`;
//! - nothing is activated unless the caller explicitly asks for activation, and
//!   no original package bytes means a fail-closed `blocked` error.
//!
//! It also provides the parent-side account resolver used by provider host
//! bridges. The resolver reads the sealed credential store on the server only
//! when `tenant_id`, `account_id`, `account_generation` and provider
//! eligibility all match, and returns the normalized account record expected
//! by A2A provider plugins (`{id, provider, identity, secret, public}`).
//! Credentials never appear in invocation params, worker environments, logs or
//! browser-facing values; the A2A `account.get` host reply is the only path
//! that carries the record into the isolated worker, and only when the plugin
//! declared `accounts.cas.v1` and its invocation context passed the fences.

use std::fs::File;
use std::io::Read;
use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::codearts_host;
use super::host::{HostBridge, HostCallRequest, HostFailure, ProviderHost};
use super::limits::{ResourceLimits, MAX_MODULE_BYTES, MIB, TASK_SCRIPT_MAX_BYTES};
use super::policy::PermissionPolicy;
use super::registry::{
    global_registry, DrainOutcome, PluginRunner, RunnerRegistry, UninstallOutcome,
};
use super::supervisor::ProcessRunner;
use super::task::TaskSpec;
use super::{failure_code, InvocationContext, PluginFamily, RuntimeFailure};

/// A2A provider package archive ceiling (24 MiB).
pub const MAX_PROVIDER_ARCHIVE_BYTES: usize = 24 * MIB;
/// A2A local collector package archive ceiling (16 MiB).
pub const MAX_COLLECTOR_ARCHIVE_BYTES: usize = 16 * MIB;
/// A2A scheduled task package archive ceiling (2 MiB).
pub const MAX_TASK_ARCHIVE_BYTES: usize = 2 * MIB;
/// Upper bound for a sealed normalized account record (matches P4 storage).
pub const MAX_ACCOUNT_RECORD_BYTES: usize = 32 * 1024;

/// Package artifact bytes provided either inline (from an approved store that
/// kept the exact bytes) or as a server-managed path.
#[derive(Clone, Debug)]
pub enum ArtifactSource {
    Bytes(Vec<u8>),
    Path(PathBuf),
}

impl ArtifactSource {
    fn read_bounded(&self, limit: usize, label: &str) -> Result<Vec<u8>, RuntimeFailure> {
        match self {
            Self::Bytes(bytes) => {
                if bytes.is_empty() {
                    return Err(blocked(format!("{label} is empty")));
                }
                if bytes.len() > limit {
                    return Err(blocked(format!("{label} exceeds {limit} bytes")));
                }
                Ok(bytes.clone())
            }
            Self::Path(path) => {
                let meta = std::fs::symlink_metadata(path.as_path())
                    .map_err(|_| blocked(format!("{label} is missing or unreadable")))?;
                if meta.file_type().is_symlink() || !meta.is_file() {
                    return Err(blocked(format!("{label} is not a regular file")));
                }
                if meta.len() == 0 {
                    return Err(blocked(format!("{label} is empty")));
                }
                if meta.len() > limit as u64 {
                    return Err(blocked(format!("{label} exceeds {limit} bytes")));
                }
                let file = File::open(path.as_path())
                    .map_err(|_| blocked(format!("{label} is missing or unreadable")))?;
                let mut limited = file.take(limit as u64 + 1);
                let mut bytes = Vec::with_capacity(meta.len() as usize);
                limited
                    .read_to_end(&mut bytes)
                    .map_err(|_| blocked(format!("{label} could not be read")))?;
                if bytes.is_empty() {
                    return Err(blocked(format!("{label} is empty")));
                }
                if bytes.len() > limit {
                    return Err(blocked(format!("{label} exceeds {limit} bytes")));
                }
                Ok(bytes)
            }
        }
    }
}

/// Everything needed to assemble an approved runner. `archive_sha256`,
/// `module_sha256` and `policy` come from the approved plugin-center version
/// record (policy built from the approved manifests / task permissions);
/// `archive` and `module` are the exact approved package bytes or paths.
pub struct ApprovedRunnerInstall {
    pub plugin_id: String,
    pub version: String,
    pub generation: u64,
    pub family: PluginFamily,
    pub archive_sha256: String,
    pub module_sha256: String,
    pub policy: PermissionPolicy,
    pub archive: ArtifactSource,
    pub module: ArtifactSource,
    pub bridge: Arc<dyn HostBridge>,
}

/// Summary returned after installing (and optionally activating) a runner.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstalledRunner {
    pub plugin_id: String,
    pub version: String,
    pub generation: u64,
    pub family: PluginFamily,
    pub package_digest: String,
    pub module_digest: String,
    pub isolated_process: bool,
    pub activated: bool,
}

fn blocked(message: impl Into<String>) -> RuntimeFailure {
    RuntimeFailure::new(failure_code::BLOCKED, message, false)
}

fn invalid_request(message: impl Into<String>) -> RuntimeFailure {
    RuntimeFailure::new(failure_code::INVALID_REQUEST, message, false)
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn normalize_digest(raw: &str, field: &str) -> Result<String, RuntimeFailure> {
    let trimmed = raw.trim();
    if trimmed.len() != 64 || !trimmed.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(invalid_request(format!(
            "{field} must be a 64-character hex SHA-256"
        )));
    }
    Ok(trimmed.to_ascii_lowercase())
}

fn archive_limit(family: PluginFamily) -> usize {
    match family {
        PluginFamily::AgentWasm | PluginFamily::WebWasm => MAX_PROVIDER_ARCHIVE_BYTES,
        PluginFamily::LocalCollector => MAX_COLLECTOR_ARCHIVE_BYTES,
        PluginFamily::QuickJsTask => MAX_TASK_ARCHIVE_BYTES,
        PluginFamily::MagpieProviderScript => MAX_PROVIDER_ARCHIVE_BYTES,
    }
}

/// Validate approved metadata and build a process-isolated runner bound to the
/// approved archive digest. No registry state is mutated here; callers only
/// install after the runner and both digests have been verified.
fn build_process_runner(
    install: &ApprovedRunnerInstall,
) -> Result<(ProcessRunner, String, String), RuntimeFailure> {
    if install.plugin_id.is_empty()
        || install.plugin_id.len() > 128
        || install.version.is_empty()
        || install.version.len() > 64
    {
        return Err(invalid_request("plugin id or version is invalid"));
    }
    if install.generation == 0 {
        return Err(invalid_request("runner generation must be positive"));
    }
    if install.policy.family != install.family {
        return Err(invalid_request(
            "approved permission policy family does not match runner family",
        ));
    }
    if install.family == PluginFamily::MagpieProviderScript {
        return Err(blocked(
            "magpie provider scripts have no pinned Bun runtime host; runner activation is blocked",
        ));
    }
    let archive_sha256 = normalize_digest(&install.archive_sha256, "archive_sha256")?;
    let module_sha256 = normalize_digest(&install.module_sha256, "module_sha256")?;

    let archive_bytes = install
        .archive
        .read_bounded(archive_limit(install.family), "package archive")?;
    let actual_archive = sha256_hex(&archive_bytes);
    if actual_archive != archive_sha256 {
        return Err(blocked(
            "package archive bytes do not match the approved archive_sha256",
        ));
    }

    match install.family {
        PluginFamily::AgentWasm | PluginFamily::WebWasm | PluginFamily::LocalCollector => {
            let module_bytes = install
                .module
                .read_bounded(MAX_MODULE_BYTES, "wasm module")?;
            if sha256_hex(&module_bytes) != module_sha256 {
                return Err(blocked(
                    "wasm module bytes do not match the approved module_sha256",
                ));
            }
            let limits = if install.family == PluginFamily::LocalCollector {
                ResourceLimits::collector(install.policy.memory_mib)
            } else {
                ResourceLimits::provider(install.policy.memory_mib, false)
            };
            let runner = ProcessRunner::new_wasm(
                install.family,
                install.policy.clone(),
                limits,
                module_bytes,
                install.bridge.clone(),
            )?;
            let runner = runner.with_package_digest(archive_sha256.clone())?;
            Ok((runner, archive_sha256, module_sha256))
        }
        PluginFamily::QuickJsTask => {
            let script_bytes = install
                .module
                .read_bounded(TASK_SCRIPT_MAX_BYTES, "task script")?;
            if sha256_hex(&script_bytes) != module_sha256 {
                return Err(blocked(
                    "task script bytes do not match the approved module_sha256",
                ));
            }
            let script = String::from_utf8(script_bytes)
                .map_err(|_| blocked("task script is not valid UTF-8"))?;
            let parsed = TaskSpec::parse(&script)?;
            if parsed.id != install.plugin_id || parsed.version != install.version {
                return Err(blocked(
                    "task header id/version does not match the approved version",
                ));
            }
            if parsed.policy != install.policy {
                return Err(blocked(
                    "task header permissions do not match the approved permission policy",
                ));
            }
            let limits = ResourceLimits::quickjs_task(parsed.default_timeout);
            let runner = ProcessRunner::new_task(
                install.policy.clone(),
                limits,
                script,
                install.bridge.clone(),
            )?;
            let runner = runner.with_package_digest(archive_sha256.clone())?;
            Ok((runner, archive_sha256, module_sha256))
        }
        PluginFamily::MagpieProviderScript => Err(blocked(
            "magpie provider scripts have no pinned Bun runtime host; runner activation is blocked",
        )),
    }
}

/// Verify an approved package and install its runner into `registry`.
///
/// With `activate == true` install and activation happen atomically; with
/// `activate == false` the version stays installed but cannot be acquired
/// until [`activate_runner`] or a later upgrade activates it. Any digest,
/// artifact, policy or manifest mismatch fails before touching the registry.
pub fn install_approved_runner(
    registry: &RunnerRegistry,
    install: ApprovedRunnerInstall,
    activate: bool,
) -> Result<InstalledRunner, RuntimeFailure> {
    let (runner, package_digest, module_digest) = build_process_runner(&install)?;
    let runner: Arc<dyn PluginRunner> = Arc::new(runner);
    if runner.package_digest().as_deref() != Some(package_digest.as_str()) {
        return Err(RuntimeFailure::new(
            failure_code::PROTOCOL,
            "constructed runner does not pin the approved package digest",
            false,
        ));
    }
    if !runner.isolated_process() {
        return Err(RuntimeFailure::new(
            failure_code::PROTOCOL,
            "approved runner must be process isolated",
            false,
        ));
    }
    let plugin_id = install.plugin_id;
    let version = install.version;
    let generation = install.generation;
    let family = install.family;
    if activate {
        registry.install_and_activate(&plugin_id, &version, generation, runner)?;
    } else {
        registry.install(&plugin_id, &version, generation, runner)?;
    }
    Ok(InstalledRunner {
        plugin_id,
        version,
        generation,
        family,
        package_digest,
        module_digest,
        isolated_process: true,
        activated: activate,
    })
}

/// Install an approved runner into the process-wide registry used by the
/// provider-auth/check-in/routing adapters.
pub fn install_approved_runner_global(
    install: ApprovedRunnerInstall,
    activate: bool,
) -> Result<InstalledRunner, RuntimeFailure> {
    install_approved_runner(global_registry(), install, activate)
}

/// Activate a previously installed version/generation (clears drain state).
pub fn activate_runner(
    registry: &RunnerRegistry,
    plugin_id: &str,
    version: &str,
    generation: u64,
) -> Result<(), RuntimeFailure> {
    registry.activate(plugin_id, version, generation)
}

/// Stop new acquisitions for every version of `plugin_id` while existing
/// pinned leases drain. Use before uninstall/upgrade scheduling.
pub fn drain_runner(
    registry: &RunnerRegistry,
    plugin_id: &str,
) -> Result<DrainOutcome, RuntimeFailure> {
    registry.drain(plugin_id)
}

/// Remove an idle plugin entry immediately; active leases cause a retryable
/// `conflict` failure.
pub fn remove_runner(registry: &RunnerRegistry, plugin_id: &str) -> Result<bool, RuntimeFailure> {
    registry.remove(plugin_id)
}

/// Graceful uninstall: block new acquisitions, drain existing leases and
/// remove the plugin entry when no lease remains (immediately when idle).
pub fn uninstall_runner(
    registry: &RunnerRegistry,
    plugin_id: &str,
) -> Result<UninstallOutcome, RuntimeFailure> {
    registry.uninstall(plugin_id)
}

/// Server-side account lookup answering the runtime `account.get` host call and
/// CAS updates for `account.update`. Implementations must return `None` unless
/// the account is active, belongs to the tenant, still matches
/// `account_generation` and its provider is eligible for dispatch. The returned
/// record is consumed only by the parent-side host bridge and must never be
/// logged or exposed to browser callers.
pub trait RuntimeAccountResolver: Send + Sync {
    fn resolve_account(&self, context: &InvocationContext) -> Option<Value>;

    /// CAS update of the stored credential material for `account.update`.
    /// Returns `Ok(true)` when the stored material matched `expect` and was
    /// replaced, `Ok(false)` on a CAS mismatch. Errors must be fixed strings
    /// and must never include parameters, credentials or internal error text.
    fn update_account(
        &self,
        _context: &InvocationContext,
        _expect: Value,
        _secret: Value,
        _public: Value,
    ) -> Result<bool, String> {
        Err("account update is not supported".to_owned())
    }

    /// Server-side per-account egress / User-Agent policy for outbound
    /// `http.open` host calls. Never exposed to the plugin guest.
    fn account_network_policy(&self, _context: &InvocationContext) -> Option<Value> {
        None
    }

    /// Observe an upstream HTTP 429 from an account's `http.open` call.
    fn note_upstream_rate_limit(&self, _context: &InvocationContext, _retry_after_secs: u64) {}
}

/// Minimal view of the server-side sealed provider account store
/// (`plugin_package::provider_accounts`). Integration maps:
/// - [`eligible_provider`](Self::eligible_provider) to P4 dispatch eligibility
///   (`bound_dispatch` at the current time: active + generation + provider
///   expiry/source-lock checks) returning the account's provider id;
/// - [`sealed_credential_material`](Self::sealed_credential_material) to P4
///   `reveal_credential` (decrypted normalized account JSON: secret + public +
///   identity);
/// - [`update_credential_material`](Self::update_credential_material) to the
///   server-side `update_credential_cas` (`Updated => true`, `NotUpdated =>
///   false`).
///   All operations must fail closed on any mismatch or storage error; errors
///   must never embed credential material or parameters.
pub trait SealedProviderAccountBook: Send + Sync {
    fn eligible_provider(
        &self,
        tenant_id: &str,
        account_id: &str,
        account_generation: u64,
        source_lock: Option<&str>,
    ) -> Result<String, String>;

    fn sealed_credential_material(
        &self,
        tenant_id: &str,
        account_id: &str,
        expected_generation: u64,
    ) -> Result<String, String>;

    /// CAS update of the stored credential material: `expect` is the expected
    /// previous material (object), `secret`/`public` the new values. Returns
    /// `Ok(true)` on update, `Ok(false)` on CAS mismatch. The default refuses
    /// updates so read-only implementations remain valid.
    fn update_credential_material(
        &self,
        _tenant_id: &str,
        _account_id: &str,
        _account_generation: u64,
        _expect: Value,
        _secret: Value,
        _public: Value,
    ) -> Result<bool, String> {
        Err("account update is not supported".to_owned())
    }

    /// Server-side per-account egress / User-Agent policy for `http.open`.
    fn account_network_policy(&self, _tenant_id: &str, _account_id: &str) -> Option<Value> {
        None
    }

    /// Persist an upstream rate-limit observation for an account.
    fn note_rate_limit(&self, _tenant_id: &str, _account_id: &str, _retry_after_secs: u64) {}
}

/// Default [`RuntimeAccountResolver`] over a sealed provider account book.
pub struct SealedAccountResolver<B: SealedProviderAccountBook + 'static> {
    book: Arc<B>,
}

impl<B: SealedProviderAccountBook + 'static> SealedAccountResolver<B> {
    pub fn new(book: Arc<B>) -> Self {
        Self { book }
    }
}

impl<B: SealedProviderAccountBook + 'static> RuntimeAccountResolver for SealedAccountResolver<B> {
    fn resolve_account(&self, context: &InvocationContext) -> Option<Value> {
        if context.tenant_id.is_empty()
            || context.account_id.is_empty()
            || context.account_generation == 0
        {
            return None;
        }
        let provider = self
            .book
            .eligible_provider(
                &context.tenant_id,
                &context.account_id,
                context.account_generation,
                context.source_lock.as_deref(),
            )
            .ok()?;
        if provider.trim().is_empty() {
            return None;
        }
        let material = self
            .book
            .sealed_credential_material(
                &context.tenant_id,
                &context.account_id,
                context.account_generation,
            )
            .ok()?;
        build_runtime_account_record(&context.account_id, &provider, &material).ok()
    }

    fn update_account(
        &self,
        context: &InvocationContext,
        expect: Value,
        secret: Value,
        public: Value,
    ) -> Result<bool, String> {
        if context.tenant_id.is_empty()
            || context.account_id.is_empty()
            || context.account_generation == 0
        {
            return Err("account update context is invalid".to_owned());
        }
        let provider = self
            .book
            .eligible_provider(
                &context.tenant_id,
                &context.account_id,
                context.account_generation,
                context.source_lock.as_deref(),
            )
            .map_err(|_| "account is not eligible for update".to_owned())?;
        if provider.trim().is_empty() {
            return Err("account is not eligible for update".to_owned());
        }
        self.book
            .update_credential_material(
                &context.tenant_id,
                &context.account_id,
                context.account_generation,
                expect,
                secret,
                public,
            )
            .map_err(|_| "account update failed".to_owned())
    }
    fn account_network_policy(&self, context: &InvocationContext) -> Option<Value> {
        if context.tenant_id.is_empty() || context.account_id.is_empty() {
            return None;
        }
        self.book
            .account_network_policy(&context.tenant_id, &context.account_id)
    }

    fn note_upstream_rate_limit(&self, context: &InvocationContext, retry_after_secs: u64) {
        if context.tenant_id.is_empty() || context.account_id.is_empty() {
            return;
        }
        self.book
            .note_rate_limit(&context.tenant_id, &context.account_id, retry_after_secs);
    }
}

/// Wrap a sealed account book as a [`RuntimeAccountResolver`] trait object.
pub fn sealed_account_resolver<B: SealedProviderAccountBook + 'static>(
    book: Arc<B>,
) -> Arc<dyn RuntimeAccountResolver> {
    Arc::new(SealedAccountResolver::new(book))
}

fn secret_is_empty(secret: &Value) -> bool {
    match secret {
        Value::Null => true,
        Value::String(text) => text.is_empty(),
        Value::Array(items) => items.is_empty(),
        Value::Object(map) => map.is_empty(),
        _ => false,
    }
}

/// Build the normalized runtime account record from sealed credential material
/// (normalized JSON containing `secret` and optionally `public`/`identity`).
///
/// Fails closed on non-JSON/raw tokens, missing or empty `secret`, mismatched
/// `id`/`provider`, or malformed `public`/`identity`. Error messages never
/// include credential material. `id` and `provider` always come from the
/// verified invocation context/eligibility result, never from unverified input.
pub fn build_runtime_account_record(
    account_id: &str,
    provider: &str,
    credential_material: &str,
) -> Result<Value, RuntimeFailure> {
    if account_id.is_empty() || account_id.len() > 128 {
        return Err(invalid_request("runtime account id is empty or too long"));
    }
    if provider.is_empty() || provider.len() > 128 {
        return Err(invalid_request(
            "runtime account provider is empty or too long",
        ));
    }
    if credential_material.is_empty()
        || credential_material.len() > MAX_ACCOUNT_RECORD_BYTES
        || credential_material.contains('\0')
    {
        return Err(blocked(
            "sealed credential material is empty, oversized or malformed",
        ));
    }
    let parsed: Value = serde_json::from_str(credential_material)
        .map_err(|_| blocked("sealed credential material is not normalized account JSON"))?;
    let Some(object) = parsed.as_object() else {
        return Err(blocked(
            "sealed credential material must be a normalized account object",
        ));
    };
    let Some(secret) = object.get("secret") else {
        return Err(blocked("normalized account record misses secret"));
    };
    if secret_is_empty(secret) {
        return Err(blocked("normalized account record secret is empty"));
    }
    match object.get("id") {
        None | Some(Value::Null) => {}
        Some(Value::String(id)) if id.as_str() == account_id => {}
        Some(_) => {
            return Err(blocked(
                "normalized account record id does not match the invocation account",
            ))
        }
    }
    match object.get("provider") {
        None | Some(Value::Null) => {}
        Some(Value::String(stored)) if stored.as_str() == provider => {}
        Some(_) => {
            return Err(blocked(
                "normalized account record provider does not match the eligible provider",
            ))
        }
    }
    let identity = match object.get("identity") {
        None | Some(Value::Null) => account_id.to_string(),
        Some(Value::String(text)) if !text.is_empty() && text.len() <= 512 => text.clone(),
        Some(Value::String(_)) => {
            return Err(blocked(
                "normalized account record identity is empty or too long",
            ))
        }
        Some(_) => {
            return Err(blocked(
                "normalized account record identity must be a string",
            ))
        }
    };
    let public = match object.get("public") {
        None | Some(Value::Null) => json!({}),
        Some(Value::Object(map)) => Value::Object(map.clone()),
        Some(_) => {
            return Err(blocked(
                "normalized account record public field must be an object",
            ))
        }
    };
    let mut record = Map::new();
    record.insert("id".to_string(), Value::String(account_id.to_string()));
    record.insert("provider".to_string(), Value::String(provider.to_string()));
    record.insert("identity".to_string(), Value::String(identity));
    record.insert("secret".to_string(), secret.clone());
    record.insert("public".to_string(), public);
    if let Some(Value::Bool(desktop)) = object.get("desktop") {
        record.insert("desktop".to_string(), Value::Bool(*desktop));
    }
    Ok(Value::Object(record))
}

/// Host bridge wrapper that resolves `account.get` and mediates
/// `account.update` from the per-invocation context via a
/// [`RuntimeAccountResolver`] and delegates every other call to the inner host
/// (typically [`ProviderHost`]).
///
/// `account.update` validates the A2A CAS parameters, re-checks provider
/// eligibility in the resolver and never forwards parameters, credentials or
/// internal error text back to the worker. `state.*` stay explicitly
/// unimplemented so plugins cannot bypass the server-side account-store
/// CAS/generation fences.
pub struct AccountResolvingHostBridge {
    inner: Arc<dyn HostBridge>,
    accounts: Arc<dyn RuntimeAccountResolver>,
    policy: Arc<PermissionPolicy>,
    sessions: Arc<codearts_host::CodeArtsSessions>,
}

/// A2A `account.update` payload ceilings.
const MAX_ACCOUNT_UPDATE_PARAMS_BYTES: usize = 512 * 1024;
const MAX_ACCOUNT_UPDATE_EXPECT_BYTES: usize = 256 * 1024;

impl AccountResolvingHostBridge {
    pub fn new(
        inner: Arc<dyn HostBridge>,
        accounts: Arc<dyn RuntimeAccountResolver>,
        policy: Arc<PermissionPolicy>,
    ) -> Self {
        Self {
            inner,
            accounts,
            policy,
            sessions: Arc::new(codearts_host::CodeArtsSessions::new()),
        }
    }
}

/// Validate the A2A `account.update` CAS payload and normalize `expect` (which
/// may be an inline object or a JSON-encoded object string) to an object.
/// Every failure uses a fixed message that never echoes caller input.
fn parse_account_update_params(params: &Value) -> Result<(Value, Value, Value), HostFailure> {
    let Some(object) = params.as_object() else {
        return Err(HostFailure::bad_params(
            "account.update params must be a JSON object",
        ));
    };
    if params.to_string().len() > MAX_ACCOUNT_UPDATE_PARAMS_BYTES {
        return Err(HostFailure::bad_params(
            "account.update params exceed the size limit",
        ));
    }
    let secret = match object.get("secret") {
        Some(value @ Value::Object(_)) => value.clone(),
        _ => {
            return Err(HostFailure::bad_params(
                "account.update secret and public must be JSON objects",
            ))
        }
    };
    let public = match object.get("public") {
        Some(value @ Value::Object(_)) => value.clone(),
        _ => {
            return Err(HostFailure::bad_params(
                "account.update secret and public must be JSON objects",
            ))
        }
    };
    let expect = match object.get("expect") {
        Some(value @ Value::Object(_)) => value.clone(),
        Some(Value::String(encoded)) => {
            if encoded.len() > MAX_ACCOUNT_UPDATE_EXPECT_BYTES {
                return Err(HostFailure::bad_params(
                    "account.update expect exceeds the size limit",
                ));
            }
            let parsed: Value = serde_json::from_str(encoded).map_err(|_| {
                HostFailure::bad_params(
                    "account.update expect must be a JSON object or encoded object",
                )
            })?;
            if !parsed.is_object() {
                return Err(HostFailure::bad_params(
                    "account.update expect must be a JSON object or encoded object",
                ));
            }
            parsed
        }
        _ => {
            return Err(HostFailure::bad_params(
                "account.update expect must be a JSON object or encoded object",
            ))
        }
    };
    Ok((expect, secret, public))
}

#[async_trait]
impl HostBridge for AccountResolvingHostBridge {
    async fn call(&self, request: HostCallRequest) -> Result<Value, HostFailure> {
        let method = request.method.clone();
        match method.as_str() {
            "account.get" => {
                if !self.policy.family.is_wasm_provider()
                    || !self.policy.allows_capability("accounts.cas.v1")
                {
                    return Err(HostFailure::forbidden(
                        "plugin did not declare accounts.cas.v1 for this provider family",
                    ));
                }
                let Some(context) = request.context.clone() else {
                    return Err(HostFailure::forbidden(
                        "account.get requires an invocation context",
                    ));
                };
                let accounts = self.accounts.clone();
                let resolved =
                    tokio::task::spawn_blocking(move || accounts.resolve_account(&context))
                        .await
                        .map_err(|_| {
                            HostFailure::failed("account resolution task did not complete")
                        })?;
                resolved.ok_or_else(|| {
                    HostFailure::forbidden("no active account record for this invocation")
                })
            }
            "account.update" => {
                if !self.policy.family.is_wasm_provider()
                    || !self.policy.allows_capability("accounts.cas.v1")
                {
                    return Err(HostFailure::forbidden(
                        "plugin did not declare accounts.cas.v1 for this provider family",
                    ));
                }
                let Some(context) = request.context.clone() else {
                    return Err(HostFailure::forbidden(
                        "account.update requires an invocation context",
                    ));
                };
                let (expect, secret, public) = parse_account_update_params(&request.params)?;
                let accounts = self.accounts.clone();
                let updated = tokio::task::spawn_blocking(move || {
                    accounts.update_account(&context, expect, secret, public)
                })
                .await
                .map_err(|_| HostFailure::failed("account update task did not complete"))?;
                let updated = updated.map_err(|_| HostFailure::failed("account update failed"))?;
                Ok(json!({ "updated": updated }))
            }
            "codearts.session.open" => {
                if !self.policy.family.is_wasm_provider()
                    || self.policy.provider_id() != Some("codearts")
                    || !self.policy.allows_capability("http.codearts-session.v1")
                {
                    return Err(HostFailure::forbidden(
                        "codearts.session.open requires provider codearts with http.codearts-session.v1",
                    ));
                }
                if request
                    .params
                    .as_object()
                    .is_none_or(|fields| !fields.is_empty())
                {
                    return Err(HostFailure::bad_params(
                        "codearts.session.open accepts no parameters",
                    ));
                }
                let Some(context) = request.context.clone() else {
                    return Err(HostFailure::forbidden(
                        "codearts.session.open requires an invocation context",
                    ));
                };
                let accounts = self.accounts.clone();
                let resolved =
                    tokio::task::spawn_blocking(move || accounts.resolve_account(&context))
                        .await
                        .map_err(|_| {
                            HostFailure::failed("account resolution task did not complete")
                        })?;
                let account = resolved.ok_or_else(|| {
                    HostFailure::forbidden("no active account record for this invocation")
                })?;
                let invocation = request
                    .context
                    .as_ref()
                    .map(|context| context.invocation_id.clone())
                    .filter(|id| !id.is_empty())
                    .unwrap_or_else(|| "default".to_string());
                self.sessions.open(&account, &invocation).await
            }
            "codearts.session.close" => {
                if !self.policy.family.is_wasm_provider()
                    || self.policy.provider_id() != Some("codearts")
                    || !self.policy.allows_capability("http.codearts-session.v1")
                {
                    return Err(HostFailure::forbidden(
                        "codearts.session.close requires provider codearts with http.codearts-session.v1",
                    ));
                }
                if request
                    .params
                    .as_object()
                    .is_none_or(|fields| !fields.is_empty())
                {
                    return Err(HostFailure::bad_params(
                        "codearts.session.close accepts no parameters",
                    ));
                }
                let invocation = request
                    .context
                    .as_ref()
                    .map(|context| context.invocation_id.clone())
                    .filter(|id| !id.is_empty())
                    .unwrap_or_else(|| "default".to_string());
                self.sessions.close(&invocation).await
            }
            "http.open" => {
                if self.policy.provider_id() == Some("codearts") {
                    let url = request
                        .params
                        .get("url")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if url.starts_with(
                        "https://snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions",
                    ) {
                        if !self.policy.allows_capability("http.codearts-session.v1") {
                            return Err(HostFailure::forbidden(
                                "CodeArts conversation requires http.codearts-session.v1",
                            ));
                        }
                        let invocation = request
                            .context
                            .as_ref()
                            .map(|context| context.invocation_id.clone())
                            .filter(|id| !id.is_empty())
                            .unwrap_or_else(|| "default".to_string());
                        let session = self.sessions.session_id(&invocation).ok_or_else(|| {
                            HostFailure::new(
                                "codearts_session_unavailable",
                                "CodeArts conversation is missing its heartbeat session",
                            )
                        })?;
                        let header = request
                            .params
                            .get("headers")
                            .and_then(Value::as_object)
                            .and_then(|headers| {
                                headers.iter().find_map(|(name, value)| {
                                    name.eq_ignore_ascii_case("user-session-id")
                                        .then(|| value.as_str())
                                        .flatten()
                                })
                            });
                        if header != Some(session.as_str()) {
                            return Err(HostFailure::new(
                                "codearts_session_unavailable",
                                "CodeArts conversation session id does not match the heartbeat session",
                            ));
                        }
                    }
                }
                let account_context = request.context.clone();
                let mut request = request;
                if let Some(obj) = request.params.as_object_mut() {
                    // Strip guest-supplied host-only keys: a plugin can never
                    // pick its own proxy through bridge-injected fields.
                    obj.remove("account_proxy_url");
                    obj.remove("account_direct");
                }
                let network_policy = account_context
                    .as_ref()
                    .filter(|c| !c.account_id.is_empty() && !c.tenant_id.is_empty())
                    .and_then(|c| self.accounts.account_network_policy(c));
                if let Some(policy) = &network_policy {
                    let ua = policy
                        .get("user_agent")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if !ua.is_empty() {
                        if let Some(obj) = request.params.as_object_mut() {
                            let headers = obj
                                .entry("headers".to_string())
                                .or_insert_with(|| json!({}));
                            if let Some(hmap) = headers.as_object_mut() {
                                hmap.retain(|k, _| !k.eq_ignore_ascii_case("user-agent"));
                                if hmap.len() < 128 {
                                    hmap.insert(
                                        "user-agent".to_owned(),
                                        Value::String(ua.to_owned()),
                                    );
                                }
                            }
                        }
                    }
                    if policy
                        .get("proxy_error")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty())
                    {
                        return Err(HostFailure::failed(
                            "configured account proxy is unavailable",
                        ));
                    }
                    if let Some(obj) = request.params.as_object_mut() {
                        obj.insert(
                            "account_proxy_url".to_owned(),
                            policy.get("proxy_url").cloned().unwrap_or(Value::Null),
                        );
                        obj.insert(
                            "account_direct".to_owned(),
                            policy.get("direct").cloned().unwrap_or(Value::Bool(false)),
                        );
                    }
                }
                let result = self.inner.call(request).await;
                if let (Ok(value), Some(ctx)) = (&result, account_context.as_ref()) {
                    if value.get("status").and_then(Value::as_u64) == Some(429) {
                        let retry_after = value
                            .get("headers")
                            .and_then(Value::as_object)
                            .and_then(|h| {
                                h.iter().find_map(|(k, v)| {
                                    k.eq_ignore_ascii_case("retry-after")
                                        .then(|| v.as_str())
                                        .flatten()
                                })
                            })
                            .and_then(|s| s.trim().parse::<u64>().ok())
                            .unwrap_or(60);
                        let accounts = self.accounts.clone();
                        let ctx_owned = ctx.clone();
                        let _ = tokio::task::spawn_blocking(move || {
                            accounts.note_upstream_rate_limit(&ctx_owned, retry_after);
                        })
                        .await;
                    }
                }
                result
            }
            _ => self.inner.call(request).await,
        }
    }
}

/// Ready-to-install provider host bridge: standard [`ProviderHost`] mediation
/// plus per-invocation `account.get` resolution and `account.update` CAS
/// mediation. Credentials resolved here stay in the server-side account store;
/// the only credential-bearing output is the A2A `account.get` host reply for
/// an eligible, generation-matched account.
pub fn provider_host_bridge(
    policy: Arc<PermissionPolicy>,
    accounts: Arc<dyn RuntimeAccountResolver>,
) -> Arc<dyn HostBridge> {
    Arc::new(AccountResolvingHostBridge::new(
        Arc::new(ProviderHost::new(policy.clone())),
        accounts,
        policy,
    ))
}

/// Install an approved Wasm provider runner with the standard server-side
/// account-resolving host bridge.
///
/// Wiring signature for the provider-account store:
/// `install_approved_provider_runner(&registry, install, book, activate)` where
/// `book: Arc<B>` implements [`SealedProviderAccountBook`]. The runner's
/// `install.bridge` is replaced by
/// `provider_host_bridge(Arc::new(install.policy.clone()), sealed_account_resolver(book))`,
/// so `account.get` resolves only for eligible generation-matched accounts and
/// `account.update` performs a server-side CAS (`state.*` remain
/// unimplemented). Package bytes, approved digests and the matching
/// [`PermissionPolicy`] still come from [`ApprovedRunnerInstall`] and are
/// verified exactly as for [`install_approved_runner`].
pub fn install_approved_provider_runner<B: SealedProviderAccountBook + 'static>(
    registry: &RunnerRegistry,
    install: ApprovedRunnerInstall,
    book: Arc<B>,
    activate: bool,
) -> Result<InstalledRunner, RuntimeFailure> {
    if !install.family.is_wasm_provider() {
        return Err(invalid_request(
            "account-resolving host bridge requires an Agent/Web Wasm provider runner",
        ));
    }
    let policy = Arc::new(install.policy.clone());
    let mut install = install;
    install.bridge = provider_host_bridge(policy, sealed_account_resolver(book));
    install_approved_runner(registry, install, activate)
}

/// Process-wide variant of [`install_approved_provider_runner`].
pub fn install_approved_provider_runner_global<B: SealedProviderAccountBook + 'static>(
    install: ApprovedRunnerInstall,
    book: Arc<B>,
    activate: bool,
) -> Result<InstalledRunner, RuntimeFailure> {
    install_approved_provider_runner(global_registry(), install, book, activate)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    use async_trait::async_trait;
    use serde_json::json;

    use crate::plugin_runtime::host::DenyHost;

    fn digest(bytes: &[u8]) -> String {
        sha256_hex(bytes)
    }

    fn wasm_module() -> Vec<u8> {
        b"\0asm\x01\0\0\0".to_vec()
    }

    fn wasm_policy(family: PluginFamily) -> PermissionPolicy {
        let mut policy = PermissionPolicy::empty(family);
        policy.capabilities.insert("accounts.cas.v1".to_string());
        policy
    }

    fn wasm_install(
        plugin_id: &str,
        version: &str,
        generation: u64,
        family: PluginFamily,
        archive: &[u8],
        module: &[u8],
        policy: PermissionPolicy,
    ) -> ApprovedRunnerInstall {
        ApprovedRunnerInstall {
            plugin_id: plugin_id.to_string(),
            version: version.to_string(),
            generation,
            family,
            archive_sha256: digest(archive),
            module_sha256: digest(module),
            policy,
            archive: ArtifactSource::Bytes(archive.to_vec()),
            module: ArtifactSource::Bytes(module.to_vec()),
            bridge: Arc::new(DenyHost),
        }
    }

    fn task_script(id: &str, version: &str, permissions: Value) -> String {
        format!(
            "/* @agent2api-task-plugin\n{}\n*/\nexport async function onSchedule(ctx) {{ return 1; }}\n",
            json!({
                "id": id,
                "name": "Demo Task",
                "version": version,
                "defaultTimeout": 15,
                "permissions": permissions
            })
        )
    }

    #[test]
    fn approved_wasm_runner_installs_with_archive_digest_and_activation() {
        let archive = b"approved-provider-archive-bytes";
        let module = wasm_module();
        let archive_digest = digest(archive);
        let module_digest = digest(&module);
        let registry = RunnerRegistry::new();
        let install = wasm_install(
            "demo-provider",
            "1.2.3",
            7,
            PluginFamily::AgentWasm,
            archive,
            &module,
            wasm_policy(PluginFamily::AgentWasm),
        );
        let summary = install_approved_runner(&registry, install, true).unwrap();
        assert_eq!(summary.plugin_id, "demo-provider");
        assert_eq!(summary.version, "1.2.3");
        assert_eq!(summary.generation, 7);
        assert_eq!(summary.family, PluginFamily::AgentWasm);
        assert_eq!(summary.package_digest, archive_digest);
        assert_eq!(summary.module_digest, module_digest);
        assert!(summary.isolated_process);
        assert!(summary.activated);
        let lease = registry.acquire("demo-provider").unwrap();
        assert_eq!(lease.version(), "1.2.3");
        assert_eq!(lease.generation(), 7);
        assert_eq!(
            lease.package_digest().as_deref(),
            Some(archive_digest.as_str())
        );
        assert_eq!(lease.family(), PluginFamily::AgentWasm);
        assert!(lease.isolated_process());
    }

    #[test]
    fn inactive_install_requires_explicit_activation() {
        let archive = b"approved-archive";
        let module = wasm_module();
        let archive_digest = digest(archive);
        let registry = RunnerRegistry::new();
        let install = wasm_install(
            "inactive-provider",
            "1.0.0",
            1,
            PluginFamily::WebWasm,
            archive,
            &module,
            wasm_policy(PluginFamily::WebWasm),
        );
        let summary = install_approved_runner(&registry, install, false).unwrap();
        assert!(!summary.activated);
        assert!(registry.is_installed("inactive-provider"));
        assert_eq!(
            registry.acquire("inactive-provider").err().unwrap().code,
            failure_code::NOT_READY
        );
        activate_runner(&registry, "inactive-provider", "1.0.0", 1).unwrap();
        let lease = registry.acquire("inactive-provider").unwrap();
        assert_eq!(lease.version(), "1.0.0");
        assert_eq!(
            lease.package_digest().as_deref(),
            Some(archive_digest.as_str())
        );
    }

    #[test]
    fn digest_mismatch_missing_or_unapproved_artifacts_fail_closed() {
        let archive = b"approved-archive";
        let module = wasm_module();
        let registry = RunnerRegistry::new();
        let mut bad_archive = wasm_install(
            "bad-archive",
            "1.0.0",
            1,
            PluginFamily::AgentWasm,
            archive,
            &module,
            wasm_policy(PluginFamily::AgentWasm),
        );
        bad_archive.archive = ArtifactSource::Bytes(b"different-archive".to_vec());
        let err = install_approved_runner(&registry, bad_archive, true).unwrap_err();
        assert_eq!(err.code, failure_code::BLOCKED);
        assert!(!registry.is_installed("bad-archive"));

        let mut bad_module = wasm_install(
            "bad-module",
            "1.0.0",
            1,
            PluginFamily::AgentWasm,
            archive,
            &module,
            wasm_policy(PluginFamily::AgentWasm),
        );
        bad_module.module = ArtifactSource::Bytes(b"\0asm\x01\0\0\0extra".to_vec());
        let err = install_approved_runner(&registry, bad_module, true).unwrap_err();
        assert_eq!(err.code, failure_code::BLOCKED);
        assert!(!registry.is_installed("bad-module"));

        // No original package bytes present: missing path is reported as blocked.
        let mut missing = wasm_install(
            "missing-artifact",
            "1.0.0",
            1,
            PluginFamily::AgentWasm,
            archive,
            &module,
            wasm_policy(PluginFamily::AgentWasm),
        );
        missing.archive = ArtifactSource::Path(PathBuf::from(
            "definitely-not-a-real-plugin-archive-12345.zip",
        ));
        let err = install_approved_runner(&registry, missing, true).unwrap_err();
        assert_eq!(err.code, failure_code::BLOCKED);
        assert!(!registry.is_installed("missing-artifact"));

        // Invalid/unapproved digest metadata is rejected before any install.
        let mut bad_digest = wasm_install(
            "bad-digest",
            "1.0.0",
            1,
            PluginFamily::AgentWasm,
            archive,
            &module,
            wasm_policy(PluginFamily::AgentWasm),
        );
        bad_digest.archive_sha256 = "not-a-sha256".to_string();
        let err = install_approved_runner(&registry, bad_digest, true).unwrap_err();
        assert_eq!(err.code, failure_code::INVALID_REQUEST);
        assert!(!registry.is_installed("bad-digest"));
    }

    #[test]
    fn artifact_paths_are_read_bounded_and_verified() {
        let dir = tempfile::tempdir().unwrap();
        let archive = b"approved-archive-on-disk";
        let module = wasm_module();
        let archive_path = dir.path().join("package.zip");
        let module_path = dir.path().join("module.wasm");
        std::fs::write(&archive_path, archive).unwrap();
        std::fs::write(&module_path, &module).unwrap();
        let registry = RunnerRegistry::new();
        let mut install = wasm_install(
            "path-provider",
            "1.0.0",
            1,
            PluginFamily::LocalCollector,
            archive,
            &module,
            wasm_policy(PluginFamily::LocalCollector),
        );
        install.archive = ArtifactSource::Path(archive_path);
        install.module = ArtifactSource::Path(module_path);
        let summary = install_approved_runner(&registry, install, true).unwrap();
        assert_eq!(summary.family, PluginFamily::LocalCollector);
        assert_eq!(summary.package_digest, digest(archive));
        let archive_digest = digest(archive);
        let lease = registry.acquire("path-provider").unwrap();
        assert_eq!(
            lease.package_digest().as_deref(),
            Some(archive_digest.as_str())
        );
    }

    #[test]
    fn magpie_family_and_policy_mismatch_are_blocked_without_installing() {
        let archive = b"magpie-archive";
        let module = b"script-bytes".to_vec();
        let registry = RunnerRegistry::new();
        let magpie = wasm_install(
            "magpie-provider",
            "1.0.0",
            1,
            PluginFamily::MagpieProviderScript,
            archive,
            &module,
            PermissionPolicy::empty(PluginFamily::MagpieProviderScript),
        );
        let err = install_approved_runner(&registry, magpie, true).unwrap_err();
        assert_eq!(err.code, failure_code::BLOCKED);
        assert!(!registry.is_installed("magpie-provider"));

        let mismatch = wasm_install(
            "policy-mismatch",
            "1.0.0",
            1,
            PluginFamily::AgentWasm,
            archive,
            &wasm_module(),
            wasm_policy(PluginFamily::WebWasm),
        );
        let err = install_approved_runner(&registry, mismatch, true).unwrap_err();
        assert_eq!(err.code, failure_code::INVALID_REQUEST);
        assert!(!registry.is_installed("policy-mismatch"));
    }

    #[test]
    fn quickjs_task_header_must_match_approved_policy_and_identity() {
        let permissions = json!({"domains": [], "notify": false, "captcha": false});
        let script = task_script("demo-task", "1.0.0", permissions.clone());
        let archive = b"approved-task-archive";
        let policy = PermissionPolicy::task_from_permissions(&permissions).unwrap();
        let registry = RunnerRegistry::new();
        let install = ApprovedRunnerInstall {
            plugin_id: "demo-task".to_string(),
            version: "1.0.0".to_string(),
            generation: 1,
            family: PluginFamily::QuickJsTask,
            archive_sha256: digest(archive),
            module_sha256: digest(script.as_bytes()),
            policy: policy.clone(),
            archive: ArtifactSource::Bytes(archive.to_vec()),
            module: ArtifactSource::Bytes(script.as_bytes().to_vec()),
            bridge: Arc::new(DenyHost),
        };
        let summary = install_approved_runner(&registry, install, true).unwrap();
        let archive_digest = digest(archive);
        assert_eq!(summary.family, PluginFamily::QuickJsTask);
        assert_eq!(summary.package_digest, archive_digest);
        assert_eq!(summary.module_digest, digest(script.as_bytes()));
        let lease = registry.acquire("demo-task").unwrap();
        assert_eq!(
            lease.package_digest().as_deref(),
            Some(archive_digest.as_str())
        );
        drop(lease);

        // Header permissions that differ from the approved policy are blocked.
        let mut mismatch = PermissionPolicy::task_from_permissions(&json!({
            "domains": ["example.com"],
            "notify": false,
            "captcha": false
        }))
        .unwrap();
        mismatch.family = PluginFamily::QuickJsTask;
        let install = ApprovedRunnerInstall {
            plugin_id: "demo-task".to_string(),
            version: "1.0.0".to_string(),
            generation: 2,
            family: PluginFamily::QuickJsTask,
            archive_sha256: digest(archive),
            module_sha256: digest(script.as_bytes()),
            policy: mismatch,
            archive: ArtifactSource::Bytes(archive.to_vec()),
            module: ArtifactSource::Bytes(script.as_bytes().to_vec()),
            bridge: Arc::new(DenyHost),
        };
        let err = install_approved_runner(&registry, install, true).unwrap_err();
        assert_eq!(err.code, failure_code::BLOCKED);
        assert_eq!(registry.versions("demo-task").len(), 1);

        // Header identity that differs from the approved plugin id is blocked.
        let other_script = task_script("other-task", "1.0.0", permissions.clone());
        let install = ApprovedRunnerInstall {
            plugin_id: "demo-task".to_string(),
            version: "1.0.0".to_string(),
            generation: 2,
            family: PluginFamily::QuickJsTask,
            archive_sha256: digest(archive),
            module_sha256: digest(other_script.as_bytes()),
            policy,
            archive: ArtifactSource::Bytes(archive.to_vec()),
            module: ArtifactSource::Bytes(other_script.as_bytes().to_vec()),
            bridge: Arc::new(DenyHost),
        };
        let err = install_approved_runner(&registry, install, true).unwrap_err();
        assert_eq!(err.code, failure_code::BLOCKED);
        assert_eq!(registry.versions("demo-task").len(), 1);
    }

    #[allow(clippy::type_complexity)]
    struct FakeBook {
        provider: Result<String, String>,
        material: Result<String, String>,
        update: Result<bool, String>,
        calls: Mutex<Vec<(String, String, u64, Option<String>)>>,
        updates: Mutex<Vec<(String, String, u64, Value, Value, Value)>>,
    }

    impl FakeBook {
        fn new(provider: &str, material: Value) -> Self {
            Self {
                provider: Ok(provider.to_string()),
                material: Ok(material.to_string()),
                update: Ok(true),
                calls: Mutex::new(Vec::new()),
                updates: Mutex::new(Vec::new()),
            }
        }
    }

    impl SealedProviderAccountBook for FakeBook {
        fn eligible_provider(
            &self,
            tenant_id: &str,
            account_id: &str,
            account_generation: u64,
            source_lock: Option<&str>,
        ) -> Result<String, String> {
            self.calls.lock().unwrap().push((
                tenant_id.to_string(),
                account_id.to_string(),
                account_generation,
                source_lock.map(str::to_string),
            ));
            self.provider.clone()
        }

        fn sealed_credential_material(
            &self,
            _tenant_id: &str,
            _account_id: &str,
            _expected_generation: u64,
        ) -> Result<String, String> {
            self.material.clone()
        }

        fn update_credential_material(
            &self,
            tenant_id: &str,
            account_id: &str,
            account_generation: u64,
            expect: Value,
            secret: Value,
            public: Value,
        ) -> Result<bool, String> {
            self.updates.lock().unwrap().push((
                tenant_id.to_string(),
                account_id.to_string(),
                account_generation,
                expect,
                secret,
                public,
            ));
            self.update.clone()
        }
    }

    fn account_context() -> InvocationContext {
        InvocationContext {
            tenant_id: "default".to_string(),
            account_id: "acc-1".to_string(),
            account_generation: 3,
            source_lock: Some("lock-abc".to_string()),
            ..InvocationContext::default()
        }
    }

    #[test]
    fn sealed_resolver_returns_normalized_record_only_for_eligible_generation() {
        let book = Arc::new(FakeBook::new(
            "demo",
            json!({
                "id": "acc-1",
                "provider": "demo",
                "identity": "user@example.com",
                "secret": {"accessToken": "tok-1"},
                "public": {"userAgent": "demo-agent"}
            }),
        ));
        let resolver = SealedAccountResolver::new(book.clone());
        let record = resolver.resolve_account(&account_context()).unwrap();
        assert_eq!(record["id"], json!("acc-1"));
        assert_eq!(record["provider"], json!("demo"));
        assert_eq!(record["identity"], json!("user@example.com"));
        assert_eq!(record["secret"], json!({"accessToken": "tok-1"}));
        assert_eq!(record["public"]["userAgent"], json!("demo-agent"));
        let calls = book.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "default");
        assert_eq!(calls[0].1, "acc-1");
        assert_eq!(calls[0].2, 3);
        assert_eq!(calls[0].3.as_deref(), Some("lock-abc"));
    }

    #[test]
    fn sealed_resolver_fails_closed_for_invalid_context_and_book_errors() {
        let book = Arc::new(FakeBook::new("demo", json!({"secret": {"token": "x"}})));
        let resolver = SealedAccountResolver::new(book.clone());

        let mut empty_tenant = account_context();
        empty_tenant.tenant_id.clear();
        assert!(resolver.resolve_account(&empty_tenant).is_none());
        let mut empty_account = account_context();
        empty_account.account_id.clear();
        assert!(resolver.resolve_account(&empty_account).is_none());
        let mut zero_generation = account_context();
        zero_generation.account_generation = 0;
        assert!(resolver.resolve_account(&zero_generation).is_none());
        assert!(book.calls.lock().unwrap().is_empty());

        let ineligible = Arc::new(FakeBook {
            provider: Err("generation_stale".to_string()),
            material: Ok(json!({"secret": {"token": "x"}}).to_string()),
            update: Ok(true),
            calls: Mutex::new(Vec::new()),
            updates: Mutex::new(Vec::new()),
        });
        assert!(SealedAccountResolver::new(ineligible)
            .resolve_account(&account_context())
            .is_none());

        let empty_provider = Arc::new(FakeBook {
            provider: Ok(String::new()),
            material: Ok(json!({"secret": {"token": "x"}}).to_string()),
            update: Ok(true),
            calls: Mutex::new(Vec::new()),
            updates: Mutex::new(Vec::new()),
        });
        assert!(SealedAccountResolver::new(empty_provider)
            .resolve_account(&account_context())
            .is_none());

        let no_material = Arc::new(FakeBook {
            provider: Ok("demo".to_string()),
            material: Err("conflict".to_string()),
            update: Ok(true),
            calls: Mutex::new(Vec::new()),
            updates: Mutex::new(Vec::new()),
        });
        assert!(SealedAccountResolver::new(no_material)
            .resolve_account(&account_context())
            .is_none());

        for bad_material in [
            "not-json".to_string(),
            "\"raw-token\"".to_string(),
            json!({"secret": {}}).to_string(),
            json!({"secret": null}).to_string(),
            json!({"secret": {"token": "x"}, "id": "someone-else"}).to_string(),
            json!({"secret": {"token": "x"}, "provider": "wrong"}).to_string(),
            json!({"secret": {"token": "x"}, "identity": 42}).to_string(),
            json!({"secret": {"token": "x"}, "public": "not-an-object"}).to_string(),
        ] {
            let bad = Arc::new(FakeBook {
                provider: Ok("demo".to_string()),
                material: Ok(bad_material),
                update: Ok(true),
                calls: Mutex::new(Vec::new()),
                updates: Mutex::new(Vec::new()),
            });
            assert!(SealedAccountResolver::new(bad)
                .resolve_account(&account_context())
                .is_none());
        }
    }

    #[test]
    fn account_record_builder_defaults_identity_and_rejects_malformed_material() {
        let record =
            build_runtime_account_record("acc-9", "provider-x", r#"{"secret":"opaque"}"#).unwrap();
        assert_eq!(
            record,
            json!({
                "id": "acc-9",
                "provider": "provider-x",
                "identity": "acc-9",
                "secret": "opaque",
                "public": {}
            })
        );
        let err = build_runtime_account_record("acc-9", "provider-x", "plain-token").unwrap_err();
        assert_eq!(err.code, failure_code::BLOCKED);
        let err =
            build_runtime_account_record("acc-9", "provider-x", r#"{"public":{}}"#).unwrap_err();
        assert_eq!(err.code, failure_code::BLOCKED);
        let too_big = format!(r#"{{"secret":"{}"}}"#, "x".repeat(MAX_ACCOUNT_RECORD_BYTES));
        let err = build_runtime_account_record("acc-9", "provider-x", &too_big).unwrap_err();
        assert_eq!(err.code, failure_code::BLOCKED);
    }

    struct FakeResolver {
        resolved: Option<Value>,
        seen: Mutex<Vec<InvocationContext>>,
        update: Result<bool, String>,
        updates: Mutex<Vec<(InvocationContext, Value, Value, Value)>>,
    }

    impl FakeResolver {
        fn new(resolved: Option<Value>) -> Self {
            Self {
                resolved,
                seen: Mutex::new(Vec::new()),
                update: Ok(true),
                updates: Mutex::new(Vec::new()),
            }
        }

        fn with_update(resolved: Option<Value>, update: Result<bool, String>) -> Self {
            let mut resolver = Self::new(resolved);
            resolver.update = update;
            resolver
        }
    }

    impl RuntimeAccountResolver for FakeResolver {
        fn resolve_account(&self, context: &InvocationContext) -> Option<Value> {
            self.seen.lock().unwrap().push(context.clone());
            self.resolved.clone()
        }

        fn update_account(
            &self,
            context: &InvocationContext,
            expect: Value,
            secret: Value,
            public: Value,
        ) -> Result<bool, String> {
            self.updates
                .lock()
                .unwrap()
                .push((context.clone(), expect, secret, public));
            self.update.clone()
        }
    }

    struct EchoHost;

    #[async_trait]
    impl HostBridge for EchoHost {
        async fn call(&self, request: HostCallRequest) -> Result<Value, HostFailure> {
            Ok(json!({"delegated": request.method}))
        }
    }

    #[tokio::test]
    async fn account_bridge_checks_context_capability_and_delegates_other_calls() {
        let resolver = Arc::new(FakeResolver::new(Some(
            json!({"id": "acc-1", "secret": "opaque"}),
        )));
        let mut policy = wasm_policy(PluginFamily::AgentWasm);
        policy.capabilities.insert("clock.v1".to_string());
        let policy = Arc::new(policy);
        let bridge =
            AccountResolvingHostBridge::new(Arc::new(EchoHost), resolver.clone(), policy.clone());

        // Missing invocation context is refused and never reaches the resolver.
        let missing = bridge
            .call(HostCallRequest::new("account.get", json!({})))
            .await
            .unwrap_err();
        assert_eq!(missing.code, failure_code::FORBIDDEN);
        assert!(resolver.seen.lock().unwrap().is_empty());

        let context = account_context();
        let record = bridge
            .call(HostCallRequest::new("account.get", json!({})).with_context(context.clone()))
            .await
            .unwrap();
        assert_eq!(record["id"], json!("acc-1"));
        {
            let seen = resolver.seen.lock().unwrap();
            assert_eq!(seen.len(), 1);
            assert_eq!(seen[0], context);
        }

        // Capability is required even when context and resolver are present.
        let no_capability = Arc::new(PermissionPolicy::empty(PluginFamily::AgentWasm));
        let restricted =
            AccountResolvingHostBridge::new(Arc::new(EchoHost), resolver.clone(), no_capability);
        let denied = restricted
            .call(HostCallRequest::new("account.get", json!({})).with_context(context.clone()))
            .await
            .unwrap_err();
        assert_eq!(denied.code, failure_code::FORBIDDEN);

        // Unresolved accounts fail closed.
        let unresolved = Arc::new(FakeResolver::new(None));
        let bridge_unresolved =
            AccountResolvingHostBridge::new(Arc::new(EchoHost), unresolved, policy.clone());
        let denied = bridge_unresolved
            .call(HostCallRequest::new("account.get", json!({})).with_context(context.clone()))
            .await
            .unwrap_err();
        assert_eq!(denied.code, failure_code::FORBIDDEN);

        // state.* are delegated to the inner host (ProviderHost owns state).
        for method in ["state.get", "state.compare_exchange"] {
            let value = bridge
                .call(HostCallRequest::new(method, json!({})).with_context(context.clone()))
                .await
                .unwrap();
            assert_eq!(value, json!({"delegated": method}));
        }

        // Other calls are delegated to the inner host.
        let delegated = bridge
            .call(HostCallRequest::new("clock.now", json!({})))
            .await
            .unwrap();
        assert_eq!(delegated, json!({"delegated": "clock.now"}));
    }

    #[tokio::test]
    async fn provider_host_bridge_composes_provider_host_with_account_resolution() {
        let mut policy = wasm_policy(PluginFamily::AgentWasm);
        policy.capabilities.insert("clock.v1".to_string());
        let policy = Arc::new(policy);
        let resolver = Arc::new(FakeResolver::new(Some(json!({
            "id": "acc-1",
            "provider": "demo",
            "identity": "user@example.com",
            "secret": {"accessToken": "tok"},
            "public": {}
        }))));
        let bridge = provider_host_bridge(policy, resolver.clone());

        let now = bridge
            .call(HostCallRequest::new("clock.now", json!({})))
            .await
            .unwrap();
        assert!(now.is_number());
        let record = bridge
            .call(HostCallRequest::new("account.get", json!({})).with_context(account_context()))
            .await
            .unwrap();
        assert_eq!(record["secret"], json!({"accessToken": "tok"}));
        assert_eq!(resolver.seen.lock().unwrap().len(), 1);
        let update = bridge
            .call(
                HostCallRequest::new(
                    "account.update",
                    json!({
                        "expect": {"secret": {"accessToken": "tok"}},
                        "secret": {"accessToken": "new-tok"},
                        "public": {"name": "updated"},
                    }),
                )
                .with_context(account_context()),
            )
            .await
            .unwrap();
        assert_eq!(update, json!({"updated": true}));
        assert_eq!(resolver.updates.lock().unwrap().len(), 1);
        let state = bridge
            .call(HostCallRequest::new("state.get", json!({})).with_context(account_context()))
            .await
            .unwrap_err();
        assert_eq!(state.code, "forbidden");
    }

    #[test]
    fn approved_provider_install_wires_sealed_account_resolver_bridge() {
        let archive = b"approved-provider-archive";
        let module = wasm_module();
        let registry = RunnerRegistry::new();
        let install = wasm_install(
            "demo-provider",
            "1.0.0",
            1,
            PluginFamily::AgentWasm,
            archive,
            &module,
            wasm_policy(PluginFamily::AgentWasm),
        );
        let book = Arc::new(FakeBook::new("demo", json!({"secret": {"token": "tok"}})));
        let expected_digest = digest(archive);
        let summary = install_approved_provider_runner(&registry, install, book, true).unwrap();
        assert!(summary.activated);
        assert_eq!(summary.package_digest.as_str(), expected_digest.as_str());
        let lease = registry.acquire("demo-provider").unwrap();
        assert_eq!(lease.version(), "1.0.0");
        assert_eq!(
            lease.package_digest().as_deref(),
            Some(expected_digest.as_str())
        );

        let task = wasm_install(
            "demo-task",
            "1.0.0",
            1,
            PluginFamily::QuickJsTask,
            archive,
            &module,
            wasm_policy(PluginFamily::QuickJsTask),
        );
        let err = install_approved_provider_runner(
            &registry,
            task,
            Arc::new(FakeBook::new("demo", json!({"secret": {"token": "tok"}}))),
            true,
        )
        .unwrap_err();
        assert_eq!(err.code, failure_code::INVALID_REQUEST);
    }

    #[test]
    fn sealed_resolver_update_account_rechecks_eligibility_and_sanitizes_errors() {
        let book = Arc::new(FakeBook::new("demo", json!({"secret": {"token": "x"}})));
        let resolver = SealedAccountResolver::new(book.clone());
        let expect = json!({"secret": {"accessToken": "old-secret-marker"}});
        let secret = json!({"accessToken": "new-secret-marker"});
        let public = json!({"name": "acct"});
        assert!(resolver
            .update_account(
                &account_context(),
                expect.clone(),
                secret.clone(),
                public.clone()
            )
            .unwrap());
        {
            let updates = book.updates.lock().unwrap();
            assert_eq!(updates.len(), 1);
            assert_eq!(updates[0].0, "default");
            assert_eq!(updates[0].1, "acc-1");
            assert_eq!(updates[0].2, 3);
            assert_eq!(updates[0].3, expect);
            assert_eq!(updates[0].4, secret);
            assert_eq!(updates[0].5, public);
        }
        {
            let calls = book.calls.lock().unwrap();
            assert_eq!(calls.len(), 1);
            assert_eq!(calls[0].0, "default");
            assert_eq!(calls[0].1, "acc-1");
            assert_eq!(calls[0].2, 3);
            assert_eq!(calls[0].3.as_deref(), Some("lock-abc"));
        }

        let mut no_tenant = account_context();
        no_tenant.tenant_id.clear();
        let mut no_account = account_context();
        no_account.account_id.clear();
        let mut zero_generation = account_context();
        zero_generation.account_generation = 0;
        for bad in [no_tenant, no_account, zero_generation] {
            let err = resolver
                .update_account(&bad, expect.clone(), secret.clone(), public.clone())
                .unwrap_err();
            assert_eq!(err, "account update context is invalid");
        }
        assert_eq!(book.calls.lock().unwrap().len(), 1);
        assert_eq!(book.updates.lock().unwrap().len(), 1);

        // Eligibility re-check fails closed with a fixed error and never calls
        // the book's update path; the book's error text is not echoed.
        let ineligible = Arc::new(FakeBook {
            provider: Err("generation_stale old-secret-marker".to_string()),
            material: Ok(String::new()),
            update: Ok(true),
            calls: Mutex::new(Vec::new()),
            updates: Mutex::new(Vec::new()),
        });
        let err = SealedAccountResolver::new(ineligible.clone())
            .update_account(
                &account_context(),
                expect.clone(),
                secret.clone(),
                public.clone(),
            )
            .unwrap_err();
        assert_eq!(err, "account is not eligible for update");
        assert!(!err.contains("secret-marker"));
        assert!(ineligible.updates.lock().unwrap().is_empty());

        let empty_provider = Arc::new(FakeBook {
            provider: Ok("  ".to_string()),
            material: Ok(String::new()),
            update: Ok(true),
            calls: Mutex::new(Vec::new()),
            updates: Mutex::new(Vec::new()),
        });
        let err = SealedAccountResolver::new(empty_provider)
            .update_account(
                &account_context(),
                expect.clone(),
                secret.clone(),
                public.clone(),
            )
            .unwrap_err();
        assert_eq!(err, "account is not eligible for update");

        // CAS mismatch maps to Ok(false).
        let mismatched = Arc::new(FakeBook {
            provider: Ok("demo".to_string()),
            material: Ok(String::new()),
            update: Ok(false),
            calls: Mutex::new(Vec::new()),
            updates: Mutex::new(Vec::new()),
        });
        assert!(!SealedAccountResolver::new(mismatched)
            .update_account(
                &account_context(),
                expect.clone(),
                secret.clone(),
                public.clone()
            )
            .unwrap());

        // Book errors are replaced with a fixed message (no marker leakage).
        let failing = Arc::new(FakeBook {
            provider: Ok("demo".to_string()),
            material: Ok(String::new()),
            update: Err("internal boom new-secret-marker".to_string()),
            calls: Mutex::new(Vec::new()),
            updates: Mutex::new(Vec::new()),
        });
        let err = SealedAccountResolver::new(failing)
            .update_account(&account_context(), expect, secret, public)
            .unwrap_err();
        assert_eq!(err, "account update failed");
        assert!(!err.contains("secret-marker"));
    }

    #[tokio::test]
    async fn account_update_bridge_validates_params_results_and_never_leaks_secrets() {
        let policy = Arc::new(wasm_policy(PluginFamily::AgentWasm));
        let resolver = Arc::new(FakeResolver::new(None));
        let bridge =
            AccountResolvingHostBridge::new(Arc::new(EchoHost), resolver.clone(), policy.clone());
        let context = account_context();
        let valid = json!({
            "expect": {"secret": {"accessToken": "old-secret-marker"}},
            "secret": {"accessToken": "new-secret-marker"},
            "public": {"name": "acct", "plan": "pro"},
        });

        // Missing capability, wrong family or missing context fail closed
        // before any params are inspected and never reach the resolver.
        let no_capability = Arc::new(PermissionPolicy::empty(PluginFamily::AgentWasm));
        let restricted =
            AccountResolvingHostBridge::new(Arc::new(EchoHost), resolver.clone(), no_capability);
        let err = restricted
            .call(
                HostCallRequest::new("account.update", valid.clone()).with_context(context.clone()),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, failure_code::FORBIDDEN);
        let task_bridge = AccountResolvingHostBridge::new(
            Arc::new(EchoHost),
            resolver.clone(),
            Arc::new(wasm_policy(PluginFamily::QuickJsTask)),
        );
        let err = task_bridge
            .call(
                HostCallRequest::new("account.update", valid.clone()).with_context(context.clone()),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, failure_code::FORBIDDEN);
        let err = bridge
            .call(HostCallRequest::new("account.update", valid.clone()))
            .await
            .unwrap_err();
        assert_eq!(err.code, failure_code::FORBIDDEN);
        assert!(resolver.updates.lock().unwrap().is_empty());

        // Success returns {"updated": true} and forwards normalized objects.
        let response = bridge
            .call(
                HostCallRequest::new("account.update", valid.clone()).with_context(context.clone()),
            )
            .await
            .unwrap();
        assert_eq!(response, json!({"updated": true}));
        {
            let updates = resolver.updates.lock().unwrap();
            assert_eq!(updates.len(), 1);
            assert_eq!(updates[0].0, context);
            assert_eq!(updates[0].1, valid["expect"]);
            assert_eq!(updates[0].2, valid["secret"]);
            assert_eq!(updates[0].3, valid["public"]);
        }

        // Legacy `expect` encoded as a JSON string is decoded to an object.
        let encoded_expect = json!({"secret": {"accessToken": "old-encoded-marker"}});
        let legacy = json!({
            "expect": encoded_expect.to_string(),
            "secret": {"accessToken": "new-encoded-marker"},
            "public": {},
        });
        let response = bridge
            .call(HostCallRequest::new("account.update", legacy).with_context(context.clone()))
            .await
            .unwrap();
        assert_eq!(response, json!({"updated": true}));
        let stored_expect = resolver.updates.lock().unwrap()[1].1.clone();
        assert_eq!(stored_expect, encoded_expect);

        // CAS mismatch is a normal result, not an error.
        let mismatch = Arc::new(FakeResolver::with_update(None, Ok(false)));
        let mismatch_bridge =
            AccountResolvingHostBridge::new(Arc::new(EchoHost), mismatch.clone(), policy.clone());
        let response = mismatch_bridge
            .call(
                HostCallRequest::new("account.update", valid.clone()).with_context(context.clone()),
            )
            .await
            .unwrap();
        assert_eq!(response, json!({"updated": false}));
        assert_eq!(mismatch.updates.lock().unwrap().len(), 1);

        // Resolver errors map to a fixed failure with no marker leakage.
        let failing = Arc::new(FakeResolver::with_update(
            None,
            Err("internal failure new-secret-marker".to_string()),
        ));
        let failing_bridge =
            AccountResolvingHostBridge::new(Arc::new(EchoHost), failing.clone(), policy.clone());
        let err = failing_bridge
            .call(
                HostCallRequest::new("account.update", valid.clone()).with_context(context.clone()),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, "failed");
        assert_eq!(err.message, "account update failed");
        assert!(!err.message.contains("secret-marker"));
        assert_eq!(failing.updates.lock().unwrap().len(), 1);

        // Invalid payload shapes fail with fixed bad_params messages and never
        // reach the resolver, regardless of secrets embedded in the payload.
        let before = resolver.updates.lock().unwrap().len();
        for params in [
            json!("not-an-object"),
            json!([]),
            json!({"secret": {"x": 1}, "public": {}}),
            json!({"expect": {}, "public": {}}),
            json!({"expect": {}, "secret": {}}),
            json!({"expect": {}, "secret": "not-an-object", "public": {}}),
            json!({"expect": {}, "secret": {}, "public": []}),
            json!({"expect": null, "secret": {}, "public": {}}),
            json!({"expect": 7, "secret": {}, "public": {}}),
            json!({"expect": "not-json-secret-marker", "secret": {}, "public": {}}),
            json!({"expect": "[1,2]", "secret": {}, "public": {}}),
        ] {
            let err = bridge
                .call(HostCallRequest::new("account.update", params).with_context(context.clone()))
                .await
                .unwrap_err();
            assert_eq!(err.code, "bad_params");
            assert!(!err.message.contains("secret-marker"));
        }
        // Encoded expect over 256 KiB is rejected before parsing.
        let big_expect = format!("{{\"blob\":\"{}\"}}", "x".repeat(256 * 1024));
        let err = bridge
            .call(
                HostCallRequest::new(
                    "account.update",
                    json!({"expect": big_expect, "secret": {}, "public": {}}),
                )
                .with_context(context.clone()),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, "bad_params");
        // Whole params serialization over 512 KiB is rejected.
        let big_params = json!({
            "expect": {},
            "secret": {"blob": "x".repeat(512 * 1024)},
            "public": {},
        });
        let err = bridge
            .call(HostCallRequest::new("account.update", big_params).with_context(context.clone()))
            .await
            .unwrap_err();
        assert_eq!(err.code, "bad_params");
        assert_eq!(resolver.updates.lock().unwrap().len(), before);

        // State endpoints are delegated to the inner host (EchoHost here).
        for method in ["state.get", "state.compare_exchange"] {
            let value = bridge
                .call(HostCallRequest::new(method, json!({})).with_context(context.clone()))
                .await
                .unwrap();
            assert_eq!(value, json!({"delegated": method}));
        }
    }

    struct ReadOnlyBook;

    impl SealedProviderAccountBook for ReadOnlyBook {
        fn eligible_provider(
            &self,
            _tenant_id: &str,
            _account_id: &str,
            _account_generation: u64,
            _source_lock: Option<&str>,
        ) -> Result<String, String> {
            Ok("demo".to_string())
        }

        fn sealed_credential_material(
            &self,
            _tenant_id: &str,
            _account_id: &str,
            _expected_generation: u64,
        ) -> Result<String, String> {
            Ok(String::new())
        }
    }

    struct ReadOnlyResolver;

    impl RuntimeAccountResolver for ReadOnlyResolver {
        fn resolve_account(&self, _context: &InvocationContext) -> Option<Value> {
            None
        }
    }

    #[test]
    fn trait_defaults_reject_account_update() {
        let err = SealedAccountResolver::new(Arc::new(ReadOnlyBook))
            .update_account(&account_context(), json!({}), json!({}), json!({}))
            .unwrap_err();
        assert_eq!(err, "account update failed");
        let err = ReadOnlyResolver
            .update_account(&account_context(), json!({}), json!({}), json!({}))
            .unwrap_err();
        assert_eq!(err, "account update is not supported");
    }
}
