import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  activateTaskPluginDraftVersion,
  deleteTaskPluginDraft,
  deleteTaskPluginDraftVersion,
  duplicateTaskJob,
  exportTaskJobTemplate,
  exportTaskPlugin,
  exportTaskPluginZip,
  getTaskJobsPayload,
  getTaskPluginDraft,
  getTaskPluginsPayload,
  importTaskPluginDraft,
  parseTaskPluginScript,
  patchTaskJob,
  patchTaskPlugin,
  patchTaskPluginEnabled,
  previewTaskCron,
  stopTaskJob,
  updateTaskPluginDraft,
  validateTaskJobTemplate,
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
    expect(parsed.drafts).toEqual([]);
    expect(parsed.installs).toEqual([]);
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

const draftRow = {
  id: 'draft-a', name: '草稿 A', description: '', version: '0.1.0', icon: '',
  defaultCron: '0 9 * * *', defaultTimezone: 'Asia/Shanghai', defaultTimeout: 60,
  domains: [], declaresNotify: false, declaresCaptcha: false, fields: [], actions: [],
  statusFields: [], enabled: false, notifyAllowed: false, captchaAllowed: false,
  source: 'draft', draft: true, approved: false, runnable: false, approvalRequired: true,
  revision: 1, activeVersion: '0.1.0',
  versions: [{ version: '0.1.0', revision: 1, active: true, sha256: 'ab', createdAt: 1, updatedAt: 2, updatedBy: 'admin' }],
  createdAt: 1, updatedAt: 2, updatedBy: 'admin',
};

const exportRow = {
  filename: 'draft-a-0.1.0.task-plugin.js', content: '/* script */', sha256: 'ab',
  version: '0.1.0', draft: true, approvalRequired: true, runnable: false,
};

const templateRow = {
  schema: 1, kind: 'aigx-schedule-template', pluginId: 'signin', pluginVersion: '1.0.0',
  cronExpression: '0 9 * * *', timezone: 'Asia/Shanghai', timeoutSeconds: 60,
};

