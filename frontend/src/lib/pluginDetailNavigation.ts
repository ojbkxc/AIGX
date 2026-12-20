import type { PluginSource } from '../api/pluginCenter';
import { isSourceEvidence, PLUGIN_SOURCE_ID, type PluginSourceMatch } from '../api/pluginPreview';
import { PLUGIN_PAGES } from './pluginStatus';

const A2A_FEEDS = new Map([
  ['official', { path: 'catalog.json', schema: 1 }],
  ['community_native_v1', { path: 'community-wasm.json', schema: 1 }],
  ['community_native_v2', { path: 'community-plugins.json', schema: 2 }],
]);
const A2A_FEED_ROOT = 'https://cdn.agent2api.dev/agent2api/feeds/plugins/';

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function matchesArtifact(value: unknown, lock: PluginSourceMatch): boolean {
  const row = record(value);
  return row?.version === lock.version && row.target === lock.target &&
    row.sha256 === lock.archive_sha256 && row.size === lock.archive_bytes;
}

/** Account labels, aliases and package names alone cannot identify a catalog row. */
export type PluginDetailTarget = { ecosystem: 'a2a' | 'custom'; source: string; entry: string };

export function resolvePluginDetailTarget(lock: unknown, sources: PluginSource[]): PluginDetailTarget | null {
  if (!isSourceEvidence(lock)) return null;
  const candidates: PluginDetailTarget[] = [];
  for (const source of sources) {
    const snapshot = source.snapshot;
    if (!snapshot || snapshot.source_revision !== source.revision || snapshot.catalog_sha256 !== lock.catalog_sha256 ||
        !PLUGIN_SOURCE_ID.test(source.id) || !PLUGIN_SOURCE_ID.test(lock.id)) continue;
    if (snapshot.upstream_discovery !== undefined) {
      const feed = record(snapshot.upstream_discovery);
      const kind = typeof feed?.feed_kind === 'string' ? A2A_FEEDS.get(feed.feed_kind) : undefined;
      if (!kind || source.url !== A2A_FEED_ROOT + kind.path || snapshot.schema_version !== kind.schema ||
          !Array.isArray(feed?.packages) || feed.packages.length > 200) continue;
      const entries = feed.packages.map(record).filter(entry => entry?.id === lock.id);
      if (entries.length !== 1) continue;
      for (const entry of entries) {
        if (!Array.isArray(entry?.releases) || entry.releases.length > 32) continue;
        for (const rel of entry.releases) {
          if (matchesArtifact(record(rel)?.artifact, lock)) {
            candidates.push({ ecosystem: 'a2a', source: source.id, entry: lock.id });
          }
        }
      }
    } else {
      for (const entry of snapshot.entries) {
        if (entry.id !== lock.id) continue;
        for (const release of entry.releases) {
          if (matchesArtifact(release, lock)) {
            candidates.push({ ecosystem: 'custom', source: source.id, entry: entry.id });
          }
        }
      }
    }
  }
  return candidates.length === 1 ? candidates[0] : null;
}

export function pluginDetailHref(target: PluginDetailTarget): string {
  return PLUGIN_PAGES.center + '?' + new URLSearchParams(target).toString();
}
