import { describe, expect, it } from 'vitest';
import type { CatalogRelease, PermissionSet, PluginInstall, PluginSource, VersionRecord } from '../../api/pluginCenter';
import type { MagpieInventoryContract } from './MagpieInventory';
import type { MagpieCatalog } from '../../api/magpieCatalog';
import { comparePluginVersions, magpieCatalogRows, pluginGalleryRows } from './pluginGalleryRows';

const id = 'fixture-plugin';
const sha256 = 'a'.repeat(64);
const size = 100;
const release = { version: '1.0.0', sha256, size };
const future = { version: '2.0.0', sha256: 'b'.repeat(64), size: 200 };
const source = (releases = [release]) => ({
  id: 'source-a', snapshot: { entries: [{ id, category: 'agent', releases }] },
}) as PluginSource;
const version = (installed: boolean, patch: Partial<VersionRecord> = {}) => ({
  version: release.version, source_id: 'source-a', archive_sha256: sha256, archive_bytes: size, installed, ...patch,
}) as VersionRecord;
const install = (record: VersionRecord, state: PluginInstall['state'] = 'approved'): PluginInstall => ({
  plugin_id: id, revision: 1, state, active_version: null, versions: { [record.version]: record },
});
const projected = (sources: PluginSource[], installs: PluginInstall[]) => pluginGalleryRows(sources, installs)[0].installed;

describe('gallery install evidence', () => {
  it('projects explicit true and false only for exact source, version and archive matches', () => {
    expect(projected([source()], [install(version(false))])).toBe(false);
    expect(projected([source()], [install(version(true), 'disabled')])).toBe(true);
    for (const patch of [
      { source_id: 'source-b' }, { version: '2.0.0' }, { archive_sha256: 'c'.repeat(64) }, { archive_bytes: 101 },
    ]) {
      expect(projected([source()], [install(version(false, patch))])).toBeUndefined();
    }
  });

  it('keeps missing or tombstoned records unconfirmed and avoids overclaiming across releases', () => {
    expect(projected([source()], [])).toBeUndefined();
    expect(projected([source()], [{ ...install(version(false), 'uninstalled'), versions: {} }])).toBeUndefined();
    expect(projected([source([release, future])], [install(version(false))])).toBeUndefined();
    expect(projected([source([release, future])], [install(version(true), 'disabled')])).toBe(true);
    expect(projected([source([])], [install(version(false))])).toBeUndefined();
  });
});

const digest = (value: string) => value.repeat(64);
const permissions: PermissionSet = {
  requires: ['clock.v1'], origins: [], helpers: [], domains: [], notify: false, captcha: false,
  additional_fields: [], roots: {}, uninspected_permission_fields: 0,
};

const catalogRelease = (versionValue: string, sha: string, sizeValue: number): CatalogRelease => ({
  version: versionValue, enabled: true, prerelease: false, target: 'wasm32-unknown-unknown',
  asset_url: 'https://plugins.example.test/package.zip', size: sizeValue,
  sha256: digest(sha), signature: { state: 'absent' },
});

const nativeSource: PluginSource = {
  id: 'custom', url: 'https://plugins.example.test/catalog.json', revision: 1,
  trusted_keys: [{ key_id: 'release-key', public_key: 'a'.repeat(64) }],
  snapshot: {
    revision: 1, source_revision: 1, catalog_sha256: digest('b'), fetched_at_utc_ms: 1,
    schema_version: 2, omitted_entries: 0,
    entries: [{
      id: 'fixture', name: 'Fixture', category: 'agent', enabled: true, omitted_releases: 0,
      releases: [catalogRelease('1.0.0', 'c', 10), catalogRelease('1.1.0', 'd', 11)],
    }],
  },
};

const versionRecord = (versionValue: string, sha: string, sizeValue: number): VersionRecord => ({
  version: versionValue, package_kind: 'provider_wasm', category: 'agent', source_id: 'custom',
  source_revision: 1, snapshot_revision: 1, catalog_sha256: digest('b'),
  archive_sha256: digest(sha), archive_bytes: sizeValue, module_sha256: digest('e'), module_bytes: 8,
  signature_state: 'verified', signature_detail: 'verified', verification_state: 'verified',
  permissions, permissions_digest: digest('f'),
  approval: {
    approved_by: 'admin', approved_at_utc_ms: 1, revision: 1, permissions_digest: digest('f'),
    archive_sha256: digest(sha), module_sha256: digest('e'), signature_state: 'verified',
    permission_change_confirmed: false,
  },
  installed: true, installed_at_utc_ms: 2, last_activated_at_utc_ms: 2,
});