describe('task plugin drafts and schedule template API', () => {
  it('parses task plugins through the read-only parse endpoint', async () => {
    const fetch = vi.fn().mockResolvedValue(envelope({ plugin: pluginRow, rawScript: '/* normalized */' }));
    vi.stubGlobal('fetch', fetch);
    const parsed = await parseTaskPluginScript('/* raw */');
    expect(parsed.plugin.id).toBe('signin');
    expect(parsed.rawScript).toBe('/* normalized */');
    expect(fetch).toHaveBeenCalledWith('/api/task-plugins/parse', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ rawScript: '/* raw */' }),
    }));
  });

  it('accepts the real /parse TaskPluginView payload that omits installed-runtime fields', async () => {
    // 线上 POST /api/task-plugins/parse 真实响应：只含头部字段，没有 runtimeReady / archiveSha256 等安装态字段
    const headerOnly = {
      actions: [{ attachToField: null, confirm: null, cooldownSeconds: null, id: 'run', label: 'Run', placement: 'footer', variant: 'outline' }],
      declaresCaptcha: false, declaresNotify: false, defaultCron: '0 9 * * *', defaultTimeout: 30,
      defaultTimezone: 'Asia/Shanghai', description: '', domains: ['example.com'],
      fields: [{ key: 'account', label: 'Account', type: 'text', required: true, secret: false }],
      icon: '', id: 'login-checkin-demo', name: 'Demo', statusFields: [], version: '0.1.0',
    };
    const fetch = vi.fn().mockResolvedValue(envelope({ plugin: headerOnly, rawScript: '/* normalized */' }));
    vi.stubGlobal('fetch', fetch);
    const parsed = await parseTaskPluginScript('/* raw */');
    expect(parsed.plugin.id).toBe('login-checkin-demo');
    expect(parsed.plugin.runtimeReady).toBe(false);
    expect(parsed.rawScript).toBe('/* normalized */');
  });

  it('imports, edits, activates and deletes drafts through draft endpoints', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(envelope({ plugin: draftRow, draft: true, approvalRequired: true, runnable: false }))
      .mockResolvedValueOnce(envelope({ plugin: { ...draftRow, revision: 2 }, draft: true, approvalRequired: true, runnable: false }))
      .mockResolvedValueOnce(envelope({ draft: { ...draftRow, rawScript: '/* raw */' } }))
      .mockResolvedValueOnce(envelope({ plugin: draftRow, draft: true, approvalRequired: true, runnable: false }))
      .mockResolvedValueOnce(envelope({ deleted: 'draft-a', draft: true }));
    vi.stubGlobal('fetch', fetch);

    const imported = await importTaskPluginDraft('/* raw */');
    expect(imported.draft).toBe(true);
    const updated = await updateTaskPluginDraft('draft-a', '/* raw 2 */', 1);
    expect(updated.revision).toBe(2);
    const detail = await getTaskPluginDraft('draft-a');
    expect(detail.rawScript).toBe('/* raw */');
    const activated = await activateTaskPluginDraftVersion('draft-a', '0.1.0');
    expect(activated.approved).toBe(false);
    await deleteTaskPluginDraft('draft-a');

    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/task-plugins/import',
      '/api/task-plugins/draft-a',
      '/api/task-plugins/draft-a/draft',
      '/api/task-plugins/draft-a/versions/0.1.0/activate',
      '/api/task-plugins/draft-a',
    ]);
    expect(fetch.mock.calls[1][1]).toMatchObject({
      method: 'PUT', body: JSON.stringify({ rawScript: '/* raw 2 */', expectedRevision: 1 }),
    });
  });

  it('surfaces 409 conflicts from draft edits with the backend message', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(
      { success: false, error: '草稿版本已变化，请刷新后重试' },
      { status: 409 },
    ));
    vi.stubGlobal('fetch', fetch);
    await expect(updateTaskPluginDraft('draft-a', '/* raw */', 1)).rejects.toMatchObject({
      message: '草稿版本已变化，请刷新后重试',
      status: 409,
    });
  });

  it('binds JS and ZIP requests to the requested origin and version', async () => {
    const zip = { filename: 'daily.zip', version: '1+1', zipBase64: 'UEsDBBQ=', size: 5, draft: true };
    const fetch = vi.fn()
      .mockResolvedValueOnce(envelope({ ...exportRow, draft: false }))
      .mockResolvedValueOnce(envelope(zip));
    vi.stubGlobal('fetch', fetch);
    await expect(exportTaskPlugin('daily', '0.1.0', 'installed')).resolves.toMatchObject({ draft: false });
    await expect(exportTaskPluginZip('daily', '1+1', undefined, 'draft')).resolves.toEqual(zip);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/task-plugins/daily/export?version=0.1.0&draft=false',
      '/api/task-plugins/daily/export-zip?version=1%2B1&draft=true',
    ]);
  });

  it('rejects ambiguous, stale, or wrong-origin export responses', async () => {
    const zip = { filename: 'daily.zip', version: '1', zipBase64: 'UEsDBBQ=', size: 5 };
    const fetch = vi.fn()
      .mockResolvedValueOnce(envelope(exportRow))
      .mockResolvedValueOnce(envelope(zip))
      .mockResolvedValueOnce(envelope({ ...zip, draft: false }))
      .mockResolvedValueOnce(envelope({ ...zip, draft: true, version: '2' }))
      .mockResolvedValueOnce(envelope({ ...zip, draft: true, size: 0 }));
    vi.stubGlobal('fetch', fetch);
    await expect(exportTaskPlugin('daily', '0.1.0', 'installed')).rejects.toThrow('Invalid task plugin export response');
    for (let i = 0; i < 4; ++i) {
      await expect(exportTaskPluginZip('daily', '1', undefined, 'draft')).rejects.toThrow('Invalid task plugin zip export response');
    }
  });

  it('exports a draft version and deletes a single version', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(envelope(exportRow))
      .mockResolvedValueOnce(envelope({ plugin: draftRow, draft: true, approvalRequired: true, runnable: false }));
    vi.stubGlobal('fetch', fetch);
    const exported = await exportTaskPlugin('draft-a', '0.1.0');
    expect(exported).toMatchObject({ filename: 'draft-a-0.1.0.task-plugin.js', draft: true, runnable: false });
    await deleteTaskPluginDraftVersion('draft-a', '0.1.0');
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/task-plugins/draft-a/export?version=0.1.0',
      '/api/task-plugins/draft-a/versions/0.1.0',
    ]);
    expect(fetch.mock.calls[1][1]).toMatchObject({ method: 'DELETE' });
  });

  it('reads the plugins payload drafts and installs', async () => {
    const fetch = vi.fn().mockResolvedValue(envelope({
      plugins: [pluginRow],
      drafts: [draftRow],
      installs: [{
        pluginId: 'signin', state: 'disabled', disabled: true, activeVersion: '1.0.0', installedVersions: ['1.0.0'],
      }],
      store: [], updates: [], proxy_supported: false,
    }));
    vi.stubGlobal('fetch', fetch);
    const parsed = await getTaskPluginsPayload();
    expect(parsed.drafts[0]).toMatchObject({ id: 'draft-a', draft: true, runnable: false });
    expect(parsed.installs[0]).toMatchObject({ pluginId: 'signin', state: 'disabled' });
  });

  it('rejects drafts that claim to be runnable', async () => {
    const fetch = vi.fn().mockResolvedValue(envelope({
      plugins: [], drafts: [{ ...draftRow, runnable: true }], installs: [], store: [], updates: [],
    }));
    vi.stubGlobal('fetch', fetch);
    await expect(getTaskPluginsPayload()).rejects.toThrow('Invalid task plugin drafts');
  });

  it('exports and validates schedule templates through job endpoints', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(envelope({ filename: 'schedule-template-signin.json', content: '{}', template: templateRow }))
      .mockResolvedValueOnce(envelope({
        valid: true,
        template: templateRow,
        plugin: { pluginId: 'signin', available: true, state: 'ready', runtimeReady: true, version: '1.0.0' },
        versionMismatch: false,
        draft: { pluginId: 'signin', cronExpression: '0 9 * * *', timezone: 'Asia/Shanghai', timeoutSeconds: 60, enabled: false },
      }));
    vi.stubGlobal('fetch', fetch);
    const exported = await exportTaskJobTemplate('job-1');
    expect(exported.filename).toBe('schedule-template-signin.json');
    const validated = await validateTaskJobTemplate({ pluginId: 'signin', cronExpression: '0 9 * * *' });
    expect(validated).toMatchObject({
      valid: true,
      versionMismatch: false,
      plugin: { state: 'ready', available: true },
    });
    expect(validated.draft.enabled).toBe(false);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/task-jobs/job-1/template',
      '/api/task-jobs/template/validate',
    ]);
  });

  it('patches task plugin enabled state via PATCH and surfaces backend refusal', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(envelope({
      plugin: { ...pluginRow, enabled: false },
    }));
    vi.stubGlobal('fetch', fetch);
    const patched = await patchTaskPluginEnabled('signin', false);
    expect(patched.enabled).toBe(false);
    expect(fetch).toHaveBeenCalledWith('/api/task-plugins/signin', expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    }));

    fetch.mockResolvedValueOnce(envelope({
      plugin: { ...pluginRow, enabled: true },
    }));
    const enabledBack = await patchTaskPlugin('signin', { enabled: true });
    expect(enabledBack.enabled).toBe(true);

    fetch.mockResolvedValueOnce(Response.json(
      { success: false, error: '草稿未经插件中心审批安装，不能通过启停开关启用' },
      { status: 400 },
    ));
    await expect(patchTaskPluginEnabled('draft-a', true)).rejects.toMatchObject({ status: 400 });
  });
});
