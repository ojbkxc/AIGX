/**
 * 定时任务 / 用量采集 rail 的纯函数（#4 tasks-collectors 独占）。
 *
 * 契约（对齐蓝图 §5 / §10 降级口径）：
 * - 只基于真实后端数据（`/api/task-plugins` + `/api/task-jobs` + 插件 sources/installs）
 *   计算展示行；后端没有的字段（采集的运行/远端 scope）一律不伪造。
 * - 未知状态用 `null` 表达，不填 0 冒充已知（与 `mappers.ts` 同口径）。
 * - 组件只做渲染；过滤/计数逻辑放这里以便单测。
 */
import type { TaskJob, TaskPlugin } from '../../../api/taskPlugins';

/** 来源分段（A2A 定时/采集筛选条：全部 / 官方 / 社区 / 自定义 / 本地）。 */
export type ManageSourceBucket = 'all' | 'official' | 'community' | 'custom' | 'local';

export type ManageInstallFilter = 'all' | 'installed' | 'uninstalled';

/** A2A 同构的安装状态过滤器；`unknown` 不归入任何确定性取值。 */
export type InstallState = boolean | null;

export const MANAGE_SOURCE_BUCKETS: readonly ManageSourceBucket[] = ['all', 'official', 'community', 'custom', 'local'];
export const MANAGE_INSTALL_FILTERS: readonly ManageInstallFilter[] = ['all', 'installed', 'uninstalled'];

function lower(value: string | null | undefined): string {
  return (value ?? '').toLocaleLowerCase();
}

function matchesQuery(text: string, query: string | undefined): boolean {
  const keyword = lower(query?.trim());
  return !keyword || lower(text).includes(keyword);
}

export function includesQuery(query: string | undefined, ...parts: (string | null | undefined)[]): boolean {
  return matchesQuery(lower(parts.map((part) => part ?? '').join(' ')), query);
}

// ---------------------------------------------------------------------------
// 定时任务
// ---------------------------------------------------------------------------

export type PaneResults = {
  rail: 'scheduled' | 'collectors';
  count: number;
  installedIds: ReadonlySet<string>;
};

/** 任务插件行：插件声明 + 真实运行器状态（`runtimeReady`），不推断可用性。 */
export type ScheduledPluginRow = {
  key: string;
  id: string;
  name: string;
  version: string;
  description: string;
  runtimeReady: boolean;
  enabled: boolean;
  jobCount: number;
  domainsText: string;
  searchText: string;
};

/** 任务实例行：实例 + 所属插件（可能不存在，表示插件已卸载/接口不一致）。 */
export type ScheduledJobRow = {
  key: string;
  job: TaskJob;
  plugin: TaskPlugin | null;
  searchText: string;
};

export function buildScheduledPluginRows(
  plugins: readonly TaskPlugin[],
  jobs: readonly TaskJob[],
): ScheduledPluginRow[] {
  const counts = new Map<string, number>();
  for (const job of jobs) counts.set(job.pluginId, (counts.get(job.pluginId) ?? 0) + 1);
  return plugins.map((plugin) => {
    const domainsText = plugin.domains.join('、');
    return {
      key: plugin.id,
      id: plugin.id,
      name: plugin.name || plugin.id,
      version: plugin.version,
      description: plugin.description,
      enabled: plugin.enabled !== false,
      runtimeReady: plugin.enabled !== false && plugin.runtimeReady,
      jobCount: counts.get(plugin.id) ?? 0,
      domainsText,
      searchText: lower([plugin.id, plugin.name, plugin.description, plugin.version, domainsText].join(' ')),
    };
  });
}

export function buildScheduledJobRows(
  jobs: readonly TaskJob[],
  plugins: readonly TaskPlugin[],
): ScheduledJobRow[] {
  const byId = new Map(plugins.map((plugin) => [plugin.id, plugin] as const));
  return jobs.map((job) => {
    const plugin = byId.get(job.pluginId) ?? null;
    return {
      key: job.id,
      job,
      plugin,
      searchText: lower([job.id, job.name, job.pluginId, job.cronExpression, plugin?.name ?? ''].join(' ')),
    };
  });
}

export type ScheduledFilter = {
  /** 关键词；空串 = 不过滤。 */
  query?: string;
  /** 运行器就绪分段：全部 / 已就绪 / 未就绪。 */
  runtime?: 'all' | 'ready' | 'not-ready';
  /** 实例是否启用：全部 / 已启用 / 已停用。 */
  enabled?: 'all' | 'enabled' | 'disabled';
};

