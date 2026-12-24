import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../components/ui/Button';
import { getAccountDetailReadings, querySingleAccountUsage, type ProviderUsageItem } from './api';
import { matchedUsage, usageSummary, type SavedUsageSnapshot } from './safeUsageReadings';
import type { LocalBodyPhase } from './localBodyPhases';
import AccountQuotaWindows from './AccountQuotaWindows';
import {readQuotaWindows} from './readQuotaWindows';
import type { Account } from './types';

type Props = {account: Account; disabled: boolean};
export default function AccountUsageDetail(props:Props) {
  const {tenant_id,id,provider,generation,revision}=props.account;
  return <AccountUsagePanel key={JSON.stringify([tenant_id,id,provider,generation,revision])} {...props}/>;
}
function AccountUsagePanel({account, disabled}:Props) {
  const {t,i18n}=useTranslation();
  const pending=useRef<AbortController|null>(null);
  useEffect(()=>()=>pending.current?.abort(),[]);
  const [state,setState]=useState<'idle'|'loading'|'error'|ProviderUsageItem>('idle');
  const [saved,setSaved]=useState<SavedUsageSnapshot|null>(null);
  const [bodyPhases,setBodyPhases]=useState<LocalBodyPhase[]>([]);
  const [refresh,setRefresh]=useState(0);
  const [savedError,setSavedError]=useState(false);
  const {id,provider,tenant_id,generation}=account;
  useEffect(()=>{
    const read=new AbortController();
    setSaved(null); setSavedError(false); setBodyPhases([]);
    void (async()=>{
      try {
        const readings=await getAccountDetailReadings(read.signal,{id,provider,tenant_id,generation});
        if(!read.signal.aborted) { setSaved(readings.usage); setBodyPhases(readings.bodyPhases); }
      } catch { if(!read.signal.aborted) setSavedError(true); }
    })();
    return ()=>read.abort();
  },[id,provider,tenant_id,generation,refresh]);
  const run=async()=>{
    if(pending.current || disabled) return;
    const controller=new AbortController(); pending.current=controller; setState('loading');
    try {
      const row=await querySingleAccountUsage(controller.signal,account.id);
      if(!controller.signal.aborted) setState(matchedUsage([account],[row]).length ? row : 'error');
    } catch { if(!controller.signal.aborted) setState('error'); }
    finally { if(pending.current===controller) pending.current=null; }
  };
  const windows=typeof state==='object' && state.supported ? readQuotaWindows(state.usage?.windows) : [];
  return <><section className="pa-usage-panel" aria-label={t('查询余额')}>
    {saved && typeof state!=='object' && <p className="pa-muted">
      {t('上次查询')} · <time dateTime={new Date(saved.checked_at_ms).toISOString()}>{new Date(saved.checked_at_ms).toLocaleString(i18n?.language || undefined)}</time>
      {' · '}{usageSummary({account_id:id,supported:saved.supported,reason:saved.reason??undefined,
        usage:{balance:saved.balance,unit:saved.unit}},t)}
    </p>}
    {savedError && state==='idle' && <small>{t('读取失败')}</small>}
    <Button size="sm" variant="outline" disabled={disabled || state==='loading'} onClick={()=>void run()}>
      {state==='loading'?t('查询中…'):t('查询余额')}
    </Button>
    {state==='error' && <p role="alert">{t('余额 / 用量查询失败。')}</p>}
    {typeof state==='object' && <p role="status">{usageSummary(state,t)}</p>}
    <AccountQuotaWindows rows={windows}/>
  </section>
  {bodyPhases.length>0 && <section className="pa-usage-panel" aria-label={t('本实例原生响应体阶段')}>
    <h3>{t('本实例原生响应体阶段')}</h3>
    <p>{t('本次读取时，已选定且尚未结束的下游响应体数量。仅限本实例及当前账号代次，不代表上游连接数或整个集群的并发数。')}</p>
    <dl className="pa-row-detail">{bodyPhases.map(({protocol,count})=><div key={protocol}><dt>{protocol}</dt><dd>{count}</dd></div>)}</dl>
    <Button size="xs" variant="ghost" onClick={()=>setRefresh(n=>n+1)}>{t('刷新本实例读数')}</Button>
  </section>}</>;
}
