import type { PluginInstall, PluginSource } from '../../api/pluginCenter';
import type { MagpieCatalog, MagpieCatalogEntry, MagpieCatalogTier } from '../../api/magpieCatalog';
import { parsePluginDiscovery } from './PluginSourceDiscovery';
import type { MagpieInventoryContract } from './MagpieInventory';
import type { PluginProviderGalleryRow } from './PluginProviderGallery';

export type GalleryRow = PluginProviderGalleryRow & {
  sourceId: string;
  entryId: string;
  /** Present only for rows projected from GET /api/plugins/magpie/catalog. */
  magpie?: MagpieCatalogEntry;
};
const OFFICIAL = 'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json';

type ReleaseIdentity = { version: string; sha256: string; size: number };

function exactInstalled(installs: readonly PluginInstall[], id: string, sourceId: string,
  releases: readonly (ReleaseIdentity | undefined)[]) {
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

/**
 * `updatable` is only set when both sides agree: the backend computed
 * `updatable` for this enabled active version/source, and the candidate
 * release exists in this row with matching identity and digest. Missing or
 * mismatched evidence stays unknown instead of claiming an update.
 */
function hasUpdateEvidence(installs: readonly PluginInstall[], id: string, sourceId: string,
  releases: readonly (ReleaseIdentity | undefined)[]): boolean {
  const record = installs.find(item => item.plugin_id === id);
  if (!record || record.state !== 'enabled' || record.updatable !== true || !record.update) return false;
  const update = record.update;
  if (record.active_version === null || update.current_version !== record.active_version) return false;
  if (update.source_id !== sourceId || update.candidate_version === record.active_version) return false;
  const active = record.versions[record.active_version];
  if (!active?.installed || active.version !== record.active_version || active.source_id !== sourceId) return false;
  const candidates = releases.filter((release): release is ReleaseIdentity => release !== undefined);
  const installedMatches = candidates.some(release => release.version === active.version
    && release.sha256 === active.archive_sha256 && release.size === active.archive_bytes);
  if (!installedMatches) return false;
  return candidates.some(release => release.version === update.candidate_version
    && release.sha256 === update.archive_sha256 && release.size === update.archive_bytes);
}

function splitPluginVersion(text: string): { parts: number[]; prerelease?: string } | null {
  const trimmed = text.trim();
  const body = trimmed.startsWith('v') || trimmed.startsWith('V') ? trimmed.slice(1) : trimmed;
  const parts: number[] = [];
  let rest = body;
  for (let index = 0; index < 3; index += 1) {
    const match = /^\d+/.exec(rest);
    if (!match) return null;
    const value = Number(match[0]);
    if (!Number.isSafeInteger(value)) return null;
    parts.push(value);
    rest = rest.slice(match[0].length);
    if (index < 2) {
      if (!rest.startsWith('.')) return null;
      rest = rest.slice(1);
    }
  }
  const head = rest.split('+')[0];
  const prerelease = head.startsWith('-') && head.length > 1 ? head.slice(1) : undefined;
  return { parts, prerelease };
}

/** Mirrors the backend semver comparison; returns null when either side is not X.Y.Z. */
export function comparePluginVersions(left: string, right: string): number | null {
  const a = splitPluginVersion(left);
  const b = splitPluginVersion(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    if (a.parts[index] !== b.parts[index]) return a.parts[index] < b.parts[index] ? -1 : 1;
  }
  if (a.prerelease === undefined && b.prerelease === undefined) return 0;
  if (a.prerelease === undefined) return 1;
  if (b.prerelease === undefined) return -1;
  const leftParts = a.prerelease.split('.');
  const rightParts = b.prerelease.split('.');
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const l = leftParts[index];
    const r = rightParts[index];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    const lNumeric = /^\d+$/.test(l);
    const rNumeric = /^\d+$/.test(r);
    if (lNumeric && rNumeric) {
      const difference = Number(l) - Number(r);
      if (difference !== 0) return difference < 0 ? -1 : 1;
    } else if (lNumeric) {
      return -1;
    } else if (rNumeric) {
      return 1;
    } else if (l !== r) {
      return l < r ? -1 : 1;
    }
  }
  return 0;
}

type MagpiePackage = MagpieInventoryContract['sources'][number]['packages'][number];

function magpieUpdatable(pkg: MagpiePackage): boolean {
  if (pkg.trust !== 'verified') return false;
  const installation = pkg.installation;
  if (!installation?.enabled) return false;
  const current = installation.artifact;
  if (!current.version || !current.integrity) return false;
  return pkg.artifacts.some(artifact => artifact.integrity.length > 0
    && !(artifact.version === current.version && artifact.integrity === current.integrity)
    && comparePluginVersions(artifact.version, current.version) === 1);
}

