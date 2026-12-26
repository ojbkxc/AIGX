import PluginIcon from '../../components/plugins/PluginIcon';
import { useTranslation } from 'react-i18next';
import type { TaskPlugin, TaskPluginDraft, TaskPluginsPayload } from '../../api/taskPlugins';
import { Badge, Button, Switch } from '../../components/ui';
import {
  filterDraftsByQuery,
  filterPluginsByQuery,
  filterPluginsByStatus,
  pluginTabCounts,
  type PluginStatusFilter,
} from './scheduledUtils';

export type ScheduledPluginsTabProps = {
  plugins: readonly TaskPlugin[];
  drafts: readonly TaskPluginDraft[];
  payload: TaskPluginsPayload | null;
  status: PluginStatusFilter;
  onStatusChange: (next: PluginStatusFilter) => void;
  query: string;
  jobCounts: ReadonlyMap<string, number>;
  onCreateJob: (plugin: TaskPlugin) => void;
  onViewJobs: (pluginId: string) => void;
  /** 由页面统一发起重新拉取（工具栏刷新）。 */
  onRefresh: () => void;
  onImportScript: () => void;
  /** 用模板新建脚本任务（A2A `编写脚本任务`）；未提供时不显示该按钮。 */
  onNewScript?: () => void;
  onResetFilters?: () => void;
  onEditDraft: (draft: TaskPluginDraft) => void;
  onManageVersions: (draft: TaskPluginDraft) => void;
  onExportDraft: (draft: TaskPluginDraft) => void;
  onDeleteDraft: (draft: TaskPluginDraft) => void;
  onExportPlugin: (plugin: TaskPlugin) => void;
  busyDraftId?: string;
  /** 启停已安装插件（PATCH `/api/task-plugins/:id` `{enabled}`）；未提供时不显示开关。 */
  onToggleEnabled?: (plugin: TaskPlugin, enabled: boolean) => void;
  busyPluginId?: string;
  /** 插件页/商店安装入口（A2A `onInstallPlugin`）。 */
  onInstallPlugin?: () => void;
};

/**
 * 定时任务页「任务插件」tab（A2A `TaskPluginsSection` 的 AIGX 对齐版）。
 *
 * - 列表显示 `/api/task-plugins` 返回的已安装已审批插件（`plugins`），含停用项（`enabled:false`），
 *   每张卡片可经开关启停（PATCH `{enabled}`，走插件中心生命周期）；
 * - 停用草稿（`drafts`，导入/编辑生成）单独分区展示，标记「未批准 · 不可运行」，
 *   只能编辑/版本管理/导出/删除，不能创建任务，也不能用启停开关绕过审批启用；
 * - 已安装审批的插件不可直接编辑，只能导出或经插件中心审批更新；
 * - 「官方商店」「可更新」计数恒为 0，并说明原因（不伪造商店条目）。
 */
