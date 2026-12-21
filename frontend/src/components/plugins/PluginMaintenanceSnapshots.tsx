import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { listPluginSources, type PluginSource } from '../../api/pluginCenter';
import { PLUGIN_PAGES } from '../../lib/pluginStatus';
import type { MaintenanceRunView, MaintenanceTaskView } from '../../types';
import { Button, Card, SkeletonList } from '../ui';
import { PluginMaintenanceControls } from './PluginMaintenanceControls';

type ReadState = { kind: 'idle' | 'loading' | 'unavailable' | 'error' } | { kind: 'ready'; sources: PluginSource[] };
type MaintenanceRead =
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | { kind: 'error' }
  | { kind: 'ready'; task: MaintenanceTaskView | null; latest: MaintenanceRunView | null; magpie: MaintenanceTaskView | null; magpieLatest: MaintenanceRunView | null };

const PLUGIN_TASK_ID = 'pluginCatalogCheck' as const;
const MAGPIE_TASK_ID = 'magpiePluginCheck' as const;

const FEED_NAMES = {
  official: 'A2A 官方目录',
  community_native_v1: 'A2A 社区原生目录（v1）',
  community_native_v2: 'A2A 社区原生目录（v2）',
} as const;

function sourceLabel(source: PluginSource) {
  const descriptor = source.snapshot?.upstream_discovery;
  if (!descriptor || typeof descriptor !== 'object' || !('feed_kind' in descriptor)) return '插件目录';
  const kind = descriptor.feed_kind;
  return typeof kind === 'string' && Object.prototype.hasOwnProperty.call(FEED_NAMES, kind)
    ? FEED_NAMES[kind as keyof typeof FEED_NAMES] : '未识别的上游目录';
}

function snapshotUtc(ms: number) {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) && ms > 0 ? date.toISOString() : null;
}

function isoOrUndefined(ms: number | null | undefined) {
  return ms && Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
}

function runStatusLabel(t: (s: string) => string, status: string): string {
  switch (status) {
    case 'running': return t('执行中…');
    case 'completed': return t('已完成');
    case 'partial': return t('部分失败');
    case 'failed': return t('失败');
    case 'skipped': return t('全部跳过');
    case 'interrupted': return t('执行中断');
    default: return status;
  }
}