const candidate = {
  current_version: '1.0.0', candidate_version: '1.1.0', source_id: 'custom',
  archive_sha256: digest('d'), archive_bytes: 11, already_approved: false,
};

const installFixture = (overrides: Partial<PluginInstall> = {}): PluginInstall => ({
  plugin_id: 'fixture', revision: 2, state: 'enabled', active_version: '1.0.0',
  versions: { '1.0.0': versionRecord('1.0.0', 'c', 10) },
  updatable: true,
  update_status: 'updatable',
  update: candidate,
  ...overrides,
});

describe('pluginGalleryRows updatable evidence', () => {
  it('marks a custom row updatable only when backend and row release evidence agree', () => {
    const rows = pluginGalleryRows([nativeSource], [installFixture()]);
    expect(rows).toHaveLength(1);
    expect(rows[0].installed).toBe(true);
    expect(rows[0].updatable).toBe(true);
  });

  it('keeps updatable unknown when the install has no verified backend evidence', () => {
    const withoutUpdate = installFixture({ updatable: undefined, update_status: undefined, update: undefined });
    const rows = pluginGalleryRows([nativeSource], [withoutUpdate]);
    expect(rows[0].installed).toBe(true);
    expect(rows[0].updatable).toBeUndefined();
  });

  it('rejects mismatched source, current version, candidate identity, or disabled installs', () => {
    const cases: Array<[string, Partial<PluginInstall>]> = [
      ['other source', { update: { ...candidate, source_id: 'other' } }],
      ['missing candidate release', { update: { ...candidate, candidate_version: '1.2.0' } }],
      ['candidate digest mismatch', { update: { ...candidate, archive_sha256: digest('9') } }],
      ['candidate size mismatch', { update: { ...candidate, archive_bytes: 99 } }],
      ['current version mismatch', { update: { ...candidate, current_version: '0.9.0' } }],
      ['candidate equals active', { update: { ...candidate, candidate_version: '1.0.0' } }],
      ['disabled install', { state: 'disabled' }],
      ['active version differs from installed evidence', { active_version: '1.1.0' }],
      ['contradictory updatable=false', { updatable: false }],
    ];
    for (const [label, overrides] of cases) {
      const rows = pluginGalleryRows([nativeSource], [installFixture(overrides)]);
      expect(rows[0].installed, label).toBe(true);
      expect(rows[0].updatable, label).toBeUndefined();
    }
  });

  it('does not treat an install from another source or release digest as installed', () => {
    const otherVersion = versionRecord('1.0.0', 'c', 10);
    otherVersion.source_id = 'other';
    const rows = pluginGalleryRows([nativeSource], [installFixture({ versions: { '1.0.0': otherVersion } })]);
    expect(rows[0].installed).toBeUndefined();
    expect(rows[0].updatable).toBeUndefined();
  });

  it('keeps discovery-only A2A rows non-updatable when backend evidence contradicts the active version', () => {
    const discoverySource: PluginSource = {
      id: 'a2a-official', url: 'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json',
      revision: 1, trusted_keys: [],
      snapshot: {
        revision: 1, source_revision: 1, catalog_sha256: digest('b'), fetched_at_utc_ms: 1,
        schema_version: 2, entries: [], omitted_entries: 0,
        upstream_discovery: {
          feed_kind: 'official', reported_revision: 1,
          packages: [{
            id: 'fixture', name: 'Fixture', family: 'agent', enabled: true, status: 'listed_only',
            releases: [{
              release_ref: 'v1.1.0', prerelease: false,
              artifact: { version: '1.1.0', target: 'wasm32-unknown-unknown', sha256: digest('d'), size: 11 },
            }],
          }],
        },
      },
    };
    const installation = installFixture({
      active_version: '1.1.0',
      versions: { '1.1.0': { ...versionRecord('1.1.0', 'd', 11), source_id: 'a2a-official' } },
    });
    const rows = pluginGalleryRows([discoverySource], [installation]);
    expect(rows).toHaveLength(1);
    expect(rows[0].installed).toBe(true);
    expect(rows[0].updatable).toBeUndefined();
  });
});

