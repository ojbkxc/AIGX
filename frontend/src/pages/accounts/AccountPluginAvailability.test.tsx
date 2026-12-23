import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { listPluginInstalls, type PluginInstall } from '../../api/pluginCenter';
import type { Account } from './types';
import { hiddenReason, restoreHiddenQueueSlots, useAccountPluginAvailability } from './AccountPluginAvailability';

vi.mock('../../api/pluginCenter', () => ({ listPluginInstalls: vi.fn() }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });
const lock = { id: 'plugin-a', version: '1.0.0', target: 'wasm32-unknown-unknown', archive_sha256: 'a'.repeat(64), archive_bytes: 2, catalog_sha256: 'b'.repeat(64) };
const account = { id: 'a', source_lock: lock, channel_id: '' } as Account;
const version = { installed: true, archive_sha256: lock.archive_sha256 };
const install = { plugin_id: lock.id, active_version: lock.version, state: 'enabled' as const, versions: { [lock.version]: version } };

it('hides only known unavailable direct plugin bindings, not unknown or legacy accounts', () => {
  expect(hiddenReason(account, new Map())).toBeNull();
  expect(hiddenReason(account, new Map([[lock.id, install]]))).toBeNull();
  for (const state of ['disabled','uninstalled'] as const) {
    const rows = new Map([[lock.id, { ...install, state }]]);
    expect(hiddenReason(account, rows)).toBe(state);
    expect(hiddenReason({ ...account, channel_id: 'legacy' }, rows)).toBeNull();
  }
  expect(hiddenReason(account, new Map([[lock.id, { ...install, versions: { [lock.version]: { ...version, archive_sha256: 'c'.repeat(64) } } }]]))).toBe('inactivePin');
  expect(hiddenReason(account, new Map([[lock.id, { ...install, state: 'approved' }]]))).toBeNull();
});

it('preserves hidden slots in a full server queue', () => {
  expect(restoreHiddenQueueSlots(['a','b','c','d'].map(id => ({id})), ['d','a'])).toEqual(['d','b','c','a']);
});

it('fails open while loading or on errors, and restores accounts after re-enable', async () => {
  const listed = vi.mocked(listPluginInstalls);
  let first!: (value: PluginInstall[]) => void;
  listed.mockImplementationOnce(() => new Promise(resolve => { first = resolve; }));
  const rows = [account];
  const view = renderHook(() => useAccountPluginAvailability(rows));
  expect(view.result.current.shown).toEqual(rows);
  await act(async () => { first([{ ...install, state: 'disabled' } as PluginInstall]); });
  expect(view.result.current.hidden).toHaveLength(1);
  let second!: (value: PluginInstall[]) => void;
  listed.mockImplementationOnce(() => new Promise(resolve => { second = resolve; }));
  act(() => window.dispatchEvent(new Event('focus')));
  // Retains prior snapshot while revalidating (no flicker back to shown).
  expect(view.result.current.hidden).toHaveLength(1);
  await act(async () => { second([install as PluginInstall]); });
  await waitFor(() => expect(view.result.current.shown).toEqual(rows));
  listed.mockRejectedValueOnce(new Error('offline'));
  act(() => window.dispatchEvent(new Event('focus')));
  await waitFor(() => expect(listed).toHaveBeenCalledTimes(3));
  expect(view.result.current.hidden).toHaveLength(0);
});
