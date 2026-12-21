/**
 * 插件工作区面板的共享类型与纯函数。
 *
 * 约定（与 plugin-menu-audit 的菜单壳对齐）：
 * - 本目录由「插件菜单面板」线独占；菜单壳（`pages/PluginsWorkspace.tsx` +
 *   `components/plugins/workspace-shell/**`）只负责路由与 rail，按 `panel` 直接
 *   渲染 `PLUGIN_WORKSPACE_PANELS[panel]`，不要求先渲染 Home。
 * - 每个面板自包含、不依赖 react-router；面板间跳转用 `onOpenPanel`，跳出工作区
 *   的页面用普通 `<a href>`。
 * - 所有数字/状态只来自真实后端响应；后端没有的接口一律明示「不可用」，不伪造
 *   启动健康、采集结果、成功率或已支持能力。
 */
import type { TFunction } from 'i18next';
import type { PluginInstall, PluginSource, PluginUpdateCandidate } from '../../../api/pluginCenter';

export type WorkspaceRailKey =
  | 'installed'
  | 'updatable'
  | 'error'
  | 'providers'
  | 'scheduled'
  | 'collectors';

export type WorkspacePanelId =
  | 'home'
  | 'installed'
  | 'providers'
  | 'scheduled'
  | 'collectors'
  | 'sources'
  | 'file-inspect'
  | 'settings'
  | 'notes';

export interface WorkspacePanelProps {
  rail: WorkspaceRailKey;
  onRailChange: (next: WorkspaceRailKey) => void;
  onOpenPanel: (id: WorkspacePanelId) => void;
}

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

/** 已安装：安装记录不是 uninstalled，且至少有一个版本记录 installed=true。 */
export function isInstalled(install: PluginInstall): boolean {
  if (install.state === 'uninstalled') return false;
  return Object.values(install.versions).some(record => record.installed);
}

/** 可更新：仅信任后端 `updatable` 字段（需要同源、已校验的新版本候选）。 */
export function isUpdatable(install: PluginInstall): boolean {
  return install.updatable === true;
}

/** 更新评估状态的中文原文（作为 i18n key）；语义与后端 updatable.rs 一致。 */
export const UPDATE_STATUS_TEXT: Record<string, string> = {
  updatable: '有可用更新',
  not_enabled: '未启用，不评估更新',
  current_unverified: '当前版本校验不完整',
  untrusted_source: '来源不可信',
  snapshot_missing: '缺少目录快照',
  snapshot_stale: '目录快照已过期',
  not_in_catalog: '目录中未找到',
  identity_mismatch: '候选身份不匹配',
  up_to_date: '已是最新',
  unverified_candidate: '候选版本未通过校验',
  undetermined: '无法确定',
};

export function updateStatusLabel(status: string | undefined, t: TFunction): string {
  if (!status) return t('未评估');
  const label = UPDATE_STATUS_TEXT[status];
  return label ? t(label) : t('未知更新状态：{{status}}', { status });
}

/**
 * 更新核查异常（不是启动异常）：这些状态只说明无法确认更新候选，不能据此
 * 推断插件启动失败。用于「启动异常」不可用时提供可核查的真实信息。
 */
const UPDATE_ANOMALY_STATUSES = new Set([
  'current_unverified',
  'untrusted_source',
  'snapshot_missing',
  'snapshot_stale',
  'not_in_catalog',
  'identity_mismatch',
  'unverified_candidate',
]);

export function isUpdateAnomaly(status: string | undefined): boolean {
  return status !== undefined && UPDATE_ANOMALY_STATUSES.has(status);
}

export function updateCandidateLine(candidate: PluginUpdateCandidate, t: TFunction): string {
  const approval = candidate.already_approved ? t('候选版本已批准') : t('候选版本未批准');
  return t('{{current}} → {{candidate}}（来源 {{source}}，{{approval}}）', {
    current: candidate.current_version,
    candidate: candidate.candidate_version,
    source: candidate.source_id,
    approval,
  });
}

