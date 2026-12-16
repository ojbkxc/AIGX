import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { Button, Input } from './ui';

const LABELS: Record<string, string> = {
  matched: '订单与钱包入账一致',
  credited_pending: '额度已入账，订单尚未更新。请勿再次收款。',
  mismatch: '订单与钱包记录不一致，请核查。',
  not_recorded: '没有找到这笔订单的入账凭证，不代表未到账。',
  unavailable: '无法读取入账凭证。',
};

export default function TicketOrderEvidence({ ticketId }: { ticketId: string }) {
  const { t } = useTranslation();
  const inputId = useId();
  const [orderNo, setOrderNo] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = orderNo.trim();
    if (!query || loading) return;
    const controller = new AbortController();
    pending.current?.abort();
    pending.current = controller;
    setLoading(true);
    setResult(null);
    void api.getTicketOrderEvidence(ticketId, query, controller.signal).then((response) => {
      if (controller.signal.aborted) return;
      const status = response.data?.wallet_check;
      setResult(response.success && status && Object.prototype.hasOwnProperty.call(LABELS, status)
        ? LABELS[status] : LABELS.unavailable);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      const notFound = typeof error === 'object' && error !== null && 'status' in error && error.status === 404;
      setResult(notFound ? '未找到此工单用户的充值订单。' : LABELS.unavailable);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
  }

  return <details className="tk-triage">
    <summary>{t('核对充值入账')}</summary>
    <p className="form-hint">{t('只核对工单用户的站内充值订单与钱包记录，不验证支付平台流水，也不会修改订单或额度。')}</p>
    <form onSubmit={submit}>
      <label htmlFor={inputId}>{t('订单号')}</label>
      <Input id={inputId} value={orderNo} maxLength={128} autoComplete="off" onChange={(event) => {
        pending.current?.abort();
        setLoading(false);
        setResult(null);
        setOrderNo(event.target.value);
      }} />
      <Button type="submit" size="sm" variant="outline" disabled={!orderNo.trim() || loading}>{t('核对入账')}</Button>
    </form>
    {result && <p role="status">{t(result)}</p>}
  </details>;
}
