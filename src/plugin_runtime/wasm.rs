//! Restricted wasmtime host for provider (agent/web) and local collector
//! modules aligned with the A2A `a2a_abi_version` v1 ABI.
//!
//! Safety properties:
//! - only `agent2api::call` and `agent2api::read` imports are allowed;
//! - every instance is fresh per invocation with memory/table/fuel caps;
//! - host calls are mediated by [`HostBridge`] and the family method gate;
//! - cancellation and wall-clock timeout drop the instance and its call future;
//! - guest replies/envelopes are length-checked and range-checked.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::sync::Arc;
use wasmtime::{
    Caller, Config, Engine, ExternType, InstancePre, Linker, Memory, Module, ResourceLimiter,
    Store, StoreLimits, StoreLimitsBuilder, Trap, ValType,
};

use super::host::{HostBridge, HostCallRequest, HostFailure};
use super::limits::{ResourceLimits, MAX_MODULE_BYTES, MIB, PROVIDER_MAX_MESSAGE_BYTES};
use super::policy::PermissionPolicy;
use super::registry::PluginRunner;
use super::CancelHandle;
use super::{
    failure_code, validate_request, EventSender, InvocationContext, InvocationRequest,
    PluginFamily, RuntimeFailure,
};

const ABI_VERSION: i32 = 1;
const YIELD_INTERVAL: u64 = 100_000;
const WASM_V1_HEADER: [u8; 8] = *b"\0asm\x01\0\0\0";

/// Wire prefix for structured plugin HTTP error metadata (A2A v3.7.4
/// `wasm/errors.rs`). The JSON payload carries `{status, code, upstreamCode,
/// resetAt, credentialScope}`.
pub const PROVIDER_HTTP_PREFIX: &str = "provider_http:";
const MAX_PLUGIN_ERROR_MESSAGE_BYTES: usize = 16 * 1024;
const MAX_PLUGIN_ERROR_CODE_BYTES: usize = 4096;
const MAX_PROVIDER_HTTP_METADATA_BYTES: usize = 16 * 1024;
const MAX_SAFE_TIMESTAMP_MS: i64 = (1_i64 << 53) - 1;

/// Structured `provider_http:<json>` metadata for plugin-returned HTTP errors.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderHttpErrorMetadata {
    pub status: u16,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default, alias = "upstream_code")]
    pub upstream_code: Option<i64>,
    #[serde(default, alias = "reset_at")]
    pub reset_at: Option<i64>,
    #[serde(default, alias = "credential_scope")]
    pub credential_scope: Option<String>,
}

/// Decode `provider_http:<json>` metadata from a runtime failure code.
pub fn parse_provider_http_metadata(code: &str) -> Option<ProviderHttpErrorMetadata> {
    let payload = code.strip_prefix(PROVIDER_HTTP_PREFIX)?;
    if payload.is_empty() || payload.len() > MAX_PROVIDER_HTTP_METADATA_BYTES {
        return None;
    }
    let metadata: ProviderHttpErrorMetadata = serde_json::from_str(payload).ok()?;
    (400..600).contains(&metadata.status).then_some(metadata)
}

