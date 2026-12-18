//! Bounded resource presets aligned with Agent2API v3.7.2 plugin docs.
//!
//! Values are ceilings only: instances still grow on demand. All limits are
//! crate-local data and never read global environment variables.

use serde::{Deserialize, Serialize};
use std::time::Duration;

use super::PluginFamily;

pub const MIB: usize = 1024 * 1024;
pub const PROVIDER_MIN_MEMORY_MIB: usize = 128;
pub const PROVIDER_CONVERSATION_MIN_MEMORY_MIB: usize = 256;
pub const COLLECTOR_MIN_MEMORY_MIB: usize = 32;
pub const PROVIDER_MAX_MEMORY_MIB: usize = 1024;
pub const PROVIDER_MANIFEST_MAX_MEMORY_MIB: usize = 256;
pub const PROVIDER_DEFAULT_MESSAGE_BYTES: usize = 16 * MIB;
pub const PROVIDER_MAX_MESSAGE_BYTES: usize = 128 * MIB;
pub const COLLECTOR_MESSAGE_BYTES: usize = 32 * MIB;
pub const TASK_MEMORY_BYTES: usize = 32 * MIB;
pub const TASK_STACK_BYTES: usize = 512 * 1024;
pub const TASK_SCRIPT_MAX_BYTES: usize = 256 * 1024;
pub const MAX_MODULE_BYTES: usize = 16 * MIB;

/// A complete set of limits for one isolated plugin family.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResourceLimits {
    pub memory_bytes: usize,
    pub tables: usize,
    pub table_elements: usize,
    pub stack_bytes: usize,
    pub fuel: u64,
    pub timeout: Duration,
    pub max_message_bytes: usize,
    pub max_host_call_bytes: usize,
    pub max_host_calls: u32,
    pub max_output_bytes: usize,
    pub max_concurrency: usize,
}

impl ResourceLimits {
    /// Provider WASM presets: manifest `memory_mib` is clamped, then raised to
    /// the A2A host floor (128 MiB normal, 256 MiB conversation) and capped at
    /// 1 GiB. Input size scales the floor by 8 MiB per MiB and the fuel budget
    /// by 2048 per input byte (capped at 8e9, matching A2A's base window).
    pub fn provider(manifest_memory_mib: Option<usize>, conversation: bool) -> Self {
        let declared = manifest_memory_mib
            .unwrap_or(128)
            .clamp(8, PROVIDER_MANIFEST_MAX_MEMORY_MIB);
        let floor = if conversation {
            PROVIDER_CONVERSATION_MIN_MEMORY_MIB
        } else {
            PROVIDER_MIN_MEMORY_MIB
        };
        let memory_mib = declared.clamp(floor, PROVIDER_MAX_MEMORY_MIB);
        Self {
            memory_bytes: memory_mib * MIB,
            tables: 2,
            table_elements: 100_000,
            stack_bytes: 512 * 1024,
            fuel: 2_000_000_000,
            timeout: Duration::from_secs(30),
            max_message_bytes: PROVIDER_DEFAULT_MESSAGE_BYTES,
            max_host_call_bytes: PROVIDER_DEFAULT_MESSAGE_BYTES,
            max_host_calls: 4_096,
            max_output_bytes: PROVIDER_MAX_MESSAGE_BYTES,
            max_concurrency: 8,
        }
    }

    /// Budget for a provider conversation given inbound message bytes.
    pub fn for_provider_input(&self, input_bytes: usize, conversation: bool) -> Self {
        let mut limits = self.clone();
        if conversation {
            let extra_mib = input_bytes / MIB;
            let scaled_mib = PROVIDER_CONVERSATION_MIN_MEMORY_MIB
                .saturating_add(extra_mib.saturating_mul(8))
                .min(PROVIDER_MAX_MEMORY_MIB);
            limits.memory_bytes = limits.memory_bytes.max(scaled_mib * MIB);
        }
        limits.fuel = 2_000_000_000u64
            .saturating_add((input_bytes as u64).saturating_mul(2_048))
            .min(8_000_000_000);
        limits
    }