describe('pluginGalleryRows Magpie updates', () => {
  type MagpiePackage = MagpieInventoryContract['sources'][number]['packages'][number];
  const baseInstallation = () => ({
    id: 'install-1', revision: 1, artifact: { version: '1.0.0', integrity: 'sha-1' },
    enabled: true, runtime: 'running' as const, providerIds: [] as string[],
  });
  const packageOf = (overrides: Partial<MagpiePackage> = {}): MagpiePackage => ({
    id: 'pkg', packageName: 'pkg', trust: 'verified',
    artifacts: [{ version: '1.0.0', integrity: 'sha-1' }, { version: '1.1.0', integrity: 'sha-2' }],
    installation: baseInstallation(),
    ...overrides,
  });

  const contractWith = (packages: MagpiePackage[]): MagpieInventoryContract => ({
    sources: [{ id: 'magpie', label: 'Magpie', packages }], grants: [],
  });

  it('marks only verified enabled installations with a newer integrity-pinned artifact', () => {
    const rows = pluginGalleryRows([], [], contractWith([
      packageOf({ id: 'updatable' }),
      packageOf({ id: 'current', artifacts: [{ version: '1.0.0', integrity: 'sha-1' }] }),
      packageOf({ id: 'unverified', trust: 'unverified' }),
      packageOf({ id: 'no-trust', trust: undefined }),
      packageOf({ id: 'disabled', installation: { ...baseInstallation(), enabled: false } }),
      packageOf({ id: 'empty-integrity', artifacts: [{ version: '1.0.0', integrity: 'sha-1' }, { version: '1.1.0', integrity: '' }] }),
      packageOf({
        id: 'unparseable',
        installation: { ...baseInstallation(), artifact: { version: '1', integrity: 'sha-1' } },
        artifacts: [{ version: '1', integrity: 'sha-1' }, { version: '2', integrity: 'sha-2' }],
      }),
      packageOf({
        id: 'prerelease-upgrade',
        installation: { ...baseInstallation(), artifact: { version: '1.0.0-beta.1', integrity: 'sha-1' } },
        artifacts: [{ version: '1.0.0-beta.1', integrity: 'sha-1' }, { version: '1.0.0', integrity: 'sha-2' }],
      }),
    ]));
    const byId = new Map(rows.map(row => [row.entryId, row]));
    expect(byId.get('updatable')?.updatable).toBe(true);
    for (const label of ['current', 'unverified', 'no-trust', 'disabled', 'empty-integrity', 'unparseable']) {
      expect(byId.get(label)?.updatable, label).toBeUndefined();
    }
    expect(byId.get('prerelease-upgrade')?.updatable).toBe(true);
  });
});

describe('magpie catalog projection', () => {
  const catalog: MagpieCatalog = {
    schema: 1,
    source: 'magpie-community',
    fetched_at_utc_ms: 1700000000000,
    updated_at: null,
    last_synced_at: null,
    policy_revision: 1,
    counts: { total: 2, official: 1, recommended: 0, community: 1, installable: 0 },
    runtime: { available: false, reason: 'script_host_unavailable', message: null },
    refreshing: false,
    entries: [
      {
        id: 'weather', name: 'weather', label: 'Weather Tools', version: '1.2.0',
        providers: ['weather-api'], source: 'magpie-official', selector: 'official/weather',
        publisher: 'official', tier: 'official', kind: 'provider', installable: false,
        unavailable_reason: null, repository: 'owner/weather', repository_url: 'https://github.com/owner/weather',
        stars: 42, downloads: 1200, summary: { zh: '天气工具', en: 'Weather tools' }, icon_url: null,
        blocked_reason: 'script_host_unavailable', aigx_install_supported: false,
      },
      {
        id: 'feed', name: 'feed', label: 'Feed Reader', version: null,
        providers: ['rss'], source: '', selector: null,
        publisher: 'third-party', tier: 'community', kind: 'provider', installable: true,
        unavailable_reason: null, repository: null, repository_url: null,
        stars: 3, downloads: 5, summary: { en: 'Read feeds' }, icon_url: null,
        blocked_reason: null, aigx_install_supported: false,
      },
    ],
  };

  it('maps real catalog entries with truthful unknown install state and localized summary', () => {
    const rows = magpieCatalogRows(catalog, 'en-US');
    expect(rows.map(row => row.entryId)).toEqual(['weather', 'feed']);
    expect(rows[0]).toMatchObject({
      id: JSON.stringify(['magpie', 'magpie-official', 'weather']),
      name: 'Weather Tools', description: 'Weather tools', ecosystem: 'magpie',
      tier: 'official', trust: 'verified', downloads: 1200, stars: 42,
      version: '1.2.0', versions: ['1.2.0'],
    });
    expect(rows[0].installed).toBeUndefined();
    expect(rows[1]).toMatchObject({
      id: JSON.stringify(['magpie', 'magpie-community', 'feed']),
      description: 'Read feeds', tier: 'community',
    });
    expect(rows[1].installed).toBeUndefined();
    expect(rows[1].trust).toBeUndefined();
    expect(rows[0].searchTerms).toContain('weather-api');
    expect(rows[0].searchTerms).toContain('https://github.com/owner/weather');
    expect(rows[0].magpie?.blocked_reason).toBe('script_host_unavailable');
  });

  it('appends catalog rows to the unified provider gallery only for the provider group', () => {
    const unified = pluginGalleryRows([], [], undefined, 'all', catalog, 'zh');
    expect(unified.filter(row => row.ecosystem === 'magpie')).toHaveLength(2);
    expect(unified.find(row => row.entryId === 'weather')?.description).toBe('天气工具');
    const scheduled = pluginGalleryRows([], [], undefined, 'scheduled_task', catalog, 'zh');
    expect(scheduled.filter(row => row.ecosystem === 'magpie')).toHaveLength(0);
  });
});

