//! Resolution of enabled scheduled task plugins from the plugin center and its
//! content-addressed artifact store.
//!
//! Only plugin-center installs in state `enabled`, with an installed approved
//! active version in category `scheduled_task` and passing
//! `center::check_approval`, are resolvable. The script artifact bytes are
//! re-read and digest-verified by `ArtifactStore::read_module`, then their
//! header must match the approved plugin id/version. Nothing here uses raw
//! browser-supplied plugin metadata.

use super::store::TaskStore;
use super::types::{ResolvedTaskPlugin, TaskPluginView, TaskRefusal};
use crate::plugin_package::artifacts::ArtifactStore;
use crate::plugin_package::center::{check_approval, Category, Registry};
use crate::plugin_package::PackageKind;
use crate::plugin_runtime::{global_registry, PluginFamily, RunnerRegistry, RunnerState};

pub(crate) fn resolve_enabled_plugin(
    tasks: &TaskStore,
    plugin_id: &str,
) -> anyhow::Result<ResolvedTaskPlugin> {
    resolve_with_registry(tasks, plugin_id, global_registry())
}

fn resolve_with_registry(
    tasks: &TaskStore,
    plugin_id: &str,
    registry: &RunnerRegistry,
) -> anyhow::Result<ResolvedTaskPlugin> {
    let center = Registry::with_artifacts(tasks.file_store().as_ref(), tasks.data_dir())
        .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
    let installs = center
        .list_installs()
        .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
    let Some(record) = installs
        .into_iter()
        .find(|record| record.plugin_id == plugin_id && record.enabled())
    else {
        return Err(
            TaskRefusal::Conflict(format!("定时任务插件「{plugin_id}」不存在或未启用")).into(),
        );
    };
    let active = record
        .active_version
        .as_deref()
        .ok_or_else(|| TaskRefusal::Conflict("已启用插件缺少活动版本".to_string()))?;
    let version = record
        .versions
        .get(active)
        .ok_or_else(|| TaskRefusal::Conflict("插件活动版本记录缺失".to_string()))?;
    if version.category != Category::ScheduledTask
        || !version.installed
        || version.version != active
    {
        return Err(TaskRefusal::Conflict("插件不是已安装的定时任务插件".to_string()).into());
    }
    check_approval(version).map_err(|_| {
        anyhow::Error::from(TaskRefusal::Conflict(
            "插件审批证据已过期或无效".to_string(),
        ))
    })?;
    let artifacts = ArtifactStore::new(tasks.data_dir());
    let module = artifacts
        .read_module(&version.module_sha256, PackageKind::ScheduledTask)
        .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
    if module.len() as u64 != version.module_bytes {
        return Err(TaskRefusal::Corrupt.into());
    }
    let script =
        std::str::from_utf8(&module).map_err(|_| anyhow::Error::from(TaskRefusal::Corrupt))?;
    let view = match TaskPluginView::parse_script(script) {
        Ok(view) => view,
        Err(error) => {
            tracing::warn!(plugin_id = %record.plugin_id, %error, "approved task plugin header is invalid");
            return Err(TaskRefusal::Corrupt.into());
        }
    };
    if view.id != record.plugin_id || view.version != version.version {
        return Err(TaskRefusal::Corrupt.into());
    }
    let runtime_ready = registry
        .versions(&record.plugin_id)
        .iter()
        .any(|descriptor| {
            descriptor.version == version.version
                && descriptor.family == PluginFamily::QuickJsTask
                && descriptor.state == RunnerState::Ready
        });
    Ok(ResolvedTaskPlugin {
        view,
        version: version.version.clone(),
        archive_sha256: version.archive_sha256.clone(),
        module_sha256: version.module_sha256.clone(),
        runtime_ready,
    })
}

/// Enabled scheduled task installs that currently resolve. A broken install is
/// skipped with a warning instead of hiding healthy plugins from the list.
pub(crate) fn list_enabled_task_plugins(
    tasks: &TaskStore,
) -> anyhow::Result<Vec<ResolvedTaskPlugin>> {
    let center = Registry::with_artifacts(tasks.file_store().as_ref(), tasks.data_dir())
        .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
    let installs = center
        .list_installs()
        .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
    let mut resolved = Vec::new();
    for record in installs.into_iter().filter(|record| record.enabled()) {
        let active_is_task = record
            .active_version
            .as_deref()
            .and_then(|active| record.versions.get(active))
            .is_some_and(|version| version.category == Category::ScheduledTask);
        if !active_is_task {
            continue;
        }
        match resolve_with_registry(tasks, &record.plugin_id, global_registry()) {
            Ok(plugin) => resolved.push(plugin),
            Err(error) => {
                tracing::warn!(plugin_id = %record.plugin_id, %error, "skipping unavailable scheduled task plugin");
            }
        }
    }
    resolved.sort_by(|a, b| {
        a.view
            .name
            .cmp(&b.view.name)
            .then_with(|| a.view.id.cmp(&b.view.id))
    });
    Ok(resolved)
}

#[cfg(all(test, feature = "sqlite-kv"))]
mod tests {
    use super::*;
    use crate::storage::FileStore;
    use std::sync::Arc;

    #[test]
    fn uninstalled_plugins_fail_closed() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_path_buf()).unwrap());
        let tasks = TaskStore::new(store, dir.path().to_path_buf());
        let error = resolve_enabled_plugin(&tasks, "fixture-task").unwrap_err();
        assert!(matches!(
            error.downcast_ref::<TaskRefusal>(),
            Some(TaskRefusal::Conflict(_))
        ));
        assert!(list_enabled_task_plugins(&tasks).unwrap().is_empty());
    }
}
