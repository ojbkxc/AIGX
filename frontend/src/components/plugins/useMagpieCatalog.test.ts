import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { magpieCatalogFixture } from './magpieCatalogFixture';
import {
  MAGPIE_CATALOG_MAX_POLLS,
  MAGPIE_CATALOG_POLL_MS,
  useMagpieCatalog,
} from './useMagpieCatalog';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function envelope(data: unknown) {
  return Response.json({ success: true, data });
}

async function flush() {
  await act(async () => {
    for (let index = 0; index < 6; index += 1) await Promise.resolve();
  });
}

describe('useMagpieCatalog', () => {
  it('polls a bounded number of times while the backend reports refreshing', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockImplementation(async () => envelope({ ...magpieCatalogFixture, entries: [], refreshing: true }));
    vi.stubGlobal('fetch', fetch);
    const { result } = renderHook(() => useMagpieCatalog(true));
    await flush();
    expect(result.current.resource.kind).toBe('ready');
    expect(fetch).toHaveBeenCalledTimes(1);

    for (let index = 0; index < MAGPIE_CATALOG_MAX_POLLS + 3; index += 1) {
      await act(async () => { vi.advanceTimersByTime(MAGPIE_CATALOG_POLL_MS); });
      await flush();
    }
    expect(fetch).toHaveBeenCalledTimes(1 + MAGPIE_CATALOG_MAX_POLLS);
  });

  it('stops polling once the catalog finishes refreshing', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn()
      .mockResolvedValueOnce(envelope({ ...magpieCatalogFixture, entries: [], refreshing: true }))
      .mockResolvedValueOnce(envelope(magpieCatalogFixture));
    vi.stubGlobal('fetch', fetch);
    const { result } = renderHook(() => useMagpieCatalog(true));
    await flush();
    expect(result.current.resource.kind).toBe('ready');
    await act(async () => { vi.advanceTimersByTime(MAGPIE_CATALOG_POLL_MS); });
    await flush();
    expect(fetch).toHaveBeenCalledTimes(2);
    if (result.current.resource.kind === 'ready') {
      expect(result.current.resource.catalog.refreshing).toBe(false);
      expect(result.current.resource.catalog.entries).toHaveLength(3);
    }
    await act(async () => { vi.advanceTimersByTime(MAGPIE_CATALOG_POLL_MS * 5); });
    await flush();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps the previous snapshot when a manual refresh fails', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(envelope(magpieCatalogFixture))
      .mockResolvedValueOnce(Response.json({ success: false }, { status: 500 }));
    vi.stubGlobal('fetch', fetch);
    const { result } = renderHook(() => useMagpieCatalog(true));
    await waitFor(() => expect(result.current.resource.kind).toBe('ready'));
    act(() => { result.current.refresh(); });
    await waitFor(() => expect(result.current.refreshError).toBe(500));
    expect(result.current.refreshing).toBe(false);
    if (result.current.resource.kind === 'ready') {
      expect(result.current.resource.catalog.counts.total).toBe(3);
    }
  });

  it('clears a superseded manual refresh when the catalog is reloaded', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(envelope(magpieCatalogFixture))
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(envelope(magpieCatalogFixture));
    vi.stubGlobal('fetch', fetch);
    const { result } = renderHook(() => useMagpieCatalog());
    await waitFor(() => expect(result.current.resource.kind).toBe('ready'));
    act(() => { result.current.refresh(); });
    expect(result.current.refreshing).toBe(true);
    act(() => { result.current.reload(); });
    await waitFor(() => expect(result.current.resource.kind).toBe('ready'));
    expect(result.current.refreshing).toBe(false);
  });

  it('reports 503 as unavailable instead of an empty catalog', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ success: false }, { status: 503 })));
    const { result } = renderHook(() => useMagpieCatalog(true));
    await waitFor(() => expect(result.current.resource.kind).toBe('unavailable'));
  });
});
