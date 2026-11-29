/**
 * AIGX · network/sync 端点收敛到 client.ts 统一 request 的单测（Phase 2）。
 *
 * 覆盖三层：
 * 1. 端点签名/URL 不变：network / sync 每个端点打到的 URL、方法、鉴权头、
 *    请求体序列化与收敛前逐一一致；
 * 2. 错误行为统一为 client.ts 口径：错误壳提取（error/message）、网络失败
 *    文案、「请求失败 with status」兜底、204 空响应；
 * 3. 401 走 auth-session 单点：有令牌且非登录页 → 清会话 + 跳登录页 +
 *    抛 Unauthorized；skipAuthRedirect 透传保持（不清会话只抛错）。
 *
 * jsdom 不实现页面跳转，「跳登录页」以 "Not implemented: navigation" 信号断言
 * （与 auth-session.test.ts 同口径）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_KEYS } from '../lib/storage-keys';
import { request } from './client';
import * as network from './network';
import { syncApi, type SyncSaveInput } from './sync';

const { AUTH } = STORAGE_KEYS;

/** 最小 Response 替身（仓库惯例：不依赖 undici/jsdom 对 Response 的实现差异） */
function fakeResponse(body: unknown, status = 200, contentType = 'application/json'): Response {
  const text =
    body === null || body === undefined
      ? ''
      : typeof body === 'string'
        ? body
        : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(contentType ? { 'Content-Type': contentType } : {}),
    text: async () => text,
  } as unknown as Response;
}

const fetchMock = vi.fn();

/** 取 fetch 调用的 (url, init) 并做基础断言 */
function expectCall(index: number, url: string, method: string): RequestInit {
  const call = fetchMock.mock.calls[index] as [string, RequestInit];
  expect(call[0]).toBe(url);
  expect(call[1].method).toBe(method);
  return call[1];
}

beforeEach(() => {
  localStorage.clear();
  window.history.pushState({}, '', '/dashboard');
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('network 端点（收敛到 client.ts request）', () => {
  beforeEach(() => {
    localStorage.setItem(AUTH.TOKEN, 'test-token');
  });

  it('聚合对象保持既有方法清单（旧 import { api as networkApi } 用法不变）', () => {
    expect(Object.keys(network.api).sort()).toEqual([
      'addNetworkAccount',
      'getNetworkMetrics',
      'getNetworkStatus',
      'listNetworkAccounts',
      'removeNetworkAccount',
      'restartNetwork',
      'updateNetworkConfig',
    ]);
  });

  it('getNetworkStatus → GET /api/network/status，带 Bearer 鉴权头', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse({ success: true, data: { status: 'ok' } }));
    const res = await network.getNetworkStatus();
    const init = expectCall(0, '/api/network/status', 'GET');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-token');
    expect(init.body).toBeUndefined();
    expect(res).toEqual({ success: true, data: { status: 'ok' } });
  });

  it('updateNetworkConfig → PUT /api/network/config/<id>，请求体 JSON 序列化', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse({ success: true }));
    const config = { enabled: true, strategy: 'weighted' };
    await network.updateNetworkConfig('default', config);
    const init = expectCall(0, '/api/network/config/default', 'PUT');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-token');
    expect(init.body).toBe(JSON.stringify(config));
  });

  it('restartNetwork → POST /api/network/restart，无请求体', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse({ success: true }));
    await network.restartNetwork();
    const init = expectCall(0, '/api/network/restart', 'POST');
    expect(init.body).toBeUndefined();
  });

  it('addNetworkAccount → POST /api/network/accounts/<id>，带请求体', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse({ success: true }));
    const acc = { name: 'cf-1', accountId: 'a1', apiToken: 't', status: 'active', priority: 0 };
    await network.addNetworkAccount(7, acc);
    const init = expectCall(0, '/api/network/accounts/7', 'POST');
    expect(init.body).toBe(JSON.stringify(acc));
  });

  it('removeNetworkAccount → DELETE /api/network/accounts/<id>', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse({ success: true }));
    await network.removeNetworkAccount(7);
    expectCall(0, '/api/network/accounts/7', 'DELETE');
  });

  it('listNetworkAccounts → GET /api/network/accounts', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse({ success: true, data: [] }));
    const res = await network.listNetworkAccounts();
    expectCall(0, '/api/network/accounts', 'GET');
    expect(res).toEqual({ success: true, data: [] });
  });

  it('getNetworkMetrics → GET /api/network/status（原裸 fetch 收敛进统一 request）', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse({ success: true, data: { status: 'ok' } }));
    const res = await network.getNetworkMetrics();
    expectCall(0, '/api/network/status', 'GET');
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[1].headers as Record<string, string>).toMatchObject({
      Authorization: 'Bearer test-token',
    });
    expect(res).toEqual({ success: true, data: { status: 'ok' } });
  });
});

