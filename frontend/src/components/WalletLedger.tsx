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

const WALLET_PREVIEW_LIMIT = 5;

export default function WalletLedger({ userId, preview = false }: { userId?: string; preview?: boolean }) {
  const { t, i18n } = useTranslation();
  const [cursor, setCursor] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  const compact = preview && !userId && !expanded;
  const limit = compact ? WALLET_PREVIEW_LIMIT : undefined;
  const [retry, setRetry] = useState(0);
  const [view, setView] = useState<{ key: string; value?: WalletLedgerPage; failed?: boolean } | null>(null);
  const key = JSON.stringify([userId, cursor, retry, limit]);
  const current = view?.key === key ? view : null;
  const page = current?.value;
  const qty = (value: string, signed?: boolean) => displayQuota(value, i18n.language, signed);

  useEffect(() => {
    const controller = new AbortController();
    void api.walletLedger({ cursor, userId, limit, signal: controller.signal }).then((res) => {
      if (controller.signal.aborted) return;
      if (res.success && Array.isArray(res.data?.entries)) setView({ key, value: res.data });
      else setView({ key, failed: true });
    }).catch(() => { if (!controller.signal.aborted) setView({ key, failed: true }); });
    return () => controller.abort();
  }, [key, cursor, userId, limit]);
  return (
    <Card
      className="wallet-ledger-card"
      title={t('额度流水')}
      actions={compact && (page?.next_cursor || (page?.entries.length ?? 0) > WALLET_PREVIEW_LIMIT) ? (
        <Button size="sm" variant="outline" onClick={() => setExpanded(true)}>{t('查看全部流水')}</Button>
      ) : preview && expanded ? (
        <Button size="sm" variant="outline" onClick={() => { setCursor(undefined); setExpanded(false); }}>
          {t('收起流水')}
        </Button>
      ) : undefined}
    >
      <p className="form-hint">{userId ? t('仅显示开始记录后的额度变动；历史缺口不会补算。') : t('只显示已记录的额度变动，较早的记录可能不在这里。')}</p>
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
          {page.reconciliation !== 'matched' ? <p role="status">{page.reconciliation === 'gap'
            ? (userId ? t('当前记录与账面额度有缺口，请勿按此表认定已对账。') : t('部分额度变动可能未显示，流水可能与余额不一致。'))
            : t('暂不能验证当前记录与账面额度是否一致。')}</p> : null}
          {page.truncated ? <p className="form-hint">{userId ? t('存储只保留最近的额度流水。') : t('这里只显示近期额度流水。')}</p> : null}
          {page.entries.length === 0 ? <p>{t('暂无已记录的额度变动')}</p> : (
            <div className="table-scroll wallet-ledger-scroll">
              <table className="table wallet-ledger-table">
                <thead><tr>
                  <th>{t('时间')}</th><th>{t('类型')}</th><th>{t('额度变动')}</th>
                  <th>{t('变动后账面额度')}</th><th>{t('关联记录')}</th>
                </tr></thead>
                <tbody>
                  {(compact ? page.entries.slice(0, WALLET_PREVIEW_LIMIT) : page.entries).map((entry) => (
                    <tr key={entry.id}>
                      <td data-label={t('时间')}>{formatDateTime(entry.created_at, i18n.language)}</td>
                      <td data-label={t('类型')}>{t(KINDS[entry.kind] ?? '额度变动')}</td>
                      <td data-label={t('额度变动')}>{userId ? qty(entry.delta_quota, true) : <QuotaAmount value={entry.delta_quota} signed />}</td>
                      <td data-label={t('变动后账面额度')}>{userId ? qty(entry.balance_after_quota) : <QuotaAmount value={entry.balance_after_quota} />}</td>
                      <td data-label={t('关联记录')} style={{ overflowWrap: 'anywhere' }}>{entry.reference || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {!compact && <div className="wallet-payment-return-actions">
            {cursor ? <Button size="sm" variant="outline" onClick={() => setCursor(undefined)}>{t('返回最新记录')}</Button> : null}
            {page.next_cursor ? <Button size="sm" variant="outline" onClick={() => setCursor(page.next_cursor || undefined)}>{t('查看更早记录')}</Button> : null}
          </div>}
        </>
      ) : null}
    </Card>
  );
}
