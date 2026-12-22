/** Shared Magpie catalog fixture for unit tests only. */
export const magpieCatalogFixture = {
  schema: 1,
  source: 'magpie-community',
  fetched_at_utc_ms: 1700000000000,
  updated_at: '2026-12-20T00:00:00Z',
  last_synced_at: '2026-12-20T00:00:00Z',
  policy_revision: 1,
  counts: { total: 3, official: 1, recommended: 1, community: 1, installable: 0 },
  runtime: { available: false, reason: 'script_host_unavailable', message: 'script host disabled' },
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
