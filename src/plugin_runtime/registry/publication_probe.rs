//! Current runner incarnation for a test-scoped publication, not a lease.
use super::*;

/// Unconstructable by API/guest callers. The epoch is captured from the
/// registry itself, not a caller's proposed generation or a status snapshot.
pub(crate) struct RunnerPublicationPin {
    plugin: String,
    version: String,
    generation: u64,
    digest: String,
    epoch: Arc<()>,
}

impl RunnerPublicationPin {
    pub(crate) fn generation(&self) -> u64 {
        self.generation
    }
}

impl RunnerRegistry {
    pub(crate) fn test_publication_pin(
        &self,
        plugin: &str,
        version: &str,
        digest: &str,
    ) -> Option<RunnerPublicationPin> {
        let inner = self.inner.try_read()?;
        let slot = current_source_slot(&inner, plugin, version, digest)?;
        Some(RunnerPublicationPin {
            plugin: plugin.to_owned(),
            version: version.to_owned(),
            generation: slot.generation,
            digest: digest.to_owned(),
            epoch: Arc::clone(&inner.publication_epoch),
        })
    }

    pub(crate) fn with_current_publication_pin<T>(
        &self,
        pin: &RunnerPublicationPin,
        observe: impl FnOnce() -> T,
    ) -> Option<T> {
        // Fail closed rather than wait for a runner writer while holding the
        // separate SQLite writer reservation.
        let inner = self.inner.try_read()?;
        if !Arc::ptr_eq(&inner.publication_epoch, &pin.epoch) {
            return None;
        }
        let slot = current_source_slot(&inner, &pin.plugin, &pin.version, &pin.digest)?;
        if slot.generation != pin.generation {
            return None;
        }
        let result = observe();
        drop(inner);
        Some(result)
    }
}

fn current_source_slot<'a>(
    inner: &'a RegistryInner,
    plugin: &str,
    version: &str,
    digest: &str,
) -> Option<&'a VersionSlot> {
    let entry = inner.plugins.get(plugin)?;
    if entry.disabled || entry.uninstalling || entry.draining {
        return None;
    }
    let slot = entry.versions.get(entry.current.as_ref()?)?;
    (slot.version == version
        && slot.state == RunnerState::Ready
        && slot.runner.family().is_wasm_provider()
        && slot.runner.ready()
        && slot.runner.package_digest().as_deref() == Some(digest))
    .then_some(slot)
}

impl RunnerRegistry {
    pub(crate) fn test_publication_writer_is_reserved(&self) -> bool {
        self.inner.try_write().is_none()
    }
}