/** 安装配置状态（不是运行健康，也不代表已参与路由）。 */
export function installStateLabel(install: PluginInstall, t: TFunction): string {
  switch (install.state) {
    case 'enabled': return t('已启用（配置）');
    case 'approved': return t('已批准安装 · 未启用');
    case 'disabled': return t('已停用');
    case 'uninstalled': return t('已卸载');
    default: return t('未知状态：{{state}}', { state: install.state });
  }
}

export type CatalogBucket = 'providers' | 'scheduled' | 'collectors';

function bucketOfCategory(category: string): CatalogBucket | null {
  switch (category) {
    case 'agent':
    case 'web':
    case 'provider':
      return 'providers';
    case 'scheduled_task':
      return 'scheduled';
    case 'local_collector':
      return 'collectors';
    default:
      return null;
  }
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
  status?: string;
  releases: string[];
};

/** 宽松读取 upstream_discovery.packages（只取展示用字段，不做准入判断）。 */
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
      ...(typeof row.status === 'string' ? { status: row.status } : {}),
      releases,
    });
  }
  return rows;
}

export type CatalogCounts = {
  providers: number;
  scheduled: number;
  collectors: number;
};

/** 按来源快照统计三类插件目录条目数（含目录快照与上游发现）。 */
export function catalogCounts(sources: readonly PluginSource[]): CatalogCounts {
  const counts: CatalogCounts = { providers: 0, scheduled: 0, collectors: 0 };
  for (const source of sources) {
    const snapshot = source.snapshot;
    if (!snapshot) continue;
    if (snapshot.upstream_discovery !== undefined) {
      for (const pkg of readDiscoveryPackages(snapshot.upstream_discovery)) {
        const bucket = bucketOfCategory(pkg.family);
        if (bucket) counts[bucket] += 1;
      }
    }
    for (const entry of snapshot.entries) {
      const bucket = bucketOfCategory(entry.category);
      if (bucket) counts[bucket] += 1;
    }
  }
  return counts;
}

/** 上游发现中的单类插件条目（只读；目录声明不等于已安装或可运行）。 */
export type DiscoveryEntry = {
  key: string;
  sourceId: string;
  id: string;
  name: string;
  versions: string[];
  enabled: boolean;
  status?: string;
};

export function discoveryEntries(sources: readonly PluginSource[], bucket: CatalogBucket): DiscoveryEntry[] {
  const rows: DiscoveryEntry[] = [];
  for (const source of sources) {
    const snapshot = source.snapshot;
    if (!snapshot || snapshot.upstream_discovery === undefined) continue;
    for (const pkg of readDiscoveryPackages(snapshot.upstream_discovery)) {
      if (bucketOfCategory(pkg.family) !== bucket) continue;
      rows.push({
        key: `${source.id}:discovery:${pkg.id}`,
        sourceId: source.id,
        id: pkg.id,
        name: pkg.name,
        versions: pkg.releases,
        enabled: pkg.enabled,
        ...(pkg.status ? { status: pkg.status } : {}),
      });
    }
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
        if (bucketOfCategory(pkg.family) !== 'collectors') continue;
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
      if (bucketOfCategory(entry.category) !== 'collectors') continue;
      rows.push({
        key: `${source.id}:catalog:${entry.id}`,
        sourceId: source.id,
        id: entry.id,
        name: entry.name ?? entry.id,
        versions: entry.releases.map(release => release.version),
        enabled: entry.enabled,
        origin: 'catalog',
      });
    }
  }
  return rows;
}

/** 安装记录里已安装的 local_collector 版本（category 字段来自真实版本记录）。 */
export function installedCollectorVersions(installs: readonly PluginInstall[]): Array<{ pluginId: string; version: string; sourceId: string; installed: boolean; active: boolean }> {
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
