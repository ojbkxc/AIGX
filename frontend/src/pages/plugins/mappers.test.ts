import { describe, expect, it } from 'vitest';
import type { PluginInstall, PluginSnapshot, PluginSource } from '../../api/pluginCenter';
import type { MagpieCatalogEntry } from '../../api/magpieCatalog';
import {
  buildMagpieRows,
  buildPluginRows,
  countRows,
  ecosystemOf,
  emptyRowCounts,
  installStatusOf,
  isProviderRow,
  snapshotEntries,
  tierOf,
} from './mappers';

function source(id: string, feedKind: string | undefined, entries: PluginSnapshot['entries']): PluginSource {
  const snapshot: PluginSnapshot = {
    revision: 1, source_revision: 1, catalog_sha256: 'x', fetched_at_utc_ms: 0, schema_version: 1,
    entries, omitted_entries: 0,
    ...(feedKind ? { upstream_discovery: { feed_kind: feedKind } } : {}),
  };
  return { id, url: `https://example.test/${id}.json`, revision: 1, trusted_keys: [], snapshot };
}

function entry(id: string, category: string, version = '1.0.0') {
  return {
    id, name: id, category, enabled: true,
    releases: [{ version, enabled: true, sha256: 'a'.repeat(64), size: 1024 }, { version: '1.0.1', enabled: true, sha256: 'b'.repeat(64), size: 1024 }], omitted_releases: 0,
  } as unknown as PluginSnapshot['entries'][number];
}

function install(pluginId: string, opts: { installed?: boolean; updatable?: boolean; state?: PluginInstall['state']; sourceId?: string } = {}): PluginInstall {
  return {
    plugin_id: pluginId,
    revision: 1,
    state: opts.state ?? 'enabled',
    active_version: '1.0.0',
    versions: {
      '1.0.0': { installed: opts.installed ?? true, version: '1.0.0', source_id: opts.sourceId ?? 's1', archive_sha256: 'a'.repeat(64), archive_bytes: 1024 },
    } as unknown as PluginInstall['versions'],
    updatable: opts.updatable,
    update: opts.updatable ? {
      current_version: '1.0.0', candidate_version: '1.0.1', source_id: opts.sourceId ?? 's1',
      archive_sha256: 'b'.repeat(64), archive_bytes: 1024, already_approved: false,
    } : undefined,
  };
}

function magpie(name: string, tier: MagpieCatalogEntry['tier']): MagpieCatalogEntry {
  return {
    id: name, name, label: name, version: '1.0.0', providers: ['p1'], source: 'magpie',
    selector: 'latest', publisher: tier === 'community' ? 'third-party' : tier, tier, kind: 'provider',
    installable: true, unavailable_reason: null, repository: null, repository_url: null,
    stars: 5, downloads: 10, summary: { zh: '摘要' }, icon_url: null, blocked_reason: null,
    aigx_install_supported: false,
  };
}

describe('buildMagpieRows', () => {
  it('maps tier to bucket and keeps installed as unknown (never false)', () => {
    const rows = buildMagpieRows([magpie('a', 'official'), magpie('b', 'recommended'), magpie('c', 'community')]);
    expect(rows.map((r) => r.bucket)).toEqual(['magpie-official', 'magpie-recommended', 'magpie-third-party']);
    expect(rows.every((r) => r.installed === null)).toBe(true);
    expect(rows.every((r) => r.kind === 'magpie-catalog')).toBe(true);
    // Magpie 永远不可在 AIGX 安装
    expect(rows.every((r) => r.aigxInstallSupported === false)).toBe(true);
  });

  it('uses stable identities for duplicate names and localizes Magpie descriptions', () => {
    const entry = { ...magpie('shared', 'community'), summary: { zh: '中文描述', en: 'English summary' } };
    const entries = [entry, { ...entry, id: 'shared|2', selector: 'next' }];
    const rows = buildMagpieRows(entries, 'en-US');
    expect(rows[0].key).not.toBe(rows[1].key);
    expect(rows[0].description).toBe('English summary');
    expect(rows[0].searchText).toContain('中文描述');
    expect(buildMagpieRows(entries.reverse(), 'zh-Hant')[0].key).toBe(rows[1].key);
    expect(buildMagpieRows([entry])[0].description).toBe('中文描述');
    expect(buildMagpieRows([{ ...entry, selector: 'next' }])[0].key).not.toBe(rows[0].key);
  });

  it('only official/recommended carry verified trust', () => {
    const rows = buildMagpieRows([magpie('a', 'official'), magpie('c', 'community')]);
    expect(rows[0].trust).toBe('verified');
    expect(rows[1].trust).toBe('unverified');
  });
});

