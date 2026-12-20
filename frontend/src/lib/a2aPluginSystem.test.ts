import { describe, expect, it } from 'vitest';
import {
  A2A_V374_GAP_DOMAINS,
  A2A_V374_GAP_TOTAL,
  aggregatePermissions,
  buildFamilyRows,
  normalizeFamilyCategory,
  parseCatalog,
  parseCheckins,
  parseInstalls,
  parsePluginSources,
  parsePreEnrollments,
  parseProviderAccounts,
  parseRouteHistory,
  parseRouteNetwork,
  parseSourceLocks,
  parseTaskGrants,
  summarizeFamilyRows,
  summarizeRouteNetwork,
} from './a2aPluginSystem';

const sha = 'a'.repeat(64);

function sourcesPayload() {
  return {
    mode: 'plugin_source_configuration',
    install_approved: false,
    runtime_authorized: false,
    sources: [{
      id: 'custom-source',
      url: 'https://plugins.example.test/catalog.json',
      revision: 3,
      trusted_keys: [{ key_id: 'key-1', public_key: 'pk' }],
      signature_format: 'a2a_task_v1',
      snapshot: {
        revision: 2,
        source_revision: 3,
        catalog_sha256: sha,
        fetched_at_utc_ms: 1700000000000,
        schema_version: 2,
        omitted_entries: 0,
        upstream_discovery: {
          feed_kind: 'official',
          reported_revision: 2996,
          packages: [
            { id: 'pkg-agent', name: 'Agent One', family: 'agent', enabled: true, require_signed: true, status: 'listed_only', releases: [] },
            { id: 'pkg-web', name: 'Web One', family: 'web', enabled: true, status: 'listed_only', releases: [] },
            { id: 'pkg-task', name: 'Task One', family: 'scheduled_task', enabled: true, status: 'listed_only', releases: [] },
            { id: 'pkg-collector', name: 'Collector One', family: 'local_collector', enabled: false, status: 'upstream_disabled', releases: [] },
          ],
        },
        entries: [
          {
            id: 'entry-agent', name: 'Agent Entry', category: 'agent', enabled: true, omitted_releases: 0,
            releases: [{ version: '1.0.0', enabled: true, prerelease: false, target: 'wasm32-unknown-unknown', asset_url: 'https://plugins.example.test/a.zip', size: 10, sha256: sha, signature: { state: 'present' } }],
          },
          { id: 'entry-web', name: 'Web Entry', category: 'web', enabled: true, omitted_releases: 0, releases: [] },
          { id: 'entry-task', name: 'Task Entry', category: 'scheduled_task', enabled: true, omitted_releases: 0, releases: [] },
          { id: 'entry-collector', name: 'Collector Entry', category: 'local_collector', enabled: true, omitted_releases: 0, releases: [] },
        ],
      },
    }],
  };
}

function installsPayload() {
  return {
    mode: 'plugin_install_state',
    runner_attached: false,
    runtime_authorized: false,
    installs: [
      {
        plugin_id: 'plugin-agent', revision: 4, state: 'enabled', active_version: '2.0.0',
        versions: {
          '1.0.0': {
            version: '1.0.0', package_kind: 'provider_wasm', category: 'agent',
            verification_state: 'verified', signature_state: 'verified', installed: true,
            archive_sha256: sha,
            approval: { approved_by: 'admin', approved_at_utc_ms: 1, revision: 1, permissions_digest: sha, archive_sha256: sha, module_sha256: sha, signature_state: 'verified', permission_change_confirmed: false },
            permissions: { requires: ['http.v1', 'catalog.v1'], origins: ['https://a.example.test'], helpers: [] },
          },
          '2.0.0': {
            version: '2.0.0', package_kind: 'provider_wasm', category: 'agent',
            verification_state: 'unsigned', signature_state: 'unsigned', installed: true,
            archive_sha256: sha,
            approval: { approved_by: 'admin', approved_at_utc_ms: 2, revision: 2, permissions_digest: sha, archive_sha256: sha, module_sha256: sha, signature_state: 'unsigned', permission_change_confirmed: false },
            permissions: { requires: ['http.v1'], origins: ['https://b.example.test'], helpers: ['desktop.read.v1'] },
          },
        },
      },
      {
        plugin_id: 'plugin-web', revision: 1, state: 'approved', active_version: null,
        versions: {
          '0.1.0': {
            version: '0.1.0', package_kind: 'provider_wasm', category: 'web',
            verification_state: 'unsigned', signature_state: 'unsigned', installed: true,
            archive_sha256: sha, permissions: null,
          },
        },
      },
      {
        plugin_id: 'plugin-task', revision: 2, state: 'disabled', active_version: null,
        versions: {
          '1.0.0': {
            version: '1.0.0', package_kind: 'scheduled_task', category: 'scheduled_task',
            verification_state: 'layout_rejected', signature_state: 'not_checked', installed: true,
            archive_sha256: sha, permissions: null,
          },
        },
      },
      {
        plugin_id: 'plugin-collector', revision: 1, state: 'uninstalled', active_version: null,
        versions: {
          '0.2.0': {
            version: '0.2.0', package_kind: 'local_collector', category: 'local_collector',
            verification_state: 'digest_mismatch', signature_state: 'not_checked', installed: false,
            archive_sha256: sha, permissions: null,
          },
        },
      },
    ],
  };
}

