import PluginIcon from '../../../components/plugins/PluginIcon';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Badge, Button, Modal } from '../../../components/ui';
import {
  pluginInstallAction,
  type PluginInstall,
  type PluginSource,
} from '../../../api/pluginCenter';
import {
  listLocalCollectors,
  previewLocalCollector,
  scanLocalCollector,
  type LocalCollectorRuntime,
} from '../../../api/localCollectors';
import { downloadInstalledPluginZip, exportPluginZip } from '../../../api/pluginExtras';
import type { PluginSortKey, PluginViewMode } from '../docs';
import {
  collectorEntries,
  installedCollectorVersions,
  type Resource,
} from '../resourceTypes';
import {
  buildCollectorRows,
  countCollectorSourceBuckets,
  filterCollectorRows,
  type CollectorRow,
  type ManageSourceBucket,
  type PaneResults,
} from './managePanes';
import { InstallBadge, ResourceStatus, Segmented } from './ManageShared';
import { PluginNotesButton } from '../PluginsCards';
import type { PluginNotesValue } from '../PluginNotesDialog';
import type { PluginRow } from '../mappers';
import { PluginUpdateControl } from '../PluginUpdateControl';
import { useCollectorsData } from './useManageData';
import './managePanes.css';

export type CollectorsPaneProps = {
  query?: string;
  view?: PluginViewMode;
  sort?: PluginSortKey;
  selecting?: boolean;
  selectedIds?: ReadonlySet<string>;
  onToggleSelect?: (entryId: string, checked: boolean) => void;
  reloadToken?: number;
  onRefresh?: () => void;
  onClearQuery?: () => void;
  onOpenSources?: () => void;
  onPaneResults?: (results: PaneResults) => void;
  collectorCatalog?: readonly PluginRow[];
  onOpenNotes?: (notes: PluginNotesValue) => void;
  directoryOpen?: boolean;
  onDirectoryChange?: (open: boolean) => void;
  sharedSources?: Resource<PluginSource[]>;
  sharedInstalls?: Resource<PluginInstall[]>;
};

type CollectorInstallFilter = 'all' | 'installed' | 'uninstalled' | 'updatable';

const SOURCE_LABEL: Record<ManageSourceBucket, string> = {
  all: '全部',
  official: '官方',
  community: '社区',
  custom: '自定义源',
  local: '本地',
};

const INSTALL_LABEL: Record<CollectorInstallFilter, string> = {
  all: '全部',
  installed: '已安装',
  uninstalled: '未安装',
  updatable: '可更新',
};

type RuntimeLoad =
  | { kind: 'loading' }
  | { kind: 'ready'; storageAvailable: boolean; byId: Map<string, LocalCollectorRuntime> }
  | { kind: 'unavailable' };

type RowActionResult = {
  tone: 'status' | 'alert';
  text: string;
  detail?: string;
};

// Lifecycle calls address a global package ID. A catalogue match alone cannot
// authorize actions against an existing provider, mixed record or duplicate ID.
function indexCollectorInstalls(installs: readonly PluginInstall[]) {
  const installRecordById = new Map<string, PluginInstall>();
  const conflicts = new Set<string>();
  for (const item of installs) {
    if (item.state === 'uninstalled') continue;
    const id = item.plugin_id;
    const candidates = Object.values(item.versions).filter((v) => v.installed || item.state === 'approved');
    const valid = candidates.length > 0 && candidates.every((v) => v.category === 'local_collector')
      && (item.active_version === null ? item.state !== 'enabled' : candidates.some((v) => v.version === item.active_version));
    if (!valid || installRecordById.has(id) || conflicts.has(id)) {
      installRecordById.delete(id);
      conflicts.add(id);
    } else {
      installRecordById.set(id, item);
    }
  }
  return { installRecordById, conflicts };
}

function collectorVersion(record: PluginInstall) {
  if (record.active_version) return record.versions[record.active_version];
  const candidates = Object.values(record.versions).filter((v) => v.installed || record.state === 'approved');
  return candidates.length === 1 ? candidates[0] : undefined;
}

/**
 * 插件页「用量采集」rail（对齐 A2A 采集视图与详情弹窗）：
 * 展示本地采集器目录、安装状态以及 `/api/plugins/collectors` 返回的真实运行器状态。
 * 支持卡片/列表切换、筛选可更新项、内联启停、详情弹窗（3 格统计 + 只读沙箱说明 + 目录/权限 + 导出 ZIP + 卸载）。
 */
