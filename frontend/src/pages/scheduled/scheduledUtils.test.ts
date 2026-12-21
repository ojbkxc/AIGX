import { describe, expect, it } from 'vitest';
import type { TaskJob, TaskPlugin } from '../../api/taskPlugins';
import {
  TASK_CRON_PRESETS,
  TASK_TIMEZONES,
  createDraftFromJob,
  createDraftFromPlugin,
  errorMessageOf,
  filterPluginsByQuery,
  filterPluginsByStatus,
  filterScheduledJobs,
  formatTaskDateTime,
  formatTaskDuration,
  jobInputFromDraft,
  jobStatusKind,
  parseScheduledTab,
  parseTaskScheduleTemplate,
  scheduleDraftFromTemplate,
  taskScheduleTemplate,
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

  it('maps job and run status kinds', () => {
    expect(jobStatusKind('running')).toBe('running');
    expect(jobStatusKind('success')).toBe('success');
    expect(jobStatusKind('succeeded')).toBe('success');
    expect(jobStatusKind('uncertain')).toBe('failed');
    expect(jobStatusKind('error')).toBe('failed');
    expect(jobStatusKind(null)).toBe('none');
    expect(runStatusKind('running')).toBe('running');
    expect(runStatusKind('uncertain')).toBe('failed');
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

  it('filters jobs by plugin and keyword', () => {
    const map = new Map(plugins.map((item) => [item.id, item] as const));
    const jobs = [
      job({ id: 'j1', name: '早间签到', pluginId: 'a' }),
      job({ id: 'j2', name: '页面监控', pluginId: 'b', cronExpression: '*/30 * * * *' }),
    ];
    expect(filterScheduledJobs(jobs, map, '', 'all').map((j) => j.id)).toEqual(['j1', 'j2']);
    expect(filterScheduledJobs(jobs, map, '', 'b').map((j) => j.id)).toEqual(['j2']);
    expect(filterScheduledJobs(jobs, map, '签到', 'all').map((j) => j.id)).toEqual(['j1']);
    expect(filterScheduledJobs(jobs, map, '30', 'all').map((j) => j.id)).toEqual(['j2']);
  });

  it('counts plugin tab buckets and filters by status/query', () => {
    const counts = pluginTabCounts(plugins, [], []);
    expect(counts).toEqual({ all: 2, installed: 2, missing: 0, updatable: 0 });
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

  it('extracts error messages with a fallback', () => {
    expect(errorMessageOf(new Error('boom'))).toBe('boom');
    expect(errorMessageOf({ message: '  ' })).toBe('操作失败，请稍后重试。');
    expect(errorMessageOf('nope')).toBe('操作失败，请稍后重试。');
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
