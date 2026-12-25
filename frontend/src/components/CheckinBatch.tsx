import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from './ui';
import { capabilityReasonText, requestCheckin } from './PluginAccountCheckin';

export function retryableReceiptIds(receipts: Receipt[]): string[] {
  return receipts
    .filter(r => !((r.outcome === 'confirmed' || r.outcome === 'already_claimed') && r.checked) && r.outcome !== 'excluded' && r.outcome !== 'captcha')
    .map(r => r.account_id);
}
import { CHECKIN_BATCH_LIMIT, readReview, readReceipts, type BatchMonitor, type Review, type Receipt, type Selection } from '../api/checkinBatch';

type Account = {account_id: string; plugin_id: string};
function describe(outcome: string, t: (s: string) => string, checked = false) {
  switch (outcome) {
    case 'eligible': return t('可以执行');
    case 'excluded': return t('已排除，不执行');
    case 'confirmed': return checked ? t('已确认签到成功。') : t('结果待核对（不会自动补签）。');
    case 'already_claimed': return checked ? t('今日已确认签到（本次未重复发起）。') : t('今日已有记录（本次未重复发起）。');
    case 'rejected': return t('上游拒绝本次签到。');
    case 'captcha': return t('需人工处理（人机验证），不会自动解或重试。');
    case 'runtime_unavailable': return t('运行器未就绪，未发起签到（不视为成功）。');
    case 'account_inactive': return t('已撤销');
    case 'account_not_found': return t('未找到该上游账号。');
    case 'busy': return t('执行队列繁忙，本次未派发。');
    case 'stale_preview': case 'authority_changed': return t('预检已过期，请重新预检。');
    case 'unsupported': return t('此插件不支持签到。');
    case 'ineligible': return t('当前状态不允许签到。');
    case 'capability_not_observed': case 'provider_declares_no_checkin': case 'upstream_rejected':
    case 'claims_only_not_checkin': case 'not_provider_checkin_contract': return capabilityReasonText(outcome,t);
    default: return t('结果待核对（不会自动补签）。');
  }
}

