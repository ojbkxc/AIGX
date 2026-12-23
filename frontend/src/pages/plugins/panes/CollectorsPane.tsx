import PluginIcon from '../../../components/plugins/PluginIcon';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Badge, Button } from '../../../components/ui';
import type { PluginInstall, PluginSource } from '../../../api/pluginCenter';
import {
  listLocalCollectors,
  previewLocalCollector,
  scanLocalCollector,
  type LocalCollectorRuntime,
} from '../../../api/localCollectors';
import {
  collectorEntries,
  installedCollectorVersions,
  type Resource,
} from '../resourceTypes';
import {
  buildCollectorRows,
  countCollectorSourceBuckets,
  filterCollectorRows,
  MANAGE_INSTALL_FILTERS,
  type CollectorRow,
  type ManageInstallFilter,
  type ManageSourceBucket,
} from './managePanes';
import { InstallBadge, ResourceStatus, Segmented } from './ManageShared';
import { useCollectorsData } from './useManageData';
import './managePanes.css';

export type CollectorsPaneProps = {
  query?: string;
  reloadToken?: number;
  onRefresh?: () => void;
  onClearQuery?: () => void;
  sharedSources?: Resource<PluginSource[]>;
  sharedInstalls?: Resource<PluginInstall[]>;
};

const SOURCE_LABEL: Record<ManageSourceBucket, string> = {
  all: '全部',
  official: '官方',
  community: '社区',
  custom: '自定义源',
  local: '本地',
};