describe('blocked_reason → 中文主文案（不裸露原始码）', () => {
  it('maps script_host_unavailable to the Chinese reason and keeps raw code secondary', () => {
    const entry = { ...magpie('a', 'official'), blocked_reason: 'script_host_unavailable' };
    const [row] = buildMagpieRows([entry]);
    expect(row.unavailableReason).toBe('AIGX 当前无 Magpie 脚本宿主，仅支持目录浏览与筛选');
    expect(row.blockedReasonCode).toBe('script_host_unavailable');
    expect(row.unavailableReason).not.toContain('script_host_unavailable');
  });

  it('falls back to catalog unavailable_reason for unknown codes (never shows the raw code)', () => {
    const entry = {
      ...magpie('b', 'community'),
      blocked_reason: 'some_new_code',
      unavailable_reason: '插件尚未声明有效版本，暂时无法安装',
    };
    const [row] = buildMagpieRows([entry]);
    expect(row.unavailableReason).toBe('插件尚未声明有效版本，暂时无法安装');
    expect(row.blockedReasonCode).toBe('some_new_code');
  });

  it('defaults to the Chinese reason when both code and catalog reason are absent', () => {
    const [row] = buildMagpieRows([magpie('c', 'community')]);
    expect(row.unavailableReason).toBe('AIGX 当前无 Magpie 脚本宿主，仅支持目录浏览与筛选');
    expect(row.blockedReasonCode).toBeNull();
  });
});

describe('buildPluginRows(installs=null)', () => {
  it('marks native installed as unknown when install index is unavailable', () => {
    const rows = buildPluginRows([source('s1', 'official', [entry('pkg', 'provider')])], null, []);
    expect(rows).toHaveLength(1);
    expect(rows[0].installed).toBeNull();
    expect(rows[0].bucket).toBe('community');
  });
});

describe('buildPluginRows(installs present)', () => {
  it('uses install records to mark installed + updatable', () => {
    const rows = buildPluginRows(
      [source('s1', 'official', [entry('pkg', 'provider')])],
      [install('pkg', { updatable: true })],
      [],
    );
    expect(rows[0].installed).toBe(true);
    expect(rows[0].updatable).toBe(true);
  });

  it('keeps all families tagged, not just providers (rail does the filtering)', () => {
    const rows = buildPluginRows(
      [source('s1', 'official', [entry('pkg', 'scheduled_task'), entry('prov', 'provider'), entry('col', 'local_collector')])],
      [],
      [],
    );
    expect(rows.map((r) => r.name)).toEqual(['pkg', 'prov', 'col']);
    expect(rows.map((r) => r.family)).toEqual(['scheduled_task', 'provider', 'local_collector']);
    expect(rows.filter(isProviderRow).map((r) => r.name)).toEqual(['prov']);
  });

  it('marks missing when install index is known but plugin is absent', () => {
    const rows = buildPluginRows([source('s1', 'community_feed', [entry('pkg', 'provider')])], [], []);
    expect(rows[0].installed).toBe(false);
    expect(rows[0].bucket).toBe('wasm-community');
  });
});

describe('countRows', () => {
  it('counts only truly installed rows for installed/updatable/error', () => {
    const rows = buildPluginRows(
      [source('s1', 'official', [entry('a', 'provider'), entry('b', 'provider')])],
      [install('a', { updatable: true })],
      [magpie('m', 'official')],
    );
    const counts = countRows(rows);
    expect(counts.total).toBe(3);
    expect(counts.installed).toBe(1);
    expect(counts.updatable).toBe(1);
    expect(counts.error).toBe(0);
  });

  it('emptyRowCounts returns zeroed object', () => {
    expect(emptyRowCounts()).toEqual({ total: 0, installed: 0, updatable: 0, error: 0 });
  });
});

