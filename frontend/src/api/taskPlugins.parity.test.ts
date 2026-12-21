import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  duplicateTaskJob,
  getTaskJobsPayload,
  getTaskPluginsPayload,
  patchTaskJob,
  previewTaskCron,
  stopTaskJob,
} from './taskPlugins';

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem('token');
});

function envelope(data: unknown) {
  return Response.json({ success: true, data });
}

const pluginRow = {
  id: 'signin', name: '签到', description: '', version: '1.0.0', icon: '',
  defaultCron: '0 9 * * *', defaultTimezone: 'Asia/Shanghai', defaultTimeout: 60,
  domains: [], declaresNotify: true, declaresCaptcha: false, fields: [], actions: [],
  statusFields: [], archiveSha256: 'aa', moduleSha256: 'bb', runtimeReady: true,
  notifyChannel: 'not_configured', captchaChannel: 'not_configured',
  enabled: true, notifyAllowed: false, captchaAllowed: false,
};

const jobRow = {
  id: 'job-1', pluginId: 'signin', name: '早间签到', cronExpression: '0 9 * * *',
  timezone: 'Asia/Shanghai', timeoutSeconds: 60, proxyId: '', enabled: true,
  values: {}, savedSecrets: {}, statusSummary: {}, nextRunAt: null, lastRunAt: null,
  lastStatus: null, lastDurationMs: null, lastError: null, createdAt: 1, updatedAt: 2,
};

describe('taskPlugins A2A parity API', () => {
  it('reads the full task-plugins payload with honest empty store/updates', async () => {
    const fetch = vi.fn().mockResolvedValue(envelope({
      plugins: [pluginRow], store: [], updates: [], proxy_supported: false,
    }));
    vi.stubGlobal('fetch', fetch);
    const parsed = await getTaskPluginsPayload();
    expect(parsed.plugins[0]).toMatchObject({ id: 'signin', enabled: true, notifyAllowed: false });
    expect(parsed.store).toEqual([]);
    expect(parsed.updates).toEqual([]);
    expect(parsed.proxySupported).toBe(false);
    expect(fetch).toHaveBeenCalledWith('/api/task-plugins', expect.objectContaining({ method: 'GET' }));
  });

  it('reads jobs with proxies and proxy_supported', async () => {
    const fetch = vi.fn().mockResolvedValue(envelope({ jobs: [jobRow], proxies: [], proxy_supported: false }));
    vi.stubGlobal('fetch', fetch);
    const parsed = await getTaskJobsPayload();
    expect(parsed.jobs[0]).toMatchObject({ id: 'job-1', proxyId: '' });
    expect(parsed.proxies).toEqual([]);
    expect(parsed.proxySupported).toBe(false);
  });

  it('previews cron and keeps valid:false as a normal result', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(envelope({ valid: true, nextRunAt: 1700000000000, nextRuns: [1700000000000] }))
      .mockResolvedValueOnce(envelope({ valid: false, error: '定时表达式格式有误' }));
    vi.stubGlobal('fetch', fetch);
    const ok = await previewTaskCron('0 9 * * *', 'Asia/Shanghai');
    expect(ok).toMatchObject({ valid: true, nextRunAt: 1700000000000 });
    const bad = await previewTaskCron('nope', 'Asia/Shanghai');
    expect(bad).toEqual({ valid: false, nextRunAt: null, nextRuns: undefined, error: '定时表达式格式有误' });
    expect(fetch).toHaveBeenCalledWith('/api/task-jobs/cron-preview', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ cronExpression: '0 9 * * *', timezone: 'Asia/Shanghai' }),
    }));
  });

  it('patches enabled/proxyId, stops and duplicates through A2A paths', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(envelope({ job: { ...jobRow, enabled: false } }))
      .mockResolvedValueOnce(envelope({ stopped: true }))
      .mockResolvedValueOnce(envelope({ job: { ...jobRow, id: 'job-2' } }));
    vi.stubGlobal('fetch', fetch);
    const patched = await patchTaskJob('job-1', { enabled: false });
    expect(patched.enabled).toBe(false);
    await stopTaskJob('job-1');
    const copy = await duplicateTaskJob('job-1');
    expect(copy.id).toBe('job-2');
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/task-jobs/job-1',
      '/api/task-jobs/job-1/stop',
      '/api/task-jobs/job-1/duplicate',
    ]);
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'PATCH', body: JSON.stringify({ enabled: false }) });
    expect(fetch.mock.calls[1][1]).toMatchObject({ method: 'POST' });
    expect(fetch.mock.calls[2][1]).toMatchObject({ method: 'POST' });
  });
});
