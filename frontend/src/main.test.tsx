import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ ready: Promise.resolve(), render: vi.fn(), setQuota: vi.fn() }));

vi.mock('react-dom/client', () => ({
  default: { createRoot: () => ({ render: mocks.render }) },
}));
vi.mock('./App', () => ({ default: () => null }));
vi.mock('./i18n', () => ({ i18nReady: mocks.ready }));
vi.mock('./lib/theme', () => ({ initTheme: vi.fn() }));
vi.mock('./lib/zoom', () => ({ initZoom: vi.fn() }));
vi.mock('./lib/quotaRate', () => ({ setQuotaPerYuan: mocks.setQuota }));

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.ready = Promise.resolve();
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.getElementById('root')?.remove();
});

describe('app bootstrap', () => {
  it('starts quota loading before translations are ready and renders after both', async () => {
    const translation = deferred<void>();
    const quota = deferred<{ ok: boolean; json: () => Promise<unknown> }>();
    mocks.ready = translation.promise;
    const fetchQuota = vi.fn(() => quota.promise);
    vi.stubGlobal('fetch', fetchQuota);
    await import('./main');
    expect(fetchQuota).toHaveBeenCalledWith('/api/public/quota-rate', { signal: expect.anything() });
    expect(mocks.render).not.toHaveBeenCalled();

    translation.resolve();
    await translation.promise;
    expect(mocks.render).not.toHaveBeenCalled();
    quota.resolve({ ok: true, json: async () => ({ data: { quota_per_yuan: 123 } }) });
    await vi.waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(1));
    expect(mocks.setQuota).toHaveBeenCalledWith(123);
    expect(mocks.setQuota.mock.invocationCallOrder[0]).toBeLessThan(mocks.render.mock.invocationCallOrder[0]);
  });

  it('still renders when quota loading fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network error')));
    await import('./main');
    await vi.waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(1));
    expect(mocks.setQuota).not.toHaveBeenCalled();
  });
});
