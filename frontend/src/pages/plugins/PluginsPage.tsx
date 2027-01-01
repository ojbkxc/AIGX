/**
 * 插件主页面（A2A v3.7.4「插件菜单」1:1；plugins-page #3 实现）。
 *
 * 结构照 A2A plugins-page.tsx：
 *   左「六类 rail」 + 右「画廊（工具栏 + 筛选条 + 卡片/列表）」 + 弹窗。
 * 数据全部来自 AIGX 真实接口：
 *   - GET /api/plugins/sources   （原生目录：官方 / 自定义源）
 *   - GET /api/plugins/installs  （真实安装记录：已安装 / 可更新）
 *   - GET /api/plugins/magpie/catalog（Magpie 目录：只读浏览）
 * 统一行模型取 `./mappers` 纯函数；不同能力缺失一律「禁用 + 明示原因」，绝不造假。
 *
 * 契约（#3 保持）：
 * - 入口是命名导出 `PluginsPage`（index.ts 已 re-export，App.tsx 已懒加载）。
 * - 当前 rail 读自 `?rail=`（兼容旧 /plugin-workspace/:rail 重定向）；非法值回退 installed。
 * - `error` rail 仅计数 >0 时出现；`scheduled` / `collectors` 的真实计数与列表来自 #4 的
 *   pane，本页未接入前对这两类 rail 显示「未提供」（不渲染假 0），列表交给实现 pane。
 *
 * 降级（蓝图 §4.3 / §10）：Magpie 行安装/启用禁用 +「AIGX 当前无 Magpie 脚本宿主」；
 * 采集不显示远端 scope；「全部更新」改为「批量检查更新」（不绕过审批）。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Button, SkeletonList } from '../../components/ui';
import ConfirmDialog, { type ConfirmState } from '../../components/ConfirmDialog';
import {
  listPluginInstalls,
  listPluginSources,
  pluginInstallAction,
  pluginInstallImpact,
  refreshAllPluginSources,
  refreshPluginSource,
  type PluginInstall,
  type PluginSource,
} from '../../api/pluginCenter';
import {
  checkInstalledScriptUpdates,
} from '../../api/taskPlugins';
import {
  getMissingPlugins,
  getPluginProvidersState,
  getPluginSourcesMeta,
  getPluginStartup,
  type MissingPluginsPayload,
  type PluginStartupItem,
  type SourceMeta,
} from '../../api/pluginExtras';
import { failedResource, type Resource } from './resourceTypes';
import { useMagpieCatalog } from '../../components/plugins/useMagpieCatalog';
import type { MagpieCatalog } from '../../api/magpieCatalog';
import {
  PLUGIN_VIEW_MODE_STORAGE_KEY,
  normalizePluginRailKey,
  type PluginRailKey,
  type PluginSortKey,
  type PluginViewMode,
} from './docs';
import {
  buildPluginRows,
  buildTaskPluginRows,
  countRows,
  ecosystemOf,
  installStatusOf,
  isProviderRow,
  tierOf,
  type PluginRow,
  type PluginEcosystem,
  type PluginTier,
} from './mappers';
import { PluginRail, PluginRailMobile } from './PluginsRail';
import { PluginsToolbar } from './PluginsToolbar';
import { PluginsGalleryPane } from './PluginsGalleryPane';
import { PluginsDialogs } from './PluginsDialogs';
import { PluginMissingBanner } from './PluginMissingDialog';
import type { PluginNotesValue } from './PluginNotesDialog';
import type { PluginSettingsPaneId } from './PluginSettingsDialog';
import type { UnifiedInstallTab } from './UnifiedInstallDialog';
import type { BatchActionKind, BatchQueueItem } from './PluginBatchDialog';
import { PluginUpdates } from './PluginUpdateControl';
import { matchesSourceSnapshot, sameSourcePolicy } from './sourcePolicy';
import { startupFailed, startupForInstalls } from './startup';
import {
  PluginUpdatePermissionChangeError,
  PluginUpdateUnconfirmedError,
  updateOnePluginInstall,
} from './batchUpdate';
import type { PaneResults } from './panes/managePanes';
import { useScheduledCatalog } from './panes/useManageData';
import { ScheduledPane, CollectorsPane } from './panes';
import './PluginsPage.css';

function settle<T>(promise: Promise<T>): Promise<Resource<T>> {
  return promise.then(
    (value): Resource<T> => ({ kind: 'ready', value }),
    (error: unknown): Resource<T> => failedResource(error) as Resource<T>,
  );
}

type NativeData = { cycle?: number; sources: Resource<PluginSource[]>; installs: Resource<PluginInstall[]> };
const INITIAL: NativeData = { sources: { kind: 'loading' }, installs: { kind: 'loading' } };
const EMPTY_MISSING: MissingPluginsPayload = { items: [], totalAccounts: 0 };

/** 概览类型（installed / updatable rail 的二级过滤）；providers rail 也有同构的一组。 */
export type OverviewType = 'all' | 'provider' | 'scheduled' | 'collector';

export type ProvidersFilter = {
  ecosystem: PluginEcosystem | 'all';
  tier: PluginTier | 'all';
  installed: 'all' | 'installed' | 'missing' | 'updatable' | 'unknown';
  officialOnly: boolean;
};

export type DialogsState =
  | null
  | { kind: 'detail'; row: PluginRow }
  | { kind: 'sources' }
  | { kind: 'settings'; initialPane?: PluginSettingsPaneId }
  | { kind: 'upload'; initialTab?: UnifiedInstallTab }
  | { kind: 'more' }
  | { kind: 'diagnostics' }
  | { kind: 'startup'; pluginId: string; name: string }
  | { kind: 'notes'; value: PluginNotesValue }
  | { kind: 'missing' };

const DEFAULT_FILTER: ProvidersFilter = { ecosystem: 'all', tier: 'all', installed: 'all', officialOnly: false };

function dedupeByEntryId(rows: readonly PluginRow[]): PluginRow[] {
  const seen = new Set<string>();
  const out: PluginRow[] = [];
  for (const row of rows) {
    const id = row.kind === 'magpie-catalog' ? row.key : row.entryId;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(row);
  }
  return out;
}

function rowsForRail(rows: readonly PluginRow[], rail: PluginRailKey): readonly PluginRow[] {
  switch (rail) {
    case 'installed': return dedupeByEntryId(rows.filter((r) => r.installed === true));
    case 'updatable': return dedupeByEntryId(rows.filter((r) => r.installed === true && r.updatable));
    case 'error': return dedupeByEntryId(rows.filter((r) => r.installed === true && r.errored));
    case 'providers': return rows.filter(isProviderRow); // 只收 agent/web/provider（+ Magpie 659）
    case 'collectors': return dedupeByEntryId(rows.filter((r) => r.family === 'local_collector'));
    case 'scheduled': return rows.filter((r) => r.family === 'scheduled_task');
    default: return [];
  }
}

