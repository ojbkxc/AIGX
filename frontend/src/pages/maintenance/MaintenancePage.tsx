/**
 * 自动维护页主体（对齐 A2A v3.7.4 `ui-shared/maintenance-panel.tsx`）。
 *
 * 版面：页头（说明 + 刷新记录/维护设置）→ 左右分栏工作区
 *   · 左：MaintenanceSummary（维护项目清单，点选联动筛选右侧记录）
 *   · 右：MaintenanceRecords（执行记录 + 明细弹窗）
 * 数据流：20 秒静默轮询 + 页面可见性、执行中 2 秒快轮询、搜索 300ms 防抖、
 * 明细按 id 缓存最近 20 条、执行中的记录跑完自动重取、翻页越界回退、busy 互斥。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import Button from '../../components/ui/Button';
import { useToast } from '../../components/Toast';
import { api } from '../../api';
import { maintenanceReceipt } from '../../lib/maintenanceReceipt';
import type {
  MaintenanceDetailView, MaintenanceOverviewView, MaintenanceQueryParams, MaintenanceRunView,
} from '../../types/a2a';
import {
  hasFailures, maintenanceMessage, runOutcomeMessage, runOutcomeTone, stamp, type T,
} from './format';
import MaintenanceRecords from './MaintenanceRecords';
import MaintenanceSettingsDialog from './MaintenanceSettingsDialog';
import MaintenanceSummary from './MaintenanceSummary';
import Modal from '../../components/ui/Modal';
import BalanceQuerySchedulePanel from '../../components/BalanceQuerySchedulePanel';
import AccountWarmupDialog from '../accounts/AccountWarmupDialog';
import './maintenance.css';

const LIMIT = 10;
const DETAIL_CACHE_SIZE = 20;
const INITIAL_QUERY: MaintenanceQueryParams = { taskId: '', source: '', status: '', keyword: '', offset: 0, limit: LIMIT };

function remember<T>(map: Record<string, T>, id: string, value: T): Record<string, T> {
  const next = Object.fromEntries(Object.entries(map).slice(-(DETAIL_CACHE_SIZE - 1))) as Record<string, T>;
  next[id] = value;
  return next;
}

export default function MaintenancePage({
  t, onMutated, onAccount,
}: {
  t: T;
  onMutated?: () => void;
  onAccount?: (accountId: string) => void;
}): JSX.Element {
  const addToast = useToast();
  const notify = useCallback((message: string, tone: 'success' | 'error' | 'warning' = 'success') => {
    addToast(message, tone);
  }, [addToast]);

  const [overview, setOverview] = useState<MaintenanceOverviewView | null>(null);
  const [query, setQuery] = useState<MaintenanceQueryParams>(INITIAL_QUERY);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [showPacing, setShowPacing] = useState(false);
  const [savingPacing, setSavingPacing] = useState(false);
  const [warmup, setWarmup] = useState<'manual' | 'schedule' | null>(null);
  const [openId, setOpenId] = useState('');
  const [details, setDetails] = useState<Record<string, MaintenanceDetailView>>({});
  const [detailLoading, setDetailLoading] = useState('');
  const [detailError, setDetailError] = useState<Record<string, string>>({});
  const [compact, setCompact] = useState(() => window.matchMedia?.('(max-width: 700px)').matches ?? false);
  /** 最近一次成功读取总览的时间（刷新失败时保留并标为历史，不拿旧状态冒充最新）。 */
  const [lastOkAt, setLastOkAt] = useState<number | null>(null);
  const [stale, setStale] = useState(false);

  const seq = useRef(0);
  const mounted = useRef(true);
  const operation = useRef(false);
  const queryRef = useRef(query);
  queryRef.current = query;
  const overviewRef = useRef<MaintenanceOverviewView | null>(null);
  overviewRef.current = overview;
  const detailInFlight = useRef(new Set<string>());

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      seq.current += 1;
    };
  }, []);

  useEffect(() => {
    const media = window.matchMedia?.('(max-width: 700px)');
    if (!media) return undefined;
    const update = (): void => setCompact(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  const loadAbortRef = useRef<AbortController | null>(null);
  const load = useCallback(async (quiet = false): Promise<void> => {
    if (quiet && loadAbortRef.current && !loadAbortRef.current.signal.aborted) return;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const ticket = ++seq.current;
    if (!quiet) setLoading(true);
    try {
      const current = queryRef.current;
      const res = await api.getMaintenanceOverview({
        taskId: current.taskId || undefined,
        source: current.source || undefined,
        status: current.status || undefined,
        keyword: current.keyword || undefined,
        offset: current.offset ?? 0,
        limit: LIMIT,
      }, controller.signal);
      if (!mounted.current || controller.signal.aborted || ticket !== seq.current) return;
      const data = res?.data;
      if (!data || !Array.isArray(data.tasks) || !data.records || !Array.isArray(data.records.items)) {
        throw new Error('维护接口返回的数据格式无效');
      }
      setOverview(data);
      setError('');
      setStale(false);
      setLastOkAt(Date.now());
    } catch (failure) {
      if (!mounted.current || controller.signal.aborted || ticket !== seq.current) return;
      const raw = failure instanceof Error ? failure.message : String(failure);
      const message = maintenanceMessage(t, raw);
      if (overviewRef.current) {
        // 保留上次成功读取的数据并标为历史（界面显示上次时间），不冒充最新。
        setStale(true);
        if (!quiet) notify(message, 'error');
      } else {
        setError(message);
      }
    } finally {
      if (loadAbortRef.current === controller) loadAbortRef.current = null;
      if (mounted.current && ticket === seq.current) setLoading(false);
    }
  }, [notify, t]);

  useEffect(() => {
    void load();
    const visibility = (): void => { if (!document.hidden) void load(true); };
    document.addEventListener('visibilitychange', visibility);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      loadAbortRef.current?.abort();
      seq.current += 1;
    };
  }, [query, load]);

  const hasRunning = Boolean(
    overview?.warmup?.running || overview?.tasks?.some((task) => task?.running)
    || overview?.records?.items?.some((run) => run.status === 'running')
    || (openId && details[openId]?.status === 'running'),
  );
  useEffect(() => {
    const intervalMs = hasRunning ? 2_000 : 20_000;
    const timer = window.setInterval(() => { if (!document.hidden) void load(true); }, intervalMs);
    return () => clearInterval(timer);
  }, [hasRunning, load]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQuery((prev) => (prev.keyword === search.trim() ? prev : { ...prev, keyword: search.trim(), offset: 0 }));
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    const onFocusTask = (event: Event): void => {
      const taskId = (event as CustomEvent<{ taskId?: string }>).detail?.taskId;
      if (!taskId) return;
      setQuery((prev) => ({ ...prev, taskId, offset: 0 }));
      setOpenId('');
    };
    window.addEventListener('wb:maintenance-focus', onFocusTask);
    return () => window.removeEventListener('wb:maintenance-focus', onFocusTask);
  }, []);

  const fetchDetail = useCallback(async (id: string): Promise<void> => {
    if (!id || detailInFlight.current.has(id)) return;
    detailInFlight.current.add(id);
    setDetailLoading(id);
    setDetailError((prev) => remember(prev, id, ''));
    try {
      const res = await api.getMaintenanceRecord(id);
      if (!mounted.current) return;
      if (!res?.data) throw new Error(t('维护记录不存在或已清理'));
      const taskId = overviewRef.current?.records.items.find(row => row.id === id)?.taskId;
      const data = maintenanceReceipt(res, { recordId: id, taskId });
      if (!data) throw new Error(t('操作结果未确认，请刷新后核对。'));
      setDetails((prev) => remember(prev, id, data));
    } catch (failure) {
      if (mounted.current) {
        setDetailError((prev) => remember(prev, id, failure instanceof Error ? failure.message : String(failure)));
      }
    } finally {
      detailInFlight.current.delete(id);
      if (mounted.current) setDetailLoading((prev) => (prev === id ? '' : prev));
    }
  }, [t]);

  // 同一份概览下，明细仍在运行时等待下一轮轮询，避免响应触发自身。
  const detailRunning = details[openId]?.status === 'running';
  useEffect(() => {
    if (!openId || !detailRunning) return;
    const run = overview?.records?.items?.find((item) => item.id === openId);
    if (!run || run.status !== 'running') void fetchDetail(openId);
  }, [overview, openId, detailRunning, fetchDetail]);

  const toggleDetail = (id: string): void => {
    if (id === openId) {
      setOpenId('');
      return;
    }
    setOpenId(id);
    const cached = details[id];
    if (!cached || cached.status === 'running') void fetchDetail(id);
  };

  const changeQuery = (patch: Partial<MaintenanceQueryParams>): void => {
    setQuery((prev) => ({ ...prev, ...patch, offset: 0 }));
    setOpenId('');
  };

  const execute = async (taskId: string, retryId?: string, itemId?: string): Promise<void> => {
    if (operation.current) return;
    operation.current = true;
    setBusy(taskId);
    setError('');
    try {
      const res = retryId
        ? await api.retryMaintenance(retryId, itemId)
        : await api.runMaintenance(taskId as never);
      if (!mounted.current) return;
      const detail = maintenanceReceipt(res, { taskId, retryOf: retryId });
      if (!detail) throw new Error(t('操作结果未确认，请刷新后核对。'));
      setDetails((prev) => remember(prev, detail.id, detail));
      setOpenId(detail.id);
      const nextQuery: MaintenanceQueryParams = { ...INITIAL_QUERY, taskId: queryRef.current.taskId };
      setQuery(nextQuery);
      queryRef.current = nextQuery;
      setSearch('');
      notify(
        runOutcomeMessage(t, detail.status, hasFailures(detail)),
        runOutcomeTone(detail.status, hasFailures(detail)),
      );
      await load(true);
      onMutated?.();
    } catch (failure) {
      if (!mounted.current) return;
      const raw = failure instanceof Error ? failure.message : String(failure);
      const message = maintenanceMessage(t, raw);
      const busyNotice = raw === '任务正在执行中，请稍候'
        || raw === '刚刚已执行，请稍后重试'
        || raw.startsWith('请求处于冷却期');
      notify(message, busyNotice ? 'warning' : 'error');
      await load(true);
    } finally {
      operation.current = false;
      if (mounted.current) setBusy('');
    }
  };

  const showLatest = (taskId: string): void => {
    const latest = overview?.latest?.[taskId as keyof typeof overview.latest];
    if (!latest) return;
    changeQuery({ taskId, source: '', status: '', keyword: '' });
    setSearch('');
    setOpenId(latest.id);
    void fetchDetail(latest.id);
  };

  const total = overview?.records?.total ?? 0;
  useEffect(() => {
    if (!overview || loading) return;
    const lastOffset = Math.max(0, (Math.ceil(total / LIMIT) - 1) * LIMIT);
    if ((query.offset ?? 0) > lastOffset) {
      setQuery((prev) => ({ ...prev, offset: lastOffset }));
    }
  }, [overview, loading, query.offset, total]);

  const tasks = useMemo(
    () => (overview?.tasks ?? []).filter((task): task is NonNullable<typeof task> => Boolean(task)),
    [overview?.tasks],
  );
  const page = Math.floor((query.offset ?? 0) / LIMIT) + 1;
  const pages = Math.max(1, Math.ceil(total / LIMIT));
  const runs: MaintenanceRunView[] = overview?.records?.items ?? [];

  return (
    <div className="mm-page">
      <div className="mm-heading">
        <p>{t('查看模型目录、软件更新和插件目录的每次维护结果，失败和跳过都有原因')}</p>
        <div className="mm-heading-actions">
          <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
            {loading ? <Loader2 size={13} className="mm-spin" /> : <RefreshCw size={13} />}
            {loading ? t('加载中…') : t('刷新记录')}
          </Button>
          {overview?.usageScheduleAvailable === true && <Button variant="outline" size="sm" disabled={!!busy || stale}
            onClick={() => setShowPacing(true)}>{t('额度查询调度')}</Button>}
          {overview?.warmup?.id === 'accountWarmup' && <Button variant="outline" size="sm" disabled={!!busy}
            onClick={() => setWarmup('schedule')}>{t('账号预热配置')}</Button>}
          <Button variant="outline" size="sm" disabled={!tasks.length} onClick={() => setSettingsOpen(true)}>
            {t('维护设置')}
          </Button>
        </div>
      </div>
      {showPacing && <Modal open title={t('额度查询调度')} ariaLabel={t('额度查询调度')}
        size="lg" disabledClose={savingPacing} onClose={() => setShowPacing(false)}>
        <BalanceQuerySchedulePanel embedded onSaving={setSavingPacing} />
      </Modal>}
      {overview && overview.usageScheduleAvailable !== true && <p className="mm-muted" data-testid="usage-schedule-unavailable-note">
        {overview.usageScheduleAvailable === false
          ? t('当前部署未启用全局额度查询调度。需使用本地 SQLite 账号库并启用 AIGX_ENABLE_ACCOUNT_USAGE_SCHEDULES=1。')
          : t('额度查询调度当前未执行：本版本未接入全局补查、空闲降频与错峰策略的定时查询循环，已停用该配置入口；按账号定时查询额度请在账号页设置。')}
      </p>}

      {error ? (
        <div className="mm-alert" role="alert">
          <span>{error}</span>
          <Button size="xs" variant="ghost" onClick={() => { setError(''); void load(); }}>{t('重试')}</Button>
        </div>
      ) : null}
      {overview && stale ? (
        <div className="mm-alert mm-alert-warn" role="status">
          <span>{t('无法刷新维护记录，显示的是 {{time}} 的历史数据', { time: stamp(lastOkAt) })}</span>
          <Button size="xs" variant="ghost" disabled={loading} onClick={() => void load()}>{t('重试')}</Button>
        </div>
      ) : null}
      {!overview && loading ? (
        <div className="mm-loading"><Loader2 size={14} className="mm-spin" />{t('正在读取维护记录…')}</div>
      ) : null}

      {overview ? (
        <div className="mm-workspace">
          <MaintenanceSummary
            t={t}
            tasks={overview.warmup?.id === 'accountWarmup'
              ? [...tasks.slice(0, 1), overview.warmup, ...tasks.slice(1)] : tasks}
            latest={overview.latest ?? {}}
            busy={busy}
            selectedTaskId={query.taskId ?? ''}
            onSelectTask={(taskId) => changeQuery({ taskId })}
            onRun={id => id === 'accountWarmup' ? setWarmup('manual') : void execute(id)}
            onShowLatest={showLatest}
          />
          <MaintenanceRecords
            t={t}
            compact={compact}
            loading={loading}
            busy={Boolean(busy)}
            runs={runs}
            total={total}
            page={page}
            pages={pages}
            query={query}
            search={search}
            onSearch={setSearch}
            onQuery={changeQuery}
            onPage={(delta) => setQuery((prev) => ({ ...prev, offset: Math.max(0, (prev.offset ?? 0) + delta * LIMIT) }))}
            openId={openId}
            onToggle={toggleDetail}
            detail={details[openId]}
            detailLoading={detailLoading === openId}
            detailError={detailError[openId] || ''}
            onReloadDetail={() => void fetchDetail(openId)}
            retentionDays={overview.retentionDays}
            maxRecords={overview.maxRecords}
            onRetry={(runId, itemId) => {
              const taskId = runs.find((item) => item.id === runId)?.taskId ?? details[runId]?.taskId;
              if (taskId) void execute(taskId, runId, itemId);
            }}
            onAccount={onAccount}
          />
        </div>
      ) : null}

      {warmup && <AccountWarmupDialog automatic={warmup === 'schedule'} onClose={() => setWarmup(null)}
        onUpdated={() => { void load(true); onMutated?.(); }} />}
      {settingsOpen && overview ? (
        <MaintenanceSettingsDialog
          t={t}
          tasks={tasks}
          onClose={() => setSettingsOpen(false)}
          onSaved={() => { void load(true); onMutated?.(); }}
          notify={notify}
        />
      ) : null}
    </div>
  );
}
