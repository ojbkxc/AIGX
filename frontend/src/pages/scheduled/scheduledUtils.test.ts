import { describe, expect, it } from 'vitest';
import type { TaskJob, TaskPlugin, TaskPluginDraft, TaskPluginInstallState } from '../../api/taskPlugins';
import {
  TASK_CRON_PRESETS,
  TASK_TIMEZONES,
  availabilityReason,
  createDraftFromJob,
  createDraftFromPlugin,
  createDraftFromTemplate,
  scheduleDraftFromTemplate,
  parseTaskScheduleTemplate,
  taskScheduleTemplate,
  filterDraftsByQuery,
  pluginAvailabilityOf,
  errorMessageOf,
  filterPluginsByQuery,
  filterPluginsByStatus,
  filterScheduledJobs,
  formatTaskDateTime,
  formatTaskDuration,
  jobInputFromDraft,
  jobStatusKind,
  parseScheduledTab,
  pluginTabCounts,
  runStatusKind,
  runTriggerLabel,
  tabParams,
} from './scheduledUtils';

const field = (overrides: Partial<TaskPlugin['fields'][number]> & { key: string; type: string }) => ({
  label: overrides.key,
  placeholder: '',
  description: '',
  required: false,
  secret: false,
  group: 'basic',
  defaultValue: null,
  min: null,
  max: null,
  unit: '',
  options: [],
  when: null,
  ...overrides,
});

const plugin = (overrides: Partial<TaskPlugin> & { id: string }): TaskPlugin => ({
  name: overrides.id,
  description: '',
  version: '1.0.0',
  icon: '',
  defaultCron: '0 9 * * *',
  defaultTimezone: 'Asia/Shanghai',
  defaultTimeout: 60,
  domains: [],
  declaresNotify: false,
  declaresCaptcha: false,
  fields: [],
  actions: [],
  statusFields: [],
  archiveSha256: 'aa',
  moduleSha256: 'bb',
  runtimeReady: true,
  notifyChannel: 'not_configured',
  captchaChannel: 'not_configured',
  ...overrides,
});

const job = (overrides: Partial<TaskJob> & { id: string }): TaskJob => ({
  pluginId: 'p1',
  name: overrides.id,
  cronExpression: '0 9 * * *',
  timezone: 'Asia/Shanghai',
  timeoutSeconds: 60,
  proxyId: '',
  enabled: true,
  values: {},
  savedSecrets: {},
  statusSummary: {},
  nextRunAt: null,
  lastRunAt: null,
  lastStatus: null,
  lastDurationMs: null,
  lastError: null,
  createdAt: 1,
  updatedAt: 2,
  ...overrides,
});

describe('format helpers', () => {
  it('formats date time with 24h clock and an em dash for missing values', () => {
    expect(formatTaskDateTime(null)).toBe('—');
    expect(formatTaskDateTime(Number.NaN)).toBe('—');
    const text = formatTaskDateTime(1_700_000_000_000, 'en-US');
    expect(text).toMatch(/\d{2}\/\d{2}/);
    expect(text).toMatch(/\d{2}:\d{2}:\d{2}/);
  });

  it('formats duration like A2A (<1s as ms, else 0.1s)', () => {
    expect(formatTaskDuration(null)).toBe('');
    expect(formatTaskDuration(250)).toBe('250ms');
    expect(formatTaskDuration(1500)).toBe('1.5s');
  });

  it('maps job and run status kinds, separating stopped from uncertain', () => {
    expect(jobStatusKind('running')).toBe('running');
    expect(jobStatusKind('success')).toBe('success');
    expect(jobStatusKind('succeeded')).toBe('success');
    expect(jobStatusKind('uncertain')).toBe('uncertain');
    expect(jobStatusKind('uncertain', 'interrupted')).toBe('uncertain');
    expect(jobStatusKind('uncertain', 'cancelled')).toBe('stopped');
    expect(jobStatusKind('error')).toBe('failed');
    expect(jobStatusKind(null)).toBe('none');
    expect(runStatusKind('running')).toBe('running');
    expect(runStatusKind('uncertain')).toBe('uncertain');
    expect(runStatusKind('uncertain', 'cancelled')).toBe('stopped');
    expect(runStatusKind('failed')).toBe('failed');
    expect(runTriggerLabel('schedule', '定时')).toBe('定时触发');
    expect(runTriggerLabel('manual', '手动')).toBe('手动运行');
    expect(runTriggerLabel('action', '按钮 · Echo')).toBe('按钮 · Echo');
    expect(runTriggerLabel('action', '')).toBe('按钮操作');
  });
});

