import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { getToken } from '../api/auth-session';
import type { AutoRenewChoice, AutoRenewConsent, AutoRenewQuote, AutoRenewResponse } from '../api/endpoints/subscriptions';
import { formatCurrency, formatDateTime, formatNumber } from '../lib/format';
import { Button, Select } from './ui';

function validAmount(q: AutoRenewQuote | AutoRenewConsent): boolean {
  return Number.isSafeInteger(q.amount_quota) && q.amount_quota >= 0
    && Number.isFinite(q.amount_cny) && q.amount_cny >= 0
    && Number.isSafeInteger(q.next_due_at) && q.next_due_at > 0;
}

function checked(result: AutoRenewResponse): AutoRenewResponse {
  if (result.success !== true || !Array.isArray(result.quotes)
    || (result.data !== null && (!result.data || typeof result.data.enabled !== 'boolean' || !validAmount(result.data)))
    || result.quotes.some((q) => !q || !validAmount(q) || typeof q.terms_revision !== 'string'
      || !q.terms_revision || typeof q.subscription_id !== 'string' || !q.subscription_id)) throw new Error();
  return result;
}

export default function WalletAutoRenew(
  { canTopUp, topUpHref }: { canTopUp: boolean; topUpHref?: string },
): JSX.Element {
  const { t, i18n } = useTranslation();
  const heading = useId();
  const [selection, select] = useState('');
  const [confirmation, confirm] = useState<(AutoRenewQuote & { replacing?: AutoRenewConsent })>();
  const [saving, setSaving] = useState(false);
  const [uncertain, markUncertain] = useState(false);
  const [notice, setNotice] = useState('');
  const pending = useRef<AbortController>();
  useEffect(() => () => pending.current?.abort(), []);
  const query = useQuery({
    queryKey: ['wallet-renewal', heading],
    queryFn: async ({ signal }) => {
      const session = getToken();
      const result = checked(await api.subscriptionAutoRenew(signal));
      if (!session || session !== getToken()) throw new Error();
      return result;
    },
    gcTime: 0,
    retry: false,
  });
  const record = query.isSuccess ? query.data.data : null;
  const quotes = query.isSuccess ? query.data.quotes : [];
  const quote = quotes.find((q) => q.subscription_id === selection) ?? (quotes.length === 1 ? quotes[0] : undefined);
  const replacing = record?.enabled && quote?.subscription_id !== record.subscription_id ? record : undefined;
  const eligible = quote && quote.next_due_at > Date.now() / 1000
    && (!replacing || (typeof replacing.consent_revision === 'string' && /^[0-9]+$/.test(replacing.consent_revision)));
  const chooseLabel = record?.enabled ? t('更换续费套餐') : t('开启自动续费');
  const statusDetail = (status: string) => {
    switch (status) {
      case 'insufficient_balance': return t('钱包额度不足，已停止自动续费。充值后不会补扣。');
      case 'plan_changed': return t('套餐价格或条件已变化，已停止自动续费。');
      case 'subscription_changed': return t('订阅已变更，已停止自动续费。');
      case 'purchase_limit': return t('已达到套餐购买上限，已停止自动续费。');
      default: return '';
    }
  };

  const save = async (choice: AutoRenewChoice) => {
    const session = getToken();
    if (!session || pending.current || uncertain) return;
    const request = new AbortController();
    pending.current = request;
    setSaving(true);
    setNotice('');
    try {
      const result = await api.setSubscriptionAutoRenew(choice, request.signal);
      if (request.signal.aborted || getToken() !== session) return;
      if (result.success !== true || (choice.enabled
        ? result.data?.enabled !== true || result.data.subscription_id !== choice.subscription_id
        : result.data && result.data.enabled !== false)) throw new Error();
      confirm(undefined);
      setNotice(choice.enabled ? t('自动续费已开启') : t('自动续费已关闭，本期套餐不变。'));
      const updated = await query.refetch();
      if (!request.signal.aborted && getToken() === session && updated.isError) markUncertain(true);
    } catch {
      if (!request.signal.aborted && getToken() === session) {
        confirm(undefined);
        markUncertain(true);
        setNotice(t('未能确认是否保存，请先刷新状态。'));
      }
    } finally {
      if (pending.current === request) pending.current = undefined;
      if (!request.signal.aborted && getToken() === session) setSaving(false);
    }
  };

  const currency = (amount: number) => formatCurrency(amount, i18n.language, 'CNY');
  const quota = (amount: number) => formatNumber(amount, i18n.language);
  return <section className="wallet-auto-renew" aria-labelledby={heading}>
    <div className="wallet-auto-renew-header">
      <h3 id={heading}>{t('自动续费')}</h3>
      {query.isSuccess && !uncertain && <span className="badge badge-neutral">{t(record?.enabled ? '已开启' : '已关闭')}</span>}
    </div>
    <p>{t('开启后仅在到期时扣钱包额度，不会自动充值或扣支付账户。关闭不影响当前套餐。')}</p>
    {query.isPending && <p role="status">{t('加载中…')}</p>}
    {notice && <p role="status">{notice}</p>}
    {(query.isError || uncertain) && <p>
      {t('自动续费状态暂不可用')}{' '}
      <Button type="button" size="sm" variant="outline" disabled={query.isFetching || saving} onClick={async () => {
        const updated = await query.refetch();
        if (updated.isSuccess) { markUncertain(false); setNotice(''); }
      }}>{t('刷新状态')}</Button>
    </p>}
    {query.isSuccess && !uncertain && <>
      {record?.enabled ? <div className="wallet-auto-renew-row">
        <span>{record.plan_name} · {t('下次续费')} {formatDateTime(record.next_due_at, i18n.language)} · {currency(record.amount_cny)} / {t('{{amount}} 额度', { amount: quota(record.amount_quota) })}</span>
        <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => void save({ enabled: false })}>{t('关闭自动续费')}</Button>
      </div> : record && statusDetail(record.status) ? <p>{statusDetail(record.status)}</p> : null}
      {quotes.length === 0 && !record?.enabled && <p>{t('暂无可自动续费的有效套餐。')}</p>}
      {quotes.length > 0 && !confirmation && <div className="wallet-auto-renew-row">
        {quotes.length > 1 && <Select label={t('选择续费套餐')} value={quote?.subscription_id ?? ''} disabled={saving} onChange={(e) => select(e.target.value)}>
          <option value="">{t('选择续费套餐')}</option>
          {quotes.map((q) => <option key={q.subscription_id} value={q.subscription_id}>{q.plan_name} · {currency(q.amount_cny)}</option>)}
        </Select>}
        {quote?.subscription_id !== record?.subscription_id || !record?.enabled
          ? <Button type="button" size="sm" disabled={saving || !eligible} onClick={() => quote && confirm({ ...quote, replacing })}>{chooseLabel}</Button>
          : null}
      </div>}
      {confirmation && <div className="wallet-auto-renew-confirm">
        <p>{t('确认对「{{name}}」开启自动续费？到期每期扣 {{amount}} 钱包额度（套餐价 {{price}}）。', {
          name: confirmation.plan_name, amount: quota(confirmation.amount_quota), price: currency(confirmation.amount_cny),
        })}</p>
        {confirmation.replacing && <p>{t('更换后「{{name}}」不再自动续费。已购买的额度和到期日不变。', { name: confirmation.replacing.plan_name })}</p>}
        <p>{t('若额度不足、套餐变更或下架，将停止续费，不会补扣。')}</p>
        <div className="wallet-auto-renew-row">
          <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => confirm(undefined)}>{t('取消')}</Button>
          <Button type="button" size="sm" disabled={saving} onClick={() => void save({
            enabled: true, subscription_id: confirmation.subscription_id,
            ...(confirmation.replacing?.consent_revision && { replaces: {
              subscription_id: confirmation.replacing.subscription_id, consent_revision: confirmation.replacing.consent_revision,
            } }),
            amount_quota: confirmation.amount_quota, amount_cny: confirmation.amount_cny, terms_revision: confirmation.terms_revision,
          })}>{t('确认开启')}</Button>
        </div>
      </div>}
      {canTopUp && (topUpHref
        ? <Link to={topUpHref}>{t('去充值')}</Link>
        : <a href="#wallet-topup">{t('去充值')}</a>)}
    </>}
  </section>;
}
