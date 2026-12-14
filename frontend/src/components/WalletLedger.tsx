import QuotaAmount from './QuotaAmount';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { Button, Card } from './ui';
import { formatDateTime } from '../lib/format';
import type { WalletLedgerPage } from '../types/wallet-ledger';

const KINDS: Record<string, string> = {
  topup: '充值入账',
  wallet_usage: '钱包扣费',
  subscription_purchase: '购买订阅',
  subscription_refund: '订阅扣费退回',
  redemption: '兑换入账',
  referral: '邀请奖励转入',
  referral_cashback: '充值返现',
  checkin: '签到奖励',
  manual_adjustment: '人工调额',
  other_adjustment: '其他额度变动',
};

function displayQuota(value: string, language: string, signed = false): string {
  if (!/^-?\d+$/.test(value)) return '—';
  return new Intl.NumberFormat(language, { signDisplay: signed ? 'exceptZero' : 'auto' }).format(BigInt(value));
}

export default function WalletLedger({ userId }: { userId?: string }) {
  const { t, i18n } = useTranslation();
  const [cursor, setCursor] = useState<string>();
  const [retry, setRetry] = useState(0);
  const [view, setView] = useState<{ key: string; value?: WalletLedgerPage; failed?: boolean } | null>(null);
  const key = JSON.stringify([userId, cursor, retry]);
  const current = view?.key === key ? view : null;
  const page = current?.value;
  const qty = (value: string, signed?: boolean) => displayQuota(value, i18n.language, signed);

  useEffect(() => {
    const controller = new AbortController();
    void api.walletLedger({ cursor, userId, signal: controller.signal }).then((res) => {
      if (controller.signal.aborted) return;
      if (res.success && Array.isArray(res.data?.entries)) setView({ key, value: res.data });
      else setView({ key, failed: true });
    }).catch(() => { if (!controller.signal.aborted) setView({ key, failed: true }); });
    return () => controller.abort();
  }, [key, cursor, userId]);
  return (
    <Card title={t('额度流水')}>
      <p className="form-hint">{t('仅显示开始记录后的额度变动；历史缺口不会补算。')}</p>
      {!current ? <p role="status">{t('读取中…')}</p> : null}
      {current?.failed ? <p role="alert">{t('额度流水暂不可用。')}{' '}
        <Button size="sm" variant="outline" onClick={() => setRetry(n => n + 1)}>{t('重试')}</Button>
      </p> : null}
      {page ? (
        <>
          <p>
            {t('账面额度 {{book}} · 在途预留 {{held}} · 可用额度 {{available}}', {
              book: qty(page.book_balance_quota), held: qty(page.reserved_quota), available: qty(page.available_quota),
            })}
          </p>
          {page.reconciliation !== 'matched' ? <p role="status">{t(page.reconciliation === 'gap'
            ? '当前记录与账面额度有缺口，请勿按此表认定已对账。'
            : '暂不能验证当前记录与账面额度是否一致。')}</p> : null}
          {page.truncated ? <p className="form-hint">{t('存储只保留最近的额度流水。')}</p> : null}
          {page.entries.length === 0 ? <p>{t('暂无已记录的额度变动')}</p> : (
            <div className="table-scroll" style={{ overflowX: 'auto' }}>
              <table className="table">
                <thead><tr>
                  <th>{t('时间')}</th><th>{t('类型')}</th><th>{t('额度变动')}</th>
                  <th>{t('变动后账面额度')}</th><th>{t('关联记录')}</th>
                </tr></thead>
                <tbody>
                  {page.entries.map((entry) => (
                    <tr key={entry.id}>
                      <td>{formatDateTime(entry.created_at, i18n.language)}</td>
                      <td>{t(KINDS[entry.kind] ?? '额度变动')}</td>
                      <td>{userId ? qty(entry.delta_quota, true) : <QuotaAmount value={entry.delta_quota} signed />}</td>
                      <td>{userId ? qty(entry.balance_after_quota) : <QuotaAmount value={entry.balance_after_quota} />}</td>
                      <td style={{ overflowWrap: 'anywhere' }}>{entry.reference || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="wallet-payment-return-actions">
            {cursor ? <Button size="sm" variant="outline" onClick={() => setCursor(undefined)}>{t('返回最新记录')}</Button> : null}
            {page.next_cursor ? <Button size="sm" variant="outline" onClick={() => setCursor(page.next_cursor || undefined)}>{t('查看更早记录')}</Button> : null}
          </div>
        </>
      ) : null}
    </Card>
  );
}
