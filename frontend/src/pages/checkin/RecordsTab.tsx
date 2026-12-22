import { useTranslation } from 'react-i18next';
import CheckinRetainedHistory from '../../components/CheckinRetainedHistory';

/** 「签到记录」tab：跨账号保留历史 + 筛选（照 A2A records 档，复用 AIGX 保留历史接口）。 */
export default function RecordsTab({ plugins, accounts = [], visible = true, pluginContext = '' }: {
  plugins: string[];
  accounts?: ReadonlyArray<{account_id: string; plugin_id: string}>;
  visible?: boolean;
  /** 页面级供应商筛选（`?plugin=`）：下钻账号详情时带进链接，返回时恢复。 */
  pluginContext?: string;
}) {
  const { t } = useTranslation();
  return <section hidden={!visible} className="ck-task-panel" aria-label={t('签到记录')}>
    <header className="ck-task-head">
      <div>
        <h2>{t('签到记录')}</h2>
        <span className="ck-task-summary">{t('每执行一次签到 · 每个账号一条明细 · 结果以后端落账为准')}</span>
      </div>
    </header>
    <p className="ck-task-lead">{t('跨账号签到记录（受保留策略限制，可按插件、来源、结果和时间范围筛选）。结果待核对不会自动补签。')}</p>
    <CheckinRetainedHistory key={plugins.join('|')} plugins={plugins} accounts={accounts} visible={visible} pluginContext={pluginContext} />
  </section>;
}