export function filterScheduledPlugins(
  rows: readonly ScheduledPluginRow[],
  filter: ScheduledFilter = {},
): ScheduledPluginRow[] {
  const runtime = filter.runtime ?? 'all';
  return rows.filter((row) => {
    if (runtime === 'ready' && !row.runtimeReady) return false;
    if (runtime === 'not-ready' && row.runtimeReady) return false;
    return matchesQuery(row.searchText, filter.query);
  });
}

export function filterScheduledJobs(
  rows: readonly ScheduledJobRow[],
  filter: ScheduledFilter = {},
): ScheduledJobRow[] {
  const enabled = filter.enabled ?? 'all';
  return rows.filter((row) => {
    if (enabled === 'enabled' && !row.job.enabled) return false;
    if (enabled === 'disabled' && row.job.enabled) return false;
    return matchesQuery(row.searchText, filter.query);
  });
}

export type ScheduledCounts = {
  plugins: number;
  readyPlugins: number;
  jobs: number;
  enabledJobs: number;
};

export function countScheduled(
  plugins: readonly TaskPlugin[],
  jobs: readonly TaskJob[],
): ScheduledCounts {
  return {
    plugins: plugins.length,
    readyPlugins: plugins.filter((plugin) => plugin.enabled !== false && plugin.runtimeReady).length,
    jobs: jobs.length,
    enabledJobs: jobs.filter((job) => job.enabled).length,
  };
}

export type RuntimeTone = 'success' | 'warning';

/** 运行器就绪 → success；未就绪 → warning（不显示“可用”，只如实显示就绪与否）。 */
export function runtimeTone(runtimeReady: boolean): RuntimeTone {
  return runtimeReady ? 'success' : 'warning';
}

export type JobStatusTone = 'success' | 'warning' | 'danger' | 'neutral';

/** 最近一次运行状态 → 徽章色；`running` 是短暂中间态，按 warning 呈现。 */
export function jobStatusTone(status: string | null | undefined): JobStatusTone {
  switch (status) {
    case 'success':
    case 'succeeded':
      return 'success';
    case 'running':
      return 'warning';
    case 'failed':
    case 'error':
    case 'uncertain':
      return 'danger';
    default:
      return 'neutral';
  }
}

// ---------------------------------------------------------------------------
// 用量采集
// ---------------------------------------------------------------------------

/** 采集 scope（A2A：本地 / 远端）；AIGX 只有本地目录条目。 */
export type CollectorScope = 'local' | 'remote';

/** 采集器目录条目（来自插件 sources 快照，与 `workspace/types.ts` 同形状）。 */
export type CollectorCatalogEntry = {
  key: string;
  sourceId: string;
  id: string;
  name: string;
  versions: readonly string[];
  enabled: boolean;
  origin: 'catalog' | 'discovery';
};

/** 采集器安装记录（local_collector 版本记录）。 */
export type CollectorInstallEntry = {
  pluginId: string;
  version: string;
  sourceId: string;
  installed: boolean;
  approved?: boolean;
  active: boolean;
};

export type CollectorRow = {
  key: string;
  id: string;
  name: string;
  sourceIds: readonly string[];
  boundSourceIds: readonly string[];
  approved: boolean;
  installSources: readonly string[];
  versions: readonly string[];
  /** 安装状态：true=已安装某版本，false=仅目录，null=未知（不出现假阴性）。 */
  installed: InstallState;
  /** 配置是否启用（仅来自 installs 的真实 active 字段）。 */
  active: boolean;
  /** scope：AIGX 只有本地条目。 */
  scope: CollectorScope;
  searchText: string;
};

export function bucketOfSourceId(sourceId: string): Exclude<ManageSourceBucket, 'all' | 'local'> | 'local' {
  const id = lower(sourceId);
  if (id.startsWith('local')) return 'local';
  if (id.includes('official')) return 'official';
  if (id.includes('community') || id.includes('agent2api')) return 'community';
  return 'custom';
}

/**
 * 把采集目录条目 + 安装记录合并为行。
 *
 * 同一 id 的多条来源合并为一行（A2A 同口径），安装状态取“任一来源已安装即为已安装”，
 * 且只有 installs 接口可用（`hasInstalls=true`）时才敢下“未安装”的结论；否则为未知。
 */
