import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import PageHeader from '../components/PageHeader';
import WalletLedger from '../components/WalletLedger';

export default function AdminWalletLedger() {
  const { t } = useTranslation();
  const { userId } = useParams();
  return (
    <div>
      <PageHeader title={t('用户额度流水')} subtitle={t('仅显示所选用户的记录，不是平台收款记录。')} />
      <p><Link to="/users">{t('返回用户管理')}</Link></p>
      {userId ? <WalletLedger key={userId} userId={userId} /> : null}
    </div>
  );
}