describe('sync 端点（收敛到 client.ts request）', () => {
  beforeEach(() => {
    localStorage.setItem(AUTH.TOKEN, 'test-token');
  });

  it('getSyncConfig → GET /api/admin/sync/config', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse({ success: true, data: { enabled: false } }));
    const res = await syncApi.getSyncConfig();
    const init = expectCall(0, '/api/admin/sync/config', 'GET');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-token');
    expect(res).toEqual({ success: true, data: { enabled: false } });
  });

  it('saveSyncConfig → PUT /api/admin/sync/config，请求体 JSON 序列化', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse({ success: true }));
    const input: SyncSaveInput = { enabled: true, interval_secs: 3600 };
    await syncApi.saveSyncConfig(input);
    const init = expectCall(0, '/api/admin/sync/config', 'PUT');
    expect(init.body).toBe(JSON.stringify(input));
  });

  it('testSyncConnection → POST /api/admin/sync/test，缺省体为 {}', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse({ success: true, data: { success: true } }));
    await syncApi.testSyncConnection();
    const init = expectCall(0, '/api/admin/sync/test', 'POST');
    expect(init.body).toBe('{}');
  });

  it('syncNow → POST /api/admin/sync/now，force 进请求体', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse({ success: true, data: { status: 'uploaded' } }));
    await syncApi.syncNow(true);
    const init = expectCall(0, '/api/admin/sync/now', 'POST');
    expect(init.body).toBe(JSON.stringify({ force: true }));
  });

  it('syncPull → POST /api/admin/sync/pull，mode 进请求体', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse({ success: true }));
    await syncApi.syncPull('remote');
    const init = expectCall(0, '/api/admin/sync/pull', 'POST');
    expect(init.body).toBe(JSON.stringify({ mode: 'remote' }));
  });

  it('getSyncStatus → GET /api/admin/sync/status', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse({ success: true, data: { enabled: false } }));
    const res = await syncApi.getSyncStatus();
    expectCall(0, '/api/admin/sync/status', 'GET');
    expect(res).toEqual({ success: true, data: { enabled: false } });
  });
});

describe('统一错误行为（client.ts 口径）', () => {
  beforeEach(() => {
    localStorage.setItem(AUTH.TOKEN, 'test-token');
  });

  it('非 2xx：提取错误壳 error 键，保留 HTTP 状态码', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse({ error: '配置保存失败' }, 500));
    await expect(network.updateNetworkConfig('default', { enabled: true })).rejects.toMatchObject({
      message: '配置保存失败',
      status: 500,
    });
  });

  it('非 2xx：无错误壳时回落 text 与状态码文案', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse('Bad Gateway', 502, 'text/plain'));
    await expect(network.restartNetwork()).rejects.toMatchObject({
      message: 'Bad Gateway',
      status: 502,
    });
  });

  it('fetch 失败：统一「网络连接失败」文案，不上抛 TypeError', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(network.getNetworkStatus()).rejects.toThrow('网络连接失败，请检查网络后重试');
  });

  it('204 空响应：解析为 null', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse(null, 204, ''));
    const res = await network.restartNetwork();
    expect(res).toBeNull();
  });
});

describe('401 走 auth-session 单点', () => {
  it('network 端点 401：清会话、跳登录页、抛 Unauthorized', async () => {
    localStorage.setItem(AUTH.TOKEN, 'test-token');
    localStorage.setItem(AUTH.EMAIL, 'admin@aigx.local');
    fetchMock.mockResolvedValueOnce(fakeResponse({ error: 'Unauthorized' }, 401));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(network.getNetworkStatus()).rejects.toThrow(new Error('Unauthorized'));
    expect(localStorage.getItem(AUTH.TOKEN)).toBeNull();
    expect(localStorage.getItem(AUTH.EMAIL)).toBeNull();
    expect(errSpy.mock.calls.some((call) => String(call[0]).includes('Not implemented: navigation'))).toBe(true);
  });

  it('sync 端点 401：同样清会话并跳登录页（两域共用单点）', async () => {
    localStorage.setItem(AUTH.TOKEN, 'test-token');
    fetchMock.mockResolvedValueOnce(fakeResponse({ error: 'Unauthorized' }, 401));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(syncApi.getSyncConfig()).rejects.toThrow(new Error('Unauthorized'));
    expect(localStorage.getItem(AUTH.TOKEN)).toBeNull();
    expect(errSpy.mock.calls.some((call) => String(call[0]).includes('Not implemented: navigation'))).toBe(true);
  });

  it('skipAuthRedirect 透传：401 不走登出，只按普通错误壳抛后端文案', async () => {
    localStorage.setItem(AUTH.TOKEN, 'test-token');
    fetchMock.mockResolvedValueOnce(fakeResponse({ error: '密码错误' }, 401));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      request('POST', '/api/auth/login', { password: 'x' }, { skipAuthRedirect: true }),
    ).rejects.toMatchObject({ message: '密码错误', status: 401 });
    expect(localStorage.getItem(AUTH.TOKEN)).toBe('test-token');
    expect(errSpy).not.toHaveBeenCalled();
  });
});