/** 概览类型分段：按 family 真实分区（provider 含全部 provider 行；collector=local_collector）。 */
function matchesOverviewType(row: PluginRow, type: OverviewType): boolean {
  switch (type) {
    case 'all': return true;
    case 'provider': return row.family === 'agent' || row.family === 'web' || row.family === 'provider';
    case 'scheduled': return row.family === 'scheduled_task';
    case 'collector': return row.family === 'local_collector';
    default: return true;
  }
}

const SORT_COLLATOR = new Intl.Collator(['zh-CN', 'zh', 'en'], { numeric: true, sensitivity: 'base' });

/** A2A plugins-rows.ts 排序链：名称用 Collator；默认链优先异常→可更新→已安装，再比名称。 */
export function sortPluginRows(rows: readonly PluginRow[], sort: PluginSortKey): PluginRow[] {
  const list = [...rows];
  const byName = (a: PluginRow, b: PluginRow) => SORT_COLLATOR.compare(a.name, b.name) || a.key.localeCompare(b.key);
  switch (sort) {
    case 'name': return list.sort(byName);
    case 'installed-first':
      return list.sort((a, b) => Number(b.installed === true) - Number(a.installed === true) || byName(a, b));
    case 'downloads':
      return list.sort((a, b) => (b.downloads ?? -1) - (a.downloads ?? -1)
        || (b.stars ?? -1) - (a.stars ?? -1) || byName(a, b));
    case 'stars':
      return list.sort((a, b) => (b.stars ?? -1) - (a.stars ?? -1)
        || (b.downloads ?? -1) - (a.downloads ?? -1) || byName(a, b));
    case 'updated':
      return list.sort((a, b) => b.publishedAtMs - a.publishedAtMs
        || (b.downloads ?? -1) - (a.downloads ?? -1) || byName(a, b));
    case 'default':
    default:
      return list.sort((a, b) => Number(b.errored) - Number(a.errored)
        || Number(b.updatable) - Number(a.updatable)
        || Number(b.installed === true) - Number(a.installed === true)
        || byName(a, b));
  }
}