describe('A2A plugin system parsers', () => {
  it('parses real source snapshots and upstream discovery without inventing entries', () => {
    const parsed = parsePluginSources(sourcesPayload());
    expect(parsed).not.toBeNull();
    const source = parsed!.sources[0];
    expect(source.trustedKeys).toBe(1);
    expect(source.signatureFormat).toBe('a2a_task_v1');
    expect(source.snapshot?.entries).toHaveLength(4);
    expect(source.snapshot?.upstreamDiscovery?.feedKind).toBe('official');
    expect(source.snapshot?.upstreamDiscovery?.packages).toHaveLength(4);
    expect(source.snapshot?.upstreamDiscovery?.packages[0].requireSigned).toBe(true);
    expect(source.snapshot?.upstreamDiscovery?.packages[1].requireSigned).toBeNull();
  });

  it('rejects malformed source, install and route payloads instead of treating them as empty', () => {
    expect(parsePluginSources({ sources: 'not-an-array' })).toBeNull();
    expect(parsePluginSources({ sources: [{ id: 'x', url: 'https://x.test', revision: 1, snapshot: { revision: 1, entries: 'bad' } }] })).toBeNull();
    expect(parseInstalls({ installs: [{ plugin_id: 'x', state: 'enabled', versions: 'bad' }] })).toBeNull();
    expect(parseInstalls({ installs: 'bad' })).toBeNull();
    expect(parseRouteNetwork({ network: { channels: 'bad', models: [] } })).toBeNull();
    expect(parseTaskGrants({ grantedTasks: 'bad' })).toBeNull();
    expect(parseCatalog({ catalog: { model_ids: 'bad' } })).toBeNull();
    expect(parseCheckins({ accounts: 'bad' })).toBeNull();
    expect(parseSourceLocks({ locks: 'bad' })).toBeNull();
  });

  it('parses install lifecycle, permissions and approval records', () => {
    const parsed = parseInstalls(installsPayload());
    expect(parsed).not.toBeNull();
    expect(parsed!.runnerAttached).toBe(false);
    expect(parsed!.runtimeAuthorized).toBe(false);
    const agent = parsed!.installs.find(row => row.pluginId === 'plugin-agent')!;
    expect(agent.state).toBe('enabled');
    expect(agent.activeVersion).toBe('2.0.0');
    expect(agent.versions).toHaveLength(2);
    expect(agent.versions[0].approved).toBe(true);
    expect(agent.versions[0].approvalRevision).toBe(1);
    expect(agent.versions[0].permissions?.requires).toEqual(['http.v1', 'catalog.v1']);
    const web = parsed!.installs.find(row => row.pluginId === 'plugin-web')!;
    expect(web.versions[0].approved).toBe(false);
  });

  it('parses accounts, pre-enrollments, catalog, checkins, task grants and source locks', () => {
    const accounts = parseProviderAccounts({ accounts: [{
      id: 'acc-1', tenant_id: 't1', channel_id: 'ch1', provider: 'provider-x', status: 'active', revision: 2,
      credential: { present: true, expires_at_ms: 1700000000000 },
      dispatch: { eligible: true, reason: 'eligible' },
      login_session: { kind: 'renewal', phase: 'completed' },
    }] });
    expect(accounts?.[0].dispatch?.reason).toBe('eligible');
    expect(accounts?.[0].loginSession).toEqual({ kind: 'renewal', phase: 'completed' });

    const pre = parsePreEnrollments({ accounts: [{
      id: 'pre-1', status: 'pre_enrolled', revision: 1,
      source_lock: { id: 'pkg-a', version: '1.0.0', archive_sha256: sha },
    }] });
    expect(pre?.[0].packageId).toBe('pkg-a');

    const catalog = parseCatalog({ catalog: {
      catalog_revision: 4, model_ids: ['m1', 'm2'], state: 'approved', sync_state: 'stale', sync_error: 'not_refreshed',
      approved_model_ids: ['m1'], approved_aliases: [{ alias: 'a', model_id: 'm1' }],
      route_preflight: [{ model_id: 'm1', route_eligible: false, reason: 'catalog_stale' }],
      publication_blockers: ['catalog_stale'], published: false, customer_visible: false, route_eligible: false,
      route_version: 1, published_models: [],
    } });
    expect(catalog?.approvedModelIds).toBe(1);
    expect(catalog?.blockers).toEqual(['catalog_stale']);
    expect(catalog?.syncError).toBe('not_refreshed');

    const checkins = parseCheckins({
      host_available: true, auto_checkin_default: false, customer_checkin_separate: true,
      accounts: [{
        account_id: 'acc-1', plugin_id: 'plugin-x', plugin_version: '1.0.0',
        account_active: true, history_count: 3,
        capability: { state: 'unsupported', reason: 'provider_declares_no_checkin', method: null },
        plan: { cron: '0 8 * * *', timezone: 'Asia/Shanghai', auto_enabled: false, exists: false },
        latest: { occurrence_day: '2026-12-20', status: 'confirmed', verification: { outcome: 'checked_in' } },
      }],
    });
    expect(checkins?.hostAvailable).toBe(true);
    expect(checkins?.accounts[0].capability?.reason).toBe('provider_declares_no_checkin');
    expect(checkins?.accounts[0].latest?.verification).toBe('checked_in');

    const grants = parseTaskGrants({ grantedTasks: ['task-a'], grants: { 'task-a': true, 'task-b': false } });
    expect(grants?.grantedTasks).toEqual(['task-a']);

    const locks = parseSourceLocks({ locks: [{ id: 'pkg-a', version: '1.0.0', archive_sha256: sha, archive_bytes: 42 }] });
    expect(locks?.[0].archiveBytes).toBe(42);
  });

  it('parses route network candidates, channel roles and history revisions', () => {
    const network = parseRouteNetwork({ network: {
      route_version: 5,
      runner_ready: false,
      channels: [{
        channel_id: 'ch-1', name: 'Channel One', mode: 'ordinary', revision: 3,
        accounts: [
          { account_id: 'acc-1', role: 'primary', priority: 10, weight: 1, available: true, account_status: 'active', reason: null },
          { account_id: 'acc-2', role: 'backup', priority: 5, weight: 2, available: false, account_status: 'revoked', reason: 'account_revoked' },
        ],
      }],
      models: [{
        public_model: 'public-model',
        candidates: [
          { public_model: 'public-model', model_id: 'm1', account_id: 'acc-1', plugin_id: 'plugin-a', plugin_version: '1.0.0', target: 'wasm', catalog_revision: 2, route_version: 5, channel_id: 'ch-1', channel_name: 'Channel One', mode: 'ordinary', role: 'primary', priority: 10, weight: 1, eligible: true, reason: 'eligible' },
          { public_model: 'public-model', model_id: 'm2', account_id: 'acc-2', plugin_id: 'plugin-b', plugin_version: '1.0.0', target: 'wasm', catalog_revision: 1, route_version: 5, role: 'backup', eligible: false, reason: 'catalog_stale' },
        ],
      }],
    } });
    expect(network).not.toBeNull();
    const summary = summarizeRouteNetwork(network);
    expect(summary).toEqual({
      modelCount: 1,
      candidateCount: 2,
      eligibleCount: 1,
      excludedReasons: { catalog_stale: 1 },
      primaryCount: 1,
      backupCount: 1,
      availableChannelAccounts: 1,
      unavailableChannelAccounts: 1,
    });

    const history = parseRouteHistory({ history: {
      channel_id: 'ch-1', current_revision: 3, route_version: 5, retention: 8,
      revisions: [{ revision: 2, name: 'old', mode: 'ordinary', accounts: [{}, {}] }],
    } });
    expect(history?.revisions).toHaveLength(1);
    expect(history?.revisions[0].accountCount).toBe(2);
    expect(history?.retention).toBe(8);
  });
});