describe('drafts and payloads', () => {
  it('creates a draft from a plugin with defaults and non-secret fields', () => {
    const draft = createDraftFromPlugin(plugin({
      id: 'signin',
      name: '签到',
      defaultCron: '',
      defaultTimezone: '',
      defaultTimeout: 0,
      fields: [
        field({ key: 'account', type: 'text', defaultValue: 'alice' }),
        field({ key: 'pass', type: 'password', secret: true, defaultValue: 'x' }),
      ],
    }));
    expect(draft.id).toBeNull();
    expect(draft.cronExpression).toBe('0 9 * * *');
    expect(draft.timezone).toBe('Asia/Shanghai');
    expect(draft.timeoutSeconds).toBe(60);
    expect(draft.enabled).toBe(true);
    expect(draft.values).toEqual({ account: 'alice' });
    expect(draft.proxyId).toBe('');
  });

  it('creates a draft from a job without leaking stored secrets', () => {
    const draft = createDraftFromJob(
      job({
        id: 'j1',
        values: { account: 'alice', pass: 'should-drop' },
        savedSecrets: { pass: true },
        statusSummary: { count: '2' },
      }),
      plugin({
        id: 'p1',
        fields: [field({ key: 'account', type: 'text' }), field({ key: 'pass', type: 'password', secret: true })],
      }),
    );
    expect(draft.id).toBe('j1');
    expect(draft.values.account).toBe('alice');
    expect(draft.values.pass).toBeUndefined();
    expect(draft.savedSecrets).toEqual({ pass: true });
    expect(draft.statusSummary).toEqual({ count: '2' });
  });

  it('builds the A2A job input, keeping secrets out of values and empty proxyId', () => {
    const fields = [
      field({ key: 'account', type: 'text' }),
      field({ key: 'pass', type: 'password', secret: true }),
    ];
    const input = jobInputFromDraft(
      {
        id: 'j1',
        pluginId: 'p1',
        name: '  ',
        cronExpression: ' 0 8 * * * ',
        timezone: '',
        timeoutSeconds: 0,
        proxyId: '',
        enabled: false,
        values: { account: 'alice', pass: '' },
        savedSecrets: {},
        clearSecrets: ['pass', 'not-secret'],
        statusSummary: {},
      },
      plugin({ id: 'p1', name: '每日签到', fields }),
    );
    expect(input.pluginId).toBe('p1');
    expect(input.name).toBe('每日签到');
    expect(input.cronExpression).toBe('0 8 * * *');
    expect(input.timezone).toBe('Asia/Shanghai');
    expect(input.timeoutSeconds).toBe(60);
    expect(input.enabled).toBe(false);
    expect(input.proxyId).toBe('');
    expect(input.values).toEqual({ account: 'alice' });
    expect(input.clearSecrets).toEqual(['pass']);
  });
});