describe('ecosystemOf / tierOf / installStatusOf', () => {
  it('maps native official feed → a2a/official, custom catalog source → custom', () => {
    const [official] = buildPluginRows([source('s1', 'official', [entry('p', 'provider')])], [], []);
    expect(ecosystemOf(official)).toBe('a2a');
    expect(tierOf(official)).toBe('official');

    // 社区 feed（仍有 upstream_discovery）仍属 Agent2API 生态，只是社区分级。
    const [communityFeed] = buildPluginRows([source('s2', 'community_feed', [entry('p', 'provider')])], [], []);
    expect(ecosystemOf(communityFeed)).toBe('a2a');
    expect(tierOf(communityFeed)).toBe('community');

    // 无 upstream_discovery 的目录快照 = 自定义源。
    const [custom] = buildPluginRows([source('s3', undefined, [entry('p', 'provider')])], [], []);
    expect(ecosystemOf(custom)).toBe('custom');
  });

  it('uses Magpie catalog tier (recommended preserved), not just bucket', () => {
    const rows = buildMagpieRows([magpie('a', 'recommended')]);
    expect(ecosystemOf(rows[0])).toBe('magpie');
    expect(tierOf(rows[0])).toBe('recommended');
    expect(installStatusOf(rows[0])).toBe('unknown');
  });

  it('installStatusOf distinguishes installed / missing / unknown', () => {
    const installed = buildPluginRows([source('s1', 'official', [entry('a', 'provider')])], [install('a')], []);
    const missing = buildPluginRows([source('s1', 'official', [entry('b', 'provider')])], [], []);
    const unknown = buildPluginRows([source('s1', 'official', [entry('c', 'provider')])], null, []);
    expect(installStatusOf(installed[0])).toBe('installed');
    expect(installStatusOf(missing[0])).toBe('missing');
    expect(installStatusOf(unknown[0])).toBe('unknown');
  });
});

// ---- 生产形状回归：entries=[] + upstream_discovery.packages ----
// 复刻生产默认 A2A 源：a2a-official(51: agent35/web5/local_collector8/scheduled_task3)
// + a2a-community(19: agent) = 70 原生包；installs 67 条 enabled（59 provider + 8 collector）。
function discoveryPackage(id: string, family: string, opts: { prerelease?: boolean; enabled?: boolean } = {}) {
  return {
    id, name: id, family, enabled: opts.enabled ?? true, status: 'listed_only',
    releases: [{ release_ref: `${id}@1.0.0`, prerelease: opts.prerelease ?? false, artifact: { version: '1.0.0', target: 'wasm32-unknown-unknown', sha256: 'a'.repeat(64), size: 1024 } }],
  };
}
function prodSource(id: string, feedKind: string, packages: unknown[]): PluginSource {
  return {
    id, url: `https://example.test/${id}.json`, revision: 1, trusted_keys: [],
    snapshot: {
      revision: 1, source_revision: 1, catalog_sha256: 'x', fetched_at_utc_ms: 0, schema_version: 2,
      entries: [], omitted_entries: 0,
      upstream_discovery: { feed_kind: feedKind, packages },
    },
  };
}
function prodInstalls(ids: string[]): PluginInstall[] {
  return ids.map((id) => install(id, { sourceId: id.startsWith('community-') ? 'a2a-community' : 'a2a-official' }));
}

