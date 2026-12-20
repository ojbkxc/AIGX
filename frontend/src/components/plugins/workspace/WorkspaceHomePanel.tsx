import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, SkeletonList } from '../../ui';
import { listPluginInstalls, listPluginSources, type PluginInstall, type PluginSource } from '../../../api/pluginCenter';
import { listTaskJobs, listTaskPlugins, type TaskJob, type TaskPlugin } from '../../../api/taskPlugins';
import {
  catalogCounts,
  describeLoadFailure,
  failedResource,
  isInstalled,
  isUpdatable,
  type Resource,
  type WorkspacePanelProps,
  type WorkspaceRailKey,
} from './types';

type HomeData = {
  sources: Resource<PluginSource[]>;
  installs: Resource<PluginInstall[]>;
  taskPlugins: Resource<TaskPlugin[]>;
  taskJobs: Resource<TaskJob[]>;
};

const INITIAL: HomeData = {
  sources: { kind: 'loading' },
  installs: { kind: 'loading' },
  taskPlugins: { kind: 'loading' },
  taskJobs: { kind: 'loading' },
};

function settle<T>(promise: Promise<T>): Promise<Resource<T>> {
  return promise.then(
    (value): Resource<T> => ({ kind: 'ready', value }),
    (error: unknown): Resource<T> => failedResource(error) as Resource<T>,
  );
}

type RailCard = {
  key: WorkspaceRailKey;
  label: string;
  count: number | null;
  detail: string;
  unavailable?: boolean;
};

export default function WorkspaceHomePanel({ rail, onRailChange, onOpenPanel }: WorkspacePanelProps): JSX.Element {
  const { t } = useTranslation();
  const [data, setData] = useState<HomeData>(INITIAL);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setData(INITIAL);
    Promise.all([
      settle(listPluginSources(controller.signal)),
      settle(listPluginInstalls(controller.signal)),
      settle(listTaskPlugins(controller.signal)),
      settle(listTaskJobs(controller.signal)),
    ]).then(([sources, installs, taskPlugins, taskJobs]) => {
      if (active) setData({ sources, installs, taskPlugins, taskJobs });
    });
    return () => { active = false; controller.abort(); };
  }, [reload]);

  const counts = data.sources.kind === 'ready' ? catalogCounts(data.sources.value) : null;
  const installedCount = data.installs.kind === 'ready' ? data.installs.value.filter(isInstalled).length : null;
  const updatableCount = data.installs.kind === 'ready' ? data.installs.value.filter(isUpdatable).length : null;
  const scheduledCount = data.taskJobs.kind === 'ready' ? data.taskJobs.value.length : null;
  const taskPluginCount = data.taskPlugins.kind === 'ready' ? data.taskPlugins.value.length : null;

  const cards: RailCard[] = [
    {
      key: 'installed',
      label: t('已安装插件'),
      count: installedCount,
      detail: t('安装记录中有已安装版本的插件。配置状态不代表运行健康。'),
    },
    {
      key: 'updatable',
      label: t('可更新插件'),
      count: updatableCount,
      detail: t('后端 updatable 字段为真的已启用插件（同源且已校验的新版本候选）。'),
    },
    {
      key: 'error',
      label: t('启动异常'),
      count: null,
      detail: t('AIGX 后端没有插件启动健康/诊断接口，无法列出启动异常。'),
      unavailable: true,
    },
    {
      key: 'providers',
      label: t('提供商插件'),
      count: counts ? counts.providers : null,
      detail: t('各插件源目录与上游发现中的 agent / web 条目（仅目录声明）。'),
    },
    {
      key: 'scheduled',
      label: t('定时任务'),
      count: scheduledCount,
      detail: taskPluginCount === null
        ? t('任务实例数量；任务插件接口不可用。')
        : t('任务实例数量；另有 {{count}} 个可用任务插件。', { count: taskPluginCount }),
    },
    {
      key: 'collectors',
      label: t('用量采集'),
      count: counts ? counts.collectors : null,
      detail: t('local_collector 目录条目数。AIGX 无本机/服务器采集运行接口。'),
    },
  ];

  const loading = data.sources.kind === 'loading' && data.installs.kind === 'loading'
    && data.taskPlugins.kind === 'loading' && data.taskJobs.kind === 'loading';

  function countText(card: RailCard): string {
    if (card.unavailable) return t('不可用');
    return card.count === null ? '—' : String(card.count);
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2>{t('插件分类')}</h2>
          <p className="form-hint">
            {t('按 A2A 插件菜单的六类视图汇总；数字只来自当前后端真实接口，未接入的能力会明确标注不可用。')}
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => setReload(value => value + 1)}>{t('刷新汇总')}</Button>
      </header>

      {loading && <SkeletonList rows={4} />}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" aria-label={t('插件分类')}>
        {cards.map(card => (
          <button
            key={card.key}
            type="button"
            aria-pressed={rail === card.key}
            onClick={() => onRailChange(card.key)}
            className={`card text-left ${rail === card.key ? 'ring-2 ring-primary' : ''}`}
          >
            <span className="card-body block space-y-1">
              <span className="flex items-center justify-between gap-2">
                <strong>{card.label}</strong>
                <Badge tone={card.unavailable ? 'warning' : card.count === null ? 'neutral' : 'info'}>{countText(card)}</Badge>
              </span>
              <span className="form-hint block">{card.detail}</span>
            </span>
          </button>
        ))}
      </div>

      {data.sources.kind === 'error' && (
        <p role="alert">{t('插件源：{{message}}', { message: describeLoadFailure(data.sources.status, t) })}</p>
      )}
      {data.sources.kind === 'unavailable' && <p role="status">{t('插件源：当前部署未启用该接口。')}</p>}
      {data.installs.kind === 'error' && (
        <p role="alert">{t('安装记录：{{message}}', { message: describeLoadFailure(data.installs.status, t) })}</p>
      )}
      {data.installs.kind === 'unavailable' && <p role="status">{t('安装记录：当前部署未启用该接口。')}</p>}
      {data.taskPlugins.kind === 'unavailable' && <p role="status">{t('任务插件：当前部署未启用该接口。')}</p>}
      {data.taskPlugins.kind === 'error' && (
        <p role="alert">{t('任务插件：{{message}}', { message: describeLoadFailure(data.taskPlugins.status, t) })}</p>
      )}
      {data.taskJobs.kind === 'unavailable' && <p role="status">{t('任务实例：当前部署未启用该接口。')}</p>}
      {data.taskJobs.kind === 'error' && (
        <p role="alert">{t('任务实例：{{message}}', { message: describeLoadFailure(data.taskJobs.status, t) })}</p>
      )}

      <section className="space-y-2" aria-label={t('管理面板')}>
        <h2>{t('管理面板')}</h2>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => onOpenPanel('sources')}>{t('插件源管理')}</Button>
          <Button variant="outline" size="sm" onClick={() => onOpenPanel('file-inspect')}>{t('文件与离线检查')}</Button>
          <Button variant="outline" size="sm" onClick={() => onOpenPanel('settings')}>{t('运行与设置')}</Button>
          <Button variant="outline" size="sm" onClick={() => onOpenPanel('notes')}>{t('发布说明')}</Button>
        </div>
        <p className="form-hint">
          {t('安装、启用、停用、升级、回滚与卸载仍在安装管理页完成；本工作区不重复提供会改变安装状态的操作。')}{' '}
          <a href="/plugin-installations">{t('前往安装管理')}</a>
        </p>
      </section>
    </div>
  );
}
