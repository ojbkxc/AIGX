import type { PluginInstall, PluginSource } from '../../api/pluginCenter';
import { parsePluginDiscovery } from './PluginSourceDiscovery';
import type { MagpieInventoryContract } from './MagpieInventory';
import type { PluginProviderGalleryRow } from './PluginProviderGallery';

export type GalleryRow = PluginProviderGalleryRow & { sourceId: string; entryId: string };
const OFFICIAL = 'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json';

function exactInstalled(installs: readonly PluginInstall[], id: string, sourceId: string,
  releases: readonly ({version: string; sha256: string; size: number} | undefined)[]) {
  const record = installs.find(item => item.plugin_id === id);
  // An uninstall tombstone has no source/archive identity. Do not inherit
  // its negative status on a newer or competing source's catalog entry.
  if (!record || record.state === 'uninstalled' || releases.length === 0) return undefined;
  const exact = releases.map(release => {
    if (!release) return undefined;
    const version = record.versions[release.version];
    return version?.version === release.version && version.source_id === sourceId
      && version.archive_sha256 === release.sha256 && version.archive_bytes === release.size
      ? version.installed : undefined;
  });
  // A row represents the package, not a single release. A known installed
  // release wins; missing is certain only when every displayed release is known not installed.
  if (exact.includes(true)) return true;
  return exact.every(value => value === false) ? false : undefined;
}

export function pluginGalleryRows(sources: readonly PluginSource[], installs: readonly PluginInstall[],
  magpie?: MagpieInventoryContract): GalleryRow[] {
  const rows: GalleryRow[] = [];
  for (const source of sources) {
    const snapshot = source.snapshot;
    if (!snapshot) continue;
    if (snapshot.upstream_discovery !== undefined) {
      const feed = parsePluginDiscovery(snapshot.upstream_discovery);
      if (!feed) continue;
      const tier = feed.feed_kind === 'official' ? 'official' : 'community';
      for (const entry of feed.packages) {
        if (entry.family !== 'agent' && entry.family !== 'web') continue;
        const releases = entry.releases.map(release => release.artifact);
        const versions = [...new Set(releases.flatMap(release => release ? [release.version] : []))];
        rows.push({
          id: JSON.stringify(['a2a', source.id, entry.id]), sourceId: source.id, entryId: entry.id,
          name: entry.name, searchTerms: [entry.id], ecosystem: 'a2a', sourceName: source.id, tier,
          ...(tier === 'official' && source.url === OFFICIAL ? {trust: 'verified'} : {}),
          version: versions.length === 1 ? versions[0] : undefined,
          installed: exactInstalled(installs, entry.id, source.id, releases),
        });
      }
    } else {
      for (const entry of snapshot.entries) {
        if (entry.category !== 'agent' && entry.category !== 'web') continue;
        rows.push({
          id: JSON.stringify(['custom', source.id, entry.id]), sourceId: source.id, entryId: entry.id,
          name: entry.name ?? entry.id, searchTerms: [entry.id], ecosystem:'custom', sourceName: source.id,
          version: entry.releases.length === 1 ? entry.releases[0].version : undefined,
          installed: exactInstalled(installs, entry.id, source.id, entry.releases),
        });
      }
    }
  }
  for (const source of magpie?.sources ?? []) {
    for (const pkg of source.packages) {
      rows.push({
        id: JSON.stringify(['magpie', source.id, pkg.id]), sourceId: source.id, entryId: pkg.id,
        name: pkg.packageName, searchTerms: [pkg.id, ...(pkg.installation?.providerIds ?? [])], ecosystem: 'magpie', sourceName: source.label, tier: pkg.tier, trust: pkg.trust,
        version: pkg.installation?.artifact.version ?? (pkg.artifacts.length === 1 ? pkg.artifacts[0].version : undefined),
        installed: pkg.installation ? true : undefined,
      });
    }
  }
  return rows;
}
