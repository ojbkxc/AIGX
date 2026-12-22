import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../components/ui/Button';
import { getSavedAccountUsage, querySingleAccountUsage, type ProviderUsageItem } from './api';
import { matchedUsage, usageSummary, type SavedUsageSnapshot } from './safeUsageReadings';
import type { Account } from './types';

export default function AccountUsageDetail({account, disabled}:{account:Account; disabled:boolean}) {
  const {t}=useTranslation();
  const pending=useRef<AbortController|null>(null);
  const [state,setState]=useState<'idle'|'loading'|'error'|ProviderUsageItem>('idle');
  const [saved,setSaved]=useState<SavedUsageSnapshot|null>(null);
  const [savedError,setSavedError]=useState(false);
  const {id,provider,tenant_id,generation}=account;
  useEffect(()=>{
    const read=new AbortController();
    setSaved(null); setSavedError(false);
    void (async()=>{
      try {
        const snapshot=await getSavedAccountUsage(read.signal,{id,provider,tenant_id,generation});
        if(!read.signal.aborted) setSaved(snapshot);
      } catch { if(!read.signal.aborted) setSavedError(true); }
    })();
    return ()=>{ read.abort(); pending.current?.abort(); };
  },[id,provider,tenant_id,generation]);
  const run=async()=>{
    if(pending.current || disabled) return;
    const controller=new AbortController(); pending.current=controller; setState('loading');
    try {
      const row=await querySingleAccountUsage(controller.signal,account.id);
      if(!controller.signal.aborted) setState(matchedUsage([account],[row]).length ? row : 'error');
    } catch { if(!controller.signal.aborted) setState('error'); }
    finally { if(pending.current===controller) pending.current=null; }
  };
  return <section className="pa-usage-panel" aria-label={t('查询余额')}>
    {saved && typeof state!=='object' && <p className="pa-muted">
      {t('上次查询')} · <time dateTime={new Date(saved.checked_at_ms).toISOString()}>{new Date(saved.checked_at_ms).toLocaleString()}</time>
      {' · '}{usageSummary({account_id:id,supported:saved.supported,reason:saved.reason??undefined,
        usage:{balance:saved.balance,unit:saved.unit}},t)}
    </p>}
    {savedError && state==='idle' && <small>{t('读取失败')}</small>}
    <Button size="sm" variant="outline" disabled={disabled || state==='loading'} onClick={()=>void run()}>
      {state==='loading'?t('查询中…'):t('查询余额')}
    </Button>
    {state==='error' && <p role="alert">{t('余额 / 用量查询失败。')}</p>}
    {typeof state==='object' && <p role="status">{usageSummary(state,t)}</p>}
  </section>;
}
