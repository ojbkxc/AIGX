import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import type { SubscriptionHoldEvidence } from '../types';
import { Button } from './ui';

type State = 'idle' | 'loading' | 'error' | SubscriptionHoldEvidence;

// Trust explicit supported labels only, never a 2xx or a missing field.
function isEvidence(value: unknown): value is SubscriptionHoldEvidence {
  return value === 'recorded_pending' || value === 'recorded_committed_allocation' || value === 'unknown';
}
const requestIdPattern = /^req-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export default function SubscriptionHoldLookup(): JSX.Element {
  const { t } = useTranslation();
  const inputId = useId();
  const [draft, setDraft] = useState('');
  const [state, setState] = useState<State>('idle');
  const operation = useRef<AbortController | null>(null);
  const requestId = draft.trim();
  const valid = requestIdPattern.test(requestId);

  useEffect(() => () => operation.current?.abort(), []);

  async function lookup(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!valid || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setState('loading');
    try {
      const res = await api.getSubscriptionHoldEvidence(requestId, controller.signal);
      if (operation.current !== controller || controller.signal.aborted) return;
      const evidence = res?.data?.evidence;
      setState(res?.success === true && isEvidence(evidence) ? evidence : 'error');
    } catch {
      if (operation.current === controller && !controller.signal.aborted) setState('error');
    } finally {
      if (operation.current === controller) operation.current = null;
    }
  }

  return (
    <form className="dx-hold-lookup" onSubmit={(event) => void lookup(event)}>
      <label htmlFor={inputId}>{t('按网关请求 ID 核对')}</label>
      <div className="dx-hold-search">
        <input id={inputId} className="form-input" placeholder="req-…" autoComplete="off" maxLength={64}
          value={draft} onChange={(event) => {
            operation.current?.abort();
            operation.current = null;
            setDraft(event.target.value);
            setState('idle');
          }} />
        <Button type="submit" variant="outline" size="sm" disabled={!valid || state === 'loading'}>
          {state === 'loading' ? t('查询中…') : t('查询')}
        </Button>
      </div>
      {requestId && !valid && <p>{t('请填写完整的网关请求 ID。')}</p>}
      {state === 'recorded_pending' && <p role="status">{t('找到已记录的待核对预留，不代表已扣费。')}</p>}
      {state === 'recorded_committed_allocation' && (
        <p role="status">{t('至少一笔订阅额度扣减已记录。这不代表整笔请求或钱包已结算。')}</p>
      )}
      {state === 'unknown' && <p role="status">{t('没有足够证据，无法判断是否已结算。')}</p>}
      {state === 'error' && <p role="alert">{t('暂时无法查询订阅预留，请重试。')}</p>}
    </form>
  );
}
