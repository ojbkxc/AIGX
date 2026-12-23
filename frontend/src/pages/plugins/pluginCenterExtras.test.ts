/**
 * 插件中心新增接口的客户端契约测试：
 *  - refreshAllPluginSources（POST /api/plugins/sources/refresh）逐源结果；
 *  - checkInstalledScriptUpdates（POST /api/plugins/scripts/update-check）逐脚本评估；
 *  - request() 透传机器可读 `code`（例如 unsigned_acknowledgement_required）。
 * 只校验传输与形状：失败源必须如实返回，不得被折叠成「全部成功」。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../api/auth-session', () => ({
  authHeaders: () => ({ Authorization: 'Bearer test' }),
  handleUnauthorized: () => undefined,
}));

import { refreshAllPluginSources } from '../../api/pluginCenter';
import { checkInstalledScriptUpdates } from '../../api/taskPlugins';
import { request } from '../../api/client';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('refreshAllPluginSources', () => {
  it('returns per-source results and keeps real failures visible', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      success: true,
      data: {
        mode: 'plugin_source_catalog_snapshot',
        install_approved: false,
        runtime_authorized: false,
        refreshed: 1,
        failed: 1,
        results: [
          { id: 'custom', ok: true, revision: 2, snapshot_revision: 2 },
          { id: 'a2a-official', ok: false, status: 409, error: 'Source revision conflict' },
        ],
      },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const summary = await refreshAllPluginSources(new AbortController().signal);

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/plugins/sources/refresh',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(summary.refreshed).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.results[0]).toMatchObject({ id: 'custom', ok: true, revision: 2 });
    expect(summary.results[1]).toMatchObject({ id: 'a2a-official', ok: false, status: 409 });
    expect(summary.results[1].error).toBe('Source revision conflict');
  });

  it('rejects a malformed refresh row instead of inventing success', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      success: true,
      data: {
        mode: 'plugin_source_catalog_snapshot',
        install_approved: false,
        runtime_authorized: false,
        refreshed: 1,
        failed: 0,
        results: [{ id: 'custom' }],
      },
    })));
    await expect(refreshAllPluginSources(new AbortController().signal)).rejects.toThrow();
  });
});

describe('checkInstalledScriptUpdates', () => {
  it('normalizes outcomes including per-script errors', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      success: true,
      data: {
        outcomes: [
          {
            id: 'ai-status-watch', name: 'AI Status Watch', current: '1.0.0', latest: '1.1.0',
            source_label: 'a2a-community', available: true, error: null,
          },
          {
            id: 'stale', name: 'Stale', current: '2.0.0', latest: '2.0.0',
            source_label: '', available: false, error: 'snapshot_stale',
          },
        ],
      },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const outcomes = await checkInstalledScriptUpdates();

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/plugins/scripts/update-check',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(outcomes).toHaveLength(2);
    expect(outcomes[0]).toMatchObject({ id: 'ai-status-watch', available: true, sourceLabel: 'a2a-community' });
    expect(outcomes[1]).toMatchObject({ id: 'stale', available: false, error: 'snapshot_stale' });
  });

  it('rejects rows missing required fields', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      success: true,
      data: { outcomes: [{ id: 'x' }] },
    })));
    await expect(checkInstalledScriptUpdates()).rejects.toThrow();
  });
});

describe('request() error code propagation', () => {
  it('exposes nested machine-readable code alongside status', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      success: false,
      error: { message: 'Unsigned plugin package requires explicit acknowledgement', code: 'unsigned_acknowledgement_required' },
    }, 409)));

    await expect(request('POST', '/api/plugins/installs/x/approve', {})).rejects.toMatchObject({
      status: 409,
      code: 'unsigned_acknowledgement_required',
    });
  });

  it('keeps code undefined when the body has none', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: false, error: 'plain' }, 500)));
    const error = await request('GET', '/api/plugins/installs').catch((cause: unknown) => cause);
    expect(error).toMatchObject({ status: 500 });
    expect((error as { code?: unknown }).code).toBeUndefined();
  });
});