export function magpieCatalogRows(catalog: MagpieCatalog, language?: string): GalleryRow[] {
  const english = !!language?.startsWith('en');
  return catalog.entries.map(entry => {
    const tier: MagpieCatalogTier = entry.tier;
    const summary = english
      ? (entry.summary?.en ?? entry.summary?.zh)
      : (entry.summary?.zh ?? entry.summary?.en);
    const sourceId = entry.source || catalog.source;
    const versions = entry.version ? [entry.version] : [];
    return {
      id: JSON.stringify(['magpie', sourceId, entry.id]),
      sourceId,
      entryId: entry.id, iconPackageId: entry.name, providerIds: entry.providers, family: 'provider',
      name: entry.label || entry.name,
      description: summary || undefined,
      versions,
      version: entry.version ?? undefined,
      ecosystem: 'magpie',
      sourceName: 'Magpie',
      tier,
      // Magpie tier comes from the official CDN feed's publisher label; keep
      // official/recommended eligible for the "仅官方与推荐" filter.
      ...(tier === 'official' || tier === 'recommended' ? { trust: 'verified' as const } : {}),
      searchTerms: [
        entry.id, entry.name, entry.label, entry.repository ?? '', entry.repository_url ?? '',
        entry.summary?.zh ?? '', entry.summary?.en ?? '', ...entry.providers,
      ].filter(Boolean),
      // AIGX has no Magpie install registry/script host, so "installed" is
      // genuinely unknown (undefined), never a certain false.
      downloads: entry.downloads ?? undefined,
      stars: entry.stars ?? undefined,
      magpie: entry,
    };
  });
}

export function pluginGalleryRows(sources: readonly PluginSource[], installs: readonly PluginInstall[],
  magpie?: MagpieInventoryContract, group: string = 'all',
  magpieCatalog?: MagpieCatalog, language?: string): GalleryRow[] {
  const providers = group === 'all';
  const accepts = (category: string) => providers ? category === 'agent' || category === 'web' : category === group;
  const rows: GalleryRow[] = [];
  for (const source of sources) {
    const snapshot = source.snapshot;
    if (!snapshot) continue;
    if (snapshot.upstream_discovery !== undefined) {
      const feed = parsePluginDiscovery(snapshot.upstream_discovery);
      if (!feed) continue;
      const tier = feed.feed_kind === 'official' ? 'official' : 'community';
      for (const entry of feed.packages) {
        if (!accepts(entry.family)) continue;
        const releases = entry.releases.map(release => release.artifact
          ? { version: release.artifact.version, sha256: release.artifact.sha256, size: release.artifact.size }
          : undefined);
        const versions = [...new Set(releases.flatMap(release => release ? [release.version] : []))];
        rows.push({
          id: JSON.stringify(['a2a', source.id, entry.id]), sourceId: source.id, entryId: entry.id,
          family: entry.family, name: entry.name, searchTerms: [entry.id, ...versions], versions, ecosystem: 'a2a', sourceName: source.id, tier,
          ...(tier === 'official' && source.url === OFFICIAL ? {trust: 'verified'} : {}),
          version: versions.length === 1 ? versions[0] : undefined,
          installed: exactInstalled(installs, entry.id, source.id, releases),
          // Feed installs carry the same source/version/archive identity as
          // native installs; the backend assesses updates against the feed.
          ...(hasUpdateEvidence(installs, entry.id, source.id, releases) ? {updatable: true} : {}),
        });
      }
    } else {
      for (const entry of snapshot.entries) {
        if (!accepts(entry.category)) continue;
        rows.push({
          id: JSON.stringify(['custom', source.id, entry.id]), sourceId: source.id, entryId: entry.id,
          family: entry.category, name: entry.name ?? entry.id, versions: entry.releases.map(r => r.version), searchTerms: [entry.id, ...entry.releases.map(r => r.version)], ecosystem:'custom', sourceName: source.id,
          version: entry.releases.length === 1 ? entry.releases[0].version : undefined,
          installed: exactInstalled(installs, entry.id, source.id, entry.releases),
          ...(hasUpdateEvidence(installs, entry.id, source.id, entry.releases) ? {updatable: true} : {}),
        });
      }
    }
  }
  if (!providers) return rows;
  for (const source of magpie?.sources ?? []) {
    for (const pkg of source.packages) {
      rows.push({
        id: JSON.stringify(['magpie', source.id, pkg.id]), sourceId: source.id, entryId: pkg.id,
        iconPackageId: pkg.packageName, providerIds: pkg.installation?.providerIds, family: 'provider',
        name: pkg.packageName, searchTerms: [pkg.id, ...(pkg.installation?.providerIds ?? [])], ecosystem: 'magpie', sourceName: source.label, tier: pkg.tier, trust: pkg.trust,
        version: pkg.installation?.artifact.version ?? (pkg.artifacts.length === 1 ? pkg.artifacts[0].version : undefined),
        installed: pkg.installation ? true : undefined,
        ...(magpieUpdatable(pkg) ? {updatable: true} : {}),
      });
    }
  }
  if (magpieCatalog && !magpie) rows.push(...magpieCatalogRows(magpieCatalog, language));
  return rows;
}
