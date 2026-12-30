import { describe, expect, it } from 'vitest';
import { matchesSourceSnapshot, parseSourceKeys, sameSourcePolicy } from './sourcePolicy';

describe('source registration and refresh receipts', () => {
  const keys = [{ key_id: 'id1', public_key: 'ab'.repeat(32) }, { key_id: 'id2', public_key: 'ff'.repeat(32) }];
  const source = { id: 'test', url: 'https://example.test/catalog.json', revision: 3, snapshot: null,
    signature_format: 'a2a_task_v1' as const, trusted_keys: keys };

  it('accepts existing key forms and canonicalizes public keys before comparing the saved policy', () => {
    expect(parseSourceKeys('id1: ' + 'AB'.repeat(32) + '\nid2=' + btoa('\xff'.repeat(32)))).toEqual(keys);
    expect(parseSourceKeys('id1 ' + 'ab'.repeat(32))).toEqual([keys[0]]);
    expect(sameSourcePolicy({ ...source, trusted_keys: [...keys].reverse() }, source)).toBe(true);
  });

  it('rejects malformed input, duplicate key IDs and oversized key sets', () => {
    const key = keys[0].public_key;
    for (const invalid of ['id:broken', 'id=' + key.slice(1), 'id:' + key + '\nid:' + key,
      Array.from({ length: 9 }, (_, index) => index + ':' + key).join('\n')]) {
      expect(parseSourceKeys(invalid)).toBeNull();
    }
  });

  it('requires source identity, revision, signature format and all keys on refresh', () => {
    const actual = { ...source, snapshot: { revision: 7, source_revision: 3, catalog_sha256: 'a'.repeat(64),
      schema_version: 2 as const, fetched_at_utc_ms: 4, omitted_entries: 0, entries: [] } };
    expect(matchesSourceSnapshot(actual, source)).toBe(true);
    expect(matchesSourceSnapshot({ ...actual, revision: 4 }, source)).toBe(false);
    expect(matchesSourceSnapshot({ ...actual, signature_format: undefined }, source)).toBe(false);
    expect(matchesSourceSnapshot({ ...actual, trusted_keys: [keys[0], keys[0]] }, source)).toBe(false);
    expect(matchesSourceSnapshot({ ...actual, id: 'other' }, source)).toBe(false);
  });
});
