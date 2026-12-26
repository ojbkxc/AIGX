import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../components/ui/Button';
import { querySingleAccountUsage, type ProviderUsageItem } from './api';
import { matchedUsage, usageSummary } from './safeUsageReadings';
import DurableUsageJob from './DurableUsageJob';
import { batchAccountName, readBatchAccountMask } from './batchAccountIdentity';
import type { Account } from './types';

type Reading = { id: string; kind: 'ok' | 'unsupported' | 'failed'; retryable?: boolean; row?: ProviderUsageItem };
type Progress = { total: number; items: Reading[]; scope: string; stopped: boolean; running: boolean };
type Run = { controller: AbortController; stop: boolean; scope: string };

export default function SelectedUsageQuery({ accounts, disabled, masked = readBatchAccountMask(), ordinals, onBusy }: {
  accounts: Account[]; disabled: boolean; masked?: boolean; ordinals?: ReadonlyMap<string, number>; onBusy: (busy: boolean) => void;
}) {
  const {t} = useTranslation();
  const [durableBusy,setDurableBusy]=useState(false);
  const durableBusyChange=useCallback((busy:boolean)=>{setDurableBusy(busy);onBusy(busy);},[onBusy]);
  const eligible = accounts.filter(a => a.status === 'active' && a.credential.present);
  const scope = JSON.stringify(eligible.map(a => [a.id, a.tenant_id, a.provider, a.generation, a.revision]));
  const names = new Map(eligible.map((a, i)=>[a.id,batchAccountName(a, masked, ordinals?.get(a.id) ?? i + 1)]));
  const latest = useRef(scope); latest.current = scope;
  const active = useRef<Run | null>(null);
  const [failedOnly,setFailedOnly]=useState(false);
  const [progress,setProgress] = useState<Progress|null>(null);
  useEffect(() => () => { active.current?.controller.abort(); active.current=null; onBusy(false); }, [onBusy]);
  useEffect(() => {
    setFailedOnly(false);
    setProgress(p => p?.scope === scope ? p : null);
    if (active.current && active.current.scope !== scope) {
      active.current.stop=true;
      setProgress(p => p && {...p,stopped:true});
    }
  },[scope]);
  const failedIds = new Set(progress?.scope === scope ? progress.items.filter(r => r.kind === 'failed' && r.retryable).map(r => r.id) : []);
  async function start(retry = false) {
    if (disabled || durableBusy || active.current || !eligible.length) return;
    const targets = retry ? eligible.filter(a => failedIds.has(a.id)) : eligible;
    if (!targets.length) return;
    const run:Run={controller:new AbortController(),stop:false,scope};
    active.current=run; onBusy(true);
    const items:Reading[]=retry && progress?.scope === scope ? [...progress.items] : [];
    const publish=(running:boolean) => setProgress({total:eligible.length,items:[...items],scope,stopped:run.stop,running});
    publish(true);
    try {
      for (const account of targets) {
        if (run.stop || run.controller.signal.aborted || latest.current!==scope) break;
        let result:Reading={id:account.id,kind:'failed'};
        try {
          const row = await querySingleAccountUsage(run.controller.signal,account.id);
          if (matchedUsage([account],[row]).length && row.provider===account.provider) {
            if (row.supported && row.usage && typeof row.usage==='object' && !Array.isArray(row.usage)) {
              result={id:account.id,kind:'ok',row};
            } else if (!row.supported && ['provider_usage_query_unsupported','unsupported','no_method','method_not_found'].includes(row.reason??'')) {
              result={id:account.id,kind:'unsupported'};
            } else if (!row.supported && ['timeout','runner_unavailable','query_failed','usage_query_failed'].includes(row.reason ?? '')) {
              result={id:account.id,kind:'failed',retryable:true};
            }
          }
        } catch { /* No automatic retries and no plugin messages in the UI. */ }
        if (run.controller.signal.aborted || active.current!==run) return;
        const position=items.findIndex(r=>r.id===account.id);
        if(position===-1) items.push(result); else items[position]=result;
        publish(true);
      }
    } finally {
      if (active.current===run) {
        if(latest.current!==scope) run.stop=true;
        active.current=null; onBusy(false); publish(false);
      }
    }
  }
  const stop=() => {
    if (!active.current) return;
    active.current.stop=true;
    setProgress(p=>p && {...p,stopped:true});
  };
  return <section className="pa-selected-usage" aria-label={t('查询所选账号余额')}>
    <Button size="xs" variant="outline" disabled={disabled || durableBusy || !!progress?.running || !eligible.length} onClick={()=>void start()}>
      {t('查询所选账号余额')} ({eligible.length})
    </Button>
    {progress?.running && <Button size="xs" variant="ghost" disabled={progress.stopped} onClick={stop}>{t('停止后续查询')}</Button>}
    {progress?.scope===scope && <div>
      <p role="status">{t('已完成')} {progress.items.length}/{progress.total} · {t('成功')} {progress.items.filter(r=>r.kind==='ok').length}
        {' · '}{t('查询失败')} {progress.items.filter(r=>r.kind==='failed').length} · {t('不支持')} {progress.items.filter(r=>r.kind==='unsupported').length}
        {progress.stopped && <> · {t('已停止安排后续查询；已发出的请求可能仍在运行。')}</>}
      </p>
      {progress.items.some(r=>r.kind==='failed') && <>
        <label><input type="checkbox" checked={failedOnly} onChange={e=>setFailedOnly(e.target.checked)} /> {t('仅看查询失败')}</label>
        <Button size="xs" variant="outline" disabled={disabled || durableBusy || progress.running || !failedIds.size}
          onClick={()=>void start(true)}>{t('只重查已确认失败的账号')} ({failedIds.size})</Button>
      </>}
      {progress.items.length>0 && <details><summary>{t('查询详情')}</summary><ul>
        {progress.items.filter(r=>!failedOnly || r.kind==='failed' || !progress.items.some(item=>item.kind==='failed')).map(r=><li key={r.id}>{names.get(r.id)} · {!masked && <><code>{r.id}</code> · </>}{r.kind==='ok' && r.row ? usageSummary(r.row,t) : r.kind==='unsupported' ? t('不支持') : t('查询失败')}</li>)}
      </ul></details>}
    </div>}
    <DurableUsageJob accounts={accounts} disabled={disabled||!!progress?.running} onBusy={durableBusyChange} />
  </section>;
}
