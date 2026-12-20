import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { listPluginSources, type PluginSource } from '../../api/pluginCenter';
import { PLUGIN_PAGES } from '../../lib/pluginStatus';
import { Button, Card, SkeletonList } from '../ui';
import { PluginMaintenanceControls } from './PluginMaintenanceControls';

type ReadState = { kind: 'idle' | 'loading' | 'unavailable' | 'error' } | { kind: 'ready'; sources: PluginSource[] };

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

export default function PluginMaintenanceSnapshots(): JSX.Element {
  const { t } = useTranslation();
  const title = useId();
  const [read, setRead] = useState<ReadState>({ kind: 'idle' });
  const inflight = useRef<AbortController | null>(null);
  useEffect(() => () => inflight.current?.abort(), []);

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

  return <Card>
    <section className="space-y-3" aria-labelledby={title}>
      <h3 id={title}>{t('插件目录维护')}</h3>
      <p>{t('这里只读取服务器保存的最近一次成功快照，不联系上游，也不能判断后续刷新是否失败。')}</p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={read.kind === 'loading'} onClick={readStoredSnapshots}>{t('读取已保存的目录快照')}</Button>
        <Link to={PLUGIN_PAGES.center}>{t('前往安装管理')}</Link>
        <Link to={PLUGIN_PAGES.scheduledTasks}>{t('插件定时任务')}</Link>
      </div>
      {read.kind === 'loading' && <SkeletonList rows={2} />}
      {read.kind === 'unavailable' && <p role="status">{t('当前部署未开放插件目录快照查询。')}</p>}
      {read.kind === 'error' && <p role="alert">{t('无法读取已保存的插件目录快照。')}</p>}
      {read.kind === 'ready' && (read.sources.length === 0 ? <p>{t('没有已配置的插件源。请先添加 HTTPS 插件源。')}</p> :
        <ul className="divide-y">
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
      <div className="border-t pt-3">
        <p>{t('原生插件目录的自动检查尚未接入。需要刷新时，请在安装管理按来源手动刷新。')}</p>
        <p>{t('喜鹊插件的清单与已安装版本检查尚未接入自动维护。')}</p>
        <PluginMaintenanceControls />
        <Link to={PLUGIN_PAGES.compatibility + '?ecosystem=magpie'}>{t('查看喜鹊插件证据')}</Link>
      </div>
    </section>
  </Card>;
}
