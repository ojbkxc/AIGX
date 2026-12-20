import { describe, expect, it } from 'vitest';
import type { PluginSource } from '../api/pluginCenter';
import { pluginDetailHref, resolvePluginDetailTarget } from './pluginDetailNavigation';

const lock = { id: 'fixture', version: '1.0.0', target: 'wasm32-unknown-unknown',
  catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 100 };
const source: PluginSource = {
  id: 'managed-source', url: 'https://example.com/plugins.json', revision: 2, trusted_keys: [],
  snapshot: {
    revision: 9, source_revision: 2, catalog_sha256: lock.catalog_sha256, fetched_at_utc_ms: 1000,
    schema_version: 2, omitted_entries: 0,
    entries: [{ id: 'fixture', name: 'Fixture', category: 'agent', enabled: true, omitted_releases: 0, releases: [{
      version: lock.version, target: lock.target, size: lock.archive_bytes, sha256: lock.archive_sha256,
      asset_url: 'https://example.com/fixture.zip', enabled: true, prerelease: false, signature: { state: 'absent' },
    }] }],
  },
};

describe('plugin detail navigation binding', () => {
  it('uses the managed source ID for a native snapshot without claiming upstream family', () => {
    const target = resolvePluginDetailTarget(lock, [source]);
    expect(pluginDetailHref(target!)).toBe('/plugin-installations?ecosystem=custom&source=managed-source&entry=fixture');
  });

  it('only assigns the upstream ecosystem to a pinned feed address, schema and matching artifact', () => {
    const official = { ...source, url: 'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json',
      snapshot: { ...source.snapshot!, schema_version: 1 as const, entries: [], upstream_discovery: {
        feed_kind: 'official', packages: [{ id: lock.id, releases: [{ artifact: {
          version: lock.version, target: lock.target, sha256: lock.archive_sha256, size: lock.archive_bytes,
        } }] }],
      } },
    };
    expect(resolvePluginDetailTarget(lock, [official])).toEqual({ ecosystem: 'a2a', source: source.id, entry: lock.id });
    expect(resolvePluginDetailTarget(lock, [{ ...official, url: source.url }])).toBeNull();
    expect(resolvePluginDetailTarget({ ...lock, archive_bytes: 101 }, [official])).toBeNull();
  });

  it('does not select an ambiguous or stale catalog, or infer an ecosystem from an unknown discovery feed', () => {
    expect(resolvePluginDetailTarget({}, [source])).toBeNull();
    expect(resolvePluginDetailTarget(lock, [source, { ...source, id: 'other-source' }])).toBeNull();
    expect(resolvePluginDetailTarget(lock, [{ ...source, revision: 3 }])).toBeNull();
    expect(resolvePluginDetailTarget({ ...lock, catalog_sha256: 'd'.repeat(64) }, [source])).toBeNull();
    expect(resolvePluginDetailTarget(lock, [{ ...source, snapshot: { ...source.snapshot!, upstream_discovery: {
      feed_kind: 'magpie', packages: [],
    } } }])).toBeNull();
  });
});