describe('生产形状：upstream_discovery.packages 转条目 + family 聚合', () => {
  const official = prodSource('a2a-official', 'official', [
    ...Array.from({ length: 35 }, (_, i) => discoveryPackage(`agent-${i}`, 'agent')),
    ...Array.from({ length: 5 }, (_, i) => discoveryPackage(`web-${i}`, 'web')),
    ...Array.from({ length: 8 }, (_, i) => discoveryPackage(`collector-${i}`, 'local_collector')),
    ...Array.from({ length: 3 }, (_, i) => discoveryPackage(`sched-${i}`, 'scheduled_task')),
  ]);
  const community = prodSource('a2a-community', 'community_native_v2', [
    ...Array.from({ length: 19 }, (_, i) => discoveryPackage(`community-${i}`, 'agent')),
  ]);
  // 59 provider（35 agent + 5 web + 19 community）+ 8 collector = 67 enabled。
  const installedIds = [
    ...Array.from({ length: 35 }, (_, i) => `agent-${i}`),
    ...Array.from({ length: 5 }, (_, i) => `web-${i}`),
    ...Array.from({ length: 19 }, (_, i) => `community-${i}`),
    ...Array.from({ length: 8 }, (_, i) => `collector-${i}`),
  ];

  it('snapshotEntries normalizes packages (id/name/family/enabled/releases) from discovery', () => {
    const entries = snapshotEntries(official.snapshot!);
    expect(entries).toHaveLength(51);
    const collector = entries.find((e) => e.id === 'collector-0');
    expect(collector?.family).toBe('local_collector');
    expect(collector?.releases[0].version).toBe('1.0.0');
    // prerelease 包 release 不可安装
    const pre = prodSource('s', 'official', [discoveryPackage('p', 'agent', { prerelease: true })]);
    expect(snapshotEntries(pre.snapshot!)[0].releases[0].enabled).toBe(false);
  });

  it('maps whitelisted funding links from discovery packages and drops malformed ones', () => {
    const pkg = {
      ...discoveryPackage('funded', 'agent'),
      funding: [
        { url: 'https://github.com/sponsors/ada', label: 'GitHub Sponsors', platform: 'github_sponsors' },
        { url: 'http://insecure.example/donate', label: 'bad', platform: 'x' },
        { url: 'https://ko-fi.com/ada', label: 'Ko-fi', platform: 'kofi' },
      ],
    };
    const src = prodSource('funded-src', 'community_native_v2', [pkg]);
    const entries = snapshotEntries(src.snapshot!);
    expect(entries[0].funding).toEqual([
      { url: 'https://github.com/sponsors/ada', label: 'GitHub Sponsors', platform: 'github_sponsors' },
      { url: 'https://ko-fi.com/ada', label: 'Ko-fi', platform: 'kofi' },
    ]);
    const rows = buildPluginRows([src], [], []);
    expect(rows[0].funding?.length).toBe(2);
  });

  it('builds 70 native rows; providers=59, installed=67 (59 provider + 8 collector)', () => {
    const rows = buildPluginRows([official, community], prodInstalls(installedIds), []);
    expect(rows).toHaveLength(70);
    expect(rows.filter(isProviderRow)).toHaveLength(59);
    const counts = countRows(rows);
    expect(counts.installed).toBe(67);
    expect(rows.filter((r) => r.family === 'local_collector' && r.installed === true)).toHaveLength(8);
    // scheduled 列表未安装 → 0
    expect(rows.filter((r) => r.family === 'scheduled_task' && r.installed === true)).toHaveLength(0);
  });
});

describe('生产形状：59 provider + 659 magpie 计数分段', () => {
  const magpieEntries: MagpieCatalogEntry[] = Array.from({ length: 659 }, (_, i) => magpie(`m-${i}`, 'community'));
  const official = prodSource('a2a-official', 'official', [
    ...Array.from({ length: 35 }, (_, i) => discoveryPackage(`agent-${i}`, 'agent')),
    ...Array.from({ length: 5 }, (_, i) => discoveryPackage(`web-${i}`, 'web')),
    ...Array.from({ length: 8 }, (_, i) => discoveryPackage(`collector-${i}`, 'local_collector')),
    ...Array.from({ length: 3 }, (_, i) => discoveryPackage(`sched-${i}`, 'scheduled_task')),
  ]);
  const community = prodSource('a2a-community', 'community_native_v2', [
    ...Array.from({ length: 19 }, (_, i) => discoveryPackage(`community-${i}`, 'agent')),
  ]);
  const installedIds = [
    ...Array.from({ length: 35 }, (_, i) => `agent-${i}`),
    ...Array.from({ length: 5 }, (_, i) => `web-${i}`),
    ...Array.from({ length: 19 }, (_, i) => `community-${i}`),
    ...Array.from({ length: 8 }, (_, i) => `collector-${i}`),
  ];

  it('providers count = 59 native + 659 magpie = 718; installed overview splits 67/59/0/8', () => {
    const rows = buildPluginRows([official, community], prodInstalls(installedIds), magpieEntries);
    expect(rows.filter(isProviderRow)).toHaveLength(718);
    const installed = rows.filter((r) => r.installed === true);
    expect(installed).toHaveLength(67);
    const provider = installed.filter((r) => r.family === 'agent' || r.family === 'web' || r.family === 'provider').length;
    const scheduled = installed.filter((r) => r.family === 'scheduled_task').length;
    const collector = installed.filter((r) => r.family === 'local_collector').length;
    expect([installed.length, provider, scheduled, collector]).toEqual([67, 59, 0, 8]);
  });
});