describe('filters and counts', () => {
  const plugins = [plugin({ id: 'a', name: '签到 A' }), plugin({ id: 'b', name: '监控 B' })];

  it('filters jobs by plugin, status and keyword', () => {
    const map = new Map(plugins.map((item) => [item.id, item] as const));
    const jobs = [
      job({ id: 'j1', name: '早间签到', pluginId: 'a', enabled: true, lastStatus: 'success' }),
      job({ id: 'j2', name: '页面监控', pluginId: 'b', cronExpression: '*/30 * * * *', enabled: false, lastStatus: 'failed' }),
      job({ id: 'j3', name: '中断任务', pluginId: 'a', enabled: true, lastStatus: 'uncertain', lastFailureCode: 'interrupted' }),
      job({ id: 'j4', name: '停止任务', pluginId: 'a', enabled: false, lastStatus: 'uncertain', lastFailureCode: 'cancelled' }),
    ];
    expect(filterScheduledJobs(jobs, map, '', 'all').map((j) => j.id)).toEqual(['j1', 'j2', 'j3', 'j4']);
    expect(filterScheduledJobs(jobs, map, '', 'b').map((j) => j.id)).toEqual(['j2']);
    expect(filterScheduledJobs(jobs, map, '早间', 'all').map((j) => j.id)).toEqual(['j1']);
    expect(filterScheduledJobs(jobs, map, '签到', 'all').map((j) => j.id)).toEqual(['j1', 'j3', 'j4']);
    expect(filterScheduledJobs(jobs, map, '30', 'all').map((j) => j.id)).toEqual(['j2']);
    expect(filterScheduledJobs(jobs, map, '', 'all', 'enabled').map((j) => j.id)).toEqual(['j1', 'j3']);
    expect(filterScheduledJobs(jobs, map, '', 'all', 'disabled').map((j) => j.id)).toEqual(['j2', 'j4']);
    expect(filterScheduledJobs(jobs, map, '', 'all', 'error').map((j) => j.id)).toEqual(['j2', 'j3']);
  });

  it('counts plugin tab buckets (including drafts in all) and filters by status/query', () => {
    const counts = pluginTabCounts(plugins, [], [], [{ id: 'd1' }]);
    expect(counts).toEqual({ all: 3, installed: 2, missing: 0, updatable: 0 });
    expect(pluginTabCounts(plugins, [], [])).toEqual({ all: 2, installed: 2, missing: 0, updatable: 0 });
    expect(filterPluginsByStatus(plugins, [], 'all')).toHaveLength(2);
    expect(filterPluginsByStatus(plugins, [], 'missing')).toHaveLength(0);
    expect(filterPluginsByStatus(plugins, [], 'updatable')).toHaveLength(0);
    expect(filterPluginsByQuery(plugins, '监控').map((p) => p.id)).toEqual(['b']);
    expect(filterPluginsByQuery(plugins, '  ')).toHaveLength(2);
  });

  it('parses tabs and syncs URL params', () => {
    expect(parseScheduledTab('plugins')).toBe('plugins');
    expect(parseScheduledTab('jobs')).toBe('jobs');
    expect(parseScheduledTab('bogus')).toBe('jobs');
    expect(parseScheduledTab(null)).toBe('jobs');
    expect(tabParams(new URLSearchParams('tab=plugins&x=1'), 'jobs').toString()).toBe('x=1');
    expect(tabParams(new URLSearchParams(''), 'plugins').toString()).toBe('tab=plugins');
  });

  it('exposes A2A cron presets and timezones', () => {
    expect(TASK_CRON_PRESETS.map((item) => item.cron)).toEqual(['0 9 * * *', '5 0 * * *', '0 * * * *', '*/15 * * * *']);
    expect(TASK_TIMEZONES[0]).toBe('Asia/Shanghai');
  });

  it('extracts error messages with a customizable fallback', () => {
    expect(errorMessageOf(new Error('boom'))).toBe('boom');
    expect(errorMessageOf({ message: '  ' })).toBe('操作失败，请稍后重试。');
    expect(errorMessageOf('nope')).toBe('操作失败，请稍后重试。');
    expect(errorMessageOf('nope', 'fallback')).toBe('fallback');
  });

  it('uses custom untitled label when draft name and plugin are empty', () => {
    const input = jobInputFromDraft(
      {
        id: null,
        pluginId: 'p1',
        name: '   ',
        cronExpression: '0 9 * * *',
        timezone: 'Asia/Shanghai',
        timeoutSeconds: 60,
        proxyId: '',
        enabled: true,
        values: {},
        savedSecrets: {},
        clearSecrets: [],
        statusSummary: {},
      },
      undefined,
      'Untitled',
    );
    expect(input.name).toBe('Untitled');
  });
});

const draft = (overrides: Partial<TaskPluginDraft> & { id: string }): TaskPluginDraft => ({
  name: overrides.id,
  description: '',
  version: '0.1.0',
  icon: '',
  defaultCron: '0 9 * * *',
  defaultTimezone: 'Asia/Shanghai',
  defaultTimeout: 60,
  domains: [],
  declaresNotify: false,
  declaresCaptcha: false,
  fields: [],
  actions: [],
  statusFields: [],
  enabled: false,
  notifyAllowed: false,
  captchaAllowed: false,
  source: 'draft',
  draft: true,
  approved: false,
  runnable: false,
  approvalRequired: true,
  revision: 1,
  activeVersion: '0.1.0',
  versions: [{
    version: '0.1.0', revision: 1, active: true, sha256: 'ab', createdAt: 1, updatedAt: 2, updatedBy: 'admin',
  }],
  createdAt: 1,
  updatedAt: 2,
  updatedBy: 'admin',
  ...overrides,
});

const install = (overrides: Partial<TaskPluginInstallState> & { pluginId: string }): TaskPluginInstallState => ({
  state: 'enabled',
  disabled: false,
  activeVersion: '1.0.0',
  installedVersions: ['1.0.0'],
  ...overrides,
});

