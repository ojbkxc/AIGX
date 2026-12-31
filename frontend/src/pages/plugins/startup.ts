import type { Category, PluginInstall } from '../../api/pluginCenter';
import type { PluginStartupItem } from '../../api/pluginExtras';

const RUNNER_FAMILY: Record<Category, string> = {
  agent: 'agent_wasm',
  web: 'web_wasm',
  scheduled_task: 'quickjs_task',
  local_collector: 'local_collector',
};

/** Old versions may be draining alongside the active runner. Never rely on response order. */
export function startupForInstalls(installs: readonly PluginInstall[], items: readonly PluginStartupItem[]) {
  const records = new Map<string, PluginInstall>();
  const ambiguous = new Set<string>();
  for (const install of installs) {
    if (records.has(install.plugin_id)) ambiguous.add(install.plugin_id);
    records.set(install.plugin_id, install);
  }
  const matches = new Map<string, PluginStartupItem>();
  for (const item of items) {
    const record = records.get(item.id);
    if (record?.state !== 'enabled' || !record.active_version || record.active_version !== item.version) continue;
    const version = record.versions[record.active_version];
    if (!version?.installed || RUNNER_FAMILY[version.category] !== item.family) continue;
    if (matches.has(item.id)) ambiguous.add(item.id);
    matches.set(item.id, item);
  }
  for (const id of ambiguous) matches.delete(id);
  return matches;
}

export function startupFailed(item?: PluginStartupItem): boolean {
  return item?.state === 'failed' || item?.state === 'not_ready';
}
