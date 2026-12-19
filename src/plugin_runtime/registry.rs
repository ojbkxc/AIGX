//! Version-pinned runner registry with health, draining and failure isolation.
//!
//! Upgrades install a new version/generation; only subsequent [`acquire`]
//! calls receive it. Existing [`PinnedLease`] values keep the old runner until
//! they are dropped, at which point a draining version is reclaimed. A crashed
//! or failed runner is marked unhealthy and rejects new acquisitions during
//! its cooldown without locking or blocking other plugins or native traffic.

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{failure_code, EventSender, InvocationRequest, PluginFamily, RuntimeFailure};

#[cfg(all(test, feature = "sqlite-kv"))]
pub(crate) mod publication_probe;

pub const DEFAULT_FAILURE_THRESHOLD: u32 = 3;
pub const DEFAULT_FAILURE_COOLDOWN: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunnerState {
    NotReady,
    Ready,
    Draining,
    Failed,
    Disabled,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunnerHealth {
    pub state: RunnerState,
    pub ready: bool,
    pub consecutive_failures: u32,
    pub active_leases: usize,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunnerDescriptor {
    pub plugin_id: String,
    pub version: String,
    pub generation: u64,
    pub family: PluginFamily,
    pub isolated_process: bool,
    pub state: RunnerState,
    pub active_leases: usize,
    pub consecutive_failures: u32,
    pub last_error: Option<String>,
}

/// One isolated runner implementation. Production runners are process
/// supervisors; in-process engines are used for tests and construction.
#[async_trait]
pub trait PluginRunner: Send + Sync {
    fn family(&self) -> PluginFamily;

    fn isolated_process(&self) -> bool {
        false
    }

    fn ready(&self) -> bool {
        true
    }

    /// SHA-256 of the pinned package bytes when the runner has a concrete
    /// module/script; used by provider-auth bindings to fence source locks.
    fn package_digest(&self) -> Option<String> {
        None
    }

    async fn invoke(
        &self,
        request: InvocationRequest,
        events: Option<EventSender>,
    ) -> Result<Value, RuntimeFailure>;
}

type VersionKey = (String, u64);

struct VersionSlot {
    version: String,
    generation: u64,
    runner: Arc<dyn PluginRunner>,
    state: RunnerState,
    active: usize,
    failures: u32,
    last_error: Option<String>,
    failed_at: Option<Instant>,
}

impl VersionSlot {
    fn descriptor(&self, plugin_id: &str) -> RunnerDescriptor {
        RunnerDescriptor {
            plugin_id: plugin_id.to_string(),
            version: self.version.clone(),
            generation: self.generation,
            family: self.runner.family(),
            isolated_process: self.runner.isolated_process(),
            state: self.state,
            active_leases: self.active,
            consecutive_failures: self.failures,
            last_error: self.last_error.clone(),
        }
    }
}

struct PluginEntry {
    current: Option<VersionKey>,
    versions: HashMap<VersionKey, VersionSlot>,
    disabled: bool,
    draining: bool,
    uninstalling: bool,
}

impl PluginEntry {
    fn active_leases(&self) -> usize {
        self.versions.values().map(|slot| slot.active).sum()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum DrainOutcome {
    Drained,
    Draining { active_leases: usize },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UninstallOutcome {
    pub removed: bool,
    pub active_leases: usize,
}

struct RegistryInner {
    plugins: HashMap<String, PluginEntry>,
    cooldown: Duration,
    failure_threshold: u32,
    #[cfg(all(test, feature = "sqlite-kv"))]
    publication_epoch: Arc<()>,
}

impl Default for RegistryInner {
    fn default() -> Self {
        Self {
            plugins: HashMap::new(),
            cooldown: DEFAULT_FAILURE_COOLDOWN,
            failure_threshold: DEFAULT_FAILURE_THRESHOLD,
            #[cfg(all(test, feature = "sqlite-kv"))]
            publication_epoch: Arc::new(()),
        }
    }
}

#[derive(Clone)]
pub struct RunnerRegistry {
    inner: Arc<RwLock<RegistryInner>>,
}

/// Process-wide registry shared by production bootstrap and host adapters.
/// Nothing is installed automatically: callers install/activate pinned runners
/// before acquiring leases; unknown plugins return `not_ready`.
pub fn global_registry() -> &'static RunnerRegistry {
    static GLOBAL: OnceLock<RunnerRegistry> = OnceLock::new();
    GLOBAL.get_or_init(RunnerRegistry::new)
}

impl Default for RunnerRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl RunnerRegistry {
    #[inline]
    fn write_inner(&self) -> parking_lot::RwLockWriteGuard<'_, RegistryInner> {
        let guard = self.inner.write();
        #[cfg(all(test, feature = "sqlite-kv"))]
        let mut guard = guard;
        #[cfg(all(test, feature = "sqlite-kv"))]
        {
            // Coarse and deliberately conservative in the experiment: even
            // failed or unrelated mutations cannot cause a witness to revive.
            guard.publication_epoch = Arc::new(());
        }
        guard
    }

    pub fn new() -> Self {
        Self {
            inner: Arc::new(RwLock::new(RegistryInner::default())),
        }
    }

    pub fn with_policy(cooldown: Duration, failure_threshold: u32) -> Self {
        let registry = Self::new();
        {
            let mut inner = registry.write_inner();
            inner.cooldown = cooldown;
            inner.failure_threshold = failure_threshold.max(1);
        }
        registry
    }

    /// Install a version/generation without activating it.
    pub fn install(
        &self,
        plugin_id: &str,
        version: &str,
        generation: u64,
        runner: Arc<dyn PluginRunner>,
    ) -> Result<(), RuntimeFailure> {
        let mut inner = self.write_inner();
        Self::install_locked(&mut inner, plugin_id, version, generation, runner)
    }

    /// Install and activate atomically so a rejected activation can never leave
    /// a half-registered runner behind.
    pub fn install_and_activate(
        &self,
        plugin_id: &str,
        version: &str,
        generation: u64,
        runner: Arc<dyn PluginRunner>,
    ) -> Result<(), RuntimeFailure> {
        let mut inner = self.write_inner();
        Self::install_locked(&mut inner, plugin_id, version, generation, runner)?;
        Self::activate_locked(&mut inner, plugin_id, version, generation)
    }

    fn install_locked(
        inner: &mut RegistryInner,
        plugin_id: &str,
        version: &str,
        generation: u64,
        runner: Arc<dyn PluginRunner>,
    ) -> Result<(), RuntimeFailure> {
        if plugin_id.is_empty() || plugin_id.len() > 128 || version.is_empty() || version.len() > 64
        {
            return Err(RuntimeFailure::new(
                failure_code::INVALID_REQUEST,
                "plugin id or version is invalid",
                false,
            ));
        }
        if generation == 0 {
            return Err(RuntimeFailure::new(
                failure_code::INVALID_REQUEST,
                "runner generation must be positive",
                false,
            ));
        }
        // Assembly alone cannot enforce this: both registry installation paths
        // accept a runner object. Its self-reported readiness/isolation is not
        // approval of a pinned Bun host or of any exported provider identity.
        if runner.family() == PluginFamily::MagpieProviderScript {
            return Err(RuntimeFailure::new(
                failure_code::BLOCKED,
                "magpie runner registration requires an approved isolated Bun host",
                false,
            ));
        }
        let entry = inner
            .plugins
            .entry(plugin_id.to_string())
            .or_insert_with(|| PluginEntry {
                current: None,
                versions: HashMap::new(),
                disabled: false,
                draining: false,
                uninstalling: false,
            });
        if entry.uninstalling {
            return Err(RuntimeFailure::not_ready(
                "plugin is being uninstalled; wait for draining leases",
            ));
        }
        let key = (version.to_string(), generation);
        if entry.versions.contains_key(&key) {
            return Err(RuntimeFailure::new(
                failure_code::INVALID_REQUEST,
                "runner version/generation is already installed",
                false,
            ));
        }
        if entry
            .versions
            .values()
            .any(|slot| slot.generation == generation)
        {
            return Err(RuntimeFailure::new(
                failure_code::INVALID_REQUEST,
                "runner generation is already used by another version",
                false,
            ));
        }
        let state = if entry.disabled {
            RunnerState::Disabled
        } else if runner.ready() {
            RunnerState::Ready
        } else {
            RunnerState::NotReady
        };
        entry.versions.insert(
            key,
            VersionSlot {
                version: version.to_string(),
                generation,
                runner,
                state,
                active: 0,
                failures: 0,
                last_error: None,
                failed_at: None,
            },
        );
        Ok(())
    }

    /// Activate an installed version. The previous current version becomes
    /// draining if it still has active leases, or is reclaimed immediately.
    pub fn activate(
        &self,
        plugin_id: &str,
        version: &str,
        generation: u64,
    ) -> Result<(), RuntimeFailure> {
        let mut inner = self.write_inner();
        Self::activate_locked(&mut inner, plugin_id, version, generation)
    }

    fn activate_locked(
        inner: &mut RegistryInner,
        plugin_id: &str,
        version: &str,
        generation: u64,
    ) -> Result<(), RuntimeFailure> {
        let Some(entry) = inner.plugins.get_mut(plugin_id) else {
            return Err(RuntimeFailure::new(
                "not_found",
                "plugin is not installed",
                false,
            ));
        };
        let key = (version.to_string(), generation);
        let disabled = entry.disabled;
        if entry.uninstalling {
            return Err(RuntimeFailure::not_ready(
                "plugin is being uninstalled; wait for draining leases",
            ));
        }
        let previous = entry.current.clone();
        {
            let slot = entry.versions.get_mut(&key).ok_or_else(|| {
                RuntimeFailure::new(
                    "not_found",
                    "runner version/generation is not installed",
                    false,
                )
            })?;
            slot.failures = 0;
            slot.failed_at = None;
            slot.last_error = None;
            slot.state = if disabled {
                RunnerState::Disabled
            } else if slot.runner.ready() {
                RunnerState::Ready
            } else {
                RunnerState::NotReady
            };
        }
        entry.draining = false;
        if previous.as_ref() == Some(&key) {
            return Ok(());
        }
        entry.current = Some(key);
        if let Some(previous) = previous {
            let remove_previous = match entry.versions.get_mut(&previous) {
                Some(slot) => {
                    if slot.active == 0 {
                        true
                    } else {
                        slot.state = RunnerState::Draining;
                        false
                    }
                }
                None => false,
            };
            if remove_previous {
                entry.versions.remove(&previous);
            }
        }
        Ok(())
    }

    /// Acquire a pinned lease for the currently active version.
    pub fn acquire(&self, plugin_id: &str) -> Result<PinnedLease, RuntimeFailure> {
        self.acquire_at(plugin_id, Instant::now())
    }

    fn acquire_at(&self, plugin_id: &str, now: Instant) -> Result<PinnedLease, RuntimeFailure> {
        let mut inner = self.write_inner();
        let cooldown = inner.cooldown;
        let Some(entry) = inner.plugins.get_mut(plugin_id) else {
            return Err(RuntimeFailure::not_ready("plugin runner is not installed"));
        };
        if entry.disabled {
            return Err(RuntimeFailure::not_ready("plugin is disabled"));
        }
        if entry.uninstalling {
            return Err(RuntimeFailure::not_ready(
                "plugin is being uninstalled; no new dispatches",
            ));
        }
        if entry.draining {
            return Err(RuntimeFailure::not_ready(
                "plugin runner is draining; no new dispatches",
            ));
        }
        let Some(current) = entry.current.clone() else {
            return Err(RuntimeFailure::not_ready(
                "plugin has no active runner version",
            ));
        };
        let slot = entry
            .versions
            .get_mut(&current)
            .ok_or_else(|| RuntimeFailure::not_ready("active runner version is missing"))?;
        if slot.state == RunnerState::Failed {
            let cooled = slot
                .failed_at
                .is_some_and(|at| now.saturating_duration_since(at) >= cooldown);
            if cooled {
                // Half-open recovery: allow one probe lease; a failure reopens
                // the circuit because failures already meet the threshold.
                slot.state = if slot.runner.ready() {
                    RunnerState::Ready
                } else {
                    RunnerState::NotReady
                };
                slot.failures = 0;
                slot.failed_at = None;
            } else {
                return Err(RuntimeFailure::not_ready(
                    "plugin runner is failed and cooling down",
                ));
            }
        }
        if slot.state != RunnerState::Ready || !slot.runner.ready() {
            if slot.state == RunnerState::Ready {
                slot.state = RunnerState::NotReady;
            }
            return Err(RuntimeFailure::not_ready(format!(
                "plugin runner is not ready ({})",
                state_name(slot.state)
            )));
        }
        slot.active = slot.active.saturating_add(1);
        let runner = slot.runner.clone();
        let version = slot.version.clone();
        let generation = slot.generation;
        let family = runner.family();
        let isolated_process = runner.isolated_process();
        Ok(PinnedLease {
            registry: self.clone(),
            plugin_id: plugin_id.to_string(),
            key: current,
            version,
            generation,
            family,
            isolated_process,
            runner,
        })
    }

    /// Disable new acquisitions; existing leases keep draining normally.
    pub fn disable(&self, plugin_id: &str) -> Result<(), RuntimeFailure> {
        let mut inner = self.write_inner();
        let entry = inner
            .plugins
            .get_mut(plugin_id)
            .ok_or_else(|| RuntimeFailure::new("not_found", "plugin is not installed", false))?;
        entry.disabled = true;
        let current = entry.current.clone();
        if let Some(slot) = current
            .as_ref()
            .and_then(|current| entry.versions.get_mut(current))
        {
            slot.state = RunnerState::Disabled;
        }
        Ok(())
    }

    /// Re-enable acquisitions for the current version.
    pub fn enable(&self, plugin_id: &str) -> Result<(), RuntimeFailure> {
        let mut inner = self.write_inner();
        let entry = inner
            .plugins
            .get_mut(plugin_id)
            .ok_or_else(|| RuntimeFailure::new("not_found", "plugin is not installed", false))?;
        if entry.uninstalling {
            return Err(RuntimeFailure::not_ready(
                "plugin is being uninstalled; cannot re-enable",
            ));
        }
        entry.disabled = false;
        let draining = entry.draining;
        let current = entry.current.clone();
        if let Some(slot) = current
            .as_ref()
            .and_then(|current| entry.versions.get_mut(current))
        {
            if slot.state == RunnerState::Disabled {
                slot.state = if draining {
                    RunnerState::Draining
                } else if slot.runner.ready() {
                    RunnerState::Ready
                } else {
                    RunnerState::NotReady
                };
            }
        }
        Ok(())
    }

    pub fn is_installed(&self, plugin_id: &str) -> bool {
        self.inner.read().plugins.contains_key(plugin_id)
    }

    /// Stop new acquisitions for every version and report whether any lease is
    /// still active. Existing leases keep the pinned runner until dropped;
    /// `activate` or a fresh upgrade clears the drain state.
    pub fn drain(&self, plugin_id: &str) -> Result<DrainOutcome, RuntimeFailure> {
        let mut inner = self.write_inner();
        let entry = inner
            .plugins
            .get_mut(plugin_id)
            .ok_or_else(|| RuntimeFailure::new("not_found", "plugin is not installed", false))?;
        entry.draining = true;
        for slot in entry.versions.values_mut() {
            if slot.state != RunnerState::Disabled {
                slot.state = RunnerState::Draining;
            }
        }
        let active_leases = entry.active_leases();
        if active_leases == 0 {
            Ok(DrainOutcome::Drained)
        } else {
            Ok(DrainOutcome::Draining { active_leases })
        }
    }

    /// Remove a plugin entry immediately. Fails closed while any lease is
    /// active; use [`uninstall`](Self::uninstall) for graceful draining.
    pub fn remove(&self, plugin_id: &str) -> Result<bool, RuntimeFailure> {
        let mut inner = self.write_inner();
        let Some(entry) = inner.plugins.get(plugin_id) else {
            return Ok(false);
        };
        let active_leases = entry.active_leases();
        if active_leases > 0 {
            return Err(RuntimeFailure::new(
                failure_code::CONFLICT,
                format!("cannot remove plugin runner while {active_leases} lease(s) are active"),
                true,
            ));
        }
        inner.plugins.remove(plugin_id);
        Ok(true)
    }

    /// Graceful uninstall: stop new acquisitions, mark all versions draining,
    /// and remove the plugin entry immediately when no lease is active or as
    /// soon as the last active lease is dropped.
    pub fn uninstall(&self, plugin_id: &str) -> Result<UninstallOutcome, RuntimeFailure> {
        let mut inner = self.write_inner();
        let Some(entry) = inner.plugins.get_mut(plugin_id) else {
            return Ok(UninstallOutcome {
                removed: false,
                active_leases: 0,
            });
        };
        entry.disabled = true;
        entry.draining = true;
        entry.uninstalling = true;
        for slot in entry.versions.values_mut() {
            slot.state = RunnerState::Draining;
        }
        let active_leases = entry.active_leases();
        if active_leases == 0 {
            inner.plugins.remove(plugin_id);
            Ok(UninstallOutcome {
                removed: true,
                active_leases: 0,
            })
        } else {
            Ok(UninstallOutcome {
                removed: false,
                active_leases,
            })
        }
    }

    /// Current-version health snapshot without mutating the circuit breaker.
    pub fn health(&self, plugin_id: &str) -> Option<RunnerHealth> {
        let inner = self.inner.read();
        let entry = inner.plugins.get(plugin_id)?;
        let current = entry.current.as_ref()?;
        let slot = entry.versions.get(current)?;
        Some(RunnerHealth {
            state: slot.state,
            ready: slot.state == RunnerState::Ready && slot.runner.ready(),
            consecutive_failures: slot.failures,
            active_leases: slot.active,
            last_error: slot.last_error.clone(),
        })
    }

    /// Whether any active runner is a ready Wasm provider whose pinned package
    /// digest can be verified (64 hex characters). Used by the runtime route
    /// transport; this never activates or fabricates a runner.
    pub fn ready_wasm_provider_with_digest(&self) -> bool {
        let inner = self.inner.read();
        inner.plugins.values().any(|entry| {
            let Some(current) = entry.current.as_ref() else {
                return false;
            };
            let Some(slot) = entry.versions.get(current) else {
                return false;
            };
            slot.state == RunnerState::Ready
                && slot.runner.family().is_wasm_provider()
                && slot.runner.ready()
                && slot.runner.package_digest().is_some_and(|digest| {
                    digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit())
                })
        })
    }

    /// Descriptors for every installed version of a plugin (including draining ones).
    pub fn versions(&self, plugin_id: &str) -> Vec<RunnerDescriptor> {
        let inner = self.inner.read();
        let Some(entry) = inner.plugins.get(plugin_id) else {
            return Vec::new();
        };
        let mut slots: Vec<_> = entry
            .versions
            .iter()
            .map(|(key, slot)| (key, slot.descriptor(plugin_id)))
            .collect();
        slots.sort_by(|a, b| a.0 .0.cmp(&b.0 .0).then_with(|| a.0 .1.cmp(&b.0 .1)));
        slots
            .into_iter()
            .map(|(_, descriptor)| descriptor)
            .collect()
    }

    /// Snapshot for status endpoints/tests: all plugins and versions sorted.
    pub fn status(&self) -> Vec<RunnerDescriptor> {
        let inner = self.inner.read();
        let mut out = Vec::new();
        let mut ids: Vec<&String> = inner.plugins.keys().collect();
        ids.sort();
        for plugin_id in ids {
            let Some(entry) = inner.plugins.get(plugin_id) else {
                continue;
            };
            let mut slots: Vec<_> = entry
                .versions
                .iter()
                .map(|(key, slot)| (key, slot.descriptor(plugin_id)))
                .collect();
            slots.sort_by(|a, b| a.0 .0.cmp(&b.0 .0).then_with(|| a.0 .1.cmp(&b.0 .1)));
            out.extend(slots.into_iter().map(|(_, descriptor)| descriptor));
        }
        out
    }

    fn release(&self, plugin_id: &str, key: &VersionKey) {
        let mut inner = self.write_inner();
        let Some(entry) = inner.plugins.get_mut(plugin_id) else {
            return;
        };
        let mut remove = false;
        if let Some(slot) = entry.versions.get_mut(key) {
            slot.active = slot.active.saturating_sub(1);
            // Upgrade/replaced versions reclaim their slot when idle. An
            // explicit drain keeps the pinned version installed so `activate`
            // can resume it; `uninstall` removes the whole plugin entry below.
            if slot.state == RunnerState::Draining && slot.active == 0 && !entry.draining {
                remove = true;
            }
        }
        if remove {
            entry.versions.remove(key);
        }
        let remove_plugin = entry.uninstalling && entry.active_leases() == 0;
        if remove_plugin {
            inner.plugins.remove(plugin_id);
        }
    }

    fn record_result(
        &self,
        plugin_id: &str,
        key: &VersionKey,
        result: &Result<Value, RuntimeFailure>,
    ) {
        let now = Instant::now();
        let mut inner = self.write_inner();
        let threshold = inner.failure_threshold.max(1);
        let Some(entry) = inner.plugins.get_mut(plugin_id) else {
            return;
        };
        let Some(slot) = entry.versions.get_mut(key) else {
            return;
        };
        match result {
            Ok(_) => {
                slot.failures = 0;
                slot.failed_at = None;
                slot.last_error = None;
                if slot.state == RunnerState::Failed {
                    slot.state = if slot.runner.ready() {
                        RunnerState::Ready
                    } else {
                        RunnerState::NotReady
                    };
                }
            }
            Err(failure) => {
                if is_runner_failure(failure) {
                    slot.failures = slot.failures.saturating_add(1);
                    slot.last_error = Some(format!("{}: {}", failure.code, failure.message));
                    slot.failed_at = Some(now);
                    if slot.failures >= threshold && slot.state != RunnerState::Draining {
                        slot.state = RunnerState::Failed;
                    }
                } else if slot.last_error.is_none() {
                    slot.last_error = Some(format!("{}: {}", failure.code, failure.message));
                }
            }
        }
    }
}

fn state_name(state: RunnerState) -> &'static str {
    match state {
        RunnerState::NotReady => "not_ready",
        RunnerState::Ready => "ready",
        RunnerState::Draining => "draining",
        RunnerState::Failed => "failed",
        RunnerState::Disabled => "disabled",
    }
}

fn is_runner_failure(failure: &RuntimeFailure) -> bool {
    matches!(
        failure.code.as_str(),
        failure_code::WORKER_CRASHED
            | failure_code::TIMEOUT
            | failure_code::PROTOCOL
            | failure_code::GUEST_TRAP
            | failure_code::FUEL_EXHAUSTED
            | failure_code::MEMORY_LIMIT
            | failure_code::STACK_OVERFLOW
            | failure_code::HOST_CALL
    )
}

/// Lease pinning one plugin version/generation. Dropping releases the lease
/// and reclaims a draining version when its last lease ends.
pub struct PinnedLease {
    registry: RunnerRegistry,
    plugin_id: String,
    key: VersionKey,
    version: String,
    generation: u64,
    family: PluginFamily,
    isolated_process: bool,
    runner: Arc<dyn PluginRunner>,
}

impl PinnedLease {
    pub fn plugin_id(&self) -> &str {
        &self.plugin_id
    }

    pub fn version(&self) -> &str {
        &self.version
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn family(&self) -> PluginFamily {
        self.family
    }

    pub fn isolated_process(&self) -> bool {
        self.isolated_process
    }

    pub fn package_digest(&self) -> Option<String> {
        self.runner.package_digest()
    }

    pub async fn invoke(&self, request: InvocationRequest) -> Result<Value, RuntimeFailure> {
        let result = self.runner.invoke(request, None).await;
        self.registry
            .record_result(&self.plugin_id, &self.key, &result);
        result
    }

    pub async fn invoke_stream(
        &self,
        request: InvocationRequest,
        events: EventSender,
    ) -> Result<Value, RuntimeFailure> {
        let result = self.runner.invoke(request, Some(events)).await;
        self.registry
            .record_result(&self.plugin_id, &self.key, &result);
        result
    }
}

impl Drop for PinnedLease {
    fn drop(&mut self) {
        self.registry.release(&self.plugin_id, &self.key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;
    use tokio::sync::Notify;

    struct DummyRunner {
        family: PluginFamily,
        label: String,
        ready: std::sync::atomic::AtomicBool,
        invocations: AtomicUsize,
        failure: Mutex<Option<RuntimeFailure>>,
        slow: Option<Arc<Notify>>,
        started: Option<Arc<Notify>>,
    }

    impl DummyRunner {
        fn new(label: &str) -> Self {
            Self {
                family: PluginFamily::AgentWasm,
                label: label.to_string(),
                ready: std::sync::atomic::AtomicBool::new(true),
                invocations: AtomicUsize::new(0),
                failure: Mutex::new(None),
                slow: None,
                started: None,
            }
        }

        fn failing(label: &str, failure: RuntimeFailure) -> Self {
            let runner = Self::new(label);
            *runner.failure.lock().unwrap() = Some(failure);
            runner
        }
    }

    #[async_trait]
    impl PluginRunner for DummyRunner {
        fn family(&self) -> PluginFamily {
            self.family
        }

        fn ready(&self) -> bool {
            self.ready.load(Ordering::SeqCst)
        }

        async fn invoke(
            &self,
            request: InvocationRequest,
            _events: Option<EventSender>,
        ) -> Result<Value, RuntimeFailure> {
            self.invocations.fetch_add(1, Ordering::SeqCst);
            if let Some(started) = &self.started {
                started.notify_waiters();
            }
            if let Some(notify) = &self.slow {
                notify.notified().await;
            }
            if let Some(failure) = self.failure.lock().unwrap().clone() {
                return Err(failure);
            }
            Ok(json!({ "runner": self.label, "method": request.method }))
        }
    }

    fn register(
        registry: &RunnerRegistry,
        plugin: &str,
        version: &str,
        generation: u64,
        runner: Arc<dyn PluginRunner>,
    ) {
        registry
            .install(plugin, version, generation, runner)
            .unwrap();
        registry.activate(plugin, version, generation).unwrap();
    }

    // Synthetic only: a caller claims readiness, isolation and a package digest
    // without any approved Bun host, and reports multiple provider identities.
    struct UnadmittedMagpie(AtomicUsize);

    #[async_trait]
    impl PluginRunner for UnadmittedMagpie {
        fn family(&self) -> PluginFamily {
            PluginFamily::MagpieProviderScript
        }

        fn isolated_process(&self) -> bool {
            true
        }

        fn package_digest(&self) -> Option<String> {
            Some("a".repeat(64))
        }

        async fn invoke(
            &self,
            _request: InvocationRequest,
            _events: Option<EventSender>,
        ) -> Result<Value, RuntimeFailure> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Ok(json!({ "providers": ["fixture-one", "fixture-two"] }))
        }
    }

    #[test]
    fn magpie_cannot_register_without_a_host_or_replace_a_running_provider() {
        let registry = RunnerRegistry::new();
        let claimed = Arc::new(UnadmittedMagpie(AtomicUsize::new(0)));
        let err = registry
            .install("magpie-fixture", "1.0.0", 1, claimed.clone())
            .unwrap_err();
        assert_eq!(err.code, failure_code::BLOCKED);
        assert!(!registry.is_installed("magpie-fixture"));
        assert!(registry.versions("magpie-fixture").is_empty());
        assert!(registry.acquire("magpie-fixture").is_err());
        assert!(registry.status().is_empty());

        let native = Arc::new(DummyRunner::new("approved-wasm"));
        register(&registry, "fixture", "1.0.0", 1, native);
        let lease = registry.acquire("fixture").unwrap();
        let err = registry
            .install_and_activate("fixture", "2.0.0", 2, claimed.clone())
            .unwrap_err();
        assert_eq!(err.code, failure_code::BLOCKED);
        assert_eq!(lease.generation(), 1);
        let next = registry.acquire("fixture").unwrap();
        assert_eq!(next.generation(), 1);
        assert_eq!(next.family(), PluginFamily::AgentWasm);
        assert_eq!(registry.versions("fixture").len(), 1);
        assert_eq!(claimed.0.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn upgrade_pins_existing_leases_to_old_version_until_drained() {
        let registry = RunnerRegistry::new();
        let v1 = Arc::new(DummyRunner::new("v1"));
        let v2 = Arc::new(DummyRunner::new("v2"));
        register(&registry, "demo", "1.0.0", 1, v1.clone());
        let lease_old = registry.acquire("demo").unwrap();
        assert_eq!(lease_old.version(), "1.0.0");
        assert_eq!(lease_old.generation(), 1);

        // Install and activate v2 while old lease is active.
        registry.install("demo", "2.0.0", 2, v2.clone()).unwrap();
        registry.activate("demo", "2.0.0", 2).unwrap();
        let lease_new = registry.acquire("demo").unwrap();
        assert_eq!(lease_new.version(), "2.0.0");
        assert_eq!(lease_new.generation(), 2);
        // Old lease still calls the pinned old runner.
        let old_result = lease_old
            .invoke(InvocationRequest::new(
                "ping",
                json!({}),
                Duration::from_secs(1),
            ))
            .await
            .unwrap();
        assert_eq!(old_result["runner"], json!("v1"));
        let new_result = lease_new
            .invoke(InvocationRequest::new(
                "ping",
                json!({}),
                Duration::from_secs(1),
            ))
            .await
            .unwrap();
        assert_eq!(new_result["runner"], json!("v2"));
        assert_eq!(v1.invocations.load(Ordering::SeqCst), 1);
        assert_eq!(v2.invocations.load(Ordering::SeqCst), 1);

        let versions = registry.versions("demo");
        assert_eq!(versions.len(), 2);
        assert!(versions
            .iter()
            .any(|d| d.version == "1.0.0" && d.state == RunnerState::Draining));
        assert!(versions
            .iter()
            .any(|d| d.version == "2.0.0" && d.state == RunnerState::Ready));

        // Dropping the last old lease reclaims the old runner slot.
        drop(lease_old);
        let versions = registry.versions("demo");
        assert_eq!(versions.len(), 1);
        assert_eq!(versions[0].version, "2.0.0");
        drop(lease_new);
        assert_eq!(registry.health("demo").unwrap().active_leases, 0);
    }

    #[tokio::test]
    async fn failed_runner_rejects_new_leases_and_isolates_other_plugins() {
        let registry = RunnerRegistry::with_policy(Duration::from_secs(60), 1);
        let bad = Arc::new(DummyRunner::failing(
            "bad",
            RuntimeFailure::new(failure_code::WORKER_CRASHED, "worker exited", true),
        ));
        let good = Arc::new(DummyRunner::new("good"));
        register(&registry, "bad-plugin", "1.0.0", 1, bad.clone());
        register(&registry, "good-plugin", "1.0.0", 1, good.clone());
        let lease = registry.acquire("bad-plugin").unwrap();
        let err = lease
            .invoke(InvocationRequest::new(
                "ping",
                json!({}),
                Duration::from_secs(1),
            ))
            .await
            .unwrap_err();
        assert_eq!(err.code, failure_code::WORKER_CRASHED);
        drop(lease);
        let health = registry.health("bad-plugin").unwrap();
        assert_eq!(health.state, RunnerState::Failed);
        assert_eq!(health.consecutive_failures, 1);
        assert!(health.last_error.unwrap().contains("worker_crashed"));
        let blocked = registry.acquire("bad-plugin").err().unwrap();
        assert_eq!(blocked.code, failure_code::NOT_READY);
        // Another plugin is unaffected.
        let good_lease = registry.acquire("good-plugin").unwrap();
        let result = good_lease
            .invoke(InvocationRequest::new(
                "ping",
                json!({}),
                Duration::from_secs(1),
            ))
            .await
            .unwrap();
        assert_eq!(result["runner"], json!("good"));
        assert_eq!(
            registry.health("good-plugin").unwrap().state,
            RunnerState::Ready
        );
    }

    #[tokio::test]
    async fn cooldown_allows_half_open_probe_and_success_recovers() {
        let registry = RunnerRegistry::with_policy(Duration::ZERO, 1);
        let runner = Arc::new(DummyRunner::failing(
            "flaky",
            RuntimeFailure::new(failure_code::GUEST_TRAP, "trap", false),
        ));
        register(&registry, "flaky", "1.0.0", 1, runner.clone());
        let lease = registry.acquire("flaky").unwrap();
        lease
            .invoke(InvocationRequest::new(
                "ping",
                json!({}),
                Duration::from_secs(1),
            ))
            .await
            .unwrap_err();
        drop(lease);
        assert_eq!(registry.health("flaky").unwrap().state, RunnerState::Failed);
        // Cooldown zero permits a probe lease; failure state resets on acquire.
        let probe = registry.acquire("flaky").unwrap();
        *runner.failure.lock().unwrap() = None;
        probe
            .invoke(InvocationRequest::new(
                "ping",
                json!({}),
                Duration::from_secs(1),
            ))
            .await
            .unwrap();
        assert_eq!(registry.health("flaky").unwrap().state, RunnerState::Ready);
        assert_eq!(registry.health("flaky").unwrap().consecutive_failures, 0);
    }

    #[tokio::test]
    async fn disable_blocks_new_leases_but_lets_existing_streams_drain() {
        let registry = RunnerRegistry::new();
        let runner = Arc::new(DummyRunner::new("v1"));
        register(&registry, "demo", "1.0.0", 1, runner);
        let existing = registry.acquire("demo").unwrap();
        registry.disable("demo").unwrap();
        let err = registry.acquire("demo").err().unwrap();
        assert_eq!(err.code, failure_code::NOT_READY);
        assert_eq!(
            registry.health("demo").unwrap().state,
            RunnerState::Disabled
        );
        // Existing lease still works (drain current stream).
        let result = existing
            .invoke(InvocationRequest::new(
                "ping",
                json!({}),
                Duration::from_secs(1),
            ))
            .await
            .unwrap();
        assert_eq!(result["runner"], json!("v1"));
        registry.enable("demo").unwrap();
        let recovered = registry.acquire("demo").unwrap();
        assert_eq!(registry.health("demo").unwrap().state, RunnerState::Ready);
        drop(recovered);
        drop(existing);
    }

    #[tokio::test]
    async fn slow_invocation_does_not_hold_registry_lock() {
        let registry = RunnerRegistry::new();
        let slow_runner = Arc::new(DummyRunner {
            slow: Some(Arc::new(Notify::new())),
            ..DummyRunner::new("slow")
        });
        let fast = Arc::new(DummyRunner::new("fast"));
        register(&registry, "slow", "1.0.0", 1, slow_runner);
        register(&registry, "fast", "1.0.0", 1, fast);
        let slow_lease = registry.acquire("slow").unwrap();
        let fast_lease = registry.acquire("fast").unwrap();
        let slow_task = tokio::spawn(async move {
            slow_lease
                .invoke(InvocationRequest::new(
                    "ping",
                    json!({}),
                    Duration::from_secs(1),
                ))
                .await
        });
        tokio::task::yield_now().await;
        // While the slow invocation is in flight, another acquire is immediate.
        let probe = registry.acquire("fast").unwrap();
        assert!(registry.health("slow").unwrap().active_leases >= 1);
        let result = fast_lease
            .invoke(InvocationRequest::new(
                "ping",
                json!({}),
                Duration::from_secs(1),
            ))
            .await
            .unwrap();
        assert_eq!(result["runner"], json!("fast"));
        drop(probe);
        slow_task.abort();
        let _ = slow_task.await;
    }

    #[test]
    fn not_ready_runner_is_reported_and_rejected() {
        let registry = RunnerRegistry::new();
        let runner = Arc::new(DummyRunner::new("loading"));
        runner.ready.store(false, Ordering::SeqCst);
        registry.install("demo", "1.0.0", 1, runner).unwrap();
        registry.activate("demo", "1.0.0", 1).unwrap();
        assert_eq!(
            registry.health("demo").unwrap().state,
            RunnerState::NotReady
        );
        assert!(registry.acquire("demo").is_err());
        assert!(registry.acquire("missing").is_err());
        assert!(registry.activate("missing", "1.0.0", 1).is_err());
        assert!(registry
            .install("demo", "1.0.0", 1, Arc::new(DummyRunner::new("dup")))
            .is_err());
    }

    #[test]
    fn global_registry_is_a_stable_process_singleton() {
        let first = global_registry();
        let second = global_registry();
        assert!(std::ptr::eq(first, second));
        assert!(first.acquire("definitely-not-installed").is_err());
    }

    #[tokio::test]
    async fn drain_blocks_new_leases_and_keeps_pinned_version_for_reactivation() {
        let registry = RunnerRegistry::new();
        register(
            &registry,
            "drain-demo",
            "1.0.0",
            1,
            Arc::new(DummyRunner::new("v1")),
        );
        let lease = registry.acquire("drain-demo").unwrap();
        assert_eq!(
            registry.drain("drain-demo").unwrap(),
            DrainOutcome::Draining { active_leases: 1 }
        );
        assert_eq!(
            registry.acquire("drain-demo").err().unwrap().code,
            failure_code::NOT_READY
        );
        assert_eq!(
            registry.health("drain-demo").unwrap().state,
            RunnerState::Draining
        );
        // Existing pinned lease keeps working while draining.
        let result = lease
            .invoke(InvocationRequest::new(
                "ping",
                json!({}),
                Duration::from_secs(1),
            ))
            .await
            .unwrap();
        assert_eq!(result["runner"], json!("v1"));
        drop(lease);
        // Explicit drain keeps the version installed (no slot reclamation).
        assert!(registry.is_installed("drain-demo"));
        let versions = registry.versions("drain-demo");
        assert_eq!(versions.len(), 1);
        assert_eq!(versions[0].state, RunnerState::Draining);
        assert_eq!(registry.drain("drain-demo").unwrap(), DrainOutcome::Drained);
        // Reactivation clears the drain state and serves new leases.
        registry.activate("drain-demo", "1.0.0", 1).unwrap();
        let fresh = registry.acquire("drain-demo").unwrap();
        assert_eq!(fresh.version(), "1.0.0");
    }

    #[tokio::test]
    async fn remove_conflicts_with_active_lease_and_succeeds_when_idle() {
        let registry = RunnerRegistry::new();
        register(
            &registry,
            "remove-demo",
            "1.0.0",
            1,
            Arc::new(DummyRunner::new("v1")),
        );
        let lease = registry.acquire("remove-demo").unwrap();
        let conflict = registry.remove("remove-demo").unwrap_err();
        assert_eq!(conflict.code, failure_code::CONFLICT);
        assert!(conflict.retryable);
        assert!(registry.is_installed("remove-demo"));
        let probe = registry.acquire("remove-demo").unwrap();
        let result = probe
            .invoke(InvocationRequest::new(
                "ping",
                json!({}),
                Duration::from_secs(1),
            ))
            .await;
        assert!(result.is_ok());
        drop(probe);
        drop(lease);
        assert!(registry.remove("remove-demo").unwrap());
        assert!(!registry.is_installed("remove-demo"));
        assert!(!registry.remove("remove-demo").unwrap());
        assert!(registry.acquire("remove-demo").is_err());
    }

    #[tokio::test]
    async fn uninstall_drains_active_lease_then_removes_plugin_entry() {
        let registry = RunnerRegistry::new();
        let runner = Arc::new(DummyRunner::new("v1"));
        register(&registry, "uninstall-demo", "1.0.0", 1, runner.clone());
        let lease = registry.acquire("uninstall-demo").unwrap();
        let outcome = registry.uninstall("uninstall-demo").unwrap();
        assert_eq!(
            outcome,
            UninstallOutcome {
                removed: false,
                active_leases: 1,
            }
        );
        assert!(registry.is_installed("uninstall-demo"));
        assert_eq!(
            registry.health("uninstall-demo").unwrap().state,
            RunnerState::Draining
        );
        // No new dispatches or re-installs during uninstall.
        assert_eq!(
            registry.acquire("uninstall-demo").err().unwrap().code,
            failure_code::NOT_READY
        );
        assert!(registry
            .install("uninstall-demo", "2.0.0", 2, runner.clone())
            .is_err());
        assert!(registry.activate("uninstall-demo", "1.0.0", 1).is_err());
        assert!(registry.enable("uninstall-demo").is_err());
        // The active lease drains normally until dropped.
        let result = lease
            .invoke(InvocationRequest::new(
                "ping",
                json!({}),
                Duration::from_secs(1),
            ))
            .await
            .unwrap();
        assert_eq!(result["runner"], json!("v1"));
        drop(lease);
        assert!(!registry.is_installed("uninstall-demo"));
        assert!(registry.health("uninstall-demo").is_none());
        // Reinstall after the last lease released works cleanly.
        register(&registry, "uninstall-demo", "1.0.0", 1, runner);
        assert!(registry.acquire("uninstall-demo").is_ok());
    }

    #[test]
    fn uninstall_without_active_leases_removes_immediately() {
        let registry = RunnerRegistry::new();
        register(
            &registry,
            "idle-demo",
            "1.0.0",
            1,
            Arc::new(DummyRunner::new("v1")),
        );
        assert_eq!(
            registry.uninstall("idle-demo").unwrap(),
            UninstallOutcome {
                removed: true,
                active_leases: 0,
            }
        );
        assert!(!registry.is_installed("idle-demo"));
        assert_eq!(
            registry.uninstall("missing-demo").unwrap(),
            UninstallOutcome {
                removed: false,
                active_leases: 0,
            }
        );
    }

    #[test]
    fn install_and_activate_is_atomic_on_failure() {
        let registry = RunnerRegistry::new();
        let runner = Arc::new(DummyRunner::new("v1"));
        registry
            .install_and_activate("atomic-demo", "1.0.0", 1, runner.clone())
            .unwrap();
        let lease = registry.acquire("atomic-demo").unwrap();
        assert_eq!(lease.version(), "1.0.0");
        // Duplicate version/generation is rejected without changing active state.
        assert!(registry
            .install_and_activate("atomic-demo", "1.0.0", 1, runner.clone())
            .is_err());
        assert!(registry
            .install_and_activate("atomic-demo", "1.1.0", 1, runner.clone())
            .is_err());
        // Invalid generation is rejected before any entry is created.
        assert!(registry
            .install_and_activate("atomic-empty", "1.0.0", 0, runner)
            .is_err());
        assert!(!registry.is_installed("atomic-empty"));
        assert_eq!(registry.versions("atomic-demo").len(), 1);
    }
}