export default function CollectorsPane({
  query,
  view = 'list',
  sort = 'default',
  selecting = false,
  selectedIds,
  onToggleSelect,
  reloadToken = 0,
  onRefresh,
  onClearQuery,
  onOpenSources,
  onPaneResults,
  collectorCatalog,
  onOpenNotes,
  directoryOpen,
  onDirectoryChange,
  sharedSources,
  sharedInstalls,
}: CollectorsPaneProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const [reload, setReload] = useState(0);
  const useShared = sharedSources !== undefined && sharedInstalls !== undefined;
  const fetched = useCollectorsData(reload + reloadToken, !useShared);
  const sources = useShared ? sharedSources : fetched.sources;
  const installs = useShared ? sharedInstalls : fetched.installs;
  const entries = useMemo(
    () => (useShared ? (sharedSources.kind === 'ready' ? collectorEntries(sharedSources.value) : []) : fetched.entries),
    [useShared, sharedSources, fetched.entries],
  );
  const installRows = useMemo(
    () => (useShared ? (sharedInstalls.kind === 'ready' ? installedCollectorVersions(sharedInstalls.value) : []) : fetched.installRows),
    [useShared, sharedInstalls, fetched.installRows],
  );
  const { installRecordById, conflicts } = useMemo(
    () => indexCollectorInstalls(installs.kind === 'ready' ? installs.value : []), [installs],
  );

  const [source, setSource] = useState<ManageSourceBucket>('all');
  const [install, setInstall] = useState<CollectorInstallFilter>('all');
  const [runtime, setRuntime] = useState<RuntimeLoad>({ kind: 'loading' });
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [rescan, setRescan] = useState<LocalCollectorRuntime | null>(null);
  const [directoryTarget, setDirectoryTarget] = useState<string | null>(null);
  const [detailRowId, setDetailRowId] = useState<string | null>(null);
  const [rowFeedback, setRowFeedback] = useState<Record<string, RowActionResult>>({});
  const actionControllersRef = useRef<Set<AbortController>>(new Set());
  const mountedRef = useRef(true);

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
    setRuntime({ kind: 'loading' });
    listLocalCollectors(controller.signal).then(
      (res) => {
        if (!active) return;
        const byId = new Map<string, LocalCollectorRuntime>();
        const duplicateIds = new Set<string>();
        for (const item of res.collectors) {
          if (byId.has(item.plugin_id)) duplicateIds.add(item.plugin_id);
          byId.set(item.plugin_id, item);
        }
        for (const id of duplicateIds) byId.delete(id);
        setRuntime({ kind: 'ready', storageAvailable: res.storage_available, byId });
      },
      () => {
        if (!active) return;
        setRuntime({ kind: 'unavailable' });
      },
    );
    return () => { active = false; controller.abort(); };
  }, [reload, reloadToken]);

  const allRows = useMemo(() => {
    const hasInstalls = installs.kind === 'ready';
    return buildCollectorRows(entries, installRows, hasInstalls).map((row): CollectorRow =>
      conflicts.has(row.id) ? { ...row, installed: null, active: false, approved: false, installSources: [] } : row);
  }, [entries, installRows, installs.kind, conflicts]);

  const sourceCounts = useMemo(() => countCollectorSourceBuckets(allRows), [allRows]);
  const rows = useMemo(() => {
    const base = install === 'updatable'
      ? filterCollectorRows(allRows, { query, source, install: 'installed' }).filter(
        (row) => installRecordById.get(row.id)?.updatable === true,
      )
      : filterCollectorRows(allRows, { query, source, install });
    if (sort === 'installed-first') {
      return [...base].sort((a, b) => Number(b.installed === true) - Number(a.installed === true) || a.name.localeCompare(b.name));
    }
    if (sort === 'name') {
      return [...base].sort((a, b) => a.name.localeCompare(b.name));
    }
    return base;
  }, [allRows, query, source, install, installRecordById, sort]);

  useEffect(() => {
    onPaneResults?.({
      rail: 'collectors',
      count: rows.length,
      installedIds: new Set(rows.filter((row) => {
        const record = installRecordById.get(row.id);
        return record && collectorVersion(record);
      }).map((row) => row.id)),
    });
  }, [onPaneResults, rows, installRecordById]);

  // Use the exact installation receipt or a single visible origin. Never show
  // another source's notes or links for a merged collector row.
  const metadataById = useMemo(() => {
    const byId = new Map<string, PluginRow>();
    const visible = new Map(rows.map((row) => [row.id, row]));
    const duplicates = new Set<string>();
    for (const item of collectorCatalog ?? []) {
      if (item.family !== 'local_collector') continue;
      const row = visible.get(item.entryId);
      if (!row || row.installed === null) continue;
      const record = installRecordById.get(row.id);
      if (record) {
        if (item.installed !== true || item.installRevision !== record.revision
          || item.sourceName !== collectorVersion(record)?.source_id) continue;
      } else if (row.installSources.length !== 1 || item.sourceName !== row.installSources[0] || item.installed !== false) {
        continue;
      }
      if (byId.has(row.id)) duplicates.add(row.id);
      byId.set(row.id, item);
    }
    for (const id of duplicates) byId.delete(id);
    return byId;
  }, [rows, collectorCatalog, installRecordById]);

  // Independent reads may straddle an install/disable/upgrade. Never attach an
  // old runner's status, permissions or counters to the new install revision.
  const matchedRuntime = useMemo(() => {
    const map = new Map<string, LocalCollectorRuntime>();
    if (runtime.kind === 'ready' && runtime.storageAvailable) {
      for (const [id, state] of runtime.byId) {
        const record = installRecordById.get(id);
        if (record && record.revision === state.revision && record.active_version === state.active_version
          && record.state === state.state) {
          const active = record.state === 'enabled' && record.active_version !== null
            && state.runner_attached && state.runner_version === record.active_version
            && record.versions[record.active_version]?.category === 'local_collector';
          map.set(id, { ...state, runtime_authorized: active && state.runtime_authorized });
        }
      }
    }
    return map;
  }, [runtime, installRecordById]);
  const installedRows = allRows.filter((row) => row.installed === true);
  const directoryRows = directoryTarget
    ? [...installedRows].sort((a, b) => Number(b.id === directoryTarget) - Number(a.id === directoryTarget))
    : installedRows;
  const installedCount = installs.kind === 'ready' && !allRows.some((row) => row.installed === null)
    ? installedRows.length : null;
  const readyRunnerCount = installedCount !== null && runtime.kind === 'ready'
    && installedRows.every((row) => matchedRuntime.has(row.id))
    ? installedRows.filter((row) => matchedRuntime.get(row.id)?.runtime_authorized).length
    : null;

  const fmtTime = (ms: number | null | undefined) => (
    ms == null ? '—' : new Date(ms).toLocaleString(i18n?.language)
  );

  const isFiltered = source !== 'all' || install !== 'all' || Boolean(query?.trim());

  const refreshAll = () => {
    setReload((n) => n + 1);
    onRefresh?.();
  };

  const handleToggleInstall = (row: CollectorRow, record: PluginInstall) => {
    if (busyKey) return;
    const enabling = record.state !== 'enabled';
    const version = collectorVersion(record)?.version;
    if (enabling && !version) {
      setRowFeedback((prev) => ({
        ...prev,
        [row.id]: { tone: 'alert', text: t('无法确定要启用的版本，请前往安装管理页处理。') },
      }));
      return;
    }
    setBusyKey(`toggle:${row.id}`);
    setRowFeedback((prev) => {
      const next = { ...prev };
      delete next[row.id];
      return next;
    });
    const controller = startActionController();
    pluginInstallAction(
      row.id,
      enabling ? 'enable' : 'disable',
      enabling ? { expected_revision: record.revision, version } : { expected_revision: record.revision },
      controller.signal,
    ).then(
      () => {
        if (!mountedRef.current || controller.signal.aborted) return;
        setRowFeedback((prev) => ({
          ...prev,
          [row.id]: { tone: 'status', text: enabling ? t('已启用插件：{{name}}', { name: row.name }) : t('已停用插件：{{name}}', { name: row.name }) },
        }));
        refreshAll();
      },
      () => {
        if (!mountedRef.current || controller.signal.aborted) return;
        setRowFeedback((prev) => ({
          ...prev,
          [row.id]: { tone: 'alert', text: enabling ? t('启用插件失败：{{name}}', { name: row.name }) : t('停用插件失败：{{name}}', { name: row.name }) },
        }));
      },
    ).finally(() => {
      actionControllersRef.current.delete(controller);
      if (mountedRef.current) setBusyKey(null);
    });
  };

  const handleScan = (pluginId: string, reset = false) => {
    const target = matchedRuntime.get(pluginId);
    if (busyKey || !target?.runtime_authorized || (reset && rescan !== target)) return;
    setRescan(null);
    setBusyKey(`scan:${pluginId}`);
    setRowFeedback((prev) => {
      const next = { ...prev };
      delete next[pluginId];
      return next;
    });
    const controller = startActionController();
    scanLocalCollector(pluginId, reset ? { reset_cursor: true } : {}, controller.signal).then(
      (res) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        if (res.plugin_id !== pluginId || res.version !== target.active_version || res.summary.last_error) {
          setRowFeedback((prev) => ({
            ...prev,
            [pluginId]: { tone: 'alert', text: t('采集扫描失败，请检查插件状态与日志。') },
          }));
          refreshAll();
          return;
        }
        setRowFeedback((prev) => ({
          ...prev,
          [pluginId]: {
            tone: 'status',
            text: t('扫描完成：本次采集 {{count}} 条记录{{more}}', {
              count: res.scanned_items,
              more: res.has_more ? t('（仍有后续数据）') : '',
            }),
          },
        }));
        setRuntime((prev) => {
          if (prev.kind !== 'ready') return prev;
          const nextMap = new Map(prev.byId);
          const existing = nextMap.get(pluginId);
          if (existing?.revision === target.revision && existing.active_version === res.version) {
            nextMap.set(pluginId, {
              ...existing,
              last_scan_at_ms: res.summary.last_scan_at_ms,
              last_item_count: res.summary.last_item_count,
              total_scans: res.summary.total_scans,
              total_items: res.summary.total_items,
              last_has_more: res.summary.last_has_more,
              last_error: res.summary.last_error,
            });
          }
          return { ...prev, byId: nextMap };
        });
      },
      (error: unknown) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        const status = typeof error === 'object' && error !== null && 'status' in error
          ? Number((error as { status?: unknown }).status)
          : NaN;
        setRowFeedback((prev) => ({
          ...prev,
          [pluginId]: {
            tone: 'alert',
            text: status === 409
              ? t('该采集器正在扫描中，请稍后再试。')
              : status === 503
                ? t('采集运行器未就绪，无法执行扫描。')
                : t('采集扫描失败，请检查插件状态与日志。'),
          },
        }));
      },
    ).finally(() => {
      actionControllersRef.current.delete(controller);
      if (mountedRef.current) setBusyKey(null);
    });
  };

  const handlePreview = (pluginId: string) => {
    const target = matchedRuntime.get(pluginId);
    if (busyKey || !target?.runtime_authorized) return;
    setBusyKey(`preview:${pluginId}`);
    setRowFeedback((prev) => {
      const next = { ...prev };
      delete next[pluginId];
      return next;
    });
    const controller = startActionController();
    previewLocalCollector(pluginId, 20, controller.signal).then(
      (res) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        const text = res.plugin_id === pluginId && res.version === target.active_version ? JSON.stringify(res.preview, null, 2) : undefined;
        if (text === undefined) {
          setRowFeedback((prev) => ({
            ...prev,
            [pluginId]: { tone: 'alert', text: t('采集预览失败，请检查插件状态。') },
          }));
          return;
        }
        setRowFeedback((prev) => ({
          ...prev,
          [pluginId]: {
            tone: 'status',
            text: t('预览成功（v{{version}}），未推进扫描游标。', { version: res.version || '—' }),
            detail: text.length > 1800 ? `${text.slice(0, 1800)}…` : text,
          },
        }));
      },
      (error: unknown) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        const status = typeof error === 'object' && error !== null && 'status' in error
          ? Number((error as { status?: unknown }).status)
          : NaN;
        setRowFeedback((prev) => ({
          ...prev,
          [pluginId]: {
            tone: 'alert',
            text: status === 503
              ? t('采集运行器未就绪，无法预览。')
              : t('采集预览失败，请检查插件状态。'),
          },
        }));
      },
    ).finally(() => {
      actionControllersRef.current.delete(controller);
      if (mountedRef.current) setBusyKey(null);
    });
  };

  const detailRow = detailRowId ? rows.find((r) => r.id === detailRowId) ?? null : null;

  // 采集范围：服务端采集器可在此切换；「当前电脑」采集需要桌面宿主，
  // 纯 Web 网关没有本机采集代理，选项禁用并说明原因。
  const collectorScope: 'server' | 'client' = 'server';

  return (
    <div className="manage-pane" data-testid="collectors-pane" data-view={view}>
      <div className="manage-scope">
        <span className="manage-scope-label">{t('采集范围')}</span>
        <div className="manage-segmented" role="group" aria-label={t('采集范围')}>
          <button type="button" className="manage-segmented-item" aria-pressed={collectorScope === 'server'} disabled>
            {t('远程服务器')}
          </button>
          <button
            type="button"
            className="manage-segmented-item"
            aria-pressed={false}
            disabled
            title={t('当前电脑采集需要桌面端宿主（AIGX Web 网关无本机采集代理）')}
          >
            {t('当前电脑')}
          </button>
        </div>
        <span className="manage-hint">
          {t('AIGX 为 Web 网关，仅支持远程服务器上的采集器；「当前电脑」采集需桌面端宿主，暂不可用。')}
        </span>
      </div>
      {runtime.kind === 'unavailable' && (
        <div role="status" className="manage-notice">
          <strong>{t('采集运行不可用')}</strong>
          <p className="manage-row-meta">
            {t('当前部署未启用本地采集运行接口（/api/plugins/collectors），只展示目录条目与安装状态；无法启动扫描或预览。')}
          </p>
        </div>
      )}

      <div className="manage-filters">
        <Segmented<ManageSourceBucket>
          label={t('来源')}
          value={source}
          onChange={setSource}
          options={(Object.keys(SOURCE_LABEL) as ManageSourceBucket[]).map((key) => ({
            value: key,
            label: t(SOURCE_LABEL[key]),
            count: sources.kind === 'ready' && installs.kind === 'ready' ? sourceCounts[key] : undefined,
          }))}
        />
        <Segmented<CollectorInstallFilter>
          label={t('安装状态')}
          value={install}
          onChange={setInstall}
          options={(['all', 'installed', 'uninstalled', 'updatable'] as CollectorInstallFilter[]).map((key) => ({
            value: key,
            label: t(INSTALL_LABEL[key]),
          }))}
        />
        {onDirectoryChange && (
          <Button variant="outline" size="sm" onClick={() => onDirectoryChange(true)}>
            {t('目录与同步')}
          </Button>
        )}
        {onOpenSources && (
          <Button variant="outline" size="sm" onClick={onOpenSources}>
            {t('管理自定义源')}
          </Button>
        )}
        {!onRefresh && (
          <Button variant="outline" size="sm" onClick={() => setReload((n) => n + 1)}>
            {t('刷新')}
          </Button>
        )}
      </div>

      <div className="manage-summary" aria-label={t('采集器汇总')}>
        <Badge tone="neutral">{sources.kind === 'ready' && installs.kind === 'ready' ? t('采集器 {{count}}', { count: allRows.length }) : t('本机用量采集器') + ' —'}</Badge>
        <Badge tone={installedCount !== null && installedCount > 0 ? 'success' : 'neutral'}>{installedCount !== null ? t('已安装 {{count}}', { count: installedCount }) : t('已安装') + ' —'}</Badge>
        {runtime.kind === 'ready' ? (
          <Badge tone={readyRunnerCount === null ? 'neutral' : readyRunnerCount > 0 ? 'success' : 'warning'}>
            {t('运行器已就绪 {{ready}} / {{total}}', { ready: readyRunnerCount ?? '—', total: installedCount ?? '—' })}
          </Badge>
        ) : runtime.kind === 'unavailable' ? (
          <Badge tone="warning">{t('采集运行未提供')}</Badge>
        ) : null}
      </div>

      <ResourceStatus label={t('插件源')} resource={sources} />
      <ResourceStatus label={t('安装记录')} resource={installs} />

      <section className="manage-section" aria-label={t('本地采集器目录')}>
        <h3>{t('本地采集器目录')}</h3>
        {sources.kind === 'ready' && (rows.length === 0 ? (
          <div className="manage-empty" role="status">
            <p style={{ margin: '0 0 8px' }}>
              {isFiltered ? t('当前筛选下没有本地采集器目录条目。') : t('暂无本地采集器目录条目。')}
            </p>
            {isFiltered && (
              <Button variant="outline" size="sm" onClick={() => { setSource('all'); setInstall('all'); onClearQuery?.(); }}>
                {t('重置筛选')}
              </Button>
            )}
          </div>
        ) : (
          <ul className={view === 'cards' ? 'manage-grid' : 'manage-list'}>
            {rows.map((row) => {
              const record = installRecordById.get(row.id);
              return (
                <CollectorRowItem
                  key={row.key}
                  row={row}
                  installRecord={record}
                  metadata={metadataById.get(row.id)}
                  onOpenNotes={onOpenNotes}
                  selecting={selecting}
                  selected={selectedIds?.has(row.id) ?? false}
                  onToggleSelect={onToggleSelect}
                  runtimeAvailable={runtime.kind === 'ready'}
                  runtimeState={matchedRuntime.get(row.id)}
                  busyKey={busyKey}
                  feedback={rowFeedback[row.id]}
                  fmtTime={fmtTime}
                  onToggleInstall={record ? () => handleToggleInstall(row, record) : undefined}
                  onOpenDetail={() => setDetailRowId(row.id)}
                  onScan={() => handleScan(row.id)}
                  onPreview={() => handlePreview(row.id)}
                />
              );
            })}
          </ul>
        ))}
        <p className="manage-hint">
          {t('采集器运行受已批准的 wasm.json 声明目录限制，不会访问未授权路径。')}{' '}
          <Link to="/plugin-installations">{t('前往安装管理')}</Link>
        </p>
      </section>

      {directoryOpen && onDirectoryChange && (
        <Modal open size="md" title={t('目录与同步')} onClose={() => { setRescan(null); setDirectoryTarget(null); onDirectoryChange(false); }}>
          <div className="manage-pane">
            <div className="manage-row-head">
              <strong>{t('授权目录')}</strong>
              <Button size="sm" variant="outline" disabled={busyKey !== null || runtime.kind === 'loading'}
                onClick={() => { setRescan(null); refreshAll(); }}>
                {t('刷新')}
              </Button>
            </div>
            <p className="manage-hint">{t('目录由插件包 wasm.json 白名单声明并在安装审批时固定，Web 端不支持自定义扫描路径。')}</p>
            <ResourceStatus label={t('安装记录')} resource={installs} />
            {runtime.kind === 'loading' && <p role="status">{t('加载中…')}</p>}
            {(runtime.kind === 'unavailable' || (runtime.kind === 'ready' && !runtime.storageAvailable)) && (
              <p role="alert" className="manage-row-alert">{t('采集运行不可用')}</p>
            )}
            {installedCount === 0 && <p role="status">{t('尚未安装采集器，请先从用量采集目录安装。')}</p>}
            <ul className="manage-list">
              {directoryRows.map((row) => {
                const state = matchedRuntime.get(row.id);
                const enabled = state?.runtime_authorized === true;
                const confirming = state && rescan === state;
                const locked = !enabled || busyKey !== null;
                return (
                  <li key={row.id} className="manage-row">
                    <div className="manage-row-head">
                      <PluginIcon pluginId={row.id} label={row.name} family="local_collector" size={22} />
                      <strong>{row.name}</strong>
                      <code>{row.id}</code>
                      <Badge tone={enabled ? 'success' : 'warning'}>
                        {enabled ? t('运行器已就绪') : state ? t('运行器未就绪') : t('未确认')}
                      </Badge>
                    </div>
                    <div className="manage-row-meta">
                      {t('授权目录')} · {state?.allowed_roots?.length
                        ? state.allowed_roots.map((root) => <code className="manage-root" key={root}>{root}</code>) : '—'}
                    </div>
                    {state && (
                      <p className="manage-row-meta">
                        {t('最近采集：{{time}} · 本次 {{last}} 条 · 累计 {{total}} 条（{{scans}} 次）', {
                          time: fmtTime(state.last_scan_at_ms), last: state.last_item_count,
                          total: state.total_items, scans: state.total_scans,
                        })}
                        {state.last_has_more && t('（仍有后续数据）')}
                      </p>
                    )}
                    {state?.last_error && <p role="alert" className="manage-row-alert">{t('上次错误：')}{state.last_error}</p>}
                    {confirming && <p role="alert" className="manage-row-alert">{t('重新扫描将重置此采集器的进度，可能重复统计已采集的记录。')}</p>}
                    <div className="manage-row-actions">
                      {confirming ? (
                        <>
                          <Button size="sm" variant="danger" disabled={locked} onClick={() => handleScan(row.id, true)}>{t('确认重新扫描')}</Button>
                          <Button size="sm" variant="outline" onClick={() => setRescan(null)}>{t('取消')}</Button>
                        </>
                      ) : (
                        <>
                          <Button size="sm" variant="outline" disabled={locked} onClick={() => handlePreview(row.id)}>{t('预览')}</Button>
                          <Button size="sm" variant="primary" disabled={locked} onClick={() => handleScan(row.id)}>{t('执行一次增量扫描')}</Button>
                          <Button size="sm" variant="outline" disabled={locked} onClick={() => setRescan(state ?? null)}>{t('重新扫描')}</Button>
                          <Button size="sm" variant="ghost" onClick={() => {
                            setRescan(null);
                            setDirectoryTarget(null);
                            onDirectoryChange(false);
                            setDetailRowId(row.id);
                          }}>{t('详情')}</Button>
                        </>
                      )}
                    </div>
                    {rowFeedback[row.id] && <CollectorReceipt receipt={rowFeedback[row.id]} />}
                  </li>
                );
              })}
            </ul>
          </div>
        </Modal>
      )}

      {detailRow && (
        <CollectorDetailDialog
          key={JSON.stringify([detailRow.id, installRecordById.get(detailRow.id)?.revision])}
          row={detailRow}
          receipt={rowFeedback[detailRow.id]}
          installRecord={installRecordById.get(detailRow.id)}
          metadata={metadataById.get(detailRow.id)}
          onOpenNotes={onOpenNotes && ((notes) => { setDetailRowId(null); onOpenNotes(notes); })}
          onDirectory={detailRow.installed === true && onDirectoryChange ? () => {
            setDirectoryTarget(detailRow.id);
            setDetailRowId(null);
            onDirectoryChange(true);
          } : undefined}
          runtimeAvailable={runtime.kind === 'ready'}
          runtimeState={matchedRuntime.get(detailRow.id)}
          fmtTime={fmtTime}
          busyKey={busyKey}
          onScan={() => handleScan(detailRow.id)}
          onPreview={() => handlePreview(detailRow.id)}
          onUninstalled={() => { setDetailRowId(null); refreshAll(); }}
          onClose={() => setDetailRowId(null)}
        />
      )}
    </div>
  );
}