export default function PluginMaintenanceSnapshots(): JSX.Element {
  const { t } = useTranslation();
  const title = useId();
  const [read, setRead] = useState<ReadState>({ kind: 'idle' });
  const [maintenance, setMaintenance] = useState<MaintenanceRead>({ kind: 'loading' });
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [actionNotice, setActionNotice] = useState('');
  const inflight = useRef<AbortController | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      inflight.current?.abort();
    };
  }, []);

  const loadMaintenance = useCallback(async (): Promise<void> => {
    try {
      const res = await api.getMaintenanceOverview({ limit: 1 });
      if (!mounted.current) return;
      const data = res?.data;
      const task = (data?.tasks ?? []).find(
        (row): row is MaintenanceTaskView => !!row && row.id === PLUGIN_TASK_ID,
      ) ?? null;
      const latest = data?.latest?.[PLUGIN_TASK_ID] ?? null;
      const magpie = (data?.tasks ?? []).find(row => row?.id === MAGPIE_TASK_ID) ?? null;
      setMaintenance({ kind: 'ready', task, latest, magpie, magpieLatest: data?.latest?.[MAGPIE_TASK_ID] ?? null });
    } catch (error) {
      if (!mounted.current) return;
      const status = error && typeof error === 'object' && 'status' in error
        ? (error as { status?: unknown }).status : undefined;
      setMaintenance({ kind: status === 404 || status === 503 ? 'unavailable' : 'error' });
    }
  }, []);

  useEffect(() => {
    void loadMaintenance();
  }, [loadMaintenance]);

  // 检查执行中时轻量轮询，跑完后自动转为最新结果（页面不可见时不请求）。
  useEffect(() => {
    if (maintenance.kind !== 'ready') return;
    const running = maintenance.task?.running || maintenance.latest?.status === 'running'
      || maintenance.magpie?.running || maintenance.magpieLatest?.status === 'running';
    if (!running) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadMaintenance();
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [maintenance, loadMaintenance]);

  function readStoredSnapshots() {
    if (inflight.current) return;
    const controller = new AbortController();
    inflight.current = controller;
    setRead({ kind: 'loading' });
    void listPluginSources(controller.signal).then(sources => {
      if (!controller.signal.aborted) setRead({ kind: 'ready', sources });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setRead({
        kind: error && typeof error === 'object' && 'status' in error && error.status === 503 ? 'unavailable' : 'error',
      });
    }).finally(() => {
      if (inflight.current === controller) inflight.current = null;
    });
  }

  const ready = maintenance.kind === 'ready' ? maintenance : null;
  const task = ready?.task ?? null;
  const latest = ready?.latest ?? null;

  const magpie = ready?.magpie ?? null;
  const magpieLatest = ready?.magpieLatest ?? null;
  const manualLock = useRef(false);

  async function runCheck(id: typeof PLUGIN_TASK_ID | typeof MAGPIE_TASK_ID = PLUGIN_TASK_ID) {
    if (manualLock.current || actionBusy || (id === MAGPIE_TASK_ID
      ? !magpie || magpie.running || magpieLatest?.status === 'running' : !task || task.running)) return;
    manualLock.current = true;
    setActionBusy(true);
    setActionError('');
    setActionNotice('');
    try {
      const res = await api.runMaintenance(id);
      if (!mounted.current) return;
      const running = res?.data?.status === 'running';
      if (id === PLUGIN_TASK_ID) setActionNotice(running ? t('插件目录检查已开始，完成后会自动刷新状态') : t('插件目录检查已完成'));
      await loadMaintenance();
      if (running) window.setTimeout(() => { if (mounted.current) void loadMaintenance(); }, 2_000);
    } catch (error) {
      if (!mounted.current) return;
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      manualLock.current = false;
      if (mounted.current) setActionBusy(false);
    }
  }

  async function setAutoEnabled(enabled: boolean) {
    if (actionBusy) return;
    setActionBusy(true);
    setActionError('');
    try {
      await api.patchScheduledTask(PLUGIN_TASK_ID, { enabled });
      if (mounted.current) await loadMaintenance();
    } catch (error) {
      if (mounted.current) setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  }

  async function retryLatest() {
    if (actionBusy || !latest) return;
    setActionBusy(true);
    setActionError('');
    setActionNotice('');
    try {
      const res = await api.retryMaintenance(latest.id);
      if (!mounted.current) return;
      setActionNotice(res?.data?.status === 'running'
        ? t('已重试失败项，完成后会自动刷新状态')
        : t('已重新执行插件目录检查'));
      await loadMaintenance();
    } catch (error) {
      if (!mounted.current) return;
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  }

  return <Card>
    <section className="space-y-3 min-w-0" aria-labelledby={title}>
      <h3 id={title}>{t('插件目录维护')}</h3>
      <p>{t('这里只读取服务器保存的最近一次成功快照，不联系上游，也不能判断后续刷新是否失败。')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" disabled={read.kind === 'loading'} onClick={readStoredSnapshots}>{t('读取已保存的目录快照')}</Button>
        <Link to={PLUGIN_PAGES.center}>{t('前往安装管理')}</Link>
        <Link to={PLUGIN_PAGES.scheduledTasks}>{t('插件定时任务')}</Link>
      </div>
      {read.kind === 'loading' && <SkeletonList rows={2} />}
      {read.kind === 'unavailable' && <p role="status">{t('当前部署未开放插件目录快照查询。')}</p>}
      {read.kind === 'error' && <p role="alert">{t('无法读取已保存的插件目录快照。')}</p>}
      {read.kind === 'ready' && (read.sources.length === 0 ? <p>{t('没有已配置的插件源。请先添加 HTTPS 插件源。')}</p> :
        <ul className="divide-y min-w-0">
          {read.sources.map(source => {
            const snapshot = source.snapshot;
            const stamp = snapshot && snapshotUtc(snapshot.fetched_at_utc_ms);
            const olderRevision = !!snapshot && snapshot.source_revision !== source.revision;
            return <li key={source.id} className="space-y-1 py-2">
              <strong className="break-all">{source.id}</strong> · {t(sourceLabel(source))}
              {snapshot
                ? <div className="space-y-1">
                    <p>{t('目录快照版本')} {snapshot.revision} · {t('最近成功记录')}：{stamp
                      ? <time dateTime={stamp}>{stamp.slice(0, 19).replace('T', ' ')} UTC</time> : '—'}</p>
                    {olderRevision && <p>{t('此快照来自旧的来源配置，请在安装管理核对后手动刷新。')}</p>}
                  </div>
                : <p>{t('尚无目录快照')}</p>}
            </li>;
          })}
        </ul>)}
      <div className="space-y-2 border-t pt-3">
        <h4>{t('原生插件目录自动检查')}</h4>
        <p>{t('自动升级：未启用（当前版本仅检查并报告可更新，不自动升级插件）')}</p>
        {maintenance.kind === 'loading' && <p role="status">{t('正在读取插件目录检查状态…')}</p>}
        {maintenance.kind === 'unavailable' && <p role="status">{t('当前后端未提供插件目录检查状态接口。')}</p>}
        {maintenance.kind === 'error' && <p role="alert">{t('无法读取插件目录检查状态。')}</p>}
        {ready && !task && <p role="status">{t('当前后端未提供 pluginCatalogCheck 维护任务。')}</p>}
        {ready && task ? <>
          {latest ? <p>
            {t('最近一次检查')}：{t(runStatusLabel(t, latest.status))} ·{' '}
            <time dateTime={new Date(latest.startedAt).toISOString()}>{new Date(latest.startedAt).toISOString()}</time>{' '}
            · {t('成功')} {latest.refreshed} · {t('跳过')} {latest.skipped} · {t('失败')} {latest.failed}
          </p> : <p>{t('尚无插件目录检查记录')}</p>}
          {task.lastResult ? <p className="text-sm opacity-80">{task.lastResult}</p> : null}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={actionBusy || task.running}
              onClick={() => void runCheck()}
            >{actionBusy ? t('检查中…') : t('立即执行插件目录检查')}</Button>
            {latest && latest.failed > 0 ? <Button
              size="sm"
              variant="outline"
              disabled={actionBusy}
              onClick={() => void retryLatest()}
            >{t('重试失败项')}</Button> : null}
          </div>
        </> : null}
        {actionNotice && <p role="status">{actionNotice}</p>}
        {actionError && <p role="alert">{actionError}</p>}
        <PluginMaintenanceControls
          preferences={{
            ...(task ? { nativeDirectory: {
              enabled: task.enabled,
              schedule: t('每 {{n}} 分钟', { n: task.interval }),
              nextAt: isoOrUndefined(task.nextRunAt),
            } } : {}),
            ...(magpie ? { magpieCatalog: {
              enabled: magpie.enabled,
              schedule: t('每 {{n}} 分钟', { n: magpie.interval }),
              nextAt: isoOrUndefined(magpie.nextRunAt),
            } } : {}),
          }}
          results={latest ? {
            nativeDirectory: {
              outcome: latest.failed > 0 ? 'failure' : 'success',
              at: new Date(latest.startedAt).toISOString(),
            },
          } : undefined}
          actions={task ? {
            nativeDirectory: {
              setEnabled: (enabled: boolean) => { void setAutoEnabled(enabled); },
              pending: actionBusy || task.running,
            },
          } : undefined}
        />
        {magpie && <section aria-label={t('Magpie 插件目录刷新')} className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline"
            disabled={actionBusy || magpie.running || magpieLatest?.status === 'running'}
            onClick={() => void runCheck(MAGPIE_TASK_ID)}>{t('立即刷新 Magpie 清单')}</Button>
          {magpieLatest && <p role="status">{t('最近一次检查')}：{t(runStatusLabel(t, magpieLatest.status))}</p>}
        </section>}
        <Link to={PLUGIN_PAGES.compatibility + '?ecosystem=magpie'}>{t('查看喜鹊插件证据')}</Link>
      </div>
    </section>
  </Card>;
}