    pub fn collector(manifest_memory_mib: Option<usize>) -> Self {
        let memory_mib = manifest_memory_mib
            .unwrap_or(128)
            .clamp(8, PROVIDER_MANIFEST_MAX_MEMORY_MIB)
            .max(COLLECTOR_MIN_MEMORY_MIB);
        Self {
            memory_bytes: memory_mib * MIB,
            tables: 4,
            table_elements: 100_000,
            stack_bytes: 512 * 1024,
            fuel: 12_000_000_000,
            timeout: Duration::from_secs(30),
            max_message_bytes: COLLECTOR_MESSAGE_BYTES,
            max_host_call_bytes: COLLECTOR_MESSAGE_BYTES,
            max_host_calls: 200_000,
            max_output_bytes: COLLECTOR_MESSAGE_BYTES,
            max_concurrency: 1,
        }
    }

    pub fn quickjs_task(default_timeout_seconds: Option<i64>) -> Self {
        let seconds = default_timeout_seconds.unwrap_or(60).clamp(1, 300) as u64;
        Self {
            memory_bytes: TASK_MEMORY_BYTES,
            tables: 0,
            table_elements: 0,
            stack_bytes: TASK_STACK_BYTES,
            fuel: 0,
            timeout: Duration::from_secs(seconds),
            max_message_bytes: 2 * MIB,
            max_host_call_bytes: 2 * MIB,
            max_host_calls: 1_024,
            max_output_bytes: 2 * MIB,
            max_concurrency: 1,
        }
    }

    /// Validate externally supplied limits before constructing a Store/worker.
    pub fn validate(&self) -> Result<(), String> {
        if self.memory_bytes < MIB || self.memory_bytes > PROVIDER_MAX_MEMORY_MIB * MIB {
            return Err("plugin memory limit must be within 1 MiB..=1 GiB".into());
        }
        if self.tables > 16 || self.table_elements > 1_000_000 {
            return Err("plugin table limits exceed bounds".into());
        }
        if self.timeout.is_zero() || self.timeout > Duration::from_secs(300) {
            return Err("plugin timeout must be within 1ms..=300s".into());
        }
        if self.max_message_bytes == 0
            || self.max_message_bytes > PROVIDER_MAX_MESSAGE_BYTES
            || self.max_host_call_bytes > PROVIDER_MAX_MESSAGE_BYTES
        {
            return Err("plugin message limits exceed 128 MiB".into());
        }
        if self.max_host_calls == 0 || self.max_host_calls > 1_000_000 {
            return Err("plugin host call limit out of range".into());
        }
        if self.max_concurrency == 0 || self.max_concurrency > 1_024 {
            return Err("plugin concurrency limit out of range".into());
        }
        Ok(())
    }

    /// Apply an optional SDK-declared `a2a_message_limit` export. Older SDKs
    /// without the export keep the 16 MiB default; any value is clamped.
    pub fn with_message_limit(&mut self, declared: Option<usize>) {
        if let Some(limit) = declared {
            let clamped = limit.clamp(MIB, PROVIDER_MAX_MESSAGE_BYTES);
            self.max_message_bytes = clamped;
            self.max_host_call_bytes = clamped;
        }
    }

    pub fn fuel_for(&self, input_bytes: usize) -> u64 {
        if self.fuel == 0 {
            return 0;
        }
        let ceiling = self.fuel.max(8_000_000_000);
        self.fuel
            .saturating_add((input_bytes as u64).saturating_mul(2_048))
            .min(ceiling)
    }

    pub fn from_family(
        family: PluginFamily,
        manifest_memory_mib: Option<usize>,
        conversation: bool,
        task_timeout_seconds: Option<i64>,
    ) -> Self {
        match family {
            PluginFamily::AgentWasm | PluginFamily::WebWasm => {
                Self::provider(manifest_memory_mib, conversation)
            }
            PluginFamily::LocalCollector => Self::collector(manifest_memory_mib),
            PluginFamily::QuickJsTask => Self::quickjs_task(task_timeout_seconds),
            PluginFamily::MagpieProviderScript => {
                // Script hosts are not bundled; keep documented ceiling for
                // compatibility inspection while the runner reports blocked.
                let mut limits = Self::provider(manifest_memory_mib, conversation);
                limits.timeout = Duration::from_secs(60);
                limits
            }
        }
    }
}

