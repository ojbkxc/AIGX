import { beforeEach, describe, expect, it, vi } from 'vitest';

const clientMock = vi.hoisted(() => ({
  request: vi.fn(),
}));
vi.mock('../client', () => ({
  API_BASE: '/api',
  authHeaders: () => ({}),
  buildQuery: () => '',
  request: clientMock.request,
}));
vi.mock('../auth-session', () => ({ handleUnauthorized: vi.fn() }));
vi.mock('../stream', () => ({ testChannelChatStream: vi.fn() }));

import { endpoints } from './routing';

describe('getRoutingWorkspace in-flight dedup (A2A v3.7.5 bridge parity)', () => {
  beforeEach(() => clientMock.request.mockReset());

  it('shares one pending request per model and fetches fresh after settle', async () => {
    let resolveReq: ((value: unknown) => void) | undefined;
    clientMock.request.mockImplementationOnce(
      () => new Promise((resolve) => { resolveReq = resolve; }),
    );
    const a = endpoints.getRoutingWorkspace('glm-4.6');
    const b = endpoints.getRoutingWorkspace('glm-4.6');
    expect(a).toBe(b);
    expect(clientMock.request).toHaveBeenCalledTimes(1);
    expect(clientMock.request).toHaveBeenCalledWith('GET', '/api/routing/workspace?model=glm-4.6');

    resolveReq?.({ success: true, data: { model: 'glm-4.6' } });
    await expect(a).resolves.toEqual({ success: true, data: { model: 'glm-4.6' } });

    // 落定后不缓存结果：再次拉取发出新请求；不同 model 不共享
    clientMock.request.mockResolvedValue({ success: true, data: { model: 'glm-4.6' } });
    await endpoints.getRoutingWorkspace('glm-4.6');
    expect(clientMock.request).toHaveBeenCalledTimes(2);
    await endpoints.getRoutingWorkspace('other');
    expect(clientMock.request).toHaveBeenCalledTimes(3);
  });

  it('clears in-flight entry on rejection so retries are not poisoned', async () => {
    clientMock.request.mockRejectedValueOnce(new Error('network down'));
    const a = endpoints.getRoutingWorkspace();
    const b = endpoints.getRoutingWorkspace();
    expect(a).toBe(b);
    await expect(a).rejects.toThrow('network down');
    expect(clientMock.request).toHaveBeenCalledTimes(1);

    clientMock.request.mockResolvedValueOnce({ success: true, data: {} });
    await expect(endpoints.getRoutingWorkspace()).resolves.toEqual({ success: true, data: {} });
    expect(clientMock.request).toHaveBeenCalledTimes(2);
  });
});
