import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAvailableModels, resetAvailableModelsCache } from './models-cache';

const mocks = vi.hoisted(() => ({ listModels: vi.fn(), getToken: vi.fn() }));

vi.mock('../api', () => ({ api: { listModels: mocks.listModels } }));
vi.mock('../api/auth-session', () => ({ getToken: mocks.getToken }));

const ok = (id: string) => ({ success: true, data: [{ id }] });

beforeEach(() => {
  resetAvailableModelsCache();
  mocks.getToken.mockReturnValue('token-a');
});

afterEach(() => {
  resetAvailableModelsCache();
  vi.clearAllMocks();
});

describe('loadAvailableModels', () => {
  it('shares one request between concurrent callers', async () => {
    let release!: (value: unknown) => void;
    mocks.listModels.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const a = loadAvailableModels();
    const b = loadAvailableModels();
    expect(mocks.listModels).toHaveBeenCalledTimes(1);
    release(ok('m1'));
    expect(await a).toEqual(ok('m1'));
    expect(await b).toEqual(ok('m1'));
  });

  it('reuses a successful result within the cache window', async () => {
    mocks.listModels.mockResolvedValue(ok('m1'));
    await loadAvailableModels();
    await loadAvailableModels();
    expect(mocks.listModels).toHaveBeenCalledTimes(1);
  });

  it('keeps the cache per login token so a switched account never sees the previous list', async () => {
    mocks.listModels.mockResolvedValueOnce(ok('a-model'));
    await loadAvailableModels();
    mocks.getToken.mockReturnValue('token-b');
    mocks.listModels.mockResolvedValueOnce(ok('b-model'));
    expect(await loadAvailableModels()).toEqual(ok('b-model'));
    expect(mocks.listModels).toHaveBeenCalledTimes(2);
  });

  it('does not cache a failed request, so a later call can retry', async () => {
    mocks.listModels.mockRejectedValueOnce(new Error('network'));
    await expect(loadAvailableModels()).rejects.toThrow('network');
    mocks.listModels.mockResolvedValueOnce(ok('m1'));
    expect(await loadAvailableModels()).toEqual(ok('m1'));
    expect(mocks.listModels).toHaveBeenCalledTimes(2);
  });
});
