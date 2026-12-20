import QuotaAmount from '../components/QuotaAmount';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { Button } from '../components/ui';
import { formatCurrency, formatDateTime, formatNumber } from '../lib/format';
import type { ReferralCashback } from '../types/referral-cashback';

type LoadState = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; data: ReferralCashback };

const isNonnegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function isCashback(data: ReferralCashback | null | undefined): data is ReferralCashback {
  return !!data
    && Number.isFinite(data.rate_percent) && data.rate_percent >= 0 && data.rate_percent <= 100
    && isNonnegativeInt(data.total_quota) && isNonnegativeInt(data.count)
    && Array.isArray(data.items) && data.count >= data.items.length
    && (data.count === 0 || data.items.length > 0)
    && data.items.every((item) => item && isNonnegativeInt(item.created_at) && item.created_at > 0
      && typeof item.invitee === 'string' && !!item.invitee.trim()
      && isNonnegativeInt(item.paid_cents) && isNonnegativeInt(item.cashback_quota));
}

export default function WalletCashback() {
  const { t, i18n } = useTranslation();
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const result = await api.referralCashback(controller.signal);
        if (controller.signal.aborted) return;
        setState(result?.success && isCashback(result.data)
          ? { kind: 'ready', data: result.data }
          : { kind: 'error' });
      } catch {
        if (!controller.signal.aborted) setState({ kind: 'error' });
      }
    };
    void load();
    return () => controller.abort();
  }, [attempt]);

  const data = state.kind === 'ready' ? state.data : null;
  return (
    <section className="wallet-cashback-section" aria-labelledby="wallet-cashback-title">
      <h3 id="wallet-cashback-title">{t('充值返现')}</h3>
      <p className="wallet-referral-description">{t('受邀用户完成符合条件的充值后，返现额度自动到账，无需领取。兑换码和余额购买套餐不参与返现。')}</p>
      {state.kind === 'loading' && <p className="wallet-referral-status" role="status">{t('正在加载返现记录…')}</p>}
      {state.kind === 'error' && (
        <div className="wallet-referral-error">
          <p className="wallet-referral-status" role="alert">{t('返现数据暂时无法加载')}</p>
          <Button variant="outline" size="sm" onClick={() => {
            setState({ kind: 'loading' });
            setAttempt((previous) => previous + 1);
          }}>{t('重试返现记录')}</Button>
        </div>
      )}
      {data && (
        <>
          <dl className="wallet-referral-metrics">
            <div><dt>{t('返现比例')}</dt><dd>{formatNumber(data.rate_percent / 100, i18n.language, { style: 'percent', maximumFractionDigits: 2 })}</dd></div>
            <div><dt>{t('累计返现')}</dt><dd><QuotaAmount value={data.total_quota} unit showExact /></dd></div>
            <div><dt>{t('返现次数')}</dt><dd>{formatNumber(data.count, i18n.language)}</dd></div>
          </dl>
          {data.items.length === 0 ? (
            <p className="wallet-referral-status">{t('暂无返现记录')}</p>
          ) : (
            <div className="wallet-cashback-scroll">
            <table className="wallet-cashback-table">
              <caption>{t('最近返现记录')}</caption>
              <thead>
                <tr>
                  <th scope="col">{t('时间')}</th>
                  <th scope="col">{t('受邀用户')}</th>
                  <th scope="col">{t('实际支付金额')}</th>
                  <th scope="col">{t('返现额度')}</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((item, index) => (
                  <tr key={index}>
                    <td data-label={t('时间')}>{formatDateTime(item.created_at, i18n.language)}</td>
                    <td data-label={t('受邀用户')}>{item.invitee}</td>
                    <td data-label={t('实际支付金额')}>{formatCurrency(item.paid_cents / 100, i18n.language, 'CNY')}</td>
                    <td data-label={t('返现额度')}><QuotaAmount value={item.cashback_quota} unit /></td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
