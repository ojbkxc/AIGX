import { useTranslation } from 'react-i18next';
import { EmptyState } from '../../components/ui';
import type { CheckinAccount } from './CheckinCenterPage';

/**
 * A2A 的「定时补签」依赖后端补签接口；AIGX 后端无补签能力（见蓝图 §6/§10），
 * 因此该 tab 始终禁用并由 CheckinCenterPage 以 disabled + 原因呈现，不伪造入口。
 */
export default function MakeupTab({ accounts }: { accounts: CheckinAccount[] }) {
  const { t } = useTranslation();
  return <div className="checkin-center-tab space-y-4">
    <EmptyState variant="guide" title={t('定时补签暂不可用')}
      hint={t('AIGX 暂不提供补签接口：签到结果待核对时不会自动补签，请在上游核对或手动签到。')}
      footer={<p>{t('当前范围内 {{count}} 个账号。', { count: accounts.length })}</p>} />
  </div>;
}
