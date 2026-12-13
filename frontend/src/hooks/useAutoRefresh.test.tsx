import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAutoRefresh } from './useAutoRefresh';

const mock = vi.hoisted(() => ({ getScheduledTasks: vi.fn() }));
vi.mock('../api', () => ({ api: mock }));

let testTime = Date.now();

beforeEach(() => {
  vi.useFakeTimers();
  // Start each test from a time outside the module-level cache TTL.
  testTime += 120_000;
  vi.setSystemTime(testTime);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  mock.getScheduledTasks.mockResolvedValue({
    success: true,
    data: { tasks: [{ id: 'requests', enabled: true, interval: 1, unit: 'seconds' }] },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  mock.getScheduledTasks.mockReset();
});

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

describe('useAutoRefresh polling guard', () => {
  it('does not query or poll administrator tasks when the viewer cannot manage them', async () => {
    const refresh = vi.fn();
    renderHook(() => useAutoRefresh('requests', refresh, false));
    await advance(120_000);
    expect(mock.getScheduledTasks).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('continues after the refresh callback throws synchronously', async () => {
    const refresh = vi.fn((): void => undefined).mockImplementationOnce(() => { throw new Error('sync'); });
    renderHook(() => useAutoRefresh('requests', refresh));

    await advance(0);
    await advance(1_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    await advance(1_000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('does not overlap a pending refresh and resumes after it settles', async () => {
    let finish: (() => void) | undefined;
    const refresh = vi.fn((): void | Promise<void> => undefined).mockImplementationOnce(
      () => new Promise<void>((resolve) => { finish = resolve; }),
    );
    renderHook(() => useAutoRefresh('requests', refresh));

    await advance(0);
    await advance(3_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => { finish?.(); });
    await advance(1_000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});