describe('Wave 2: 版本、生命周期状态、孤立安装与多源去重', () => {
  it('prefers active_version for installed multi-version plugin and latest declared release otherwise', () => {
    const multi = {
      id: 'multi-pkg', name: 'Multi', category: 'agent', enabled: true,
      releases: [{ version: '1.0.0', enabled: true, sha256: 'a'.repeat(64), size: 1024 }, { version: '1.2.0', enabled: true, sha256: 'b'.repeat(64), size: 1024 }],
      omitted_releases: 0,
    } as unknown as PluginSnapshot['entries'][number];
    const [instRow] = buildPluginRows(
      [source('s1', 'official', [multi])],
      [install('multi-pkg')],
      [],
    );
    expect(instRow.version).toBe('1.0.0');

    const [catRow] = buildPluginRows([source('s1', 'official', [multi])], [], []);
    expect(catRow.version).toBe('1.2.0');
  });

  it('flags enabled plugin with runtime_authorized=false as errored and surfaces approved/disabled states', () => {
    const approvedInst: PluginInstall = {
      ...install('a', { installed: false }), state: 'approved', active_version: null,
    };
    const disabledInst = install('b', { state: 'disabled' });
    const unreadyInst: PluginInstall = { ...install('c', { state: 'enabled' }), runtime_authorized: false };
    const rows = buildPluginRows(
      [source('s1', 'official', [entry('a', 'agent'), entry('b', 'agent'), entry('c', 'agent')])],
      [approvedInst, disabledInst, unreadyInst],
      [],
    );
    expect(rows[0].installed).toBe(true);
    expect(rows[0].installState).toBe('approved');
    expect(rows[0].errored).toBe(false);
    expect(rows[1].installState).toBe('disabled');
    expect(rows[2].errored).toBe(true);
    expect(countRows(rows).error).toBe(1);
  });

  it('includes orphan installed plugins missing from all configured sources', () => {
    const orphan: PluginInstall = {
      plugin_id: 'orphan-pkg', revision: 2, state: 'enabled', active_version: '2.1.0',
      versions: { '2.1.0': { version: '2.1.0', category: 'agent', source_id: 'old-src', installed: true } } as unknown as PluginInstall['versions'],
    };
    const rows = buildPluginRows([], [orphan], []);
    expect(rows).toHaveLength(1);
    expect(rows[0].entryId).toBe('orphan-pkg');
    expect(rows[0].version).toBe('2.1.0');
    expect(rows[0].installed).toBe(true);
    expect(rows[0].sourceName).toBe('old-src');
  });

  it('deduplicates installed counts when the same plugin appears in multiple sources', () => {
    const rows = buildPluginRows(
      [source('s1', 'official', [entry('dup', 'agent')]), source('s2', 'community_feed', [entry('dup', 'agent')])],
      [install('dup', { updatable: true })],
      [],
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ sourceName: 's1', installed: true });
    expect(rows[0].updateCandidate).toEqual(install('dup', { updatable: true }).update);
    expect(rows[1]).toMatchObject({ sourceName: 's2', installed: null });
    expect(rows[1].updateCandidate).toBeUndefined();
    expect(rows[1].installRevision).toBeUndefined();
    const counts = countRows(rows);
    expect(counts.installed).toBe(1);
    expect(counts.updatable).toBe(1);
  });

  it('keeps a provider receipt out of a collector entry with identical archive metadata', () => {
    const record = install('shared', { updatable: true });
    record.versions['1.0.0'].category = 'agent';
    const catalog = source('s1', 'official', [entry('shared', 'local_collector')]);
    const rows = buildPluginRows([catalog], [record], []);
    expect(rows.map(r => [r.family, r.installed, r.installRevision, r.updatable])).toEqual([
      ['local_collector', null, undefined, false], ['agent', true, 1, false],
    ]);
  });

  it('does not offer an update from a replaced candidate with the same version', () => {
    const pkg = entry('same', 'agent');
    const replaced = { ...pkg, releases: pkg.releases.map(r => r.version === '1.0.1' ? { ...r, size: 300 } : r) };
    const rows = buildPluginRows([source('s1', 'official', [replaced])], [install('same', { updatable: true })], []);
    expect(rows[0]).toMatchObject({ installed: true, updatable: false });
  });

  it('keeps the installed receipt separate when the source changes the archive under the same version', () => {
    const pkg = entry('same', 'agent');
    const other = { ...pkg, name: 'Replacement', releases: pkg.releases.map(r => ({ ...r, sha256: 'b'.repeat(64) })) };
    const rows = buildPluginRows([source('s1', 'official', [other])], [install('same')], []);
    expect(rows.map(row => [row.name, row.installed, row.installRevision])).toEqual([
      ['Replacement', null, undefined], ['same', true, 1],
    ]);
    expect(countRows(rows).installed).toBe(1);
  });

  it('tierOf prefers explicit tier over bucket fallback', () => {
    const [row] = buildMagpieRows([magpie('x', 'community')]);
    expect(tierOf({ ...row, tier: 'recommended' })).toBe('recommended');
  });
});
