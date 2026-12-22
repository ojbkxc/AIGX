import { expect, it } from 'vitest';
import type { Account } from './types';
import { accountMetadata } from './accountMetadataExport';

const fixture = (id: string) => ({
  id, provider: 'demo', label: '示例账号', group: null, created_at_ms: 0, updated_at_ms: 1,
  credential: { present: false, token: 'PRIVATE_TOKEN' },
  source_lock: { id: 'plugin', version: '1', target: 'wasm', catalog_sha256: 'a', archive_sha256: 'b', archive_bytes: 12, extra: 'PRIVATE_SOURCE' },
  login_session: { callback: 'PRIVATE_CALLBACK' }, usage: 'PRIVATE_USAGE',
} as unknown as Account);

it('exports only selected currently visible metadata and never serializes nested objects', () => {
  const rows = accountMetadata([fixture('visible'), fixture('unselected')], new Set(['visible', 'foreign', 'hidden']));
  expect(rows).toEqual([{ id: 'visible', label: '示例账号', group: null, provider: 'demo',
    source_plugin: 'plugin', source_version: '1', source_target: 'wasm', catalog_sha256: 'a',
    archive_sha256: 'b', archive_bytes: 12, credential_present: false, created_at_ms: 0, updated_at_ms: 1 }]);
});
it('does not turn an empty or obsolete selection into export all', () => {
  expect(accountMetadata([fixture('other')], new Set())).toEqual([]);
  expect(accountMetadata([], new Set(['old']))).toEqual([]);
});
