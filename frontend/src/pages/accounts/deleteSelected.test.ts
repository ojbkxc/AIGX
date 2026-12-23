import { describe, expect, it, vi } from 'vitest';
import { deleteSelected } from './deleteSelected';
import type { Account } from './types';

const sha = 'a'.repeat(64);
const account = (id: string): Account => ({
  id, tenant_id: 'default', provider: 'WB', source_lock: { id: 'wb', version: '1.0.0', target: 'wasm32-unknown-unknown', catalog_sha256: sha, archive_sha256: sha, archive_bytes: 1 },
  revision: 2, generation: 1, status: 'active',
  credential: { present: true, version: 1, updated_at_ms: 1, expires_at_ms: null },
  dispatch: { eligible: true, reason: 'eligible', tenant_id: 'default', account_id: id, provider: 'WB', generation: 1 },
  login_session: null, created_at_ms: 1, updated_at_ms: 2,
});

describe('deleteSelected', () => {
  it('deletes sequentially, reports confirmed ids and stops on the first failure', async () => {
    const rows = [account('a'), account('b'), account('c')];
    const remove = vi.fn()
      .mockResolvedValueOnce(rows[0])
      .mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }));
    const confirmed: string[] = [];
    const result = await deleteSelected(new AbortController().signal, rows, remove, id => confirmed.push(id));
    expect(result).toEqual({ deleted: 1, stoppedAt: 'b', unattempted: 1 });
    expect(remove).toHaveBeenCalledTimes(2);
    expect(remove.mock.calls.map(call => (call[0] as Account).id)).toEqual(['a', 'b']);
    expect(confirmed).toEqual(['a']);
  });

  it('treats a receipt for another account as unconfirmed and stops', async () => {
    const rows = [account('a'), account('b')];
    const remove = vi.fn().mockResolvedValueOnce({ ...rows[0], id: 'foreign' });
    const confirmed: string[] = [];
    const result = await deleteSelected(new AbortController().signal, rows, remove, id => confirmed.push(id));
    expect(result).toEqual({ deleted: 0, stoppedAt: 'a', unattempted: 1 });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(confirmed).toEqual([]);
  });

  it('does nothing for an empty selection and deletes all when every call succeeds', async () => {
    const rows = [account('a'), account('b')];
    const remove = vi.fn((item: Account) => Promise.resolve(item));
    const confirmed: string[] = [];
    expect(await deleteSelected(new AbortController().signal, [], remove, id => confirmed.push(id)))
      .toEqual({ deleted: 0, stoppedAt: null, unattempted: 0 });
    expect(remove).not.toHaveBeenCalled();
    expect(await deleteSelected(new AbortController().signal, rows, remove, id => confirmed.push(id)))
      .toEqual({ deleted: 2, stoppedAt: null, unattempted: 0 });
    expect(confirmed).toEqual(['a', 'b']);
  });
});