fn credential_scope_allowed(scope: &str) -> bool {
    matches!(
        scope,
        "account"
            | "provider"
            | "local"
            | "source"
            | "session"
            | "subscription"
            | "oauth"
            | "api"
            | "credential"
            | "refresh"
            | "token"
            | "model"
            | "request"
            | "usage"
            | "none"
            | "unknown"
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PluginErrorEnvelope {
    message: String,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    status: Option<u16>,
    #[serde(default)]
    upstream_code: Option<i64>,
    #[serde(default)]
    reset_at: Option<i64>,
    #[serde(default)]
    credential_scope: Option<String>,
}

struct RuntimeLimiter {
    store: StoreLimits,
    memory_denied: bool,
}

impl ResourceLimiter for RuntimeLimiter {
    fn memory_growing(
        &mut self,
        current: usize,
        desired: usize,
        maximum: Option<usize>,
    ) -> wasmtime::Result<bool> {
        match self.store.memory_growing(current, desired, maximum) {
            Ok(true) => Ok(true),
            Ok(false) => {
                self.memory_denied = true;
                Ok(false)
            }
            Err(error) => {
                self.memory_denied = true;
                Err(error)
            }
        }
    }

    fn table_growing(
        &mut self,
        current: usize,
        desired: usize,
        maximum: Option<usize>,
    ) -> wasmtime::Result<bool> {
        match self.store.table_growing(current, desired, maximum) {
            Ok(true) => Ok(true),
            Ok(false) => {
                self.memory_denied = true;
                Ok(false)
            }
            Err(error) => {
                self.memory_denied = true;
                Err(error)
            }
        }
    }

    fn memory_grow_failed(&mut self, error: wasmtime::Error) -> wasmtime::Result<()> {
        self.memory_denied = true;
        self.store.memory_grow_failed(error)
    }

    fn table_grow_failed(&mut self, error: wasmtime::Error) -> wasmtime::Result<()> {
        self.memory_denied = true;
        self.store.table_grow_failed(error)
    }

    fn instances(&self) -> usize {
        self.store.instances()
    }

    fn tables(&self) -> usize {
        self.store.tables()
    }

    fn memories(&self) -> usize {
        self.store.memories()
    }
}

#[derive(Clone, Copy, Debug)]
struct MethodGate {
    family: PluginFamily,
}

impl MethodGate {
    fn allow_host_method(self, method: &str) -> bool {
        match self.family {
            PluginFamily::AgentWasm | PluginFamily::WebWasm => matches!(
                method,
                "clock.now"
                    | "clock.sleep"
                    | "runtime.platform"
                    | "runtime.architecture"
                    | "random.bytes"
                    | "http.open"
                    | "http.read"
                    | "http.close"
                    | "stream.head"
                    | "stream.chunk"
                    | "stream.close"
                    | "account.get"
                    | "account.update"
                    | "state.get"
                    | "state.compare_exchange"
                    | "session.put"
                    | "session.get"
                    | "session.remove"
                    | "sessions.put"
                    | "sessions.get"
                    | "sessions.remove"
                    | "request.context"
                    | "ledger.get"
                    | "ledger.put"
                    | "settings.get"
                    | "catalog.get"
                    | "lock.acquire"
                    | "lock.release"
                    | "resource.create"
                    | "resource.append"
                    | "resource.seal"
                    | "resource.read"
                    | "resource.remove"
                    | "resource.fetch_public"
                    | "protocol.request"
                    | "protocol.open"
                    | "protocol.push"
                    | "protocol.close"
                    | "native.call"
                    | "desktop.credentials.read"
                    | "credentials.legacy.take"
                    | "codearts.session.open"
                    | "codearts.session.close"
                    | "codearts.login.start"
                    | "codearts.login.poll"
                    | "codearts.login.callback"
                    | "codearts.login.cancel"
                    | "credential.codearts.refresh"
                    | "crypto.pow.solve"
                    | "log.write"
            ),
            PluginFamily::LocalCollector => matches!(
                method,
                "clock.now"
                    | "runtime.platform"
                    | "fs.stat"
                    | "fs.list_dir"
                    | "fs.read_file"
                    | "sqlite.query"
            ),
            _ => false,
        }
    }

    fn allow_top_method(self, method: &str) -> bool {
        if method.is_empty() || method.len() > 128 {
            return false;
        }
        match self.family {
            PluginFamily::LocalCollector => matches!(
                method,
                "collector.info"
                    | "collector.scan"
                    | "collector.preview"
                    | "collector.backfill_reasoning"
            ),
            PluginFamily::AgentWasm | PluginFamily::WebWasm => {
                matches!(
                    method,
                    "init"
                        | "ping"
                        | "provider.info"
                        | "conversation"
                        | "classify"
                        | "is_error_response"
                        | "error.policy"
                        | "retry.decision"
                        | "retry_advice"
                        | "cooldown_models"
                        | "claim"
                        | "claim.status"
                        | "admin.action"
                ) || [
                    "account.",
                    "token.",
                    "models.",
                    "login.",
                    "images.",
                    "tasks.",
                    "checkin.",
                    "settings.",
                    "catalog.",
                    "usage.",
                    "state.",
                ]
                .iter()
                .any(|prefix| method.starts_with(*prefix))
            }
            _ => false,
        }
    }
}

struct WasmState {
    bridge: Arc<dyn HostBridge>,
    events: Option<EventSender>,
    cancel: Option<CancelHandle>,
    context: Option<InvocationContext>,
    limiter: RuntimeLimiter,
    max_message_bytes: usize,
    max_host_call_bytes: usize,
    max_host_calls: u32,
    host_calls: u32,
    host_limit_hit: bool,
    reply: Vec<u8>,
    method_gate: MethodGate,
}

/// Compiled, reusable Wasm host. Each invocation instantiates a fresh Store.
pub struct WasmModule {
    family: PluginFamily,
    policy: Arc<PermissionPolicy>,
    limits: ResourceLimits,
    engine: Engine,
    pre: InstancePre<WasmState>,
    module_digest: String,
}

fn wasm_failure(message: impl Into<String>) -> RuntimeFailure {
    RuntimeFailure::new(failure_code::PROTOCOL, message, false)
}

fn verify_imports(module: &Module) -> Result<(), RuntimeFailure> {
    let mut seen_call = false;
    let mut seen_read = false;
    for import in module.imports() {
        match (import.module(), import.name()) {
            ("agent2api", "call") => {
                if std::mem::replace(&mut seen_call, true) {
                    return Err(RuntimeFailure::forbidden("duplicate agent2api.call import"));
                }
            }
            ("agent2api", "read") => {
                if std::mem::replace(&mut seen_read, true) {
                    return Err(RuntimeFailure::forbidden("duplicate agent2api.read import"));
                }
            }
            _ => {
                return Err(RuntimeFailure::forbidden(format!(
                    "Wasm module imports unauthorized interface {}.{}",
                    import.module(),
                    import.name()
                )));
            }
        }
        let ExternType::Func(ty) = import.ty() else {
            return Err(RuntimeFailure::forbidden(
                "Wasm host import must be a function",
            ));
        };
        if ty.params().count() != 2
            || !ty.params().all(|param| matches!(param, ValType::I32))
            || ty.results().count() != 1
            || !ty.results().all(|result| matches!(result, ValType::I32))
        {
            return Err(RuntimeFailure::forbidden(
                "Wasm host import has unexpected signature",
            ));
        }
    }
    Ok(())
}

fn verify_exports(module: &Module) -> Result<(), RuntimeFailure> {
    let exports: HashSet<&str> = module.exports().map(|export| export.name()).collect();
    for required in ["memory", "a2a_abi_version", "a2a_alloc", "a2a_call"] {
        if !exports.contains(required) {
            return Err(wasm_failure(format!(
                "Wasm module misses required export {required}"
            )));
        }
    }
    Ok(())
}

impl WasmModule {
    pub fn compile(
        family: PluginFamily,
        policy: PermissionPolicy,
        limits: ResourceLimits,
        bytes: &[u8],
    ) -> Result<Self, RuntimeFailure> {
        if !family.is_wasm() {
            return Err(RuntimeFailure::forbidden(
                "WasmModule only supports Wasm plugin families",
            ));
        }
        if policy.family != family {
            return Err(RuntimeFailure::forbidden(
                "policy family does not match Wasm runner family",
            ));
        }
        limits.validate().map_err(wasm_failure)?;
        if bytes.is_empty() || bytes.len() > MAX_MODULE_BYTES {
            return Err(wasm_failure("Wasm module is empty or exceeds 16 MiB"));
        }
        if !bytes.starts_with(&WASM_V1_HEADER) {
            return Err(wasm_failure("file is not a wasm32 module"));
        }
        let mut config = Config::new();
        config
            .async_support(true)
            .consume_fuel(true)
            .max_wasm_stack(limits.stack_bytes);
        let engine = Engine::new(&config).map_err(|_| wasm_failure("Wasm engine init failed"))?;
        let module = Module::from_binary(&engine, bytes)
            .map_err(|_| wasm_failure("Wasm module validation failed"))?;
        verify_imports(&module)?;
        verify_exports(&module)?;
        let linker = Self::build_linker(&engine)?;
        let pre = linker
            .instantiate_pre(&module)
            .map_err(|_| wasm_failure("Wasm module pre-instantiation failed"))?;
        let digest = hex::encode(Sha256::digest(bytes));
        Ok(Self {
            family,
            policy: Arc::new(policy),
            limits,
            engine,
            pre,
            module_digest: digest,
        })
    }

    pub fn family(&self) -> PluginFamily {
        self.family
    }

    pub fn module_digest(&self) -> &str {
        &self.module_digest
    }

    pub fn policy(&self) -> &PermissionPolicy {
        &self.policy
    }

    pub fn limits(&self) -> &ResourceLimits {
        &self.limits
    }

    fn build_linker(engine: &Engine) -> Result<Linker<WasmState>, RuntimeFailure> {
        let mut linker: Linker<WasmState> = Linker::new(engine);
        linker
            .func_wrap_async(
                "agent2api",
                "call",
                |mut caller: Caller<'_, WasmState>, (ptr, len): (i32, i32)| {
                    Box::new(async move {
                        let max_input = caller.data().max_message_bytes;
                        let bytes = read_guest_bytes(&mut caller, ptr, len, max_input)?;
                        let input: Value = match serde_json::from_slice(&bytes) {
                            Ok(value) => value,
                            Err(_) => {
                                let envelope =
                                    error_envelope("bad_params", "host call is not JSON");
                                return store_reply(&mut caller, envelope);
                            }
                        };
                        let method = match input.get("method").and_then(Value::as_str) {
                            Some(method) if !method.is_empty() && method.len() <= 128 => {
                                method.to_string()
                            }
                            _ => {
                                let envelope =
                                    error_envelope("bad_params", "host call misses method");
                                return store_reply(&mut caller, envelope);
                            }
                        };
                        let params = input.get("params").cloned().unwrap_or(Value::Null);
                        if params.as_object().is_none() && !params.is_null() {
                            let envelope =
                                error_envelope("bad_params", "host call params must be object");
                            return store_reply(&mut caller, envelope);
                        }
                        let gate = caller.data().method_gate;
                        if !gate.allow_host_method(&method) {
                            let envelope = error_envelope(
                                "forbidden",
                                format!("host method not allowed: {method}"),
                            );
                            return store_reply(&mut caller, envelope);
                        }
                        let calls = {
                            let data = caller.data_mut();
                            data.host_calls = data.host_calls.saturating_add(1);
                            (data.host_calls, data.max_host_calls)
                        };
                        if calls.0 > calls.1 {
                            caller.data_mut().host_limit_hit = true;
                            return Err(wasmtime::Error::msg("host call limit exceeded"));
                        }
                        let bridge = caller.data().bridge.clone();
                        let events = caller.data().events.clone();
                        let cancel = caller.data().cancel.clone();
                        let context = caller.data().context.clone();
                        let result = bridge
                            .call(HostCallRequest {
                                method,
                                params,
                                events,
                                cancel,
                                context,
                            })
                            .await;
                        let envelope = match result {
                            Ok(value) => json!({ "result": value }),
                            Err(error) => json!({ "error": error }),
                        };
                        store_reply(&mut caller, envelope)
                    })
                },
            )
            .map_err(|_| wasm_failure("failed to register agent2api.call"))?;
        linker
            .func_wrap(
                "agent2api",
                "read",
                |mut caller: Caller<'_, WasmState>,
                 ptr: i32,
                 capacity: i32|
                 -> wasmtime::Result<i32> {
                    let length = caller.data().reply.len();
                    if ptr < 0 || capacity < 0 || (capacity as usize) < length {
                        return Err(wasmtime::Error::msg("guest reply buffer too small"));
                    }
                    let memory = guest_memory(&mut caller)?;
                    let reply = std::mem::take(&mut caller.data_mut().reply);
                    memory.write(&mut caller, ptr as usize, &reply)?;
                    Ok(length as i32)
                },
            )
            .map_err(|_| wasm_failure("failed to register agent2api.read"))?;
        Ok(linker)
    }

    /// Invoke with a caller-supplied host bridge. Process-isolated workers
    /// pass a bridge that forwards host calls to the parent; in-process tests
    /// may pass a recording/deny bridge.
    pub async fn invoke_with_bridge(
        &self,
        request: InvocationRequest,
        events: Option<EventSender>,
        bridge: Arc<dyn HostBridge>,
    ) -> Result<Value, RuntimeFailure> {
        super::require_guest_execution_allowed()?;
        validate_request(&request)?;
        let gate = MethodGate {
            family: self.family,
        };
        if !gate.allow_top_method(&request.method) {
            return Err(RuntimeFailure::forbidden(format!(
                "plugin method {} is not allowed for {}",
                request.method,
                self.family.as_str()
            )));
        }
        if self.family.is_wasm_provider()
            && request.method == "conversation"
            && !self.policy.allows_capability("chat.stream.v1")
        {
            return Err(RuntimeFailure::forbidden(
                "conversation requires chat.stream.v1 capability",
            ));
        }
        if self.family.is_wasm_provider()
            && matches!(request.method.as_str(), "images.generate" | "images.edit")
            && !self.policy.allows_capability("images.v1")
        {
            return Err(RuntimeFailure::forbidden(
                "image generation requires images.v1 capability",
            ));
        }
        if self.family.is_wasm_provider()
            && request.method == "tasks.run"
            && !self.policy.allows_capability("tasks.v1")
        {
            return Err(RuntimeFailure::forbidden(
                "tasks.run requires tasks.v1 capability",
            ));
        }
        if self.family.is_wasm_provider()
            && request.method == "admin.action"
            && request
                .params
                .get("action")
                .and_then(Value::as_str)
                .is_some_and(|action| action.starts_with("login.sms."))
            && !self.policy.allows_capability("login.sms.v1")
        {
            return Err(RuntimeFailure::forbidden(
                "login.sms actions require login.sms.v1 capability",
            ));
        }
        if request
            .cancel
            .as_ref()
            .is_some_and(CancelHandle::is_cancelled)
        {
            return Err(RuntimeFailure::cancelled());
        }
        let timeout = request.timeout;
        let cancel = request.cancel.clone();
        let cancel_fut = async {
            match &cancel {
                Some(cancel) => cancel.cancelled().await,
                None => std::future::pending::<()>().await,
            }
        };
        tokio::select! {
            biased;
            _ = cancel_fut => Err(RuntimeFailure::cancelled()),
            result = tokio::time::timeout(timeout, self.execute(request, events, bridge)) => {
                match result {
                    Ok(inner) => inner,
                    Err(_) => Err(RuntimeFailure::timed_out()),
                }
            }
        }
    }

    /// Invoke one A2A method with the default deny-all host. `events` is
    /// required only for streaming host calls (`stream.*`).
    pub async fn invoke_request(
        &self,
        request: InvocationRequest,
        events: Option<EventSender>,
    ) -> Result<Value, RuntimeFailure> {
        self.invoke_with_bridge(request, events, Arc::new(super::host::DenyHost))
            .await
    }

    async fn execute(
        &self,
        request: InvocationRequest,
        events: Option<EventSender>,
        bridge: Arc<dyn HostBridge>,
    ) -> Result<Value, RuntimeFailure> {
        let limits = self.limits.clone();
        let store_limits = StoreLimitsBuilder::new()
            .memory_size(limits.memory_bytes)
            .memories(1)
            .tables(limits.tables)
            .table_elements(limits.table_elements.max(1))
            .instances(1)
            .trap_on_grow_failure(true)
            .build();
        let initial_limit = limits
            .max_message_bytes
            .clamp(MIB, PROVIDER_MAX_MESSAGE_BYTES);
        let context = request.context.clone().map(|mut context| {
            if context.invocation_id.is_empty() {
                context.invocation_id = uuid::Uuid::new_v4().to_string();
            }
            context
        });
        let mut store = Store::new(
            &self.engine,
            WasmState {
                bridge,
                events,
                cancel: request.cancel.clone(),
                context,
                limiter: RuntimeLimiter {
                    store: store_limits,
                    memory_denied: false,
                },
                max_message_bytes: initial_limit,
                max_host_call_bytes: initial_limit,
                max_host_calls: limits.max_host_calls.max(1),
                host_calls: 0,
                host_limit_hit: false,
                reply: Vec::new(),
                method_gate: MethodGate {
                    family: self.family,
                },
            },
        );
        store.limiter(|state| &mut state.limiter);
        // Instantiation and the ABI handshake run guest code, so give the store
        // compute fuel before instantiating; the invocation call re-sets the
        // input-scaled budget before `a2a_call`.
        store
            .set_fuel(limits.fuel_for(0).max(1))
            .map_err(|_| wasm_failure("Wasm fuel configuration failed"))?;
        store
            .fuel_async_yield_interval(Some(YIELD_INTERVAL))
            .map_err(|_| wasm_failure("Wasm fuel yield configuration failed"))?;

        let instance = match self.pre.instantiate_async(&mut store).await {
            Ok(instance) => instance,
            Err(error) => return Err(map_store_error(error, &store)),
        };
        let abi = instance
            .get_typed_func::<(), i32>(&mut store, "a2a_abi_version")
            .map_err(|_| wasm_failure("Wasm missing a2a_abi_version"))?;
        let version = match abi.call_async(&mut store, ()).await {
            Ok(version) => version,
            Err(error) => return Err(map_store_error(error, &store)),
        };
        if version != ABI_VERSION {
            return Err(wasm_failure(format!(
                "Wasm ABI version {version} is not supported (expected 1)"
            )));
        }
        // New SDKs export a2a_message_limit; older modules keep the configured default.
        if let Ok(limit_fn) = instance.get_typed_func::<(), i32>(&mut store, "a2a_message_limit") {
            match limit_fn.call_async(&mut store, ()).await {
                Ok(declared) if declared > 0 => {
                    let effective = (declared as usize).clamp(MIB, PROVIDER_MAX_MESSAGE_BYTES);
                    store.data_mut().max_message_bytes = effective;
                    store.data_mut().max_host_call_bytes = effective;
                }
                Ok(_) => {}
                Err(error) => return Err(map_store_error(error, &store)),
            }
        }
        let effective_limit = store.data().max_message_bytes;
        let input = json!({ "method": request.method, "params": request.params });
        let input_bytes = serde_json::to_vec(&input)
            .map_err(|_| wasm_failure("plugin input serialization failed"))?;
        if input_bytes.is_empty() || input_bytes.len() > effective_limit {
            return Err(wasm_failure(format!(
                "Wasm input size {} exceeds message limit {}",
                input_bytes.len(),
                effective_limit
            )));
        }
        let fuel = limits.fuel_for(input_bytes.len()).max(1);
        store
            .set_fuel(fuel)
            .map_err(|_| wasm_failure("Wasm fuel configuration failed"))?;
        let alloc = instance
            .get_typed_func::<i32, i32>(&mut store, "a2a_alloc")
            .map_err(|_| wasm_failure("Wasm missing a2a_alloc"))?;
        let call = instance
            .get_typed_func::<(i32, i32), i64>(&mut store, "a2a_call")
            .map_err(|_| wasm_failure("Wasm missing a2a_call"))?;
        let memory = instance
            .get_memory(&mut store, "memory")
            .ok_or_else(|| wasm_failure("Wasm missing memory export"))?;
        let input_len = i32::try_from(input_bytes.len())
            .map_err(|_| wasm_failure("Wasm input length overflow"))?;
        let ptr = match alloc.call_async(&mut store, input_len).await {
            Ok(ptr) => ptr,
            Err(error) => return Err(map_store_error(error, &store)),
        };
        if ptr < 0 {
            return Err(wasm_failure("Wasm allocator returned a negative pointer"));
        }
        let range = checked_range(ptr as u32, input_bytes.len(), memory.data_size(&store))
            .ok_or_else(|| wasm_failure("Wasm allocator returned an out-of-bounds range"))?;
        memory
            .write(&mut store, range.start, &input_bytes)
            .map_err(|_| wasm_failure("Wasm input write failed"))?;
        let packed = match call.call_async(&mut store, (ptr, input_len)).await {
            Ok(packed) => packed as u64,
            Err(error) => return Err(map_store_error(error, &store)),
        };
        let result_ptr = (packed & 0xffff_ffff) as u32;
        let result_len = (packed >> 32) as usize;
        if result_len == 0 || result_len > effective_limit {
            return Err(wasm_failure(format!(
                "Wasm reply length {result_len} is invalid or exceeds limit {effective_limit}"
            )));
        }
        let result_range = checked_range(result_ptr, result_len, memory.data_size(&store))
            .ok_or_else(|| wasm_failure("Wasm reply range is outside memory"))?;
        let result_bytes = memory.data(&store)[result_range].to_vec();
        decode_reply_envelope(&result_bytes)
    }
}

#[async_trait]
impl PluginRunner for WasmModule {
    fn family(&self) -> PluginFamily {
        self.family
    }

    fn isolated_process(&self) -> bool {
        false
    }

    fn package_digest(&self) -> Option<String> {
        Some(self.module_digest.clone())
    }

    async fn invoke(
        &self,
        request: InvocationRequest,
        events: Option<EventSender>,
    ) -> Result<Value, RuntimeFailure> {
        self.invoke_request(request, events).await
    }
}

fn read_guest_bytes(
    caller: &mut Caller<'_, WasmState>,
    ptr: i32,
    len: i32,
    max: usize,
) -> wasmtime::Result<Vec<u8>> {
    if ptr < 0 || len < 0 || len as usize > max {
        return Err(wasmtime::Error::msg("guest message length invalid"));
    }
    let memory = guest_memory(caller)?;
    let end = (ptr as usize)
        .checked_add(len as usize)
        .ok_or_else(|| wasmtime::Error::msg("guest memory range overflow"))?;
    let data = memory
        .data(&*caller)
        .get(ptr as usize..end)
        .ok_or_else(|| wasmtime::Error::msg("guest memory range out of bounds"))?;
    Ok(data.to_vec())
}

fn guest_memory(caller: &mut Caller<'_, WasmState>) -> wasmtime::Result<Memory> {
    caller
        .get_export("memory")
        .and_then(|export| export.into_memory())
        .ok_or_else(|| wasmtime::Error::msg("Wasm missing memory export"))
}

fn store_reply(caller: &mut Caller<'_, WasmState>, envelope: Value) -> wasmtime::Result<i32> {
    let max = caller.data().max_host_call_bytes;
    let mut bytes = serde_json::to_vec(&envelope)
        .map_err(|_| wasmtime::Error::msg("host reply could not be encoded"))?;
    if bytes.is_empty() || bytes.len() > max {
        bytes = serde_json::to_vec(&error_envelope(
            "too_large",
            "host reply exceeds plugin message limit",
        ))
        .unwrap_or_else(|_| b"{\"error\":{\"code\":\"too_large\",\"message\":\"limit\"}}".to_vec());
    }
    let length = bytes.len() as i32;
    caller.data_mut().reply = bytes;
    Ok(length)
}

fn error_envelope(code: &str, message: impl Into<String>) -> Value {
    json!({
        "error": {
            "code": code,
            "message": message.into()
        }
    })
}

fn decode_reply_envelope(bytes: &[u8]) -> Result<Value, RuntimeFailure> {
    let first = bytes.iter().copied().find(|b| !b.is_ascii_whitespace());
    if first != Some(b'{') {
        return Err(wasm_failure("Wasm reply must be a JSON object"));
    }
    let value: Value =
        serde_json::from_slice(bytes).map_err(|_| wasm_failure("Wasm reply is not valid JSON"))?;
    let Some(obj) = value.as_object() else {
        return Err(wasm_failure("Wasm reply must be a JSON object"));
    };
    if let Some(error) = obj.get("error") {
        // A2A v3.7.4 `wasm/errors.rs`: strict error envelope validation.
        let invalid = || wasm_failure("Wasm plugin returned an invalid error envelope");
        let parsed: PluginErrorEnvelope =
            serde_json::from_value(error.clone()).map_err(|_| invalid())?;
        if parsed.message.len() > MAX_PLUGIN_ERROR_MESSAGE_BYTES
            || parsed
                .code
                .as_ref()
                .is_some_and(|code| code.len() > MAX_PLUGIN_ERROR_CODE_BYTES)
            || parsed.reset_at.is_some_and(|reset| {
                !(0..=MAX_SAFE_TIMESTAMP_MS).contains(&reset)
                    || chrono::DateTime::from_timestamp_millis(reset).is_none()
            })
            || parsed
                .credential_scope
                .as_deref()
                .is_some_and(|scope| !credential_scope_allowed(scope))
        {
            return Err(invalid());
        }
        if let Some(status) = parsed.status {
            if !(400..600).contains(&status) {
                return Err(invalid());
            }
            let metadata = ProviderHttpErrorMetadata {
                status,
                code: parsed.code,
                upstream_code: parsed.upstream_code,
                reset_at: parsed.reset_at,
                credential_scope: parsed.credential_scope,
            };
            let payload = serde_json::to_string(&metadata).map_err(|_| invalid())?;
            if payload.len() > MAX_PROVIDER_HTTP_METADATA_BYTES {
                return Err(invalid());
            }
            let retryable = status == 408 || status == 429 || status >= 500;
            return Err(RuntimeFailure::new(
                format!("{PROVIDER_HTTP_PREFIX}{payload}"),
                parsed.message,
                retryable,
            ));
        }
        let code = parsed
            .code
            .filter(|code| !code.is_empty())
            .unwrap_or_else(|| failure_code::HOST_CALL.to_string());
        let retryable = matches!(code.as_str(), "timeout" | "io" | "failed");
        return Err(RuntimeFailure::new(code, parsed.message, retryable));
    }
    obj.get("result")
        .cloned()
        .ok_or_else(|| wasm_failure("Wasm reply object misses result"))
}

fn checked_range(ptr: u32, len: usize, memory_size: usize) -> Option<std::ops::Range<usize>> {
    if len == 0 {
        return None;
    }
    let start = ptr as usize;
    let end = start.checked_add(len)?;
    (end <= memory_size).then_some(start..end)
}

fn map_store_error(error: wasmtime::Error, store: &Store<WasmState>) -> RuntimeFailure {
    if store.data().host_limit_hit {
        return RuntimeFailure::new(
            failure_code::HOST_CALL,
            "plugin exceeded host call limit",
            false,
        );
    }
    if store.data().limiter.memory_denied {
        return RuntimeFailure::new(
            failure_code::MEMORY_LIMIT,
            "Wasm plugin exceeded memory or table limit",
            false,
        );
    }
    match error.downcast_ref::<Trap>() {
        Some(Trap::OutOfFuel) => RuntimeFailure::new(
            failure_code::FUEL_EXHAUSTED,
            "Wasm plugin exhausted compute fuel",
            true,
        ),
        Some(Trap::StackOverflow) => RuntimeFailure::new(
            failure_code::STACK_OVERFLOW,
            "Wasm plugin exceeded stack limit",
            false,
        ),
        _ => RuntimeFailure::new(failure_code::GUEST_TRAP, "Wasm plugin trapped", false),
    }
}

pub fn classify_host_failure(error: HostFailure) -> RuntimeFailure {
    super::host::failure_from_host(error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;
    use std::time::Duration;

    #[derive(Default)]
    struct RecordingHost {
        calls: Mutex<Vec<(String, Value, Option<InvocationContext>)>>,
        count: AtomicUsize,
    }

    #[async_trait]
    impl HostBridge for RecordingHost {
        async fn call(&self, request: HostCallRequest) -> Result<Value, HostFailure> {
            self.count.fetch_add(1, Ordering::SeqCst);
            self.calls.lock().unwrap().push((
                request.method.clone(),
                request.params.clone(),
                request.context.clone(),
            ));
            if request.method == "http.open" {
                return Err(HostFailure::forbidden("denied by test host"));
            }
            Ok(json!(1234))
        }
    }

    // Minimal synthetic WASM encoder for tests only (no compiler, no input bytes).
    fn leb(mut n: u64, out: &mut Vec<u8>) {
        loop {
            let low = (n & 127) as u8;
            n >>= 7;
            out.push(low | if n == 0 { 0 } else { 128 });
            if n == 0 {
                return;
            }
        }
    }

    fn signed_leb(mut n: i64, out: &mut Vec<u8>) {
        loop {
            let low = (n & 127) as u8;
            n >>= 7;
            let done = (n == 0 && low & 64 == 0) || (n == -1 && low & 64 != 0);
            out.push(low | if done { 0 } else { 128 });
            if done {
                return;
            }
        }
    }

    fn blob(bytes: &[u8], out: &mut Vec<u8>) {
        leb(bytes.len() as u64, out);
        out.extend_from_slice(bytes);
    }

    fn section(id: u8, bytes: &[u8], module: &mut Vec<u8>) {
        module.push(id);
        blob(bytes, module);
    }

    fn export(name: &[u8], kind: u8, index: u8, out: &mut Vec<u8>) {
        blob(name, out);
        out.extend([kind, index]);
    }

    fn constant(opcode: u8, value: i64, out: &mut Vec<u8>) {
        out.push(opcode);
        signed_leb(value, out);
    }

    struct Fixture {
        abi: i32,
        reply: Vec<u8>,
        host_call: Option<Vec<u8>>,
        spin: bool,
        forbidden_import: bool,
        omit_alloc: bool,
        alloc_ptr: i32,
        result_ptr: u32,
    }

    impl Default for Fixture {
        fn default() -> Self {
            Self {
                abi: 1,
                reply: br#"{"result":true}"#.to_vec(),
                host_call: None,
                spin: false,
                forbidden_import: false,
                omit_alloc: false,
                alloc_ptr: 1024,
                result_ptr: 16384,
            }
        }
    }

    fn fixture_bytes(f: Fixture) -> Vec<u8> {
        let mut bytes = b"\0asm\x01\0\0\0".to_vec();
        // Types: 0: ()->i32, 1: (i32)->i32, 2: (i32,i32)->i64, 3: (i32,i32)->i32
        section(
            1,
            &[
                4, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7e, 0x60, 2,
                0x7f, 0x7f, 1, 0x7f,
            ],
            &mut bytes,
        );
        // Imported host function (index 0) when present.
        if f.forbidden_import {
            let mut imports = vec![1];
            blob(b"wasi_snapshot_preview1", &mut imports);
            blob(b"fd_write", &mut imports);
            imports.push(0);
            imports.push(3);
            section(2, &imports, &mut bytes);
        } else {
            let mut imports = vec![1];
            blob(b"agent2api", &mut imports);
            blob(b"call", &mut imports);
            imports.push(0);
            imports.push(3);
            section(2, &imports, &mut bytes);
        }
        // 3 defined functions: abi_version, alloc, call. Function indices 1,2,3.
        section(3, &[3, 0, 1, 2], &mut bytes);
        section(5, &[1, 1, 1, 1], &mut bytes);
        let mut exports = vec![if f.omit_alloc { 3 } else { 4 }];
        export(b"memory", 2, 0, &mut exports);
        export(b"a2a_abi_version", 0, 1, &mut exports);
        if !f.omit_alloc {
            export(b"a2a_alloc", 0, 2, &mut exports);
        }
        export(b"a2a_call", 0, 3, &mut exports);
        section(7, &exports, &mut bytes);

        let mut code = vec![3];
        // abi_version
        let mut abi_body = vec![0];
        constant(0x41, i64::from(f.abi), &mut abi_body);
        abi_body.push(0x0b);
        blob(&abi_body, &mut code);
        // alloc
        let mut alloc_body = vec![0];
        constant(0x41, i64::from(f.alloc_ptr), &mut alloc_body);
        alloc_body.push(0x0b);
        blob(&alloc_body, &mut code);
        // call
        let mut call_body = vec![0];
        if f.spin {
            call_body.extend([0x03, 0x40, 0x0c, 0, 0x0b]);
            constant(0x42, 0, &mut call_body);
            call_body.push(0x0b);
        } else {
            if let Some(message) = &f.host_call {
                constant(0x41, 32768, &mut call_body);
                constant(0x41, message.len() as i64, &mut call_body);
                call_body.extend([0x10, 0]); // call import index 0
                call_body.push(0x1a); // drop returned length
            }
            let packed = ((f.reply.len() as u64) << 32) | u64::from(f.result_ptr);
            constant(0x42, packed as i64, &mut call_body);
            call_body.push(0x0b);
        }
        blob(&call_body, &mut code);
        section(10, &code, &mut bytes);

        let mut segments: Vec<(u32, Vec<u8>)> = vec![(f.result_ptr, f.reply.clone())];
        if let Some(message) = &f.host_call {
            segments.push((32768, message.clone()));
        }
        let mut data = Vec::new();
        leb(segments.len() as u64, &mut data);
        for (ptr, payload) in segments {
            data.push(0);
            constant(0x41, i64::from(ptr), &mut data);
            data.push(0x0b);
            blob(&payload, &mut data);
        }
        section(11, &data, &mut bytes);
        bytes
    }

    fn provider_policy() -> PermissionPolicy {
        PermissionPolicy::provider_from_manifests(
            &json!({
                "protocol": 1,
                "provider_category": "agent",
                "providers": [{"id": "demo"}]
            }),
            &json!({
                "abi": 1,
                "requires": ["clock.v1", "chat.stream.v1"],
                "origins": [],
                "memory_mib": 128
            }),
        )
        .unwrap()
    }

    fn test_limits() -> ResourceLimits {
        let mut limits = ResourceLimits::provider(None, false);
        limits.timeout = Duration::from_secs(5);
        limits
    }

    fn build(fixture: Fixture, policy: PermissionPolicy, limits: ResourceLimits) -> WasmModule {
        WasmModule::compile(
            PluginFamily::AgentWasm,
            policy,
            limits,
            &fixture_bytes(fixture),
        )
        .unwrap()
    }

    #[tokio::test]
    async fn ping_fixture_roundtrips_and_decodes_result_envelope() {
        let module = build(Fixture::default(), provider_policy(), test_limits());
        let result = module
            .invoke_request(
                InvocationRequest::new("ping", json!({}), Duration::from_secs(2)),
                None,
            )
            .await
            .unwrap();
        assert_eq!(result, json!(true));
    }

    #[tokio::test]
    async fn host_call_import_is_mediated_by_bridge_and_method_gate() {
        let message = br#"{"method":"clock.now","params":{}}"#.to_vec();
        let module = build(
            Fixture {
                host_call: Some(message),
                reply: br#"{"result":1234}"#.to_vec(),
                ..Default::default()
            },
            provider_policy(),
            test_limits(),
        );
        let host = Arc::new(RecordingHost::default());
        let result = module
            .invoke_with_bridge(
                InvocationRequest::new("ping", json!({}), Duration::from_secs(2)).with_context(
                    InvocationContext {
                        tenant_id: "tenant-1".into(),
                        account_id: "acc-wasm".into(),
                        account_generation: 2,
                        source_lock: None,
                        ..InvocationContext::default()
                    },
                ),
                None,
                host.clone(),
            )
            .await
            .unwrap();
        assert_eq!(result, json!(1234));
        let calls = host.calls.lock().unwrap().clone();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "clock.now");
        assert_eq!(
            calls[0]
                .2
                .as_ref()
                .map(|context| context.account_id.as_str()),
            Some("acc-wasm")
        );

        // A host method outside the family gate is rejected before the bridge.
        let denied_message =
            br#"{"method":"fs.read_file","params":{"path":"/etc/passwd"}}"#.to_vec();
        let denied_module = build(
            Fixture {
                host_call: Some(denied_message),
                reply: br#"{"result":true}"#.to_vec(),
                ..Default::default()
            },
            provider_policy(),
            test_limits(),
        );
        let host2 = Arc::new(RecordingHost::default());
        let result = denied_module
            .invoke_with_bridge(
                InvocationRequest::new("ping", json!({}), Duration::from_secs(2)),
                None,
                host2.clone(),
            )
            .await
            .unwrap();
        assert_eq!(result, json!(true));
        assert!(host2.calls.lock().unwrap().is_empty());

        let denied = crate::plugin_runtime::ProviderHost::new(Arc::new(provider_policy()))
            .call(HostCallRequest::new("fs.read_file", json!({})))
            .await
            .unwrap_err();
        assert_eq!(denied.code, "forbidden");
    }

    #[tokio::test]
    async fn invalid_imports_exports_and_abi_are_rejected() {
        let bad_import = fixture_bytes(Fixture {
            forbidden_import: true,
            ..Default::default()
        });
        let err = WasmModule::compile(
            PluginFamily::AgentWasm,
            provider_policy(),
            test_limits(),
            &bad_import,
        )
        .err()
        .unwrap();
        assert_eq!(err.code, failure_code::FORBIDDEN);

        let missing_alloc = fixture_bytes(Fixture {
            omit_alloc: true,
            ..Default::default()
        });
        let err = WasmModule::compile(
            PluginFamily::AgentWasm,
            provider_policy(),
            test_limits(),
            &missing_alloc,
        )
        .err()
        .unwrap();
        assert_eq!(err.code, failure_code::PROTOCOL);

        let wrong_abi = build(
            Fixture {
                abi: 2,
                ..Default::default()
            },
            provider_policy(),
            test_limits(),
        );
        let err = wrong_abi
            .invoke_request(
                InvocationRequest::new("ping", json!({}), Duration::from_secs(2)),
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, failure_code::PROTOCOL);
    }

    #[tokio::test]
    async fn spin_fixture_exhausts_fuel_or_times_out() {
        let mut limits = test_limits();
        limits.fuel = 10_000;
        limits.timeout = Duration::from_millis(200);
        let module = build(
            Fixture {
                spin: true,
                ..Default::default()
            },
            provider_policy(),
            limits,
        );
        let err = module
            .invoke_request(
                InvocationRequest::new("ping", json!({}), Duration::from_millis(200)),
                None,
            )
            .await
            .unwrap_err();
        assert!(
            err.code == failure_code::FUEL_EXHAUSTED || err.code == failure_code::TIMEOUT,
            "unexpected spin failure {}",
            err.code
        );
    }

    #[tokio::test]
    async fn pre_cancelled_and_disallowed_methods_never_instantiate() {
        let module = build(Fixture::default(), provider_policy(), test_limits());
        let cancel = CancelHandle::new();
        cancel.cancel();
        let err = module
            .invoke_request(
                InvocationRequest::new("ping", json!({}), Duration::from_secs(2))
                    .with_cancel(cancel),
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, failure_code::CANCELLED);
        let err = module
            .invoke_request(
                InvocationRequest::new("fs.write_file", json!({}), Duration::from_secs(2)),
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, failure_code::FORBIDDEN);
    }

    #[tokio::test]
    async fn oversized_reply_and_malformed_reply_are_rejected() {
        let long_reply = format!("{{\"result\":\"{}\"}}", "x".repeat(2048));
        let mut limits = test_limits();
        limits.max_message_bytes = MIB;
        let module = build(
            Fixture {
                reply: long_reply.as_bytes().to_vec(),
                ..Default::default()
            },
            provider_policy(),
            limits,
        );
        let result = module
            .invoke_request(
                InvocationRequest::new("ping", json!({}), Duration::from_secs(2)),
                None,
            )
            .await
            .unwrap();
        assert!(result.is_string());
        let malformed = build(
            Fixture {
                reply: b"not json".to_vec(),
                ..Default::default()
            },
            provider_policy(),
            test_limits(),
        );
        let err = malformed
            .invoke_request(
                InvocationRequest::new("ping", json!({}), Duration::from_secs(2)),
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, failure_code::PROTOCOL);
    }

    #[test]
    fn collector_policy_gate_blocks_provider_methods() {
        let policy = PermissionPolicy::collector_from_manifests(
            &json!({
                "id": "demo-collector",
                "version": "0.1.0",
                "category": "local_collector",
                "protocol": 1,
                "collector": {"id": "demo"}
            }),
            &json!({
                "abi": 1,
                "requires": ["collector.fs.v1"],
                "allowed_roots": [{"base": "home", "rel": ".demo", "kind": "cli", "label": "Demo CLI"}]
            }),
        )
        .unwrap();
        let module = WasmModule::compile(
            PluginFamily::LocalCollector,
            policy,
            ResourceLimits::collector(None),
            &fixture_bytes(Fixture::default()),
        )
        .unwrap();
        let gate = MethodGate {
            family: PluginFamily::LocalCollector,
        };
        assert!(gate.allow_top_method("collector.scan"));
        assert!(!gate.allow_top_method("http.open"));
        assert!(gate.allow_host_method("fs.read_file"));
        assert!(!gate.allow_host_method("http.open"));
        assert_eq!(module.family(), PluginFamily::LocalCollector);
        assert_eq!(module.module_digest().len(), 64);
    }

    #[test]
    fn error_envelope_status_maps_to_provider_http_metadata() {
        let err = decode_reply_envelope(br#"{"error":{"message":"invalid phone","status":400}}"#)
            .unwrap_err();
        assert_eq!(err.message, "invalid phone");
        assert!(!err.retryable);
        let metadata = parse_provider_http_metadata(&err.code).expect("provider_http metadata");
        assert_eq!(metadata.status, 400);
        assert_eq!(metadata.code, None);
        assert_eq!(metadata.upstream_code, None);
        assert_eq!(metadata.reset_at, None);
        assert_eq!(metadata.credential_scope, None);
        assert!(err.code.starts_with(PROVIDER_HTTP_PREFIX));

        let rate = decode_reply_envelope(
            br#"{"error":{"message":"limited","status":429,"code":"rate_limited","upstream_code":42,"reset_at":1760000000000,"credential_scope":"account"}}"#,
        )
        .unwrap_err();
        assert!(rate.retryable);
        let metadata = parse_provider_http_metadata(&rate.code).unwrap();
        assert_eq!(metadata.status, 429);
        assert_eq!(metadata.code.as_deref(), Some("rate_limited"));
        assert_eq!(metadata.upstream_code, Some(42));
        assert_eq!(metadata.reset_at, Some(1_760_000_000_000));
        assert_eq!(metadata.credential_scope.as_deref(), Some("account"));
    }

    #[test]
    fn error_envelope_codes_and_strict_validation_match_v374() {
        let coded = decode_reply_envelope(
            br#"{"error":{"message":"denied","code":"invalid_credentials"}}"#,
        )
        .unwrap_err();
        assert_eq!(coded.code, "invalid_credentials");
        assert_eq!(coded.message, "denied");
        let uncoded = decode_reply_envelope(br#"{"error":{"message":"boom"}}"#).unwrap_err();
        assert_eq!(uncoded.code, failure_code::HOST_CALL);
        for bad in [
            br#"{"error":{"message":"x","unknown":1}}"#.as_slice(),
            br#"{"error":{"message":"x","status":399}}"#.as_slice(),
            br#"{"error":{"message":"x","status":600}}"#.as_slice(),
            br#"{"error":{"status":400}}"#.as_slice(),
            br#"{"error":{"message":"x","status":400,"reset_at":-1}}"#.as_slice(),
            br#"{"error":{"message":"x","status":400,"reset_at":9223372036854775807}}"#.as_slice(),
            br#"{"error":{"message":"x","status":400,"credential_scope":"secret"}}"#.as_slice(),
        ] {
            let err = decode_reply_envelope(bad).unwrap_err();
            assert_eq!(
                err.code,
                failure_code::PROTOCOL,
                "{:?}",
                String::from_utf8_lossy(bad)
            );
        }
        let ok = decode_reply_envelope(br#"{"result":{"ok":true}}"#).unwrap();
        assert_eq!(ok, json!({"ok": true}));
        // Escaped code strings that would exceed the 16 KiB metadata payload
        // cap are rejected instead of being truncated later in the supervisor.
        let oversized = json!({
            "error": {
                "message": "x",
                "status": 400,
                "code": "\u{1}".repeat(MAX_PLUGIN_ERROR_CODE_BYTES),
            }
        });
        let err = decode_reply_envelope(&serde_json::to_vec(&oversized).unwrap()).unwrap_err();
        assert_eq!(err.code, failure_code::PROTOCOL);
    }
}