// Opens in read-only mode. Nothing is selected or dispatched automatically.
export default function CheckinBatch<A extends Account>({accounts,visible,children,monitor,pluginContext='',tabContext=''}: {
  accounts: A[]; visible: A[]; children: (a:A) => ReactNode; monitor?: BatchMonitor;
  pluginContext?: string; tabContext?: string;
}) {
  const {t} = useTranslation();
  const [open,setOpen] = useState(false);
  const [ids,setIds] = useState<string[]>([]);
  const [review,setReview] = useState<Review[] | null>(null);
  const [excluded,setExcluded] = useState<string[]>([]);
  const [receipts,setReceipts] = useState<Receipt[] | null>(null);
  const [busy,setBusy] = useState(false);
  const [notice,setNotice] = useState('');
  const inflight = useRef<AbortController | null>(null);
  const visibleIds = new Set(visible.map(account => account.account_id));
  const hiddenSelections = ids.some(id => !visibleIds.has(id));
  const available = review?.filter(r => r.fence && !excluded.includes(r.account_id)).length ?? 0;
  // Refreshing the index or leaving this page unmounts the component; never replay a lost POST.
  useEffect(() => () => { inflight.current?.abort(); }, []);
  function reset() {setReview(null);setReceipts(null);setExcluded([]);setNotice('');}
  function choose(id:string) {
    if(inflight.current) return;
    reset();
    setIds(prev => prev.includes(id) ? prev.filter(v => v !== id) :
      prev.length < CHECKIN_BATCH_LIMIT ? [...prev,id] : prev);
  }
  function selectVisible() {
    if(inflight.current || busy) return;
    reset();
    setIds(visible.slice(0, CHECKIN_BATCH_LIMIT).map(account => account.account_id));
  }
  function historyHref(accountId: string) {
    const query = new URLSearchParams();
    if (tabContext && tabContext !== 'center') query.set('tab', tabContext);
    if (pluginContext) query.set('plugin', pluginContext);
    query.set('account', accountId);
    return '?' + query.toString();
  }
  function reviewedAccounts(): Selection[] {
    return review ? review.map(r =>
      r.fence && !excluded.includes(r.account_id) ? {account_id:r.account_id,excluded:false,fence:r.fence}
      : {account_id:r.account_id,excluded:true}) : [];
  }
  async function submit(run: boolean) {
    if(inflight.current || hiddenSelections || !ids.length || (run && (!review || !available))) return;
    const accounts: Selection[] = run && review ? reviewedAccounts() : ids.map(account_id => ({account_id,excluded:false}));
    const ctrl = new AbortController();
    inflight.current=ctrl; setBusy(true); setNotice(''); setReview(null); setReceipts(null); setExcluded([]);
    try {
      const data = await requestCheckin(ctrl.signal,'/api/plugins/checkins/batch/'+(run?'run':'preview'),{accounts});
      if (ctrl.signal.aborted) return;
      if(run) setReceipts(readReceipts(data,accounts));
      else setReview(readReview(data,accounts));
    } catch(error) {
      if(ctrl.signal.aborted) return;
      setNotice(error && typeof error==='object' && 'status' in error && error.status===409
        ? t('预检已过期，请重新预检。')
        : run ? t('未能确认整批结果。请先查看各账号记录，不会自动重试。') : t('无法读取预检结果，未执行签到。'));
    } finally {
      if(!ctrl.signal.aborted){inflight.current=null;setBusy(false);}
    }
  }
  // Async start is explicit and additive; it never replaces the synchronous reviewed run.
  // Leaving the page detaches local state only; the server-side job keeps running.
  async function startAsync() {
    if(inflight.current || hiddenSelections || !ids.length || !review || !available || !monitor?.start) return;
    const accounts = reviewedAccounts();
    const ctrl = new AbortController();
    inflight.current=ctrl; setBusy(true); setNotice(''); setReceipts(null);
    try {
      await monitor.start(accounts);
      if (ctrl.signal.aborted) return;
      setReview(null); setExcluded([]);
      setNotice(t('已提交后台批次，进度见上方异步批量签到。'));
    } catch(error) {
      if(ctrl.signal.aborted) return;
      const status = error && typeof error==='object' && 'status' in error ? error.status : undefined;
      setNotice(status===409
        ? t('已有批量签到正在执行，请查看上方进度，不会自动重试。')
        : t('无法确认后台批次是否已启动，请查看上方进度，不会自动重试。'));
    } finally {
      if(!ctrl.signal.aborted){inflight.current=null;setBusy(false);}
    }
  }
  const byId = new Map(accounts.map(a => [a.account_id,a.plugin_id]));
  return <>
    <div className="flex flex-wrap items-center gap-2 pt-2"><Button size="sm" variant="outline" aria-expanded={open} disabled={busy}
      onClick={() => {reset();setIds([]);setOpen(v=>!v);}}>{open ? t('退出批量操作') : t('批量签到')}</Button>
      {open && <><span>{t('已选账号')} {ids.length} / {CHECKIN_BATCH_LIMIT}</span>
        <Button size="sm" variant="outline" disabled={busy || visible.length === 0} onClick={selectVisible}>{t('选中当前可见')}</Button>
        {ids.length > 0 && !hiddenSelections && <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setIds([]); reset(); }}>{t('清空选择')}</Button>}
      </>}
    </div>
    <ul className="divide-y">{visible.map(a => <li key={a.account_id} className="flex flex-wrap items-center gap-2 py-3">
      {open && <label className="inline-flex min-h-10 min-w-10 items-center justify-center">
        <input type="checkbox" checked={ids.includes(a.account_id)} aria-label={t('选择账号')+' '+a.account_id}
          disabled={busy || (!ids.includes(a.account_id) && ids.length >= CHECKIN_BATCH_LIMIT)} onChange={()=>choose(a.account_id)} />
      </label>}{children(a)}
    </li>)}</ul>
    {open && <section aria-label={t('批量签到')} className="space-y-3 border-t pt-3">
      {hiddenSelections && <div className="flex flex-wrap items-center gap-2">
        <p role="status">{t('筛选隐藏了部分已选账号。请清空选择或改回筛选条件，再执行。')}</p>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => { setIds([]); reset(); }}>{t('清空选择')}</Button>
      </div>}
      <Button size="sm" variant="outline" disabled={busy || hiddenSelections || !ids.length} onClick={()=>void submit(false)}>{t('预检所选账号')}</Button>
      {notice && <p role="alert">{notice}</p>}
      {busy && <p role="status">{t('处理中…')}</p>}
      {review && <><p role="status">{t('预检不会签到。确认后只执行未排除的可用账号。')}</p>
        <ul className="divide-y">{review.map(r=><li key={r.account_id} className="flex flex-wrap items-center gap-2 py-2">
          <span className="break-all">{byId.get(r.account_id)} · {r.account_id}</span>
          <span>{describe(r.outcome,t)}</span>{r.fence && <><time dateTime={r.fence.occurrence_day}>{r.fence.occurrence_day}</time>
            <label className="inline-flex min-h-10 items-center gap-1"><input type="checkbox" aria-label={t('排除账号')+' '+r.account_id}
              checked={excluded.includes(r.account_id)} onChange={e=>{const checked=e.currentTarget.checked;setExcluded(prev=>checked?[...prev,r.account_id]:prev.filter(id=>id!==r.account_id));}}/>
              {t('排除账号')}</label></>}
        </li>)}</ul><div className="flex flex-wrap items-center gap-2"><Button disabled={!available || busy || hiddenSelections} onClick={()=>void submit(true)}>{t('确认执行签到')} ({available})</Button>
        {monitor?.start && <Button size="sm" variant="outline" disabled={!available || busy || hiddenSelections} onClick={()=>void startAsync()}>{t('后台执行签到')} ({available})</Button>}
        <Button size="sm" variant="ghost" disabled={busy || hiddenSelections} onClick={()=>void submit(false)}>{t('重新预检')}</Button></div></>}
      {receipts && <><h2>{t('本次批量结果')}</h2><ul aria-live="polite" className="divide-y">{receipts.map(r=>
        <li className="flex flex-wrap gap-2 py-2" key={r.account_id}><span className="break-all">{byId.get(r.account_id)} · {r.account_id}</span>
          <span>{describe(r.outcome,t,r.checked)}</span>
          {r.reason && r.reason !== 'provider_account_unavailable' && <span className="text-sm opacity-80">{t('原因：{{reason}}', { reason: r.reason })}</span>}
          {(r.outcome === 'rejected' || r.outcome === 'runtime_unavailable' || r.outcome === 'ineligible' || r.outcome === 'captcha') &&
            <Link className="underline" to={`/channels?tab=provider-accounts&account=${encodeURIComponent(r.account_id)}`}>{t('前往账号处理')}</Link>}
          <Link className="underline" to={historyHref(r.account_id)}>{t('签到历史')}</Link></li>)}</ul>
        {retryableReceiptIds(receipts).length > 0 && <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={() => {
            const nextIds = retryableReceiptIds(receipts).slice(0, CHECKIN_BATCH_LIMIT);
            setIds(nextIds); setReview(null); setReceipts(null); setExcluded([]);
            setNotice(t('已重新选中 {{n}} 个未成功账号（不含人机验证，单次上限 {{cap}}）。请重新预检后确认执行。', { n: nextIds.length, cap: CHECKIN_BATCH_LIMIT }));
          }}>{t('重选未成功账号重跑（不含人机验证）')}</Button>
          {receipts.some(r => r.outcome === 'captcha') && <span className="text-sm">{t('人机验证账号需先人工处理，不会自动重试。')}</span>}
        </div>}</>}
    </section>}
  </>;
}