describe('comparePluginVersions', () => {
  it('matches the backend semver core and prerelease ordering', () => {
    expect(comparePluginVersions('1.2.3', '1.2.2')).toBe(1);
    expect(comparePluginVersions('v1.2.3+build', '1.2.3')).toBe(0);
    expect(comparePluginVersions('1.2.3-beta.1', '1.2.3')).toBe(-1);
    expect(comparePluginVersions('1.2.3-beta.2', '1.2.3-beta.1')).toBe(1);
    expect(comparePluginVersions('1.2.3-beta.10', '1.2.3-beta.2')).toBe(1);
    expect(comparePluginVersions('1.2.3-alpha', '1.2.3-beta')).toBe(-1);
    expect(comparePluginVersions('1.2', '1.2.3')).toBeNull();
    expect(comparePluginVersions('not-a-version', '1.2.3')).toBeNull();
  });
});

describe('pluginGalleryRows discovery feed updates', () => {
  const feedSource = (releases: Array<{ version: string; sha: string; size: number }>): PluginSource => ({
    id: 'a2a-official', url: 'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json',
    revision: 1, trusted_keys: [],
    snapshot: {
      revision: 1, source_revision: 1, catalog_sha256: digest('b'), fetched_at_utc_ms: 1,
      schema_version: 1, entries: [], omitted_entries: 0,
      upstream_discovery: {
        feed_kind: 'official', reported_revision: 1,
        packages: [{
          id: 'fixture', name: 'Fixture', family: 'agent', enabled: true, status: 'listed_only',
          releases: releases.map((release, index) => ({
            release_ref: `v-${index}`, prerelease: false,
            artifact: { version: release.version, target: 'wasm32-unknown-unknown', sha256: digest(release.sha), size: release.size },
          })),
        }],
      },
    },
  });

  it('marks feed rows updatable only when the declared artifact matches backend update evidence', () => {
    const source = feedSource([{ version: '1.0.0', sha: 'c', size: 10 }, { version: '1.1.0', sha: 'd', size: 11 }]);
    const active = { ...versionRecord('1.0.0', 'c', 10), source_id: 'a2a-official' };
    const install = installFixture({
      active_version: '1.0.0', versions: { '1.0.0': active },
      update: {
        current_version: '1.0.0', candidate_version: '1.1.0', source_id: 'a2a-official',
        archive_sha256: digest('d'), archive_bytes: 11, already_approved: false,
      },
    });
    const rows = pluginGalleryRows([source], [install]);
    expect(rows[0].installed).toBe(true);
    expect(rows[0].updatable).toBe(true);

    const mismatched = pluginGalleryRows([source], [{ ...install,
      update: { ...install.update!, archive_sha256: digest('9') } }]);
    expect(mismatched[0].updatable).toBeUndefined();
    const noBackendEvidence = pluginGalleryRows([source], [{ ...install,
      updatable: false, update_status: 'unverified_candidate', update: undefined }]);
    expect(noBackendEvidence[0].updatable).toBeUndefined();
  });
});

it.each(['scheduled_task', 'local_collector'] as const)('keeps %s in its own gallery with exact source evidence', group => {
  const catalog = source();
  catalog.snapshot!.entries[0].category = group;
  const installed = install(version(true), 'disabled');
  expect(pluginGalleryRows([catalog], [installed])).toHaveLength(0);
  const rows = pluginGalleryRows([catalog], [installed], undefined, group);
  expect(rows).toMatchObject([{ entryId: id, sourceId: 'source-a', installed: true }]);
  expect(pluginGalleryRows([{ ...catalog, id: 'another' }], [installed], undefined, group)[0].installed).toBeUndefined();});
