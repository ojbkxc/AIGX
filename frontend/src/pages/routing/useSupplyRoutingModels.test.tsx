// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const load = vi.hoisted(() => vi.fn());
vi.mock('../../api', () => ({ api: { listManageModels: load } }));
import { useSupplyRoutingModels } from './useSupplyRoutingModels';

afterEach(() => { cleanup(); load.mockReset(); });

describe('supply routing model alias snapshot', () => {
  it('hides a previous revision while refreshing and ignores an aborted response', async () => {
    const model = { enabled: true, sources: [], aliases: ['Shared'] };
    const ok = { success: true, data: { models: [model] } };
    let late: (value: unknown) => void = () => undefined;
    load.mockResolvedValueOnce(ok).mockReturnValueOnce(new Promise(resolve => { late = resolve; }))
      .mockResolvedValueOnce({ success: true, data: { models: [] } });
    const { result, rerender } = renderHook(revision => useSupplyRoutingModels(revision), { initialProps: 0 });
    await waitFor(() => expect(result.current).toEqual({ status: 'ready', models: [model] }));
    rerender(1);
    expect(result.current).toEqual({ status: 'loading', models: null });
    const priorSignal = load.mock.calls[1]?.[0] as AbortSignal;
    rerender(2);
    expect(priorSignal.aborted).toBe(true);
    await waitFor(() => expect(result.current).toEqual({ status: 'ready', models: [] }));
    await act(async () => late(ok));
    expect(result.current).toEqual({ status: 'ready', models: [] });
  });

  it('does not activate model filtering from a malformed alias or source payload', async () => {
    load.mockResolvedValueOnce({ success: true, data: { models: [{ enabled: true, sources: [null], aliases: [2] }] } });
    const { result } = renderHook(() => useSupplyRoutingModels(0));
    await waitFor(() => expect(result.current).toEqual({ status: 'unavailable', models: null }));
  });
});
