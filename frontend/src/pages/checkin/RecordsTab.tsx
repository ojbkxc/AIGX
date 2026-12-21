import { useTranslation } from 'react-i18next';
import CheckinRetainedHistory from '../../components/CheckinRetainedHistory';

/** Cross-account retained check-in history, mirroring A2A checkin-page.tsx "签到记录" tab. */
export default function RecordsTab({ plugins, visible, recordsPath }: { plugins: string[]; visible: boolean; recordsPath: string }) {
  const { t } = useTranslation();
  return <div hidden={!visible} className="checkin-center-tab space-y-4">
    <p>{t('跨账号签到记录（受保留策略限制，可按插件、来源、结果和时间范围筛选）。结果待核对不会自动补签。')}</p>
    <CheckinRetainedHistory key={plugins.join('|')} plugins={plugins} visible={visible} recordsPath={recordsPath} />
  </div>;
}
