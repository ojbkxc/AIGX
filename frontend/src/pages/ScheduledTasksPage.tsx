/**
 * 定时任务独立页（/scheduled-tasks，A2A `scheduled-jobs-page` 同构，归 #4 tasks-collectors）。
 *
 * 双 tab：
 * - 「任务实例」：完整 CRUD / 运行 / 停用 / 删除 / 历史 —— 复用现有 `PluginTasks` 实现，
 *   它已接真实 `/api/task-jobs*`（全部动作走后端，失败由组件显式报错）。
 * - 「定时任务插件」：插件页 `?rail=scheduled` 同款 pane（插件 + 实例汇总，只读）。
 *
 * 侧栏「定时任务」原先是重定向到系统设置，本页承接后成为真正可达页（#8 负责菜单标签）。
 */
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { Tabs } from '../components/ui';
import PageHeader from '../components/PageHeader';
import PluginTasks from './PluginTasks';
import ScheduledPane from './plugins/panes/ScheduledPane';
import './plugins/panes/managePanes.css';

type ScheduledTab = 'jobs' | 'plugins';

function isTab(value: string | null): value is ScheduledTab {
  return value === 'jobs' || value === 'plugins';
}

export function ScheduledTasksPage(): JSX.Element {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const raw = params.get('tab');
  const tab: ScheduledTab = isTab(raw) ? raw : 'jobs';

  return (
    <div className="scheduled-tasks-page" data-testid="scheduled-tasks-page">
      <PageHeader
        title={t('定时任务')}
        subtitle={t('定时插件与任务实例分开管理：安装插件不会创建或运行任务，任务实例也不代表已成功执行。没有的接口会明确标注不可用。')}
      />
      <Tabs<ScheduledTab>
        active={tab}
        ariaLabel={t('定时任务视图')}
        idPrefix="scheduled"
        onChange={(next: ScheduledTab) => {
          const nextParams = new URLSearchParams(params);
          if (next === 'jobs') nextParams.delete('tab');
          else nextParams.set('tab', next);
          setParams(nextParams, { replace: true });
        }}
        items={[
          { key: 'jobs', label: t('任务实例') },
          { key: 'plugins', label: t('定时任务插件') },
        ]}
      />
      <div role="tabpanel" id={`scheduled-panel-${tab}`} aria-labelledby={`scheduled-tab-${tab}`}>
        {tab === 'jobs' ? <PluginTasks /> : <ScheduledPane />}
      </div>
    </div>
  );
}

export default ScheduledTasksPage;
