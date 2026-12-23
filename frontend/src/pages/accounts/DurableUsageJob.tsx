import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { createRequestUuid } from '../../lib/request-uuid';
import Button from '../../components/ui/Button';
import { failureStatus, usageJobRequest } from './api';
import { activeJob, readUsageJob, type UsageJob, type UsagePin } from './usageJobReceipt';
import { UUID, type Account } from './types';

const phaseText={running:'进行中',cancel_requested:'已请求停止，等待服务端确认。',completed:'已完成',stopped:'已停止',interrupted:'任务已中断，请核对未确认项。'};
const stateText={queued:'未开始',running:'进行中',succeeded:'成功',failed:'查询失败',unsupported:'不支持',skipped:'已跳过',unknown:'结果未确认'};
type Handle={id:string; scope:string; pins:UsagePin[]; job?:UsageJob; uncertain:boolean};

export default function DurableUsageJob({accounts, disabled, onBusy}:{
  accounts:Account[]; disabled:boolean; onBusy:(busy:boolean)=>void;
}) {
  const {t}=useTranslation();
  const eligible=useMemo(()=>accounts.filter(a=>a.status==='active' && a.credential.present && a.dispatch?.eligible===true &&
    (a.credential.expires_at_ms==null || a.credential.expires_at_ms>Date.now())),[accounts]);
  const scope=JSON.stringify(eligible.map(a=>[a.id,a.revision,a.generation,a.tenant_id,a.provider]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
  const valid=eligible.length>0 && eligible.length<=32 && new Set(eligible.map(a=>a.tenant_id)).size===1 &&
    new Set(eligible.map(a=>a.id)).size===eligible.length && eligible.every(a=>UUID.test(a.id) && Number.isSafeInteger(a.revision) && a.revision>0 &&
      Number.isSafeInteger(a.generation) && a.generation>0);
  const [handle,setHandle]=useState<Handle|null>(null);
  const [entered,setEntered]=useState('');
  const [pending,setPending]=useState(false);
  const [error,setError]=useState('');
  const [expanded,setExpanded]=useState(false);
  const ref=useRef<AbortController|null>(null);
  const latestScope=useRef(scope); latestScope.current=scope;
  const viewed=handle?.scope===scope ? handle : null;
  const live=!!handle && (!handle.job || activeJob(handle.job));
  useEffect(()=>()=>{ref.current?.abort();},[]);
  useEffect(()=>{
    if (!live) return;
    onBusy(true);
    return ()=>onBusy(false);
  },[live,onBusy]);

  async function request(action:'start'|'read'|'cancel', current:Handle) {
    if(ref.current || latestScope.current!==current.scope) return;
    const ctl=new AbortController(); ref.current=ctl;
    setPending(true); setError('');
    try {
      const raw=await usageJobRequest(ctl.signal,current.id,action,current.pins);
      if(ctl.signal.aborted) return;
      const job=readUsageJob(raw,current.id,current.pins);
      if(current.job && (job.revision<current.job.revision ||
         job.created_at_ms!==current.job.created_at_ms || job.deadline_ms!==current.job.deadline_ms)) throw new Error('Stale receipt');
      setHandle({...current,job,uncertain:false});
    } catch(err) {
      if(ctl.signal.aborted) return;
      const status=failureStatus(err);
      if(action==='start' && status!==undefined && [400,401,403,404,405,409,422].includes(status)) {
        setHandle(null);
        setError(status===404 || status===405?'当前部署不支持后台余额任务。':
          status===409?'已有任务或账号已变化，请核对后再操作。':'未能启动后台任务。');
      } else {
        setHandle({...current,uncertain:true});
        setError('提交未确认。请重新读取，不会自动重试。');
      }
    } finally {
      if(ref.current===ctl){ref.current=null;if(!ctl.signal.aborted)setPending(false);}
    }
  }
  useEffect(()=>{
    if(!viewed?.job || !activeJob(viewed.job) || viewed.uncertain || pending) return;
    let timer: number | undefined;
    const schedule = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      if (typeof document !== 'undefined' && document.hidden) return;
      timer = window.setTimeout(() => {
        if (typeof document === 'undefined' || !document.hidden) void request('read', viewed);
      }, 3000);
    };
    const onVisibility = () => {
      if (!document.hidden) void request('read', viewed);
      else if (timer !== undefined) { window.clearTimeout(timer); timer = undefined; }
    };
    schedule();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
    // Only witnessed, matching running receipts trigger another read. Never repeat a mutation.
  },[viewed,pending]);
  const open=(read:boolean)=>{
    if(ref.current || disabled || !valid || live) return;
    const id=read?entered.trim():(typeof globalThis.crypto?.getRandomValues === 'function' ? createRequestUuid() : undefined);
    if(!id || !UUID.test(id)){setError('任务编号无效。');return;}
    const current:Handle={id,scope,pins:eligible.map(({id,revision,generation})=>({id,revision,generation})),uncertain:false};
    setEntered(id);setHandle(current);void request(read?'read':'start',current);
  };
  return <div className="pa-usage-background">
    <Button size="xs" variant="ghost" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>{t('后台余额任务')}</Button>
    {expanded && <section aria-label={t('后台余额任务')}>
      <p>{t('每次最多选择同一租户的 32 个已授权账号。关闭页面不会停止服务端任务。')}</p>
      <Button size="xs" variant="outline" disabled={!valid||disabled||pending||live} onClick={()=>open(false)}>{t('启动后台余额查询')} ({eligible.length})</Button>
      <label className="pa-field">{t('任务编号')} <input className="form-input pa-input pa-job-input" value={entered} disabled={pending||live} onChange={e=>setEntered(e.target.value)} autoComplete="off" /></label>
      {!live && <Button size="xs" variant="ghost" disabled={disabled||pending||!valid||!UUID.test(entered.trim())} onClick={()=>open(true)}>{t('按编号读取任务')}</Button>}
      {handle && <p>{t('任务编号')}：<code>{handle.id}</code></p>}
      {handle && !viewed && <p role="status">{t('账号选择已变。请重新选择原账号后查看任务。')}</p>}
      {viewed && <>
        <Button size="xs" variant="ghost" disabled={pending} onClick={()=>void request('read',viewed)}>{t('读取任务状态')}</Button>
        {viewed.job?.phase==='running' && !viewed.uncertain && <Button size="xs" variant="outline" disabled={pending} onClick={()=>void request('cancel',viewed)}>{t('请求停止后续查询')}</Button>}
        {viewed.job && <><p role="status">{t(phaseText[viewed.job.phase])} · {t('已完成')} {viewed.job.items.filter(i=>!['running','queued'].includes(i.status)).length}/{viewed.pins.length}</p>
          <details><summary>{t('查询详情')}</summary><ul>{viewed.job.items.map(i=><li key={i.id}><code>{i.id}</code> · {t(stateText[i.status])}
            {i.balance!==null && <> · {t('余额')} {i.balance} {i.unit??''}</>}</li>)}</ul></details></>}
      </>}
      {handle && <Button size="xs" variant="ghost" disabled={pending} onClick={()=>{setHandle(null);setError('');}}>{t('仅停止查看，不取消任务')}</Button>}
      {error && <p role="alert">{t(error)}</p>}
    </section>}
  </div>;
}