function collectorManagementHref(row: CollectorRow): string {
  const targets = row.boundSourceIds.length ? row.boundSourceIds : row.installSources;
  return collectorHref(row.id, targets.length === 1 ? targets[0] : undefined);
}

function collectorHref(id: string, source?: string): string {
  const params = new URLSearchParams({ kind: 'local_collector', entry: id });
  if (source) params.set('source', source);
  return '/plugin-installations?' + params.toString();
}

type CollectorMetadata = {
  metadata?: PluginRow;
  onOpenNotes?: (notes: PluginNotesValue) => void;
};

function CollectorRowItem({
  row,
  metadata,
  onOpenNotes,
  installRecord,
  selecting,
  selected,
  onToggleSelect,
  runtimeAvailable,
  runtimeState,
  busyKey,
  feedback,
  fmtTime,
  onToggleInstall,
  onOpenDetail,
  onScan,
  onPreview,
}: CollectorMetadata & {
  row: CollectorRow;
  installRecord?: PluginInstall;
  selecting: boolean;
  selected: boolean;
  onToggleSelect?: (entryId: string, checked: boolean) => void;
  runtimeAvailable: boolean;
  runtimeState?: LocalCollectorRuntime;
  busyKey: string | null;
  feedback?: RowActionResult;
  fmtTime: (ms: number | null | undefined) => string;
  onToggleInstall?: () => void;
  onOpenDetail: () => void;
  onScan: () => void;
  onPreview: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const canRun = runtimeAvailable && runtimeState?.runtime_authorized === true;
  const targetVersion = installRecord && collectorVersion(installRecord);
  const scanning = busyKey === `scan:${row.id}`;
  const previewing = busyKey === `preview:${row.id}`;
  const toggling = busyKey === `toggle:${row.id}`;
  const disabledReason = !runtimeAvailable
    ? t('当前部署未启用采集运行接口，无法启动采集')
    : t('请先在插件详情或安装管理中安装并启用该采集器');

  return (
    <li className="manage-row">
      <div className="manage-row-head">
        {selecting && onToggleSelect && targetVersion && (
          <input
            type="checkbox"
            aria-label={t('选择 {{name}}', { name: row.name })}
            checked={selected}
            onChange={(e) => onToggleSelect(row.id, e.target.checked)}
          />
        )}
        <PluginIcon pluginId={row.id} label={row.name} family="local_collector" size={22} />
        <strong>{row.name}</strong>
        <code>{row.id}</code>
        {installRecord?.state === 'approved'
          ? <Badge tone="info">{t('已批准 · 未启用')}</Badge>
          : <InstallBadge installed={row.installed} />}
        {row.active && <Badge tone="info">{t('已启用（配置）')}</Badge>}
        {installRecord?.updatable && <Badge tone="warning">{t('有更新')}</Badge>}
        {runtimeAvailable && row.installed === true && (
          <Badge tone={canRun ? 'success' : 'warning'}>
            {canRun ? t('运行器已就绪') : runtimeState ? t('运行器未就绪') : t('未确认')}
          </Badge>
        )}
        <Badge tone="neutral">{t('本地')}</Badge>
      </div>
      <p className="manage-row-meta">
        {t('来源')}：{row.sourceIds.join('、') || '—'}
        {' · '}{t('声明版本')}：{row.versions.length ? row.versions.join(', ') : '—'}
      </p>
      {metadata?.description && <p className="manage-row-meta">{metadata.description}</p>}
      {runtimeState && (runtimeState.total_scans > 0 || runtimeState.last_scan_at_ms != null) && (
        <p className="manage-row-meta">
          {t('最近采集：{{time}} · 本次 {{last}} 条 · 累计 {{total}} 条（{{scans}} 次）', {
            time: fmtTime(runtimeState.last_scan_at_ms),
            last: runtimeState.last_item_count,
            total: runtimeState.total_items,
            scans: runtimeState.total_scans,
          })}
        </p>
      )}
      {runtimeState?.last_error && (
        <p className="manage-row-alert" role="alert">{t('上次错误：')}{runtimeState.last_error}</p>
      )}
      <div className="manage-row-actions">
        <Button
          variant={canRun ? 'primary' : 'outline'}
          size="sm"
          loading={scanning}
          disabled={!canRun || (busyKey !== null && !scanning)}
          title={canRun ? t('执行一次增量扫描') : disabledReason}
          onClick={onScan}
        >
          {t('运行采集')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          loading={previewing}
          disabled={!canRun || (busyKey !== null && !previewing)}
          title={canRun ? t('只读预览采样记录，不推进游标') : disabledReason}
          onClick={onPreview}
        >
          {t('预览')}
        </Button>
        {metadata && <PluginNotesButton row={metadata} onOpen={onOpenNotes} />}
        {row.installed === true && installRecord && (
          <PluginUpdateControl collectorId={row.id} revision={installRecord.revision} />
        )}
        {row.installed === false && !installRecord && row.installSources.map((source) => (
          <Link key={source} className="btn btn-primary btn-sm" to={collectorHref(row.id, source)}>
            {t('校验并安装')}{row.installSources.length > 1 ? ' · ' + source : ''}
          </Link>
        ))}
        {onToggleInstall && installRecord && targetVersion
          && (installRecord.state === 'enabled' || installRecord.state === 'disabled' || installRecord.state === 'approved') && (
          <Button
            variant="outline"
            size="sm"
            loading={toggling}
            disabled={busyKey !== null && !toggling}
            onClick={onToggleInstall}
          >
            {installRecord.state === 'enabled' ? t('停用') : t('启用')}
          </Button>
        )}
        {installRecord && !targetVersion && (
          <Link className="btn btn-outline btn-sm" to={collectorManagementHref(row)}>
            {t('打开安装管理')}
          </Link>
        )}
        <Button variant="ghost" size="sm" onClick={onOpenDetail}>
          {t('详情')}
        </Button>
        {!canRun && (
          <span className="manage-hint">
            {runtimeAvailable ? t('不可用：运行器未就绪') : t('不可用：无采集运行接口')}
          </span>
        )}
      </div>
      {feedback && (
        <CollectorReceipt receipt={feedback} />
      )}
    </li>
  );
}

function CollectorReceipt({ receipt }: { receipt: RowActionResult }): JSX.Element {
  return (
    <div role={receipt.tone} className={receipt.tone === 'alert' ? 'manage-row-alert' : 'manage-row-meta'}>
      <p style={{ margin: 0 }}>{receipt.text}</p>
      {receipt.detail && <pre className="manage-preview-json">{receipt.detail}</pre>}
    </div>
  );
}

function CollectorDetailDialog({
  row,
  metadata,
  onOpenNotes,
  onDirectory,
  receipt,
  installRecord,
  runtimeAvailable,
  runtimeState,
  fmtTime,
  busyKey,
  onScan,
  onPreview,
  onUninstalled,
  onClose,
}: CollectorMetadata & {
  row: CollectorRow;
  receipt?: RowActionResult;
  onDirectory?: () => void;
  installRecord?: PluginInstall;
  runtimeAvailable: boolean;
  runtimeState?: LocalCollectorRuntime;
  fmtTime: (ms: number | null | undefined) => string;
  busyKey: string | null;
  onScan: () => void;
  onPreview: () => void;
  onUninstalled: () => void;
  onClose: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [exporting, setExporting] = useState(false);
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const [uninstalling, setUninstalling] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'status' | 'alert'; text: string } | null>(null);
  const canRun = runtimeAvailable && runtimeState?.runtime_authorized === true;
  const roots = runtimeState?.allowed_roots ?? [];
  const requires = runtimeState?.requires ?? [];

  const exportController = useRef<AbortController | null>(null);
  useEffect(() => () => exportController.current?.abort(), []);
  const handleExportZip = () => {
    const version = installRecord && collectorVersion(installRecord);
    if (exporting || !version?.installed) return;
    const controller = new AbortController();
    exportController.current = controller;
    setExporting(true);
    setFeedback(null);
    exportPluginZip(row.id, controller.signal).then((res) => {
      if (controller.signal.aborted) return;
      downloadInstalledPluginZip(res, version);
      setFeedback({ tone: 'status', text: t('已导出插件包：{{filename}}', { filename: res.filename }) });
    }).catch(() => {
      if (!controller.signal.aborted) setFeedback({ tone: 'alert', text: t('导出插件包失败。') });
    }).finally(() => {
      if (!controller.signal.aborted) setExporting(false);
    });
  };

  const handleUninstall = () => {
    if (!installRecord || uninstalling) return;
    setUninstalling(true);
    setFeedback(null);
    pluginInstallAction(row.id, 'uninstall', { expected_revision: installRecord.revision }, new AbortController().signal).then(
      () => onUninstalled(),
      () => {
        setConfirmUninstall(false);
        setFeedback({ tone: 'alert', text: t('卸载插件失败。') });
      },
    ).finally(() => setUninstalling(false));
  };

  return (
    <Modal open onClose={onClose} title={
      <span className="plugins-inline-identity">
        <PluginIcon pluginId={row.id} label={row.name} family="local_collector" size={24} />
        <span>{row.name}</span>
      </span>
    } size="md">
      <div className="plugins-collector-stats" data-testid="collector-detail-dialog">
        <div className="plugins-stat-tile">
          <span className="plugins-stat-label">{t('授权目录数')}</span>
          <strong className="plugins-stat-value">{runtimeState?.allowed_roots?.length ?? '—'}</strong>
        </div>
        <div className="plugins-stat-tile">
          <span className="plugins-stat-label">{t('已采集记录')}</span>
          <strong className="plugins-stat-value">{runtimeState?.total_items ?? '—'}</strong>
        </div>
        <div className="plugins-stat-tile">
          <span className="plugins-stat-label">{t('扫描次数')}</span>
          <strong className="plugins-stat-value">{runtimeState?.total_scans ?? '—'}</strong>
        </div>
      </div>

      <div className="plugins-security-box" role="note">
        <strong>{t('安全边界 · 离线只读沙箱')}</strong>
        <Badge tone="success">{t('零网络权限')}</Badge>
        <p className="form-hint" style={{ margin: '4px 0 0' }}>
          {t('采集器仅能只读访问已批准的目录列表，无法发起任何外部网络请求。')}
        </p>
      </div>

      <dl className="plugins-detail-grid">
        <div><dt>{t('插件标识')}</dt><dd><code>{row.id}</code></dd></div>
        {metadata?.sourceName && <div><dt>{t('来源')}</dt><dd>{metadata.sourceName}</dd></div>}
        {metadata?.repository && (
          <div><dt>{t('开源仓库')}</dt><dd>
            {metadata.homepage && /^https?:\/\//i.test(metadata.homepage)
              ? <a href={metadata.homepage} target="_blank" rel="noopener noreferrer">{metadata.repository}</a>
              : <code>{metadata.repository}</code>}
          </dd></div>
        )}
        <div><dt>{t('安装版本')}</dt><dd>{runtimeState?.installed_version ? `v${runtimeState.installed_version}` : (installRecord?.active_version ? `v${installRecord.active_version}` : '—')}</dd></div>
        <div><dt>{t('最近采集')}</dt><dd>{fmtTime(runtimeState?.last_scan_at_ms)}</dd></div>
        <div><dt>{t('来源')}</dt><dd>{row.sourceIds.join('、') || '—'}</dd></div>
      </dl>

      {roots.length > 0 && (
        <div className="plugins-perm-block">
          <h4>{t('授权目录')}</h4>
          <p className="form-hint" style={{ margin: '0 0 4px' }}>
            {t('目录由插件包 wasm.json 白名单声明并在安装审批时固定，Web 端不支持自定义扫描路径。')}
          </p>
          <ul className="plugins-root-list">
            {roots.map((root) => <li key={root}><code>{root}</code></li>)}
          </ul>
        </div>
      )}

      {runtimeState?.last_error && (
        <p className="plugins-detail-note" role="note">{t('最近采集错误：{{error}}', { error: runtimeState.last_error })}</p>
      )}
      {runtimeState?.last_info && Object.keys(runtimeState.last_info).length > 0 && (
        <details className="plugins-perm-details">
          <summary className="plugins-perm-heading">{t('采集器运行时信息（collector.info）')}</summary>
          <pre className="manage-preview-json">{JSON.stringify(runtimeState.last_info, null, 2)}</pre>
        </details>
      )}

      {requires.length > 0 && (
        <div className="plugins-perm-block">
          <h4>{t('声明能力')}</h4>
          <div className="plugins-badges">
            {requires.map((cap) => <Badge key={cap} tone="neutral"><code>{cap}</code></Badge>)}
          </div>
        </div>
      )}

      {receipt && <CollectorReceipt receipt={receipt} />}
      {feedback && (
        <p role={feedback.tone} className={feedback.tone === 'alert' ? 'plugins-detail-note' : 'form-hint'}>
          {feedback.text}
        </p>
      )}

      <div className="plugins-detail-actions">
        <Button variant="primary" size="sm" disabled={!canRun || busyKey !== null} onClick={onScan}>
          {t('立即扫描')}
        </Button>
        <Button variant="outline" size="sm" disabled={!canRun || busyKey !== null} onClick={onPreview}>
          {t('预览')}
        </Button>
        {onDirectory && <Button variant="outline" size="sm" onClick={onDirectory}>{t('目录与同步')}</Button>}
        {metadata && <PluginNotesButton row={metadata} onOpen={onOpenNotes} />}
        {installRecord && collectorVersion(installRecord)?.installed && (
          <Button variant="outline" size="sm" loading={exporting} onClick={handleExportZip}>
            {t('导出 ZIP')}
          </Button>
        )}
        <Link
          className="btn btn-outline btn-sm"
          to={collectorManagementHref(row)}
        >
          {t('打开安装管理')}
        </Link>
        {installRecord && !confirmUninstall && (
          <Button variant="danger" size="sm" onClick={() => setConfirmUninstall(true)}>
            {t('卸载')}
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={onClose}>{t('关闭')}</Button>
      </div>

      {confirmUninstall && installRecord && (
        <div className="plugins-confirm-box" role="alertdialog" aria-label={t('确认卸载')}>
          <p>{t('确定卸载采集器「{{name}}」吗？', { name: row.name })}</p>
          <div className="plugins-badges">
            <Button variant="danger" size="sm" loading={uninstalling} onClick={handleUninstall}>
              {t('确认卸载')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => setConfirmUninstall(false)}>
              {t('取消')}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
