import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui';
import CheckinRetainedHistory from '../../components/CheckinRetainedHistory';
import { clearCheckinRecords } from '../../components/PluginAccountCheckin';

/**
 * 「签到记录」tab：跨账号保留历史 + 筛选（照 A2A records 档，复用 AIGX 保留历史接口）。
 *
 * 「清空全部」对齐 A2A RecordsTab 的 clearRecords：二次确认后调
 * POST /api/plugins/checkins/records/clear（只清历史台账，保留签到计划与当日台账）。
 * onChanged 让父级刷新索引（history_count 归零）。
 */
export default function RecordsTab({ plugins, accounts = [], visible = true, pluginContext = '', onChanged, initialFilters }: {
  plugins: string[];
  accounts?: ReadonlyArray<{account_id: string; plugin_id: string; current_display_name?: string}>;
  visible?: boolean;
  /** 页面级供应商筛选（`?plugin=`）：下钻账号详情时带进链接，返回时恢复。 */
  pluginContext?: string;
  /** 清空后刷新索引。 */
  onChanged?: () => void;
  initialFilters?: import('../../components/CheckinRetainedHistory').CheckinHistoryInitialFilters;
}) {
  const { t } = useTranslation();
  const [clearing, setClearing] = useState(false);
  const [notice, setNotice] = useState('');
  // 清空后重挂载历史组件：已加载的页与筛选一起丢弃（照 A2A 清空口径）。
  const [resetToken, setResetToken] = useState(0);

  const clearAll = async () => {
    if (clearing) return;
    const confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function'
      ? window.confirm(t('确定清空全部签到记录？清空后无法恢复。'))
      : true;
    if (!confirmed) return;
    const controller = new AbortController();
    setClearing(true);
    setNotice('');
    try {
      const cleared = await clearCheckinRecords(controller.signal);
      if (controller.signal.aborted) return;
      setNotice(t('已清空 {{n}} 个账号的签到记录。', { n: cleared }));
      setResetToken(value => value + 1);
      onChanged?.();
    } catch {
      if (!controller.signal.aborted) setNotice(t('清空未确认，请刷新后核对。'));
    } finally {
      if (!controller.signal.aborted) setClearing(false);
    }
  };

  return <section hidden={!visible} className="ck-task-panel" aria-label={t('签到记录')}>
    <header className="ck-task-head">
      <div>
        <h2>{t('签到记录')}</h2>
        <span className="ck-task-summary">{t('签到与配置变更的保留事件 · 每次执行可能包含多条记录 · 结果以后端落账为准')}</span>
      </div>
      <Button size="sm" variant="danger" loading={clearing} disabled={clearing} onClick={() => void clearAll()}>
        {t('清空全部')}
      </Button>
    </header>
    <p className="ck-task-lead">{t('跨账号签到记录（受保留策略限制，可按插件、来源、结果和时间范围筛选）。结果待核对不会自动补签。')}</p>
    {notice && <p role="status" className="ck-account-time">{notice}</p>}
    <CheckinRetainedHistory key={plugins.join('|') + ':' + resetToken} plugins={plugins} accounts={accounts} visible={visible} pluginContext={pluginContext} initialFilters={initialFilters} />
  </section>;
}