export function PluginsPage(): JSX.Element {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const railParam = params.get('rail');
  const rail: PluginRailKey = railParam ? normalizePluginRailKey(railParam) : 'installed';

  const [data, setData] = useState<NativeData>(INITIAL);
  const [sourceMeta, setSourceMeta] = useState<Record<string, SourceMeta>>({});
  const [startupItems, setStartupItems] = useState<PluginStartupItem[] | null>(null);
  const [providerToggles, setProviderToggles] = useState<Record<string, Record<string, boolean>>>({});
  const [missingPlugins, setMissingPlugins] = useState<MissingPluginsPayload>(EMPTY_MISSING);
  const [reload, setReload] = useState(0);
  const [childReload, setChildReload] = useState(0);
  const [refreshingSources, setRefreshingSources] = useState(false);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchAction, setBatchAction] = useState<BatchActionKind>('enable');
  const [batchItems, setBatchItems] = useState<BatchQueueItem[]>([]);
  const [batchAccounts, setBatchAccounts] = useState<Record<string, number>>({});
  // 只读影响预览的请求键：队列成员变化才重新读取，状态刷新不重发。
  const batchEntryKey = batchItems.map((item) => item.row.entryId).join('|');
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const taskCatalog = useScheduledCatalog(reload);
  const [paneResults, setPaneResults] = useState<PaneResults | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [notice, setNotice] = useState<{ tone: 'status' | 'alert'; text: string } | null>(null);
  const magpie = useMagpieCatalog(true);

  useEffect(() => {
    if (!batchOpen || !batchEntryKey) return;
    const controller = new AbortController();
    let cancelled = false;
    setBatchAccounts({});
    void Promise.all(batchEntryKey.split('|').map(async (entryId) => {
      try {
        const impact = await pluginInstallImpact(entryId, controller.signal);
        return [entryId, impact.accounts.total] as const;
      } catch {
        return null; // 影响预览取不到时不显示数字，不阻塞批量操作。
      }
    })).then((rows) => {
      if (cancelled || controller.signal.aborted) return;
      const next: Record<string, number> = {};
      for (const row of rows) if (row) next[row[0]] = row[1];
      setBatchAccounts(next);
    });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [batchOpen, batchEntryKey]);

  // UI 状态
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<PluginSortKey>('default');
  const [view, setView] = useState<PluginViewMode>(() => {
    try { return localStorage.getItem(PLUGIN_VIEW_MODE_STORAGE_KEY) === 'list' ? 'list' : 'cards'; } catch { return 'cards'; }
  });
  const [overviewType, setOverviewType] = useState<OverviewType>('all');
  const [filter, setFilter] = useState<ProvidersFilter>(DEFAULT_FILTER);
  const [dialog, setDialog] = useState<DialogsState>(null);
  const actionControllersRef = useRef<Set<AbortController>>(new Set());
  const mountedRef = useRef(true);
  const deepLinkHandledRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    const controllers = actionControllersRef.current;
    return () => {
      mountedRef.current = false;
      for (const controller of controllers) controller.abort();
      controllers.clear();
    };
  }, []);

  const startActionController = () => {
    const controller = new AbortController();
    actionControllersRef.current.add(controller);
    return controller;
  };

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    // 刷新期间保留已加载的列表，避免每次启停/刷新整页闪回骨架屏
    Promise.all([
      settle(listPluginSources(controller.signal)),
      settle(listPluginInstalls(controller.signal)),
    ]).then(([sources, installs]) => {
      if (active) setData({ sources, installs, cycle: reload });
    });
    // Fail-safe A2A extras: degrade silently when backend returns 404/503 or in narrow unit tests.
    getPluginSourcesMeta(controller.signal).then(
      (meta) => { if (active) setSourceMeta(meta); },
      () => { /* keep previous */ },
    );
    setStartupItems(null);
    getPluginStartup(controller.signal).then(
      (items) => { if (active) setStartupItems(items); },
      () => { if (active) setStartupItems([]); },
    );
    getPluginProvidersState(controller.signal).then(
      (state) => { if (active) setProviderToggles(state); },
      () => { /* keep previous */ },
    );
    getMissingPlugins(controller.signal).then(
      (payload) => { if (active) setMissingPlugins(payload); },
      () => { if (active) setMissingPlugins(EMPTY_MISSING); },
    );
    return () => { active = false; controller.abort(); };
  }, [reload]);

  const startupById = useMemo(() => startupForInstalls(
    data.installs.kind === 'ready' ? data.installs.value : [], startupItems ?? [],
  ), [data.installs, startupItems]);

  const magpieCatalog: MagpieCatalog | null = magpie.resource.kind === 'ready' ? magpie.resource.catalog : null;

  const rows = useMemo(() => {
    const sources = data.sources.kind === 'ready' ? data.sources.value : [];
    const installs = data.installs.kind === 'ready' ? data.installs.value : null; // null = 未知，不冒充“全未安装”
    const magpieEntries = magpieCatalog ? magpieCatalog.entries : [];
    const base = buildPluginRows(sources, installs, magpieEntries, i18n?.language).map((row) => {
      const runner = startupById.get(row.entryId);
      return row.installed && row.installState === 'enabled' && row.activeVersion === runner?.version && startupFailed(runner)
        ? { ...row, errored: true } : row;
    });
    if (taskCatalog.kind !== 'ready' || taskCatalog.value.plugins.length === 0) return base;
    const taskPlugins = taskCatalog.value.plugins;
    const seen = new Set(base.filter((r) => r.family === 'scheduled_task' && r.installed === true).map((r) => r.entryId));
    const extras = buildTaskPluginRows(taskPlugins, []).filter((r) => !seen.has(r.entryId));
    return extras.length > 0 ? [...base, ...extras] : base;
  }, [data, magpieCatalog, taskCatalog, startupById, i18n?.language]);

  const counts = useMemo(() => countRows(rows), [rows]);
  const providerCount = useMemo(() => rows.filter(isProviderRow).length, [rows]);
  const collectorTotal = useMemo(
    () => dedupeByEntryId(rows.filter((r) => r.family === 'local_collector')).length,
    [rows],
  );
  const collectorUpdatableCount = useMemo(
    () => dedupeByEntryId(rows.filter((r) => r.family === 'local_collector' && r.installed === true && r.updatable)).length,
    [rows],
  );
  // Read the same catalog for the rail, overview and task pane. Jobs and drafts are not installations.
  const scheduledRows = useMemo(() => rowsForRail(rows, 'scheduled'), [rows]);
  const scheduledCount = taskCatalog.kind === 'ready' && data.sources.kind === 'ready'
    ? scheduledRows.length : null;
  const scheduledUpdatableCount = useMemo(() => {
    if (taskCatalog.kind !== 'ready') return null;
    const hints = new Set(taskCatalog.value.updates.map((item) => item.id));
    return scheduledRows.filter((row) => row.installed === true && (row.updatable || hints.has(row.entryId))).length;
  }, [scheduledRows, taskCatalog]);

  // Auto-exit error rail when there are no errored plugins left after load.
  useEffect(() => {
    const isLoaded = data.cycle === reload && startupItems !== null && taskCatalog.kind !== 'loading'
      && data.sources.kind !== 'loading' && data.installs.kind !== 'loading';
    if (isLoaded && rail === 'error' && counts.error === 0) {
      const nextParams = new URLSearchParams(params);
      nextParams.set('rail', 'installed');
      setParams(nextParams, { replace: true });
    }
  }, [data.cycle, reload, data.sources.kind, data.installs.kind, startupItems, taskCatalog.kind, rail, counts.error, params, setParams]);

  // Support `?provider=` / `?entry=` deep-links: open matching pack detail; on miss
  // switch rail and seed the search box (A2A openProvider fallback semantics).
  useEffect(() => {
    const entry = params.get('entry');
    const provider = params.get('provider');
    const source = params.get('source');
    const ecosystem = params.get('ecosystem');
    const catalog = params.get('magpieId');
    const selector = params.get('selector');
    const version = params.get('catalogVersion');
    if (!entry && !provider) { deepLinkHandledRef.current = null; return; }
    if (data.sources.kind === 'loading' || data.installs.kind === 'loading' || magpie.resource.kind === 'loading') return;
    const targetKey = JSON.stringify([entry, provider, source, ecosystem, catalog, selector, version]);
    if (deepLinkHandledRef.current === targetKey) return;
    const matches = rows.filter(r => (!source || r.sourceName === source)
      && (!ecosystem || ecosystemOf(r) === ecosystem)
      && (catalog === null || (r.magpie?.id === catalog && r.kind === 'magpie-catalog'
        && (selector === null || (r.magpie.selector ?? '') === selector)
        && (version === null || (r.version ?? '') === version)))
      && (entry ? r.entryId === entry : r.entryId === provider || (provider !== null && !!r.providerIds?.includes(provider))));
    if (entry && taskCatalog.kind === 'loading') return;
    deepLinkHandledRef.current = targetKey;
    if (matches.length === 1) {
      setDialog({ kind: 'detail', row: matches[0] });
      return;
    }
    // Show alternatives without automatically selecting a namesake from a different source.
    const next = new URLSearchParams(params);
    next.delete('provider');
    next.delete('entry');
    next.delete('source');
    next.delete('ecosystem');
    next.delete('magpieId');
    next.delete('selector');
    next.delete('catalogVersion');
    next.set('rail', 'providers');
    setParams(next, { replace: true });
    setFilter(DEFAULT_FILTER);
    setQuery(entry || provider || '');
    setDialog(null);
    setSelecting(false);
    setSelectedIds(new Set());
    setNotice({ tone: 'alert', text: t('未找到可唯一确认的插件详情。') });
  }, [params, rows, data.sources.kind, data.installs.kind, taskCatalog.kind, magpie.resource.kind, setParams, t]);

  // 回到可见页时重读本地安装/源状态，保证跨标签操作后显示不陈旧。
  useEffect(() => {
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        setReload((n) => n + 1);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const railCount = (key: PluginRailKey): number | null => {
    switch (key) {
      case 'installed': return counts.installed;
      case 'updatable': return counts.updatable;
      case 'error': return counts.error;
      case 'providers': return providerCount;
      case 'collectors': return collectorTotal;
      case 'scheduled': return scheduledCount;
      default: return null;
    }
  };

  // rail 上的子可更新灯：定时任务/采集有可更新项时亮 warning 点（真实计数，null = 未提供）。
  const railUpdatable = (key: PluginRailKey): number | null => {
    switch (key) {
      case 'collectors': return collectorUpdatableCount;
      case 'scheduled': return scheduledUpdatableCount;
      default: return null;
    }
  };

  // 生态 / 分级 的权威计数（只按 providers rail 的行集：agent/web/provider + Magpie）。
  const providerRows = useMemo(() => rows.filter(isProviderRow), [rows]);
  const ecoCounts = useMemo(() => {
    const base: Record<PluginEcosystem | 'all', number> = { all: providerRows.length, a2a: 0, magpie: 0, custom: 0 };
    for (const row of providerRows) base[ecosystemOf(row)] += 1;
    return base;
  }, [providerRows]);

  const tierCounts = useMemo(() => {
    const base: Record<PluginTier | 'all', number> = { all: 0, official: 0, recommended: 0, community: 0 };
    const eco = filter.ecosystem;
    for (const row of providerRows) {
      if (eco !== 'all' && ecosystemOf(row) !== eco) continue;
      base.all += 1;
      base[tierOf(row)] += 1;
    }
    return base;
  }, [providerRows, filter.ecosystem]);

  // 概览类型分段计数：按当前 rail 的行集，按 family 真实分区。
  const overviewCounts = useMemo(() => {
    const list = rowsForRail(rows, rail);
    return {
      all: list.length,
      provider: list.filter((r) => matchesOverviewType(r, 'provider')).length,
      scheduled: list.filter((r) => matchesOverviewType(r, 'scheduled')).length,
      collector: list.filter((r) => matchesOverviewType(r, 'collector')).length,
    };
  }, [rows, rail]);

  // 过滤 + 排序（providers 用多维筛选，installed/updatable 用类型筛选；两者都用搜索）。
  const visible = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase();
    let list = rowsForRail(rows, rail);
    if (rail === 'providers') {
      list = list.filter((r) => {
        if (filter.ecosystem !== 'all' && ecosystemOf(r) !== filter.ecosystem) return false;
        if (filter.ecosystem !== 'custom' && filter.tier !== 'all' && tierOf(r) !== filter.tier) return false;
        if (filter.officialOnly) {
          const eligible = ecosystemOf(r) !== 'custom' && r.trust === 'verified'
            && (tierOf(r) === 'official' || (ecosystemOf(r) === 'magpie' && tierOf(r) === 'recommended'));
          if (!eligible) return false;
        }
        const status = installStatusOf(r);
        if (filter.installed === 'updatable' && !(r.installed === true && r.updatable)) return false;
        if (filter.installed === 'installed' && status !== 'installed') return false;
        if (filter.installed === 'missing' && status !== 'missing') return false;
        if (filter.installed === 'unknown' && status !== 'unknown') return false;
        return !keyword || r.searchText.includes(keyword);
      });
    } else if (overviewType !== 'all' && (rail === 'installed' || rail === 'updatable')) {
      list = list.filter((r) => matchesOverviewType(r, overviewType));
    }
    if (keyword && rail !== 'providers') list = list.filter((r) => r.searchText.includes(keyword));
    return sortPluginRows(list, sort);
  }, [rows, rail, filter, overviewType, query, sort]);

  const createTaskPlugin = () => navigate('/scheduled-tasks?tab=plugins&create=script');
  const changeRail = (next: PluginRailKey, directory = false) => {
    const nextParams = new URLSearchParams(params);
    nextParams.set('rail', next);
    if (directory) nextParams.set('panel', 'sync');
    else if (nextParams.get('panel') === 'sync') nextParams.delete('panel');
    setParams(nextParams, { replace: true });
    setDialog(null);
    if (next !== rail) setPaneResults(null);
    setSelecting(false);
    setSelectedIds(new Set());
    const nextRows = rowsForRail(rows, next);
    if (
      next === 'scheduled'
      || next === 'collectors'
      || (sort === 'downloads' && !nextRows.some((r) => r.downloads !== null))
      || (sort === 'stars' && !nextRows.some((r) => r.stars !== null))
      || (sort === 'updated' && new Set(nextRows.map((r) => r.publishedAtMs).filter((v) => v > 0)).size < 2)
    ) {
      setSort('default');
    }
  };

  const changeView = (next: PluginViewMode) => {
    setView(next);
    try { localStorage.setItem(PLUGIN_VIEW_MODE_STORAGE_KEY, next); } catch { /* keep session preference */ }
  };

  const reloadSnapshots = () => {
    setReload((n) => n + 1);
    setChildReload((n) => n + 1);
    magpie.reload();
  };

  const handleRefresh = () => {
    if (refreshingSources || checkingUpdates) return;
    setRefreshingSources(true);
    setNotice(null);
    const controller = startActionController();
    refreshAllPluginSources(controller.signal).then(
      (summary) => {
        if (controller.signal.aborted) return;
        if (summary.failed > 0) {
          setNotice({
            tone: 'alert',
            text: t('源目录刷新完成：{{ok}} 个成功，{{failed}} 个失败（详见逐源结果）。', {
              ok: summary.refreshed,
              failed: summary.failed,
            }),
          });
        } else if ((summary.skipped ?? 0) > 0) {
          setNotice({
            tone: 'status',
            text: t('已刷新 {{ok}} 个插件源，跳过 {{skipped}} 个已停用源。', {
              ok: summary.refreshed,
              skipped: summary.skipped ?? 0,
            }),
          });
        }
      },
      () => {
        if (!controller.signal.aborted) setNotice({ tone: 'alert', text: t('远端源刷新未能执行（已重读本地快照）。') });
      },
    ).finally(() => {
      actionControllersRef.current.delete(controller);
      if (controller.signal.aborted) return;
      // 必须在远端返回后读目录，否则成功刷新后仍展示旧版本。
      reloadSnapshots();
      setRefreshingSources(false);
    });
  };

  /**
   * 检查更新 = 真实执行两步：
   *  1) `POST /api/plugins/sources/refresh` 刷新手册来源目录快照（官方的按需源由原生目录检查
   *     维护任务负责，不在本按钮内隐式联网）；
   *  2) `POST /api/plugins/scripts/update-check` 评估已安装脚本；
   *     原生 provider 的 updatable 由 `GET /api/plugins/installs` 的列表评估给出。
   * 只评估、不批准、不安装。失败逐源如实统计，不显示成「全部已刷新」。
   */
  const sourcesById = useMemo(() => {
    const available = data.sources.kind === 'ready' ? data.sources.value : [];
    return new Map(available.filter((s) => (sourceMeta[s.id]?.enabled ?? s.enabled) !== false)
      .map((s) => [s.id, s]));
  }, [data.sources, sourceMeta]);
  const enabledSources = useMemo(() => new Set(sourcesById.keys()), [sourcesById]);
  const installedById = useMemo(() => new Map(rows.filter((row) =>
    row.installed === true && row.installRevision != null && row.kind === 'native-installed'
  ).map((row) => [row.entryId, row])), [rows]);
  const updatesBusy = refreshingSources || checkingUpdates || batchBusy || actionBusyId !== null;

  const checkOne = async (row: PluginRow) => {
    const source = row.sourceName && sourcesById.get(row.sourceName);
    if (updatesBusy || !source) return;
    setRefreshingSources(true);
    setCheckingId(row.entryId);
    setNotice(null);
    const controller = startActionController();
    try {
      const fresh = await refreshPluginSource(source.id, source.revision, controller.signal);
      if (controller.signal.aborted) return;
      setNotice(matchesSourceSnapshot(fresh, source)
        ? { tone: 'status', text: t('已刷新目录快照：{{id}}', { id: source.id }) }
        : { tone: 'alert', text: t('操作结果未确认，请刷新后核对。') });
    } catch (error) {
      if (controller.signal.aborted) return;
      setNotice({ tone: 'alert', text: statusOfError(error) === 409
        ? t('插件源修订已变化，请先刷新页面后再试。')
        : t('刷新插件源目录失败：{{id}}', { id: source.id }) });
    } finally {
      actionControllersRef.current.delete(controller);
      if (mountedRef.current) {
        setCheckingId(null);
        setRefreshingSources(false);
        setReload((n) => n + 1);
        setChildReload((n) => n + 1);
      }
    }
  };

  const handleCheckUpdates = () => {
    if (checkingUpdates || refreshingSources) return;
    setCheckingUpdates(true);
    setNotice(null);
    const controller = startActionController();
    // 脚本检查依赖刚刷新的目录。喜鹊是独立目录，可并行读取。
    const sources = refreshAllPluginSources(controller.signal).catch(() => null);
    const scripts = sources.then(() => controller.signal.aborted
      ? null : checkInstalledScriptUpdates(controller.signal).catch(() => null));
    Promise.all([sources, scripts, magpie.refresh()])
      .then(([refresh, results, magpieOk]) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        const errors: string[] = [];
        if (!refresh) errors.push(t('插件源'));
        if (!results || results.some(item => item.error)) errors.push(t('任务脚本'));
        if (!magpieOk) errors.push(t('喜鹊清单'));
        if (!refresh || !results || errors.length) {
          const summary = refresh ? t('源目录刷新完成：{{ok}} 个成功，{{failed}} 个失败（详见逐源结果）。', {
            ok: refresh.refreshed, failed: refresh.failed,
          }) : '';
          setNotice({ tone: 'alert', text: [summary, errors.join(' / '), t('检查更新失败，请稍后重试。')].filter(Boolean).join(' ') });
          return;
        }
        setNotice({
          tone: refresh.failed > 0 ? 'alert' : 'status',
          text: t('检查更新完成：已刷新 {{refreshed}} 个插件源，{{failed}} 个失败；{{scriptUpdates}} 个已安装脚本可更新。不会自动安装新版本。', {
            refreshed: refresh.refreshed, failed: refresh.failed,
            scriptUpdates: results.filter(item => item.available).length,
          }),
        });
      })
      .finally(() => {
        actionControllersRef.current.delete(controller);
        if (mountedRef.current) {
          setReload((n) => n + 1);
          setChildReload((n) => n + 1);
          setCheckingUpdates(false);
        }
      });
  };

  const statusOfError = (error: unknown): number => (
    typeof error === 'object' && error !== null && 'status' in error
      ? Number((error as { status?: unknown }).status)
      : NaN
  );

  const runEnable = (row: PluginRow) => {
    if (row.installRevision == null || actionBusyId) return;
    const version = row.activeVersion ?? row.version ?? row.versions[row.versions.length - 1];
    if (!version) {
      setNotice({ tone: 'alert', text: t('无法确定要启用的版本，请前往安装管理页处理。') });
      return;
    }
    setActionBusyId(row.entryId);
    setNotice(null);
    const controller = startActionController();
    pluginInstallAction(
      row.entryId,
      'enable',
      { expected_revision: row.installRevision, version },
      controller.signal,
    ).then(
      () => {
        if (!mountedRef.current || controller.signal.aborted) return;
        setNotice({ tone: 'status', text: t('已启用插件：{{name}}', { name: row.name }) });
        reloadSnapshots();
      },
      (error: unknown) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        setNotice({
          tone: 'alert',
          text: statusOfError(error) === 409
            ? t('插件安装状态已变化，请刷新页面后重试（未自动重试）。')
            : t('启用插件失败：{{name}}', { name: row.name }),
        });
      },
    ).finally(() => {
      actionControllersRef.current.delete(controller);
      if (mountedRef.current) setActionBusyId(null);
    });
  };

  const handleToggleEnable = (row: PluginRow, nextEnabled: boolean) => {
    if (row.kind === 'magpie-catalog' || row.installed !== true || row.installRevision == null || actionBusyId) return;
    if (nextEnabled) {
      runEnable(row);
      return;
    }
    const revision = row.installRevision;
    setConfirm({
      title: t('停用插件'),
      message: t('确定停用「{{name}}」吗？停用后该插件不再参与新派发，账号和配置不会删除。', { name: row.name }),
      confirmText: t('停用'),
      danger: true,
      onConfirm: async () => {
        setActionBusyId(row.entryId);
        setNotice(null);
        const controller = startActionController();
        try {
          await pluginInstallAction(row.entryId, 'disable', { expected_revision: revision }, controller.signal);
          if (!mountedRef.current || controller.signal.aborted) return;
          setNotice({ tone: 'status', text: t('已停用插件：{{name}}', { name: row.name }) });
          reloadSnapshots();
        } catch (error) {
          if (!mountedRef.current || controller.signal.aborted) return;
          const message = statusOfError(error) === 409
            ? t('插件安装状态已变化，请刷新页面后重试（未自动重试）。')
            : t('停用插件失败：{{name}}', { name: row.name });
          setNotice({ tone: 'alert', text: message });
          throw new Error(message);
        } finally {
          actionControllersRef.current.delete(controller);
          if (mountedRef.current) setActionBusyId(null);
        }
      },
    });
  };

  const delegated = rail === 'scheduled' || rail === 'collectors';
  const pane = paneResults?.rail === rail ? paneResults : null;
  const selectableRows = useMemo(() => {
    // Filter before the collector rail collapses namesakes. A mirror may precede the installed origin.
    const candidates = delegated ? rowsForRail(rows.filter((row) => row.installed === true), rail) : visible;
    return candidates.filter((row) => row.kind !== 'magpie-catalog' && row.installed === true
      && row.installRevision != null && (!delegated || pane?.installedIds.has(row.entryId)));
  }, [delegated, rows, rail, visible, pane]);
  const selectedRows = useMemo(
    () => selectableRows.filter((r) => selectedIds.has(r.entryId)),
    [selectableRows, selectedIds],
  );
  const enableTargets = useMemo(
    () => selectedRows.filter((r) => r.installState === 'disabled' || r.installState === 'approved'),
    [selectedRows],
  );
  const disableTargets = useMemo(
    () => selectedRows.filter((r) => r.installState === 'enabled'),
    [selectedRows],
  );
  const updatable = useMemo(() => selectableRows.filter((row) =>
    row.updatable && row.updateCandidate && enabledSources.has(row.updateCandidate.source_id)
  ), [selectableRows, enabledSources]);
  const updateTargets = updatable.filter((row) => selectedIds.has(row.entryId));

  const toggleSelect = (entryId: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(entryId);
      else next.delete(entryId);
      return next;
    });
  };

  const executeBatchQueue = async (action: BatchActionKind, initialItems: BatchQueueItem[]) => {
    setBatchBusy(true);
    setNotice(null);
    const working = [...initialItems];
    let freshInstallsById: Map<string, PluginInstall> | null = null;
    let freshSources: PluginSource[] = [];
    if (action === 'update') {
      const controller = startActionController();
      try {
        const [freshInstalls, sources] = await Promise.all([
          listPluginInstalls(controller.signal),
          listPluginSources(controller.signal),
        ]);
        if (!mountedRef.current) return;
        freshInstallsById = new Map(freshInstalls.map((item) => [item.plugin_id, item]));
        freshSources = sources;
      } catch {
        if (!mountedRef.current) return;
        const error = t('读取最新安装状态失败，批量更新未执行。');
        setBatchItems(working.map(item => item.status === 'pending' ? { ...item, status: 'failed', error } : item));
        setBatchBusy(false);
        setNotice({ tone: 'alert', text: error });
        return;
      } finally {
        actionControllersRef.current.delete(controller);
      }
    }
    for (let i = 0; i < working.length; i += 1) {
      const entry = working[i];
      if (entry.status !== 'pending') continue;
      const row = entry.row;
      const version = row.activeVersion ?? row.version ?? row.versions[row.versions.length - 1];
      if (row.installRevision == null || (action === 'enable' && !version)) {
        working[i] = { ...entry, status: 'failed', error: t('缺少安装修订号或版本信息') };
        if (mountedRef.current) setBatchItems([...working]);
        continue;
      }
      working[i] = { ...entry, status: 'running', error: undefined };
      if (mountedRef.current) setBatchItems([...working]);
      const controller = startActionController();
      try {
        if (action === 'update') {
          const freshInstall = freshInstallsById?.get(row.entryId);
          if (!freshInstall) throw new Error(t('安装记录不存在或已卸载'));
          const confirmedSource = entry.confirmedSource;
          const freshSource = freshSources.find((source) => source.id === row.sourceName);
          if (!confirmedSource || !freshSource || freshSource.enabled === false
            || freshSource.revision !== confirmedSource.revision || !sameSourcePolicy(freshSource, confirmedSource)) {
            throw new Error(t('插件源修订已变化，请先刷新页面后再试。'));
          }
          await updateOnePluginInstall(freshInstall, freshSources, controller.signal, {
            revision: row.installRevision, update: row.updateCandidate,
          });
        } else {
          await pluginInstallAction(
            row.entryId,
            action,
            action === 'enable'
              ? { expected_revision: row.installRevision, version }
              : { expected_revision: row.installRevision },
            controller.signal,
          );
        }
        if (!mountedRef.current || controller.signal.aborted) return;
        working[i] = { ...entry, status: 'done', error: undefined };
      } catch (error) {
        if (!mountedRef.current || controller.signal.aborted) return;
        if (error instanceof PluginUpdatePermissionChangeError) {
          // 权限变化不自动批准：既不是失败也不是成功，需用户单独确认。
          working[i] = { ...entry, status: 'warning', error: t('新版本权限有变化，未自动批准，请单独确认更新') };
        } else if (error instanceof PluginUpdateUnconfirmedError) {
          // 请求可能已生效但回执未确认：不得重试，先刷新核对真实状态。
          working[i] = { ...entry, status: 'unconfirmed', error: error.message };
        } else if (statusOfError(error) === 409) {
          working[i] = { ...entry, status: 'failed', conflict: true, error: t('修订号冲突（409），请刷新后重试') };
        } else {
          const detail = action === 'update' && error instanceof Error && error.message ? error.message : t('操作失败');
          working[i] = { ...entry, status: 'failed', error: detail };
        }
      } finally {
        actionControllersRef.current.delete(controller);
        if (mountedRef.current) setBatchItems([...working]);
      }
    }
    if (!mountedRef.current) return;
    // 重试只执行可重试的失败项，汇总始终覆盖整个队列。
    const ok = working.filter(item => item.status === 'done').length;
    const warningCount = working.filter(item => item.status === 'warning').length;
    const unconfirmedCount = working.filter(item => item.status === 'unconfirmed').length;
    const conflict = working.filter(item => item.conflict).length;
    const failedCount = working.length - ok - warningCount - unconfirmedCount - conflict;
    setBatchBusy(false);
    setSelectedIds(new Set());
    setSelecting(false);
    const base = t('批量操作完成：成功 {{ok}}，冲突 {{conflict}}，失败 {{failed}}。', {
      ok,
      conflict,
      failed: failedCount,
    });
    const extra = warningCount > 0 || unconfirmedCount > 0
      ? ` ${t('需检查 {{warn}} 个，结果待确认 {{unconfirmed}} 个。', { warn: warningCount, unconfirmed: unconfirmedCount })}`
      : '';
    setNotice({
      tone: conflict > 0 || failedCount > 0 || unconfirmedCount > 0 ? 'alert' : 'status',
      text: base + extra,
    });
    reloadSnapshots();
  };

  const runBatchAction = (action: BatchActionKind, explicit?: readonly PluginRow[]) => {
    const targets = action === 'update' ? (explicit ?? updateTargets).filter((row) => row.updatable) : selectedRows.filter((r) => (
      action === 'enable'
        ? r.installState === 'disabled' || r.installState === 'approved'
        : action === 'disable'
          ? r.installState === 'enabled'
          : r.installRevision != null
    ));
    if (targets.length === 0 || batchBusy || (action === 'update' && updatesBusy)) return;
    const openQueue = () => {
      const queued: BatchQueueItem[] = targets.map(row => ({
        row, status: 'pending',
        confirmedSource: action === 'update' && row.sourceName ? sourcesById.get(row.sourceName) : undefined,
      }));
      setBatchAccounts({});
      setBatchAction(action);
      setBatchItems(queued);
      setBatchOpen(true);
      // 确认框同步关闭，由队列弹窗独占进度和重试。卸载仍需逐项核对后再点开始。
      if (action !== 'uninstall') void executeBatchQueue(action, queued);
    };
    if (action === 'uninstall') {
      openQueue();
      return;
    }
    if (action === 'update') {
      setConfirm({
        title: explicit?.length === 1 ? t('更新到 v{{version}}', { version: targets[0].updateCandidate?.candidate_version }) : t('批量更新插件'),
        message: (
          <>
            <p>{t('将校验并升级选中的 {{count}} 个可更新插件（含社区/自定义目录源）。未签名包将按包摘要钉住确认安装；权限有变化的项不会自动批准，将标为「已完成，需检查」供单独确认。', { count: targets.length })}</p>
            <ul className="plugins-update-review">
              {targets.map((row) => (
                <li key={row.key}>
                  <strong>{row.name}</strong> · {row.sourceName}
                  <div>v{row.activeVersion} → v{row.updateCandidate?.candidate_version}</div>
                  <code>SHA-256 {row.updateCandidate?.archive_sha256}</code>
                </li>
              ))}
            </ul>
          </>
        ),
        confirmText: explicit?.length === 1 ? t('更新') : t('批量更新'),
        danger: false,
        onConfirm: openQueue,
      });
      return;
    }
    setConfirm({
      title: action === 'enable' ? t('批量启用插件') : t('批量停用插件'),
      message: action === 'enable'
        ? t('将启用选中的 {{count}} 个插件。', { count: targets.length })
        : t('将停用选中的 {{count}} 个插件，账号和配置不会删除。', { count: targets.length }),
      confirmText: action === 'enable' ? t('批量启用') : t('批量停用'),
      danger: action === 'disable',
      onConfirm: openQueue,
    });
  };

  const handleRetryFailedBatch = () => {
    if (batchBusy) return;
    const reset = batchItems.map((item) => (item.status === 'failed' && !item.conflict ? { ...item, status: 'pending' as const, error: undefined } : item));
    setBatchItems(reset);
    void executeBatchQueue(batchAction, reset);
  };

  const handleInstallMissing = (pluginId: string) => {
    const matches = rows.filter(r => r.entryId === pluginId);
    if (matches.length === 1) {
      setDialog({ kind: 'detail', row: matches[0] });
    } else if (matches.length > 1) {
      setDialog(null);
      setNotice({ tone: 'alert', text: t('未找到可唯一确认的插件详情。') });
    } else {
      setDialog({ kind: 'upload', initialTab: 'remote' });
    }
  };

  const railSortRows = useMemo(() => rowsForRail(rows, rail), [rows, rail]);
  const hasDownloads = useMemo(() => railSortRows.some((r) => r.downloads !== null), [railSortRows]);
  const hasStars = useMemo(() => railSortRows.some((r) => r.stars !== null), [railSortRows]);
  const hasDistinctUpdated = useMemo(
    () => new Set(railSortRows.map((r) => r.publishedAtMs).filter((v) => v > 0)).size >= 2,
    [railSortRows],
  );
  const showSortAndView = !delegated || railSortRows.length > 0;
  const canBatch = selecting || selectableRows.length > 0;
  const displayedCount = !delegated ? visible.length
    : (rail === 'scheduled' && scheduledCount === null) || (rail === 'collectors' && data.sources.kind !== 'ready')
      ? null : pane?.count ?? null;
  const isFiltered = rail === 'providers'
    ? query.trim() !== '' || filter.ecosystem !== 'all' || filter.tier !== 'all' || filter.installed !== 'all' || filter.officialOnly
    : query.trim() !== '' || overviewType !== 'all';
  const resetKey = `${rail}:${overviewType}:${filter.ecosystem}:${filter.tier}:${filter.installed}:${filter.officialOnly}:${query.trim()}:${sort}`;
  const handleResetFilters = () => {
    setQuery('');
    setOverviewType('all');
    setFilter(DEFAULT_FILTER);
  };
  const activeDialog = useMemo<DialogsState>(() => {
    if (!dialog || dialog.kind !== 'detail') return dialog;
    const latest = rows.find((r) => r.key === dialog.row.key);
    return latest ? { kind: 'detail', row: latest } : null;
  }, [dialog, rows]);

  const loading = data.sources.kind === 'loading' || data.installs.kind === 'loading'
    || (rail === 'error' && (startupItems === null || taskCatalog.kind === 'loading'));
  const failed = data.sources.kind !== 'ready' && data.sources.kind !== 'loading'
    || data.installs.kind !== 'ready' && data.installs.kind !== 'loading';

  const railEntries = (['installed', 'updatable', 'error', 'providers', 'scheduled', 'collectors'] as PluginRailKey[]);

  return (
    <div className="plugins-page" data-testid="plugins-page" data-rail={rail} data-view={view}>
      <PluginRailMobile
        entries={railEntries}
        rail={rail}
        countOf={railCount}
        updatableOf={railUpdatable}
        onChange={changeRail}
      />

      <div className="plugins-page-layout">
        <PluginRail entries={railEntries} rail={rail} countOf={railCount} updatableOf={railUpdatable} onChange={changeRail} />

        <section className="plugins-main">
          <PluginsToolbar
            rail={rail}
            count={displayedCount}
            updatableCount={updatable.length}
            onUpdateAll={selecting ? undefined : () => runBatchAction('update', updatable)}
            updateDisabled={updatesBusy}
            query={query}
            onQuery={setQuery}
            sort={sort}
            onSort={setSort}
            view={view}
            onView={changeView}
            loading={loading || refreshingSources}
            checkingUpdates={checkingUpdates}
            magpieRefreshing={magpie.refreshing}
            showSortAndView={showSortAndView}
            showSort={!delegated || railSortRows.length > 1}
            hasDownloads={!delegated && hasDownloads}
            hasStars={!delegated && hasStars}
            hasDistinctUpdated={!delegated && hasDistinctUpdated}
            canBatch={canBatch}
            selecting={selecting}
            onToggleSelecting={() => {
              setSelecting((prev) => !prev);
              setSelectedIds(new Set());
            }}
            onSources={() => setDialog({ kind: 'sources' })}
            onUpload={() => setDialog({ kind: 'upload', initialTab: 'local' })}
            onRefresh={handleRefresh}
            onCheckUpdates={handleCheckUpdates}
            onOpenSettings={() => setDialog({ kind: 'settings', initialPane: 'capacity' })}
            onOpenDiagnostics={() => setDialog({ kind: 'diagnostics' })}
            onOpenMissing={missingPlugins.items.length > 0 ? () => setDialog({ kind: 'missing' }) : undefined}
            onTaskCreate={createTaskPlugin}
            onOpenCollectorSync={() => changeRail('collectors', true)}
            onMore={() => setDialog({ kind: 'more' })}
          />

          <PluginMissingBanner
            missing={missingPlugins}
            onOpen={() => setDialog({ kind: 'missing' })}
          />

          {selecting && canBatch && (
            <div className="plugins-batch-bar" role="region" aria-label={t('批量操作')}>
              <span>{t('已选 {{count}} 项', { count: selectedRows.length })}</span>
              <div className="plugins-badges">
                <Button size="xs" variant="ghost" onClick={() => setSelectedIds(new Set(selectableRows.map((r) => r.entryId)))}>
                  {t('全选')}
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setSelectedIds(new Set())}>
                  {t('取消选择')}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={updatable.length === 0}
                  title={t('只选中当前存在已核实更新候选的插件；不改变更新审批')}
                  onClick={() => setSelectedIds(new Set(updatable.map((r) => r.entryId)))}
                >
                  {t('仅选可更新')}
                  {updatable.length > 0 && <span className="plugins-seg-count" aria-hidden="true">{updatable.length}</span>}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  loading={checkingUpdates}
                  disabled={checkingUpdates}
                  title={t('刷新插件源目录后重新评估可更新项，不批准或安装任何版本')}
                  onClick={handleCheckUpdates}
                >
                  {t('批量检查更新')}
                </Button>
                <Button size="xs" variant="outline" loading={batchBusy && batchAction === 'update'} disabled={updateTargets.length === 0 || updatesBusy} onClick={() => runBatchAction('update')}>
                  {t('批量更新')}
                  {updateTargets.length > 0 && <span className="plugins-seg-count" aria-hidden="true">{updateTargets.length}</span>}
                </Button>
                <Button size="xs" variant="outline" loading={batchBusy} disabled={enableTargets.length === 0} onClick={() => runBatchAction('enable')}>
                  {t('批量启用')}
                  {enableTargets.length > 0 && <span className="plugins-seg-count" aria-hidden="true">{enableTargets.length}</span>}
                </Button>
                <Button size="xs" variant="danger" loading={batchBusy} disabled={disableTargets.length === 0} onClick={() => runBatchAction('disable')}>
                  {t('批量停用')}
                  {disableTargets.length > 0 && <span className="plugins-seg-count" aria-hidden="true">{disableTargets.length}</span>}
                </Button>
                <Button size="xs" variant="danger" loading={batchBusy} disabled={selectedRows.length === 0} onClick={() => runBatchAction('uninstall')}>
                  {t('批量卸载')}
                  {selectedRows.length > 0 && <span className="plugins-seg-count" aria-hidden="true">{selectedRows.length}</span>}
                </Button>
              </div>
            </div>
          )}

          {notice && (
            <p role={notice.tone} aria-live="polite" className={notice.tone === 'alert' ? 'plugins-detail-note' : 'form-hint'}>
              {notice.text}
            </p>
          )}

          {loading ? (
            <SkeletonList rows={4} />
          ) : failed && rows.length === 0 && rail !== 'scheduled' ? (
            <div className="plugins-empty" role="status">
              <p>{t('插件数据暂时不可用，请稍后重试。')}</p>
              <Button variant="outline" size="sm" onClick={handleRefresh}>
                {t('重新加载')}
              </Button>
            </div>
          ) : (
            <PluginUpdates.Provider value={{
              installed: installedById,
              enabledSources,
              busy: updatesBusy || selecting,
              checkingId,
              check: checkOne,
              update: (row) => runBatchAction('update', [row]),
            }}>
              <PluginsGalleryPane
                rail={rail}
                visible={visible}
                query={query}
                sort={sort}
                reloadToken={childReload}
                onRefresh={reloadSnapshots}
                onPaneResults={setPaneResults}
                sharedTasks={taskCatalog}
                scheduledRows={scheduledRows}
                collectorCatalog={rail === 'collectors' ? rows : undefined}
                onOpenSources={() => setDialog({ kind: 'sources' })}
                onCreatePlugin={createTaskPlugin}
                onBrowseProviders={() => changeRail('providers')}
                onCheckUpdates={handleCheckUpdates}
                sharedSources={data.sources}
                sharedInstalls={data.installs}
                scheduledPane={ScheduledPane}
                collectorsPane={CollectorsPane}
                directoryOpen={params.get('panel') === 'sync'}
                onDirectoryChange={(open) => changeRail('collectors', open)}
                overviewType={overviewType}
                onOverviewType={setOverviewType}
                overviewCounts={overviewCounts}
                filter={filter}
                onFilter={setFilter}
                ecoCounts={ecoCounts}
                tierCounts={tierCounts}
                hasMagpie={!!magpieCatalog && (magpieCatalog.entries.length > 0 || magpieCatalog.counts.total > 0)}
                view={view}
                selecting={selecting}
                selectedIds={selectedIds}
                onToggleSelect={toggleSelect}
                actionBusyId={actionBusyId}
                onToggleEnable={handleToggleEnable}
                onOpenDetail={(row) => setDialog({ kind: 'detail', row })}
                onOpenNotes={(value) => setDialog({ kind: 'notes', value })}
                isFiltered={isFiltered}
                onResetFilters={handleResetFilters}
                onClearQuery={() => setQuery('')}
                resetKey={resetKey}
              />
            </PluginUpdates.Provider>
          )}
        </section>
      </div>

      <PluginsDialogs
        state={activeDialog}
        onClose={() => {
          setDialog(null);
          if (params.get('entry') || params.get('provider')) {
            deepLinkHandledRef.current = null;
            const nextParams = new URLSearchParams(params);
            nextParams.delete('entry');
            nextParams.delete('provider');
            for (const key of ['ecosystem', 'source', 'magpieId', 'selector', 'catalogVersion']) nextParams.delete(key);
            setParams(nextParams, { replace: true });
          }
        }}
        sources={data.sources}
        installs={data.installs}
        sourceMeta={sourceMeta}
        onSourceMetaChange={(id, meta) => setSourceMeta((prev) => ({ ...prev, [id]: meta }))}
        startupById={startupById}
        providerTogglesByPlugin={providerToggles}
        onProviderTogglesChange={(pluginId, next) => setProviderToggles((prev) => ({ ...prev, [pluginId]: next }))}
        missingPlugins={missingPlugins}
        onInstallMissing={handleInstallMissing}
        onOpenNotes={(value) => setDialog({ kind: 'notes', value })}
        onOpenStartup={(pluginId, name) => setDialog({ kind: 'startup', pluginId, name })}
        onOpenSettingsPane={(initialPane) => setDialog({ kind: 'settings', initialPane })}
        onOpenRemoteInstall={() => setDialog({ kind: 'upload', initialTab: 'remote' })}
        actionBusyId={actionBusyId}
        onToggleEnable={handleToggleEnable}
        onReload={reloadSnapshots}
        batchState={batchOpen ? {
          open: batchOpen,
          action: batchAction,
          items: batchItems,
          running: batchBusy,
          accounts: batchAccounts,
          onRemove: (entryId) => setBatchItems((prev) => prev.filter((item) => item.row.entryId !== entryId)),
          onStart: () => { void executeBatchQueue(batchAction, batchItems); },
          onRetryFailed: handleRetryFailedBatch,
          onClose: () => { if (!batchBusy) setBatchOpen(false); },
        } : null}
      />
      <ConfirmDialog state={confirm} onClose={() => setConfirm(null)} />
    </div>
  );
}

export default PluginsPage;

// 供其它模块/测试复用的计数口径（不发请求）。
export function railCountOf(counts: ReturnType<typeof countRows>, key: PluginRailKey, providerCount?: number): number | null {
  switch (key) {
    case 'installed': return counts.installed;
    case 'updatable': return counts.updatable;
    case 'error': return counts.error;
    case 'providers': return providerCount ?? counts.total;
    default: return null;
  }
}