describe('plugin availability and schedule templates', () => {
  it('distinguishes not_installed / disabled / runner_not_ready / ready without heuristics', () => {
    const readyPlugin = plugin({ id: 'ready', runtimeReady: true });
    const notReadyPlugin = plugin({ id: 'slow', runtimeReady: false });
    const map = new Map([readyPlugin, notReadyPlugin].map((item) => [item.id, item] as const));
    const installs = [
      install({ pluginId: 'stopped', state: 'disabled', disabled: true }),
      install({ pluginId: 'approved-only', state: 'approved' }),
      install({ pluginId: 'enabled-broken', state: 'enabled' }),
      install({ pluginId: 'removed', state: 'uninstalled' }),
    ];
    expect(pluginAvailabilityOf('ready', map, installs)).toBe('ready');
    expect(pluginAvailabilityOf('slow', map, installs)).toBe('runner_not_ready');
    expect(pluginAvailabilityOf('stopped', map, installs)).toBe('disabled');
    expect(pluginAvailabilityOf('approved-only', map, installs)).toBe('disabled');
    expect(pluginAvailabilityOf('enabled-broken', map, installs)).toBe('runner_not_ready');
    expect(pluginAvailabilityOf('removed', map, installs)).toBe('not_installed');
    expect(pluginAvailabilityOf('unknown', map, installs)).toBe('not_installed');
    expect(availabilityReason('not_installed')).toBe('插件未安装');
    expect(availabilityReason('disabled')).toBe('插件已停用');
    expect(availabilityReason('runner_not_ready')).toBe('运行器未就绪');
  });

  it('prefills a disabled draft from a schedule template and never enables it', () => {
    const target = plugin({
      id: 'signin',
      name: '每日签到',
      defaultCron: '0 9 * * *',
      defaultTimezone: 'Asia/Shanghai',
      defaultTimeout: 60,
      fields: [field({ key: 'account', type: 'text', defaultValue: 'alice' })],
    });
    const withPlugin = createDraftFromTemplate(
      { pluginId: 'signin', cronExpression: '0 8 * * *', timezone: 'UTC', timeoutSeconds: 90 },
      target,
    );
    expect(withPlugin.id).toBeNull();
    expect(withPlugin.pluginId).toBe('signin');
    expect(withPlugin.name).toBe('每日签到');
    expect(withPlugin.cronExpression).toBe('0 8 * * *');
    expect(withPlugin.timezone).toBe('UTC');
    expect(withPlugin.timeoutSeconds).toBe(90);
    expect(withPlugin.enabled).toBe(false);
    expect(withPlugin.values).toEqual({ account: 'alice' });

    const withoutPlugin = createDraftFromTemplate(
      { pluginId: 'gone', cronExpression: '5 0 * * *', timezone: 'Asia/Tokyo', timeoutSeconds: 30 },
      undefined,
    );
    expect(withoutPlugin.pluginId).toBe('gone');
    expect(withoutPlugin.name).toBe('gone');
    expect(withoutPlugin.enabled).toBe(false);
    expect(withoutPlugin.values).toEqual({});
  });

  it('filters disabled drafts by name/id/description', () => {
    const drafts = [
      draft({ id: 'draft-a', name: '签到草稿' }),
      draft({ id: 'draft-b', name: '监控草稿', description: '页面巡检' }),
    ];
    expect(filterDraftsByQuery(drafts, '').map((item) => item.id)).toEqual(['draft-a', 'draft-b']);
    expect(filterDraftsByQuery(drafts, '巡检').map((item) => item.id)).toEqual(['draft-b']);
    expect(filterDraftsByQuery(drafts, 'draft-a').map((item) => item.id)).toEqual(['draft-a']);
  });
});

it('exports only schedule fields and imports an exact installed plugin as disabled', () => {
  const entry = {
    pluginId: 'timer', cronExpression: '0 7 * * *', timezone: 'Asia/Shanghai', timeoutSeconds: 90,
    name: 'secret name', values: { token: 'secret token' }, savedSecrets: { token: true },
    proxyId: 'secret proxy', lastError: 'secret output',
  };
  const template = taskScheduleTemplate(entry);
  expect(template).toEqual({ schemaVersion: 1, kind: 'aigx.task-schedule', pluginId: 'timer',
    cronExpression: entry.cronExpression, timezone: entry.timezone, timeoutSeconds: entry.timeoutSeconds });
  const json = JSON.stringify(template);
  const installed = plugin({id: 'timer', enabled: true});
  expect(scheduleDraftFromTemplate(json, [installed])).toMatchObject({
    enabled: false, pluginId: 'timer', cronExpression: entry.cronExpression, savedSecrets: {},
  });
  expect(scheduleDraftFromTemplate(json, [{...installed, enabled: false}])).toBeNull();
  expect(scheduleDraftFromTemplate(json, [installed, installed])).toBeNull();
  expect(parseTaskScheduleTemplate(JSON.stringify({...template, values: entry.values}))).toBeNull();
  expect(parseTaskScheduleTemplate(JSON.stringify({...template, timeoutSeconds: 301}))).toBeNull();
});
