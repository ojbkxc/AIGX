import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { getToken } from '../api/auth-session';
import type { AccountQuote } from '../api/endpoints/pricing';
import { formatPriceNumber } from '../lib/pricingUnits';
import { formatNumber } from '../lib/format';
import { Button, Modal } from './ui';

type Props = ({ model: string; models?: never } | { model?: never; models: readonly string[] }) & { group?: string; onClose: () => void };
type Result = { kind: 'pending' | 'unavailable' | 'error' } | { kind: 'ready'; quote: AccountQuote };

const TOKEN_PRESETS = [
  { input: 1000, output: 500 },
  { input: 10000, output: 2000 },
  { input: 50000, output: 10000 },
] as const;
const DEFAULT_PRESET = TOKEN_PRESETS[1];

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
export default function AccountQuoteDialog({ model, models, group, onClose }: Props) {
  const { t, i18n } = useTranslation();
  const [input, setInput] = useState(String(DEFAULT_PRESET.input));
  const [output, setOutput] = useState(String(DEFAULT_PRESET.output));
  const names = models ?? (typeof model === 'string' ? [model] : []);
  const comparing = names.length > 1;
  const [results, setResults] = useState<Result[]>([]);
  const [owner] = useState(getToken);
  const [revoked, setRevoked] = useState(false);
  const current = useRef<AbortController | null>(null);
  useEffect(() => {
    function onStorage() {
      if (getToken() === owner) return;
      current.current?.abort();
      setResults([]);
      setRevoked(true);
    }
    window.addEventListener('storage', onStorage);
    return () => {
      current.current?.abort();
      window.removeEventListener('storage', onStorage);
    };
  }, [owner]);
  const inputN = tokenCount(input);
  const outputN = tokenCount(output);
  function invalidateResults() {
    current.current?.abort();
    setResults([]);
  }
  function change(set: (s: string) => void, value: string) {
    invalidateResults();
    set(value);
  }
  function pickPreset(preset: typeof TOKEN_PRESETS[number]) {
    // Same numeric scenario (including equivalent leading zeroes) keeps its result and request.
    if (inputN !== preset.input || outputN !== preset.output) invalidateResults();
    setInput(String(preset.input));
    setOutput(String(preset.output));
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inputN == null || outputN == null || revoked || getToken() !== owner || names.length > 3 || names.length === 0) return;
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setResults(names.map(() => ({ kind: 'pending' })));
    await Promise.all(names.map(async (name, index) => {
      let result: Result;
      try {
        const { success, data } = await api.estimateAccountQuote({
          model: name, input_tokens: inputN, output_tokens: outputN, ...(group ? { group } : {}),
        }, controller.signal);
        const q = data?.account_quote;
        result = success && data?.model === name && data.input_tokens === inputN && data.output_tokens === outputN &&
          (!group || data.group === group) && validQuote(q)
          ? { kind: 'ready', quote: q } : { kind: 'unavailable' };
      } catch {
        result = { kind: 'error' };
      }
      if (!controller.signal.aborted && getToken() === owner) {
        setResults(previous => previous.map((value, i) => i === index ? result : value));
      }
    }));
  }
  if (revoked || getToken() !== owner) return null;
  const pending = results.some(result => result.kind === 'pending');
  return <Modal open title={t(comparing ? '对比试算' : '费用试算')} onClose={onClose} size={comparing ? 'md' : 'sm'}>
    <form className="mpg-quote" onSubmit={(event) => void submit(event)}>
      {!comparing && <strong className="mpg-quote-model">{model}</strong>}
      <p>{t('按一次请求试算，不会调用模型或扣费。假设没有缓存命中、缓存写入或工具费用。')}</p>
      <div className="mpg-quote-preset-section">
        <div className="mpg-quote-presets" role="group" aria-label={t('常用 Token 量')}>
          {TOKEN_PRESETS.map((preset) => (
            <Button key={preset.input} type="button" size="sm" variant="outline"
              aria-pressed={inputN === preset.input && outputN === preset.output}
              onClick={() => pickPreset(preset)}>
              {t('输入 {{input}} / 输出 {{output}} Token', {
                input: formatNumber(preset.input, i18n.language),
                output: formatNumber(preset.output, i18n.language),
              })}
            </Button>
          ))}
        </div>
        <small>{t('选择预设只填入数字，不会发起试算。')}</small>
      </div>
      <div className="mpg-quote-fields">
        <label>{t('输入 Token 数')}<input className="form-input" inputMode="numeric" pattern="[0-9]+" required
          value={input} onChange={(e) => change(setInput, e.target.value)} /></label>
        <label>{t('输出 Token 数')}<input className="form-input" inputMode="numeric" pattern="[0-9]+" required
          value={output} onChange={(e) => change(setOutput, e.target.value)} /></label>
      </div>
      {(inputN == null || outputN == null) && <p role="alert">{t('请输入有效的非负整数。')}</p>}
      <Button type="submit" loading={pending} disabled={inputN == null || outputN == null}>
        {t('计算预估费用')}
      </Button>
      <div className={comparing ? 'mpg-quote-comparison' : undefined}>
        {names.map((name, index) => {
          const result = results[index];
          return (
            <div key={name} className={comparing ? 'mpg-quote-comparison-item' : undefined}>
              {comparing && <strong className="mpg-quote-model">{name}</strong>}
              {result?.kind === 'pending' && <p role="status">{t('正在获取账户报价…')}</p>}
              {result?.kind === 'error' && <p role="alert">{t('未能取得报价。请检查模型是否仍可用，然后重试。')}</p>}
              {result?.kind === 'unavailable' && <p role="alert">{t('无法确认此场景的账户报价，不显示金额。')}</p>}
              {result?.kind === 'ready' && <div className="mpg-quote-result" role="status" data-testid="account-quote-result">
                <span>{t('预计费用（CNY）')}</span>
                <strong>¥{formatPriceNumber(result.quote.amount_cny)}</strong>
                <span>{result.quote.basis === 'fixed_quota' ? t('按固定额度') : result.quote.basis === 'per_call'
                  ? t('按次计费') : result.quote.basis === 'free' ? t('免费') : t('按量计费')}
                  {' · '}{t('预计额度：{{quota}}', { quota: result.quote.quota })}</span>
                <small>{t('按账户额度折算，仅供预估；实际费用请查看用量日志。')}</small>
              </div>}
            </div>
          );
        })}
      </div>
    </form>
  </Modal>;
}
