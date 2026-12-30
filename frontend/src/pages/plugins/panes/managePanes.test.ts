import { describe, expect, it } from 'vitest';
import type { TaskJob, TaskPlugin } from '../../../api/taskPlugins';
import {
  bucketOfSourceId,
  buildCollectorRows,
  buildScheduledJobRows,
  buildScheduledPluginRows,
  countCollectorSourceBuckets,
  countScheduled,
  filterCollectorRows,
  filterScheduledJobs,
  filterScheduledPlugins,
  jobStatusTone,
  includesQuery,
  runtimeTone,
  type CollectorCatalogEntry,
  type CollectorInstallEntry,
} from './managePanes';

const plugin = (overrides: Partial<TaskPlugin> & { id: string }): TaskPlugin => ({
  name: overrides.id,
  description: '',
  version: '1.0.0',
  icon: '',
  defaultCron: '0 8 * * *',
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
  notifyChannel: '',
  captchaChannel: '',
  ...overrides,
});

const job = (overrides: Partial<TaskJob> & { id: string }): TaskJob => ({
  pluginId: 'p1',
  name: overrides.id,
  cronExpression: '*/5 * * * *',
  timezone: 'Asia/Shanghai',
  timeoutSeconds: 30,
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

describe('scheduled rows', () => {
  it('counts jobs per plugin and keeps unknown plugin linkable', () => {
    const plugins = [plugin({ id: 'p1', name: '签到' }), plugin({ id: 'p2', runtimeReady: false })];
    const jobs = [job({ id: 'j1', pluginId: 'p1' }), job({ id: 'j2', pluginId: 'p1' }), job({ id: 'j3', pluginId: 'gone' })];
    const pluginRows = buildScheduledPluginRows(plugins, jobs);
    expect(pluginRows.map((row) => row.jobCount)).toEqual([2, 0]);
    const jobRows = buildScheduledJobRows(jobs, plugins);
    expect(jobRows.find((row) => row.job.id === 'j3')?.plugin).toBeNull();
    expect(jobRows.find((row) => row.job.id === 'j1')?.plugin?.name).toBe('签到');
  });

  it('filters by runtime readiness, enabled state and keyword', () => {
    const plugins = [plugin({ id: 'a', name: 'Alpha' }), plugin({ id: 'b', name: 'Beta', runtimeReady: false })];
    const pluginRows = buildScheduledPluginRows(plugins, []);
    expect(filterScheduledPlugins(pluginRows, { runtime: 'ready' }).map((row) => row.id)).toEqual(['a']);
    expect(filterScheduledPlugins(pluginRows, { runtime: 'not-ready' }).map((row) => row.id)).toEqual(['b']);
    expect(filterScheduledPlugins(pluginRows, { query: 'beta' }).map((row) => row.id)).toEqual(['b']);

    const jobRows = buildScheduledJobRows(
      [job({ id: 'on', enabled: true }), job({ id: 'off', enabled: false })],
      plugins,
    );
    expect(filterScheduledJobs(jobRows, { enabled: 'disabled' }).map((row) => row.job.id)).toEqual(['off']);
    expect(filterScheduledJobs(jobRows, { enabled: 'enabled' }).map((row) => row.job.id)).toEqual(['on']);
  });

  it('summarises counts honestly', () => {
    const counts = countScheduled(
      [plugin({ id: 'a' }), plugin({ id: 'b', runtimeReady: false })],
      [job({ id: 'j1', enabled: true }), job({ id: 'j2', enabled: false })],
    );
    expect(counts).toEqual({ plugins: 2, readyPlugins: 1, jobs: 2, enabledJobs: 1 });
  });

  it('maps tones without inventing availability', () => {
    expect(runtimeTone(true)).toBe('success');
    expect(runtimeTone(false)).toBe('warning');
    expect(jobStatusTone('running')).toBe('warning');
    expect(jobStatusTone('uncertain')).toBe('danger');
    expect(jobStatusTone(null)).toBe('neutral');
  });
});

const entry = (overrides: Partial<CollectorCatalogEntry> & { id: string }): CollectorCatalogEntry => ({
  key: `src:${overrides.id}`,
  sourceId: 'official',
  name: overrides.id,
  versions: ['1.0.0'],
  enabled: true,
  origin: 'catalog',
  ...overrides,
});

const install = (overrides: Partial<CollectorInstallEntry> & { pluginId: string }): CollectorInstallEntry => ({
  version: '1.0.0',
  sourceId: 'official',
  installed: true,
  active: false,
  ...overrides,
});

describe('collector rows', () => {
  it('merges duplicate ids, marks installed from installs, unknown when installs missing', () => {
    const rows = buildCollectorRows(
      [
        entry({ id: 'collect-a', sourceId: 'official' }),
        entry({ id: 'collect-a', sourceId: 'custom-x', versions: ['1.1.0'] }),
        entry({ id: 'collect-b' }),
      ],
      [install({ pluginId: 'collect-a', active: true })],
      true,
    );
    const a = rows.find((row) => row.id === 'collect-a')!;
    expect(a.sourceIds).toEqual(['custom-x', 'official']);
    expect([...a.versions].sort()).toEqual(['1.0.0', '1.1.0']);
    expect(a.installed).toBe(true);
    expect(a.active).toBe(true);
    expect(rows.find((row) => row.id === 'collect-b')?.installed).toBe(false);

    const unknown = buildCollectorRows([entry({ id: 'collect-c' })], [], false);
    expect(unknown[0].installed).toBeNull();
  });

  it('uses the installed source and version for identity rather than the first catalog alias', () => {
    const entries = [
      entry({ id: 'shared', sourceId: 'custom-x', name: 'Mirror', versions: ['1.0.0'] }),
      entry({ id: 'shared', sourceId: 'official', name: 'Publisher', versions: ['1.0.0'] }),
    ];
    const rows = buildCollectorRows(entries, [install({ pluginId: 'shared', active: true })], true);
    expect(rows[0].name).toBe('Publisher');
    expect(filterCollectorRows(rows, { source: 'custom' })).toHaveLength(0);
    expect(filterCollectorRows(rows, { source: 'official' })).toHaveLength(1);
    expect(countCollectorSourceBuckets(rows)).toMatchObject({ custom: 0, official: 1 });
    expect(buildCollectorRows(entries, [], true)[0].name).toBe('shared');
    const orphan = buildCollectorRows(entries, [install({ pluginId: 'shared', sourceId: 'retired', version: '0.9.0' })], true)[0];
    expect(orphan.name).toBe('shared');
    expect(orphan.sourceIds).toContain('retired');
    expect(orphan.versions).toContain('0.9.0');
  });

  it('keeps installed collectors that are absent from the catalog', () => {
    const rows = buildCollectorRows([], [install({ pluginId: 'orphan' })], true);
    expect(rows.map((row) => row.id)).toEqual(['orphan']);
    expect(rows[0].installed).toBe(true);
  });

  it('buckets sources and filters by source/install/scope', () => {
    expect(bucketOfSourceId('official')).toBe('official');
    expect(bucketOfSourceId('agent2api-community')).toBe('community');
    expect(bucketOfSourceId('local-dir')).toBe('local');
    expect(bucketOfSourceId('my-custom')).toBe('custom');

    const rows = buildCollectorRows(
      [entry({ id: 'a', sourceId: 'official' }), entry({ id: 'b', sourceId: 'agent2api-community' })],
      [install({ pluginId: 'a' })],
      true,
    );
    expect(filterCollectorRows(rows, { source: 'community' }).map((row) => row.id)).toEqual(['b']);
    expect(filterCollectorRows(rows, { install: 'installed' }).map((row) => row.id)).toEqual(['a']);
    expect(filterCollectorRows(rows, { install: 'uninstalled' }).map((row) => row.id)).toEqual(['b']);
    expect(filterCollectorRows(rows, { scope: 'remote' })).toEqual([]);

    const counts = countCollectorSourceBuckets(rows);
    expect(counts.all).toBe(2);
    expect(counts.official).toBe(1);
    expect(counts.community).toBe(1);
  });

  it('includesQuery is case-insensitive and ignores blank keyword', () => {
    expect(includesQuery('  ', 'anything')).toBe(true);
    expect(includesQuery('ALPHA', 'alpha', 'beta')).toBe(true);
    expect(includesQuery('gamma', 'alpha', 'beta')).toBe(false);
  });
});
