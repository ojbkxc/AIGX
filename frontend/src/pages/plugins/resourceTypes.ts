/**
 * 插件主页面共享资源态与目录提取纯函数（从已废弃的 components/plugins/workspace/types.ts 提取）。
 */
import type { TFunction } from 'i18next';
import type { PluginInstall, PluginSource } from '../../api/pluginCenter';

export type Resource<T> =
  | { kind: 'loading' }
  | { kind: 'ready'; value: T }
  | { kind: 'unavailable' }
  | { kind: 'error'; status?: number };

export function statusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' && Number.isInteger(status) ? status : undefined;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

/** 503 视为「当前部署未启用」，其余失败保留状态码；不把失败伪装成空列表。 */
export function failedResource(error: unknown): Resource<never> {
  const status = statusOf(error);
  return status === 503 ? { kind: 'unavailable' } : { kind: 'error', status };
}

export type CollectorEntry = {
  key: string;
  sourceId: string;
  id: string;
  name: string;
  versions: string[];
  enabled: boolean;
  origin: 'catalog' | 'discovery';
};

type DiscoveryPackage = {
  id: string;
  name: string;
  family: string;
  enabled: boolean;
  releases: string[];
};

function readDiscoveryPackages(value: unknown): DiscoveryPackage[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
  const packages = (value as { packages?: unknown }).packages;
  if (!Array.isArray(packages)) return [];
  const rows: DiscoveryPackage[] = [];
  for (const item of packages) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== 'string' || typeof row.name !== 'string' || typeof row.family !== 'string') continue;
    const releases: string[] = [];
    if (Array.isArray(row.releases)) {
      for (const release of row.releases) {
        if (typeof release !== 'object' || release === null) continue;
        const artifact = (release as { artifact?: unknown }).artifact;
        const version = typeof artifact === 'object' && artifact !== null
          ? (artifact as { version?: unknown }).version
          : undefined;
        if (typeof version === 'string' && version) releases.push(version);
        else if (typeof (release as { release_ref?: unknown }).release_ref === 'string') {
          releases.push((release as { release_ref: string }).release_ref);
        }
      }
    }
    rows.push({
      id: row.id,
      name: row.name,
      family: row.family,
      enabled: row.enabled !== false,
      releases,
    });
  }
  return rows;
}

/** 目录与上游发现中的 local_collector 条目（仅展示；AIGX 无采集运行接口）。 */
export function collectorEntries(sources: readonly PluginSource[]): CollectorEntry[] {
  const rows: CollectorEntry[] = [];
  for (const source of sources) {
    const snapshot = source.snapshot;
    if (!snapshot) continue;
    if (snapshot.upstream_discovery !== undefined) {
      for (const pkg of readDiscoveryPackages(snapshot.upstream_discovery)) {
        if (pkg.family !== 'local_collector') continue;
        rows.push({
          key: `${source.id}:discovery:${pkg.id}`,
          sourceId: source.id,
          id: pkg.id,
          name: pkg.name,
          versions: pkg.releases,
          enabled: pkg.enabled,
          origin: 'discovery',
        });
      }
    }
    for (const entry of snapshot.entries) {
      if (entry.category !== 'local_collector') continue;
      rows.push({
        key: `${source.id}:catalog:${entry.id}`,
        sourceId: source.id,
        id: entry.id,
        name: entry.name ?? entry.id,
        versions: entry.releases.map((release) => release.version),
        enabled: entry.enabled,
        origin: 'catalog',
      });
    }
  }
  return rows;
}

/** 安装记录里已安装的 local_collector 版本（category 字段来自真实版本记录）。 */
export function installedCollectorVersions(
  installs: readonly PluginInstall[],
): Array<{ pluginId: string; version: string; sourceId: string; installed: boolean; active: boolean }> {
  const rows: Array<{ pluginId: string; version: string; sourceId: string; installed: boolean; active: boolean }> = [];
  for (const install of installs) {
    if (install.state === 'uninstalled') continue;
    for (const record of Object.values(install.versions)) {
      if (record.category !== 'local_collector') continue;
      rows.push({
        pluginId: install.plugin_id,
        version: record.version,
        sourceId: record.source_id,
        installed: record.installed,
        active: install.state === 'enabled' && install.active_version === record.version,
      });
    }
  }
  return rows;
}

/** 统一的失败文案（按 HTTP 状态映射；不泄漏响应体）。 */
export function describeLoadFailure(status: number | undefined, t: TFunction): string {
  switch (status) {
    case 401: return t('未登录或会话已过期，请重新登录。');
    case 403: return t('权限不足，只有管理员可以查看插件面板。');
    case 404: return t('当前服务器未提供该接口。');
    case 503: return t('当前部署的插件后端暂不可用（503）。');
    default: return status ? t('读取失败（HTTP {{status}}）。', { status }) : t('读取失败，请稍后重试。');
  }
}

/** 升级等生命周期动作的失败文案（按 HTTP 状态映射）。 */
export function describeActionFailure(status: number | undefined, t: TFunction): string {
  switch (status) {
    case 401: return t('未登录或会话已过期，请重新登录。');
    case 403: return t('权限不足，只有管理员可以执行插件操作。');
    case 404: return t('未找到插件安装记录，可能已被其他操作修改。');
    case 409: return t('修订号或候选版本已变化，请刷新后重试。');
    case 422: return t('候选版本校验未通过，不能升级。');
    case 503: return t('插件后端暂不可用，暂时无法执行该操作。');
    default: return status ? t('操作失败（HTTP {{status}}）。', { status }) : t('操作失败，请稍后重试。');
  }
}