const INSTALL_LABEL: Record<ManageInstallFilter, string> = {
  all: '全部',
  installed: '已安装',
  uninstalled: '未安装',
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

/**
 * 插件页「用量采集」rail：
 * 展示本地采集器目录、安装状态以及 `/api/plugins/collectors` 返回的真实运行器状态。
 * 当采集器已启用并附着运行器时，可直接执行 `collector.preview` / `collector.scan`；
 * 当后端接口不可用（503/404）或运行器未就绪时，诚实禁用并给出原因。
 */
export default function CollectorsPane({
  query,
  reloadToken = 0,
  onRefresh,
  onClearQuery,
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
  const [source, setSource] = useState<ManageSourceBucket>('all');
  const [install, setInstall] = useState<ManageInstallFilter>('all');
  const [runtime, setRuntime] = useState<RuntimeLoad>({ kind: 'loading' });
  const [busyKey, setBusyKey] = useState<string | null>(null);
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
    listLocalCollectors(controller.signal).then(
      (res) => {
        if (!active) return;
        const byId = new Map<string, LocalCollectorRuntime>();
        for (const item of res.collectors) byId.set(item.plugin_id, item);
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
    return buildCollectorRows(entries, installRows, hasInstalls);
  }, [entries, installRows, installs.kind]);

  const sourceCounts = useMemo(() => countCollectorSourceBuckets(allRows), [allRows]);
  const rows = useMemo(() => filterCollectorRows(allRows, { query, source, install }), [allRows, query, source, install]);
  const installedCount = allRows.filter((row) => row.installed === true).length;
  const readyRunnerCount = runtime.kind === 'ready'
    ? [...runtime.byId.values()].filter((r) => r.runtime_authorized).length
    : 0;

  const fmtTime = (ms: number | null | undefined) => (
    ms == null ? '—' : new Date(ms).toLocaleString(i18n?.language)
  );

  const isFiltered = source !== 'all' || install !== 'all' || Boolean(query?.trim());

  const handleScan = (pluginId: string) => {
    if (busyKey) return;
    setBusyKey(`scan:${pluginId}`);
    setRowFeedback((prev) => {
      const next = { ...prev };
      delete next[pluginId];
      return next;
    });
    const controller = startActionController();
    scanLocalCollector(pluginId, {}, controller.signal).then(
      (res) => {
        if (!mountedRef.current || controller.signal.aborted) return;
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
          if (existing) {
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
    if (busyKey) return;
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
        const text = JSON.stringify(res.preview, null, 2);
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

  return (
    <div className="manage-pane" data-testid="collectors-pane">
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
            count: sourceCounts[key],
          }))}
        />
        <Segmented<ManageInstallFilter>
          label={t('安装状态')}
          value={install}
          onChange={setInstall}
          options={MANAGE_INSTALL_FILTERS.map((key) => ({ value: key, label: t(INSTALL_LABEL[key]) }))}
        />
        {!onRefresh && (
          <Button variant="outline" size="sm" onClick={() => setReload((n) => n + 1)}>
            {t('刷新')}
          </Button>
        )}
      </div>

      <div className="manage-summary" aria-label={t('采集器汇总')}>
        <Badge tone="neutral">{t('采集器 {{count}}', { count: allRows.length })}</Badge>
        <Badge tone={installedCount > 0 ? 'success' : 'neutral'}>{t('已安装 {{count}}', { count: installedCount })}</Badge>
        {runtime.kind === 'ready' ? (
          <Badge tone={readyRunnerCount > 0 ? 'success' : 'warning'}>
            {t('运行器已就绪 {{ready}} / {{total}}', { ready: readyRunnerCount, total: installedCount })}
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
          <ul className="manage-list">
            {rows.map((row) => (
              <CollectorRowItem
                key={row.key}
                row={row}
                runtimeAvailable={runtime.kind === 'ready'}
                runtimeState={runtime.kind === 'ready' ? runtime.byId.get(row.id) : undefined}
                busyKey={busyKey}
                feedback={rowFeedback[row.id]}
                fmtTime={fmtTime}
                onScan={() => handleScan(row.id)}
                onPreview={() => handlePreview(row.id)}
              />
            ))}
          </ul>
        ))}
        <p className="manage-hint">
          {t('采集器运行受已批准的 wasm.json 声明目录限制，不会访问未授权路径。')}{' '}
          <Link to="/plugin-installations">{t('前往安装管理')}</Link>
        </p>
      </section>
    </div>
  );
}

function CollectorRowItem({
  row,
  runtimeAvailable,
  runtimeState,
  busyKey,
  feedback,
  fmtTime,
  onScan,
  onPreview,
}: {
  row: CollectorRow;
  runtimeAvailable: boolean;
  runtimeState?: LocalCollectorRuntime;
  busyKey: string | null;
  feedback?: RowActionResult;
  fmtTime: (ms: number | null | undefined) => string;
  onScan: () => void;
  onPreview: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const canRun = runtimeAvailable && runtimeState?.runtime_authorized === true;
  const scanning = busyKey === `scan:${row.id}`;
  const previewing = busyKey === `preview:${row.id}`;
  const disabledReason = !runtimeAvailable
    ? t('当前部署未启用采集运行接口，无法启动采集')
    : t('请先在插件详情或安装管理中安装并启用该采集器');

  return (
    <li className="manage-row">
      <div className="manage-row-head">
        <PluginIcon pluginId={row.id} label={row.name} family="local_collector" size={22} />
        <strong>{row.name}</strong>
        <code>{row.id}</code>
        <InstallBadge installed={row.installed} />
        {row.active && <Badge tone="info">{t('已启用（配置）')}</Badge>}
        {runtimeAvailable && row.installed === true && (
          <Badge tone={canRun ? 'success' : 'warning'}>
            {canRun ? t('运行器已就绪') : t('运行器未就绪')}
          </Badge>
        )}
        <Badge tone="neutral">{t('本地')}</Badge>
      </div>
      <p className="manage-row-meta">
        {t('来源')}：{row.sourceIds.join('、') || '—'}
        {' · '}{t('声明版本')}：{row.versions.length ? row.versions.join(', ') : '—'}
      </p>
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
        {!canRun && (
          <span className="manage-hint">
            {runtimeAvailable ? t('不可用：运行器未就绪') : t('不可用：无采集运行接口')}
          </span>
        )}
      </div>
      {feedback && (
        <div role={feedback.tone} className={feedback.tone === 'alert' ? 'manage-row-alert' : 'manage-row-meta'}>
          <p style={{ margin: 0 }}>{feedback.text}</p>
          {feedback.detail && <pre className="manage-preview-json">{feedback.detail}</pre>}
        </div>
      )}
    </li>
  );
}