/// Fuel window shared with the WASM host loop. The store is refilled only
/// when adaptive conversation mode observes real upstream progress.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FuelBudget {
    pub granted: u64,
    pub window: u64,
    pub adaptive: bool,
}

impl FuelBudget {
    pub fn new(limits: &ResourceLimits, input_bytes: usize, conversation: bool) -> Self {
        let granted = limits.fuel_for(input_bytes);
        Self {
            granted,
            window: limits.fuel,
            adaptive: conversation,
        }
    }

    /// Replenish the window only after verifiable upstream progress; host
    /// heartbeats and output grants never extend fuel on their own.
    pub fn replenish(&mut self, remaining: u64, upstream_bytes: u64) -> u64 {
        if !self.adaptive || upstream_bytes == 0 {
            return 0;
        }
        let used = self.window.saturating_sub(remaining);
        self.granted = self.granted.saturating_add(used);
        used
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_memory_floor_and_scaling_match_a2a_contract() {
        let normal = ResourceLimits::provider(None, false);
        assert_eq!(normal.memory_bytes, 128 * MIB);
        assert_eq!(normal.max_message_bytes, 16 * MIB);
        let conversation = ResourceLimits::provider(Some(128), true);
        assert_eq!(conversation.memory_bytes, 256 * MIB);
        let declared_low = ResourceLimits::provider(Some(8), false);
        assert_eq!(declared_low.memory_bytes, 128 * MIB);
        let declared_high = ResourceLimits::provider(Some(256), false);
        assert_eq!(declared_high.memory_bytes, 256 * MIB);
        let scaled = conversation.for_provider_input(MIB, true);
        assert_eq!(scaled.memory_bytes, (256 + 8) * MIB);
        assert_eq!(scaled.fuel, 2_000_000_000 + MIB as u64 * 2_048);
        let capped = conversation.for_provider_input(1024 * MIB, true);
        assert_eq!(capped.memory_bytes, PROVIDER_MAX_MEMORY_MIB * MIB);
        assert_eq!(capped.fuel, 8_000_000_000);
    }

    #[test]
    fn collector_and_quickjs_presets_match_published_limits() {
        let collector = ResourceLimits::collector(Some(64));
        assert_eq!(collector.memory_bytes, 64 * MIB);
        assert_eq!(collector.max_message_bytes, 32 * MIB);
        let task = ResourceLimits::quickjs_task(Some(45));
        assert_eq!(task.memory_bytes, 32 * MIB);
        assert_eq!(task.stack_bytes, 512 * 1024);
        assert_eq!(task.timeout, Duration::from_secs(45));
        let clamped = ResourceLimits::quickjs_task(Some(9999));
        assert_eq!(clamped.timeout, Duration::from_secs(300));
        assert!(task.validate().is_ok());
    }

    #[test]
    fn validation_rejects_unbounded_values_and_message_export_is_clamped() {
        let mut limits = ResourceLimits::provider(None, false);
        limits.max_message_bytes = PROVIDER_MAX_MESSAGE_BYTES + 1;
        assert!(limits.validate().is_err());
        let mut limits = ResourceLimits::provider(None, false);
        limits.with_message_limit(Some(usize::MAX));
        assert_eq!(limits.max_message_bytes, PROVIDER_MAX_MESSAGE_BYTES);
        assert_eq!(limits.max_host_call_bytes, PROVIDER_MAX_MESSAGE_BYTES);
        limits.with_message_limit(None);
        assert_eq!(limits.max_message_bytes, PROVIDER_MAX_MESSAGE_BYTES);
    }

    #[test]
    fn adaptive_fuel_only_replenishes_on_progress() {
        let limits = ResourceLimits::provider(None, true);
        let mut budget = FuelBudget::new(&limits, 0, true);
        assert_eq!(budget.replenish(1_900_000_000, 0), 0);
        assert_eq!(budget.replenish(1_900_000_000, 1024), 100_000_000);
        let mut fixed = FuelBudget::new(&limits, 0, false);
        assert_eq!(fixed.replenish(1, 1024), 0);
    }
}
