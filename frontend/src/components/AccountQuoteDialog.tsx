import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import type { AccountQuote } from '../api/endpoints/pricing';
import { formatPriceNumber } from '../lib/pricingUnits';
import { Button, Modal } from './ui';

type Props = { model: string; group?: string; onClose: () => void };
type Result = { kind: 'idle' | 'pending' | 'unavailable' | 'error' } | { kind: 'ready'; quote: AccountQuote };

function tokenCount(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function validQuote(q: AccountQuote | null | undefined): q is AccountQuote {
  return !!q && q.currency === 'CNY' && Number.isFinite(q.amount_cny) && q.amount_cny >= 0 &&
    Number.isSafeInteger(q.quota) && q.quota >= 0 && (q.billing_mode === 'count' || q.billing_mode === 'token') &&
    ['token', 'per_call', 'fixed_quota', 'free'].includes(q.basis);
}

/** An explicit scenario, calculated by the server for this account. Never use legacy cost_usd/cost_cny here. */
export default function AccountQuoteDialog({ model, group, onClose }: Props) {
  const { t } = useTranslation();
  const [input, setInput] = useState('10000');
  const [output, setOutput] = useState('2000');
  const [result, setResult] = useState<Result>({ kind: 'idle' });
  const current = useRef<AbortController | null>(null);
  useEffect(() => () => current.current?.abort(), []);
  const inputN = tokenCount(input);
  const outputN = tokenCount(output);
  function change(set: (s: string) => void, value: string) {
    current.current?.abort();
    set(value);
    setResult({ kind: 'idle' });
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inputN == null || outputN == null) return;
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setResult({ kind: 'pending' });
    try {
      const { success, data } = await api.estimateAccountQuote({
        model, input_tokens: inputN, output_tokens: outputN, ...(group ? { group } : {}),
      }, controller.signal);
      if (controller.signal.aborted) return;
      const q = data?.account_quote;
      if (!success || data?.model !== model || data.input_tokens !== inputN || data.output_tokens !== outputN ||
          (group && data.group !== group) || !validQuote(q)) {
        setResult({ kind: 'unavailable' });
        return;
      }
      setResult({ kind: 'ready', quote: q });
    } catch {
      if (!controller.signal.aborted) setResult({ kind: 'error' });
    }
  }
  return <Modal open title={t('费用试算')} onClose={onClose} size="sm">
    <form className="mpg-quote" onSubmit={(event) => void submit(event)}>
      <strong className="mpg-quote-model">{model}</strong>
      <p>{t('按一次请求试算，不会调用模型或扣费。假设没有缓存命中、缓存写入或工具费用。')}</p>
      <div className="mpg-quote-fields">
        <label>{t('输入 Token 数')}<input className="form-input" inputMode="numeric" pattern="[0-9]+" required
          value={input} onChange={(e) => change(setInput, e.target.value)} /></label>
        <label>{t('输出 Token 数')}<input className="form-input" inputMode="numeric" pattern="[0-9]+" required
          value={output} onChange={(e) => change(setOutput, e.target.value)} /></label>
      </div>
      {(inputN == null || outputN == null) && <p role="alert">{t('请输入有效的非负整数。')}</p>}
      <Button type="submit" loading={result.kind === 'pending'} disabled={inputN == null || outputN == null}>
        {t('计算预估费用')}
      </Button>
      {result.kind === 'pending' && <p role="status">{t('正在获取账户报价…')}</p>}
      {result.kind === 'error' && <p role="alert">{t('未能取得报价。请检查模型是否仍可用，然后重试。')}</p>}
      {result.kind === 'unavailable' && <p role="alert">{t('无法确认此场景的账户报价，不显示金额。')}</p>}
      {result.kind === 'ready' && <div className="mpg-quote-result" role="status" data-testid="account-quote-result">
        <span>{t('预计费用（CNY）')}</span>
        <strong>¥{formatPriceNumber(result.quote.amount_cny)}</strong>
        <span>{result.quote.basis === 'fixed_quota' ? t('按固定额度') : result.quote.basis === 'per_call'
          ? t('按次计费') : result.quote.basis === 'free' ? t('免费') : t('按量计费')}
          {' · '}{t('预计额度：{{quota}}', { quota: result.quote.quota })}</span>
        <small>{t('按账户额度折算，仅供预估；实际费用请查看用量日志。')}</small>
      </div>}
    </form>
  </Modal>;
}
