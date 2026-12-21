import { afterEach, describe, expect, it, vi } from 'vitest';
import { listMagpieCatalog, parseMagpieCatalog, refreshMagpieCatalog } from './magpieCatalog';

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem('token');
});

function envelope(data: unknown) {
  return Response.json({ success: true, data });
}

const entry = {
  id: 'weather', name: 'weather', label: 'Weather', version: '1.2.0',
  providers: ['weather-api'], source: 'magpie-official', selector: 'official/weather',
  publisher: 'official', tier: 'official', kind: 'provider', installable: false,
  unavailable_reason: null, repository: 'owner/weather', repository_url: 'https://github.com/owner/weather',
  stars: 42, downloads: 1200, summary: { zh: '天气', en: 'Weather' }, icon_url: null,
  blocked_reason: 'script_host_unavailable', aigx_install_supported: false,
};

const catalog = {
  schema: 1,
  source: 'magpie-community',
  fetched_at_utc_ms: 1700000000000,
  updated_at: '2026-12-20T00:00:00Z',
  last_synced_at: '2026-12-20T00:00:00Z',
  policy_revision: 3,
  counts: { total: 1, official: 1, recommended: 0, community: 0, installable: 0 },
  runtime: { available: false, reason: 'magpie_script_host_unavailable', message: 'host disabled' },
  refreshing: false,
  entries: [entry],
};

describe('magpie catalog API', () => {
  it('reads the catalog envelope and keeps contract fields', async () => {
    localStorage.setItem('token', 'fixture-token');
    const fetch = vi.fn().mockResolvedValue(envelope(catalog));
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    const parsed = await listMagpieCatalog(signal);
    expect(parsed.counts).toEqual(catalog.counts);
    expect(parsed.entries[0]).toMatchObject({
      id: 'weather', label: 'Weather', tier: 'official', providers: ['weather-api'],
      stars: 42, downloads: 1200, repository_url: 'https://github.com/owner/weather',
      blocked_reason: 'script_host_unavailable', aigx_install_supported: false,
    });
    expect(fetch).toHaveBeenCalledWith('/api/plugins/magpie/catalog', expect.objectContaining({
      method: 'GET', headers: { Authorization: 'Bearer fixture-token' }, signal,
      credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    }));
  });

  it('posts to the refresh endpoint and returns the same shape', async () => {
    const fetch = vi.fn().mockResolvedValue(envelope({ ...catalog, refreshing: true }));
    vi.stubGlobal('fetch', fetch);
    const parsed = await refreshMagpieCatalog();
    expect(parsed.refreshing).toBe(true);
    expect(fetch).toHaveBeenCalledWith('/api/plugins/magpie/catalog/refresh', expect.objectContaining({ method: 'POST' }));
  });

  it('rejects malformed entries instead of inventing counts or fields', () => {
    expect(parseMagpieCatalog({ ...catalog, entries: [{ id: 'x' }] })).toBeNull();
    expect(parseMagpieCatalog({ ...catalog, entries: 'bad' })).toBeNull();
    expect(parseMagpieCatalog({ ...catalog, entries: [{ ...entry, tier: 'unknown', publisher: undefined }] })).toBeNull();
  });

  it('derives counts truthfully when the counts block is absent', () => {
    const parsed = parseMagpieCatalog({ ...catalog, counts: undefined });
    expect(parsed?.counts).toEqual({ total: 1, official: 1, recommended: 0, community: 0, installable: 0 });
  });
});
