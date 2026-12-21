import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import type { TaskPlugin, TaskPluginsPayload } from '../../api/taskPlugins';
import { Badge, Button } from '../../components/ui';
import {
  filterPluginsByQuery,
  filterPluginsByStatus,
  pluginTabCounts,
  type PluginStatusFilter,
} from './scheduledUtils';

export type ScheduledPluginsTabProps = {
  plugins: readonly TaskPlugin[];
  payload: TaskPluginsPayload | null;
  status: PluginStatusFilter;
  onStatusChange: (next: PluginStatusFilter) => void;
  query: string;
  jobCounts: ReadonlyMap<string, number>;
  onCreateJob: (plugin: TaskPlugin) => void;
  onViewJobs: (pluginId: string) => void;
  /** 由页面统一发起重新拉取（工具栏刷新）。 */
  onRefresh: () => void;
};

/**
 * 定时任务页「任务插件」tab（A2A v3.7.4 `TaskPluginsSection` 的 AIGX 诚实降级版）。
 *
 * AIGX 的任务插件只能是插件中心审批安装的 `scheduled_task` 插件（没有脚本宿主/远端商店/在线编辑器）：
 * - 列表只显示 `/api/task-plugins` 返回的已启用已审批插件；
 * - 「官方商店」「可更新」计数恒为 0，并说明原因（不伪造商店条目）；
 * - 「安装任务插件」跳到插件页，「编写脚本任务」禁用并给出原因。
 */
export default function ScheduledPluginsTab({
  plugins,
  payload,
  status,
  onStatusChange,
  query,
  jobCounts,
  onCreateJob,
  onViewJobs,
  onRefresh,
}: ScheduledPluginsTabProps): JSX.Element {
  const { t } = useTranslation();
  const store = payload?.store ?? [];
  const updates = payload?.updates ?? [];
  const counts = pluginTabCounts(plugins, store, updates);
  const byStatus = filterPluginsByStatus(plugins, store, status);
  const visible = filterPluginsByQuery(byStatus, query);

  const emptyTitle = status === 'missing'
    ? t('官方商店暂无可用任务插件')
    : status === 'updatable'
      ? t('没有可更新的任务插件')
      : query.trim()
        ? t('没有符合筛选条件的任务插件')
        : t('暂无定时任务插件');
  const emptyDesc = status === 'missing'
    ? t('AIGX 的任务插件随插件中心的审批安装提供，没有独立的任务插件远程商店。请到插件页安装定时任务插件。')
    : status === 'updatable'
      ? t('AIGX 的任务插件更新走插件中心的逐版本审批，此处不直接升级。')
      : query.trim()
        ? t('调整搜索词后再查看。')
        : t('任务插件来自插件中心已启用且审批通过的定时任务（scheduled_task）插件。');

  return (
    <div className="scheduled-plugins-tab" data-testid="scheduled-plugins-tab">
      <div className="scheduled-plugins-filter">
        <div className="scheduled-seg" role="group" aria-label={t('任务插件筛选')}>
          {([
            ['all', t('全部'), counts.all],
            ['installed', t('已安装'), counts.installed],
            ['missing', t('官方商店'), counts.missing],
            ['updatable', t('可更新'), counts.updatable],
          ] as const).map(([value, label, count]) => (
            <button
              key={value}
              type="button"
              className="scheduled-seg-item"
              aria-pressed={status === value}
              onClick={() => onStatusChange(value)}
            >
              {label}
              <span className="scheduled-seg-count">{count}</span>
            </button>
          ))}
        </div>
        <Button variant="outline" size="sm" onClick={onRefresh}>{t('刷新')}</Button>
      </div>

      {visible.length === 0 ? (
        <div className="scheduled-empty" role="status">
          <div className="scheduled-empty-title">{emptyTitle}</div>
          <div className="scheduled-empty-desc">{emptyDesc}</div>
          <div className="scheduled-empty-actions">
            {status === 'missing' ? (
              <Link className="btn btn-outline btn-sm" to="/plugins?rail=scheduled">{t('前往插件页')}</Link>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="scheduled-plugin-grid">
          {visible.map((plugin) => {
            const jobCount = jobCounts.get(plugin.id) ?? 0;
            return (
              <article key={plugin.id} className="scheduled-plugin-card" data-testid="scheduled-plugin-card">
                <div className="scheduled-plugin-head">
                  <span className="scheduled-plugin-name">{plugin.name}</span>
                  <code className="scheduled-meta">{plugin.id}</code>
                  <Badge tone="neutral">v{plugin.version}</Badge>
                  <Badge tone={plugin.runtimeReady ? 'success' : 'warning'}>
                    {plugin.runtimeReady ? t('运行器已就绪') : t('运行器未就绪')}
                  </Badge>
                  {jobCount > 0 ? (
                    <Badge tone="info">{t('{{count}} 个任务', { count: jobCount })}</Badge>
                  ) : null}
                </div>
                {plugin.description ? <p className="scheduled-plugin-desc">{plugin.description}</p> : null}
                <p className="scheduled-plugin-meta">
                  {t('界面声明：{{fields}} 个输入项 · {{actions}} 个按钮 · {{status}} 个状态指标', {
                    fields: plugin.fields.length,
                    actions: plugin.actions.length,
                    status: plugin.statusFields.length,
                  })}
                </p>
                <p className="scheduled-plugin-meta">
                  {t('允许访问的网址白名单')}：{plugin.domains.length > 0 ? plugin.domains.join('、') : t('未声明域名（仅本地纯计算）')}
                </p>
                <div className="scheduled-plugin-actions">
                  {jobCount > 0 && <Button size="xs" variant="ghost" onClick={() => onViewJobs(plugin.id)}>{t('查看关联任务')}</Button>}
                  <Button size="xs" variant="outline" onClick={() => onCreateJob(plugin)}>
                    {t('新建任务')}
                  </Button>
                  <Link className="btn btn-ghost btn-xs" to="/plugins?rail=scheduled">{t('在插件页查看')}</Link>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <p className="scheduled-hint">
        {t('AIGX 不支持在线编写脚本任务或导入脚本插件；任务插件需经插件中心审批安装。')}{' '}
        <Link to="/plugin-installations?kind=scheduled_task">{t('查看定时插件安装记录')}</Link>
      </p>
    </div>
  );
}
