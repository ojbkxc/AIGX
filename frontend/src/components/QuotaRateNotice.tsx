import { useTranslation } from 'react-i18next';
import { useQuotaRate } from '../lib/quotaRate';

export default function QuotaRateNotice(): JSX.Element | null {
  const { t } = useTranslation();
  const { status } = useQuotaRate();
  if (status === 'ready') return null;
  return (
    <p role="status" style={{ color: 'var(--text-muted)', fontSize: 'var(--font-size-sm)', marginBottom: '0.5rem' }}>
      {status === 'loading'
        ? t('正在加载额度兑换倍率，暂不显示折算金额。')
        : t('额度兑换倍率暂不可用，折算金额未显示。')}
    </p>
  );
}