export default function ScheduledPluginsTab({
  plugins,
  drafts,
  payload,
  status,
  onStatusChange,
  query,
  jobCounts,
  onCreateJob,
  onViewJobs,
  onRefresh,
  onImportScript,
  onNewScript,
  onResetFilters,
  onEditDraft,
  onManageVersions,
  onExportDraft,
  onDeleteDraft,
  onExportPlugin,
  busyDraftId,
  onToggleEnabled,
  busyPluginId,
  onInstallPlugin,
}: ScheduledPluginsTabProps): JSX.Element {
  const { t } = useTranslation();
  const store = payload?.store ?? [];
  const updates = payload?.updates ?? [];
  const counts = pluginTabCounts(plugins, store, updates, drafts);
  const byStatus = filterPluginsByStatus(plugins, store, status);
  const visible = filterPluginsByQuery(byStatus, query);
  const visibleDrafts = status === 'all' ? filterDraftsByQuery(drafts, query) : [];
  const isFiltered = status !== 'all' || Boolean(query.trim());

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
        : t('任务插件来自插件中心已启用且审批通过的定时任务（scheduled_task）插件；也可以导入单文件任务脚本生成停用草稿。');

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
        <div className="scheduled-plugins-filter-actions">
          {onInstallPlugin ? (
            <Button
              variant="outline"
              size="sm"
              title={t('打开插件页，从官方商店或本地文件安装定时任务插件')}
              onClick={onInstallPlugin}
            >
              {t('安装插件')}
            </Button>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            title={t('导入单文件任务脚本为停用草稿；不会安装、审批或运行')}
            onClick={onImportScript}
          >
            {t('导入任务脚本')}
          </Button>
          {onNewScript ? (
            <Button variant="outline" size="sm" title={t('打开脚本编辑器编写单文件任务脚本，保存为停用草稿（需插件中心审批后才会运行）')} onClick={onNewScript}>{t('编写脚本任务')}</Button>
          ) : null}
          <Button variant="outline" size="sm" onClick={onRefresh}>{t('刷新')}</Button>
        </div>
      </div>

      {visibleDrafts.length > 0 ? (
        <section className="scheduled-drafts-section" aria-label={t('停用草稿')}>
          <div className="scheduled-drafts-head">
            <span className="scheduled-drafts-title">{t('停用草稿（未批准 · 不可运行）')}</span>
            <span className="scheduled-meta">
              {t('草稿不会出现在可运行插件中；需在插件中心完成来源校验与审批后才会被启用。')}
            </span>
          </div>
          <div className="scheduled-plugin-grid">
            {visibleDrafts.map((draft) => {
              const busy = busyDraftId === draft.id;
              return (
                <article
                  key={`draft-${draft.id}`}
                  className="scheduled-plugin-card scheduled-plugin-card-draft"
                  data-testid="scheduled-draft-card"
                >
                  <div className="scheduled-plugin-head">
                    <span className="scheduled-plugin-name">{draft.name || draft.id}</span>
                    <code className="scheduled-meta">{draft.id}</code>
                    <Badge tone="neutral">v{draft.version}</Badge>
                    <Badge tone="warning">{t('草稿 · 未批准')}</Badge>
                    <Badge tone="warning">{t('不可运行')}</Badge>
                  </div>
                  {draft.description ? <p className="scheduled-plugin-desc">{draft.description}</p> : null}
                  <p className="scheduled-plugin-meta">
                    {t('修订 {{revision}} · 当前版本 v{{version}} · {{count}} 个版本', {
                      revision: draft.revision,
                      version: draft.activeVersion,
                      count: draft.versions.length,
                    })}
                  </p>
                  <p className="scheduled-plugin-meta">
                    {t('界面声明：{{fields}} 个输入项 · {{actions}} 个按钮 · {{status}} 个状态指标', {
                      fields: draft.fields.length,
                      actions: draft.actions.length,
                      status: draft.statusFields.length,
                    })}
                  </p>
                  <div className="scheduled-plugin-actions">
                    <Button size="xs" variant="outline" disabled={busy} onClick={() => onEditDraft(draft)}>
                      {t('编辑')}
                    </Button>
                    <Button size="xs" variant="outline" disabled={busy} onClick={() => onManageVersions(draft)}>
                      {t('版本管理')}
                    </Button>
                    <Button size="xs" variant="ghost" disabled={busy} onClick={() => onExportDraft(draft)}>
                      {t('导出')}
                    </Button>
                    <Button size="xs" variant="ghost" disabled={busy} onClick={() => onDeleteDraft(draft)}>
                      {t('删除草稿')}
                    </Button>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      ) : null}

      {visible.length === 0 ? (
        visibleDrafts.length === 0 ? (
          <div className="scheduled-empty" role="status">
            <div className="scheduled-empty-title">{emptyTitle}</div>
            <div className="scheduled-empty-desc">{emptyDesc}</div>
            <div className="scheduled-empty-actions">
              {isFiltered ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={onResetFilters ?? (() => onStatusChange('all'))}
                >
                  {t('重置筛选')}
                </Button>
              ) : null}
              {!isFiltered ? (
                <Button size="sm" variant="outline" onClick={onImportScript}>{t('导入脚本')}</Button>
              ) : null}
            </div>
          </div>
        ) : null
      ) : (
        <div className="scheduled-plugin-grid">
          {visible.map((plugin) => {
            const jobCount = jobCounts.get(plugin.id) ?? 0;
            return (
              <article key={plugin.id} className="scheduled-plugin-card" data-testid="scheduled-plugin-card">
                <div className="scheduled-plugin-head">
                  <PluginIcon pluginId={plugin.id} label={plugin.name} family="scheduled_task" size={22} />
                  <span className="scheduled-plugin-name">{plugin.name}</span>
                  <code className="scheduled-meta">{plugin.id}</code>
                  <Badge tone="neutral">v{plugin.version}</Badge>
                  {plugin.enabled === false ? (
                    <Badge tone="warning">{t('已停用')}</Badge>
                  ) : (
                    <Badge tone="success">{t('已启用')}</Badge>
                  )}
                  <Badge tone={plugin.enabled === false ? 'warning' : plugin.runtimeReady ? 'success' : 'warning'}>
                    {plugin.enabled === false
                      ? t('不参与调度')
                      : plugin.runtimeReady
                        ? t('运行器已就绪')
                        : t('运行器未就绪')}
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
                  {onToggleEnabled ? (
                    <Switch
                      checked={plugin.enabled !== false}
                      disabled={busyPluginId === plugin.id}
                      ariaLabel={t('启停 {{name}}', { name: plugin.name || plugin.id })}
                      title={plugin.enabled === false ? t('启用此任务插件') : t('停用此任务插件')}
                      onChange={(next) => onToggleEnabled(plugin, next)}
                    />
                  ) : null}
                  {jobCount > 0 ? (
                    <Button size="xs" variant="ghost" onClick={() => onViewJobs(plugin.id)}>{t('查看关联任务')}</Button>
                  ) : null}
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={plugin.enabled === false}
                    title={plugin.enabled === false ? t('插件已停用，启用后才能新建任务') : undefined}
                    onClick={() => onCreateJob(plugin)}
                  >
                    {t('新建任务')}
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => onExportPlugin(plugin)}>
                    {t('导出')}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled
                    title={t('已审批启用的任务插件不可直接编辑；请导入为新版本草稿，经插件中心审批后生效')}
                  >
                    {t('编辑')}
                  </Button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <p className="scheduled-hint">
        {t('导入或编辑脚本只生成停用草稿：不安装、不审批、不运行，也不读取或导出任务参数与密钥；启用仍需插件中心审批。')}
      </p>
    </div>
  );
}