describe('A2A plugin family matrix', () => {
  it('normalizes contract categories and never guesses unknown values', () => {
    expect(normalizeFamilyCategory('agent')).toBe('agent_wasm');
    expect(normalizeFamilyCategory('provider')).toBe('agent_wasm');
    expect(normalizeFamilyCategory('web')).toBe('web_wasm');
    expect(normalizeFamilyCategory('scheduled_task')).toBe('quickjs_task');
    expect(normalizeFamilyCategory('local_collector')).toBe('local_collector');
    expect(normalizeFamilyCategory('mystery')).toBeNull();
    expect(normalizeFamilyCategory('')).toBeNull();
  });

  it('derives stage counts per family from live backend data and never reports passed', () => {
    const sources = parsePluginSources(sourcesPayload());
    const installs = parseInstalls(installsPayload());
    const rows = buildFamilyRows({ sources, installs });
    const byKey = new Map(rows.map(row => [row.key, row]));

    const agent = byKey.get('agent_wasm')!;
    expect(agent.counts.catalogEntries).toBe(1);
    expect(agent.counts.catalogReleases).toBe(1);
    expect(agent.counts.discoveryPackages).toBe(1);
    expect(agent.counts.verified).toBe(1);
    expect(agent.counts.unsigned).toBe(1);
    expect(agent.counts.approvals).toBe(2);
    expect(agent.counts.installed).toBe(2);
    expect(agent.counts.enabled).toBe(1);
    expect(agent.counts.multiVersionInstalls).toBe(1);
    expect(agent.counts.maxVersions).toBe(2);
    // enabled config + runner not ready -> blocked, never passed
    expect(agent.verdict).toBe('blocked');

    const web = byKey.get('web_wasm')!;
    expect(web.counts.catalogEntries).toBe(1);
    expect(web.counts.approvedState).toBe(1);
    expect(web.counts.unsigned).toBe(1);
    expect(web.verdict).toBe('unverified');

    const task = byKey.get('quickjs_task')!;
    expect(task.counts.disabled).toBe(1);
    expect(task.counts.digestOrLayoutInvalid).toBe(1);
    expect(task.verdict).toBe('unverified');

    const collector = byKey.get('local_collector')!;
    expect(collector.counts.uninstalled).toBe(1);
    expect(collector.counts.discoveryPackages).toBe(1);
    expect(collector.verdict).toBe('unverified');

    expect(byKey.get('script_provider')!.verdict).toBe('blocked');
    expect(byKey.get('magpie_non_provider')!.verdict).toBe('not_applicable');

    expect(rows.every(row => row.verdict !== 'passed')).toBe(true);
    const summary = summarizeFamilyRows(rows);
    expect(summary).toEqual({ total: 6, passed: 0, notApplicable: 1, unverified: 3, blocked: 2 });
  });

  it('marks source and install outages as blocked and empty data as unverified', () => {
    const blocked = buildFamilyRows({ sources: null, installs: null });
    expect(blocked.find(row => row.key === 'agent_wasm')?.verdict).toBe('blocked');
    expect(blocked.find(row => row.key === 'script_provider')?.verdict).toBe('blocked');
    expect(blocked.find(row => row.key === 'magpie_non_provider')?.verdict).toBe('not_applicable');

    const emptySources = parsePluginSources({ sources: [] });
    const emptyInstalls = parseInstalls({ installs: [], runner_attached: false, runtime_authorized: false });
    const empty = buildFamilyRows({ sources: emptySources, installs: emptyInstalls });
    expect(empty.find(row => row.key === 'agent_wasm')?.verdict).toBe('unverified');
    expect(empty.find(row => row.key === 'agent_wasm')?.reasonKey).toContain('未返回');
  });

  it('aggregates distinct permissions from installed versions', () => {
    const aggregate = aggregatePermissions(parseInstalls(installsPayload()));
    expect(aggregate.distinctRequires).toEqual([
      { name: 'http.v1', count: 2 },
      { name: 'catalog.v1', count: 1 },
    ]);
    expect(aggregate.distinctHelpers).toEqual([{ name: 'desktop.read.v1', count: 1 }]);
    expect(aggregate.distinctOrigins).toHaveLength(2);
  });

  it('keeps the documented v3.7.4 gap snapshot totals consistent', () => {
    const sum = (field: 'items' | 'done' | 'partial' | 'missing' | 'blocked') =>
      A2A_V374_GAP_DOMAINS.reduce((total, domain) => total + domain[field], 0);
    expect(sum('items')).toBe(A2A_V374_GAP_TOTAL.items);
    expect(sum('done')).toBe(A2A_V374_GAP_TOTAL.done);
    expect(sum('partial')).toBe(A2A_V374_GAP_TOTAL.partial);
    expect(sum('missing')).toBe(A2A_V374_GAP_TOTAL.missing);
    expect(sum('blocked')).toBe(A2A_V374_GAP_TOTAL.blocked);
    expect(A2A_V374_GAP_TOTAL.partial + A2A_V374_GAP_TOTAL.missing
      + A2A_V374_GAP_TOTAL.done + A2A_V374_GAP_TOTAL.blocked).toBe(A2A_V374_GAP_TOTAL.items);
  });
});
