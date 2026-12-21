/**
 * 插件工作区面板测试夹具（仅被 *.test.tsx 引用；不进入生产代码路径）。
 * 形状与 api/pluginCenter.ts、api/taskPlugins.ts 的运行时校验保持一致。
 */
import type { PluginInstall, PluginSource, VersionRecord } from '../../../api/pluginCenter';
import type { TaskJob, TaskPlugin } from '../../../api/taskPlugins';
import { vi } from 'vitest';

export const digest = (char: string): string => char.repeat(64);

export const permissions = (requires: string[]) => ({
  requires, origins: [], helpers: [], domains: [], notify: false, captcha: false,
  additional_fields: [], roots: {}, uninspected_permission_fields: 0,
});

export const release = (version: string) => ({
  version, enabled: true, prerelease: false, target: 'wasm32-unknown-unknown',
  asset_url: 'https://plugins.example.test/package.zip', size: 10, sha256: digest('c'),
  signature: { state: 'absent' as const },
});

export const sourceFixture: PluginSource = {
  id: 'custom',
  url: 'https://plugins.example.test/catalog.json',
  revision: 1,
  trusted_keys: [{ key_id: 'release-key', public_key: 'a'.repeat(64) }],
  snapshot: {
    revision: 1,
    source_revision: 1,
    catalog_sha256: digest('b'),
    fetched_at_utc_ms: 1,
    schema_version: 2,
    omitted_entries: 0,
    entries: [
      {
        id: 'provider-one', name: 'Provider One', category: 'agent', enabled: true, omitted_releases: 0,
        releases: [release('1.0.0'), release('1.0.1')],
      },
      {
        id: 'collector-one', name: 'Collector One', category: 'local_collector', enabled: true, omitted_releases: 0,
        releases: [release('0.1.0')],
      },
    ],
  },
};

export const discoverySourceFixture: PluginSource = {
  id: 'a2a-official',
  url: 'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json',
  revision: 1,
  trusted_keys: [],
  snapshot: {
    revision: 2,
    source_revision: 1,
    catalog_sha256: digest('9'),
    fetched_at_utc_ms: 2,
    schema_version: 1,
    omitted_entries: 0,
    entries: [],
    upstream_discovery: {
      feed_kind: 'official',
      packages: [
        { id: 'a2a-provider', name: 'A2A Provider', family: 'agent', enabled: true, status: 'listed_only', releases: [] },
        { id: 'a2a-collector', name: 'A2A Collector', family: 'local_collector', enabled: true, status: 'listed_only', releases: [] },
      ],
    },
  },
};

export function versionRecord(overrides: Partial<VersionRecord> = {}): VersionRecord {
  return {
    version: '1.0.0', package_kind: 'provider_wasm', category: 'agent', source_id: 'custom',
    source_revision: 1, snapshot_revision: 1, catalog_sha256: digest('b'),
    archive_sha256: digest('c'), archive_bytes: 10, module_sha256: digest('d'), module_bytes: 8,
    signature_state: 'unsigned', signature_detail: 'not_declared', verification_state: 'unsigned',
    permissions: permissions(['clock.v1']), permissions_digest: digest('e'),
    approval: {
      approved_by: 'admin', approved_at_utc_ms: 1, revision: 1, permissions_digest: digest('e'),
      archive_sha256: digest('c'), module_sha256: digest('d'), signature_state: 'unsigned',
      permission_change_confirmed: false,
    },
    installed: true, installed_at_utc_ms: 2, last_activated_at_utc_ms: 2,
    ...overrides,
  };
}

export const updatableInstall: PluginInstall = {
  plugin_id: 'provider-one',
  revision: 3,
  state: 'enabled',
  active_version: '1.0.0',
  versions: { '1.0.0': versionRecord() },
  updatable: true,
  update_status: 'updatable',
  update: {
    current_version: '1.0.0', candidate_version: '1.0.1', source_id: 'custom',
    archive_sha256: digest('f'), archive_bytes: 20, already_approved: true,
  },
};

