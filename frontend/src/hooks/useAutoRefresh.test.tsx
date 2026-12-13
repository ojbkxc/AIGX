import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useAutoRefresh } from './useAutoRefresh';

const mock = vi.hoisted(() => ({ getScheduledTasks: vi.fn() }));
vi.mock('../api', () => ({ api: mock }));

function renderRefresh(callback: () => ReturnType<typeof useAutoRefresh>) {
  const client = new QueryClient();
  return renderHook(callback, {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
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
    renderRefresh(() => useAutoRefresh('requests', refresh, false));
    await advance(120_000);
    expect(mock.getScheduledTasks).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('continues after the refresh callback throws synchronously', async () => {
    const refresh = vi.fn((): void => undefined).mockImplementationOnce(() => { throw new Error('sync'); });
    renderRefresh(() => useAutoRefresh('requests', refresh));

    await advance(10);
    await advance(1_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    await advance(1_000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('stops on save without waiting for the next config refresh', async () => {
    const refresh = vi.fn();
    const { result } = renderRefresh(() => useAutoRefresh('requests', refresh));
    await advance(10);
    await advance(1000);
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => { await result.current.onSaved({ ...result.current.task!, enabled: false }); });
    await advance(10);
    expect(result.current.task?.enabled).toBe(false);
    await advance(4000);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(mock.getScheduledTasks).toHaveBeenCalledTimes(1);
  });

  it('does not overlap a pending refresh and resumes after it settles', async () => {
    let finish: (() => void) | undefined;
    const refresh = vi.fn((): void | Promise<void> => undefined).mockImplementationOnce(
      () => new Promise<void>((resolve) => { finish = resolve; }),
    );
    renderRefresh(() => useAutoRefresh('requests', refresh));

    await advance(10);
    await advance(3_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => { finish?.(); });
    await advance(1_000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});