export function buildCollectorRows(
  entries: readonly CollectorCatalogEntry[],
  installs: readonly CollectorInstallEntry[],
  hasInstalls: boolean,
): CollectorRow[] {
  const installedById = new Map<string, CollectorInstallEntry[]>();
  for (const install of installs) {
    const list = installedById.get(install.pluginId) ?? [];
    list.push(install);
    installedById.set(install.pluginId, list);
  }

  const merged = new Map<string, {
    id: string;
    entries: CollectorCatalogEntry[];
    sources: Set<string>;
    versions: Set<string>;
    scope: CollectorScope;
  }>();
  for (const entry of entries) {
    const row = merged.get(entry.id) ?? {
      id: entry.id,
      entries: [],
      sources: new Set<string>(),
      versions: new Set<string>(),
      scope: 'local' as const, // AIGX 只提供本地采集器目录条目（无远端 scope）
    };
    row.entries.push(entry);
    row.sources.add(entry.sourceId);
    for (const version of entry.versions) row.versions.add(version);
    merged.set(entry.id, row);
  }
  // 只有安装记录、目录里没有的采集器也要出现（诚实：不把它们藏起来）。
  for (const [id, list] of installedById) {
    if (merged.has(id)) continue;
    merged.set(id, {
      id,
      entries: [],
      sources: new Set(list.map((item) => item.sourceId)),
      versions: new Set(list.map((item) => item.version)),
      scope: 'local',
    });
  }

  const rows: CollectorRow[] = [];
  for (const row of merged.values()) {
    const matches = installedById.get(row.id) ?? [];
    const installed: InstallState = matches.some((item) => item.installed)
      ? true
      : matches.length > 0 || hasInstalls
        ? false
        : null;
    const installedMatches = matches.filter((item) => item.installed);
    const activeMatches = installedMatches.filter((item) => item.active);
    const approvedMatches = matches.filter((item) => item.approved);
    const preferred = activeMatches.length ? activeMatches : installedMatches.length ? installedMatches : approvedMatches;
    const candidates = preferred.length > 0
      ? row.entries.filter((entry) => preferred.some((item) =>
          item.sourceId === entry.sourceId && entry.versions.includes(item.version)))
      : row.entries;
    const names = new Set(candidates.map((entry) => entry.name || entry.id));
    const name = names.size === 1 ? [...names][0] : row.id;
    const sourceIds = [...new Set([...row.sources, ...matches.map((item) => item.sourceId)])].sort();
    const versions = [...new Set([...row.versions, ...matches.map((item) => item.version)])];
    rows.push({
      key: row.id,
      id: row.id,
      name,
      sourceIds,
      boundSourceIds: [...new Set(preferred.map((item) => item.sourceId))],
      approved: approvedMatches.length > 0,
      installSources: [...new Set(row.entries.filter((entry) => entry.enabled && entry.versions.length > 0)
        .map((entry) => entry.sourceId))].sort(),
      versions,
      installed,
      active: matches.some((item) => item.active),
      scope: row.scope,
      searchText: lower([row.id, name, sourceIds.join(' '), versions.join(' ')].join(' ')),
    });
  }
  rows.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return rows;
}

export type CollectorFilter = {
  query?: string;
  source?: ManageSourceBucket;
  install?: ManageInstallFilter;
  scope?: 'all' | CollectorScope;
};

export function filterCollectorRows(
  rows: readonly CollectorRow[],
  filter: CollectorFilter = {},
): CollectorRow[] {
  const source = filter.source ?? 'all';
  const install = filter.install ?? 'all';
  const scope = filter.scope ?? 'all';
  return rows.filter((row) => {
    if (scope !== 'all' && row.scope !== scope) return false;
    if (source !== 'all') {
      const origins = row.boundSourceIds.length ? row.boundSourceIds : row.sourceIds;
      if (!origins.some((id) => bucketOfSourceId(id) === source)) return false;
    }
    if (install === 'installed' && row.installed !== true && !row.approved) return false;
    if (install === 'uninstalled' && (row.installed !== false || row.approved)) return false;
    return matchesQuery(row.searchText, filter.query);
  }).map((row) => source === 'all' ? row : {
    ...row, installSources: row.installSources.filter((id) => bucketOfSourceId(id) === source),
  });
}

/**
 * 来源分段的计数：每个 bucket 下（应用其它维度的过滤之前）有多少行。
 * `all` 为行总数。未知安装状态不计入 installed/uninstalled 任一桶。
 */
export function countCollectorSourceBuckets(rows: readonly CollectorRow[]): Record<ManageSourceBucket, number> {
  const counts: Record<ManageSourceBucket, number> = { all: rows.length, official: 0, community: 0, custom: 0, local: 0 };
  for (const row of rows) {
    const seen = new Set<ManageSourceBucket>();
    for (const sourceId of row.boundSourceIds.length ? row.boundSourceIds : row.sourceIds) {
      const bucket = bucketOfSourceId(sourceId);
      if (seen.has(bucket)) continue;
      seen.add(bucket);
      counts[bucket] += 1;
    }
  }
  return counts;
}