export const upgradedInstall: PluginInstall = {
  plugin_id: 'provider-one',
  revision: 4,
  state: 'enabled',
  active_version: '1.0.1',
  versions: {
    '1.0.0': versionRecord(),
    '1.0.1': versionRecord({ version: '1.0.1', installed: true, installed_at_utc_ms: 3, last_activated_at_utc_ms: 3 }),
  },
  updatable: false,
  update_status: 'up_to_date',
};

export const anomalyInstall: PluginInstall = {
  plugin_id: 'stale-plugin',
  revision: 2,
  state: 'enabled',
  active_version: '1.0.0',
  versions: { '1.0.0': versionRecord() },
  updatable: false,
  update_status: 'snapshot_stale',
};

export const approvedOnlyInstall: PluginInstall = {
  plugin_id: 'approved-only',
  revision: 1,
  state: 'approved',
  active_version: null,
  versions: {
    '1.0.0': versionRecord({ installed: false, installed_at_utc_ms: null, last_activated_at_utc_ms: null }),
  },
};

export const taskPluginFixture: TaskPlugin = {
  id: 'checkin-demo',
  name: 'Checkin Demo',
  description: 'Demo task plugin',
  version: '1.0.0',
  icon: '',
  defaultCron: '0 8 * * *',
  defaultTimezone: 'Asia/Shanghai',
  defaultTimeout: 60,
  domains: ['api.example.test'],
  declaresNotify: true,
  declaresCaptcha: false,
  fields: [],
  actions: [],
  statusFields: [{ key: 'state', label: 'State' }],
  archiveSha256: digest('a'),
  moduleSha256: digest('b'),
  runtimeReady: true,
  notifyChannel: 'default',
  captchaChannel: 'none',
};

export const taskJobFixture: TaskJob = {
  id: 'job-1',
  pluginId: 'checkin-demo',
  name: 'Morning checkin',
  cronExpression: '0 8 * * *',
  timezone: 'Asia/Shanghai',
  timeoutSeconds: 60,
  enabled: true,
  values: {},
  savedSecrets: {},
  statusSummary: { state: 'ok' },
  nextRunAt: 1_800_000_000_000,
  lastRunAt: 1_799_900_000_000,
  lastStatus: 'success',
  lastDurationMs: 120,
  lastError: null,
  createdAt: 1_799_000_000_000,
  updatedAt: 1_799_900_000_000,
};

export function envelope(data: Record<string, unknown>): Response {
  return Response.json({ success: true, data });
}

export function errorResponse(status: number, message = 'failed'): Response {
  return Response.json({ success: false, error: message }, { status });
}

export const magpieCatalogFixture = {
  schema: 1,
  source: 'magpie-community',
  fetched_at_utc_ms: 1700000000000,
  updated_at: '2026-12-20T00:00:00Z',
  last_synced_at: '2026-12-20T00:00:00Z',
  policy_revision: 1,
  counts: { total: 3, official: 1, recommended: 1, community: 1, installable: 0 },
  runtime: { available: false, reason: 'magpie_script_host_unavailable', message: 'script host disabled' },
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
      id: 'rec', name: 'rec', label: 'Recommended Plugin', version: null,
      providers: ['rec-api'], source: 'magpie-recommended', selector: null,
      publisher: 'recommended', tier: 'recommended', kind: 'provider', installable: false,
      unavailable_reason: 'script_host_unavailable', repository: null, repository_url: null,
      stars: 7, downloads: 30, summary: { zh: '推荐插件' }, icon_url: null,
      blocked_reason: 'script_host_unavailable', aigx_install_supported: false,
    },
    {
      id: 'third', name: 'third', label: 'Third Party', version: '0.2.0',
      providers: [], source: 'magpie-community', selector: null,
      publisher: 'third-party', tier: 'community', kind: 'provider', installable: true,
      unavailable_reason: null, repository: 'owner/third', repository_url: 'javascript:alert(1)',
      stars: 1, downloads: 0, summary: { en: 'Third party plugin' }, icon_url: null,
      blocked_reason: null, aigx_install_supported: false,
    },
  ],
};

export function installFetch(handler: (url: string, init?: RequestInit) => Response | undefined) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const response = handler(url, init);
    if (response) return response;
    throw new Error(`Unexpected request: ${url}`);
  });
}
