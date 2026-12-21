import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { authHeaders, handleUnauthorized } from '../api/auth-session';
import { Button, Input } from './ui';

type Slot = { local_date: string; at_utc_ms: number };
type Calendar = {
  enabled: boolean; plan_revision: number; timezone: string;
  window: {start_minute: number; end_minute: number}; next: Slot | null;
};
type Status = 'no_current_window' | 'disabled' | 'planned' | 'past_slot_awaiting_rollover';
type Stored = {calendar: Calendar | null; status: Status};

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid calendar response');
  return value as Record<string, unknown>;
}
const minute = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 1439;
const fromMinute = (n: number) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
function toMinute(value: string) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return -1;
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
}
function readStored(value: unknown): Stored {
  const data = record(value);
  const {status,calendar} = data;
  if (data.mode !== 'fixed_local_calendar_window' || data.catch_up !== false || data.rolling_windows_supported !== false) throw new Error('Invalid calendar mode');
  if (status === 'no_current_window' && calendar === null) return {status,calendar};
  if (status !== 'disabled' && status !== 'planned' && status !== 'past_slot_awaiting_rollover') throw new Error('Invalid calendar status');
  const c = record(calendar), w = record(c.window);
  if (c.schema !== 1 || typeof c.enabled !== 'boolean' || c.enabled === (status === 'disabled') ||
    typeof c.plan_revision !== 'number' || !Number.isSafeInteger(c.plan_revision) || c.plan_revision < 1 ||
    typeof c.timezone !== 'string' || !c.timezone || !minute(w.start_minute) || !minute(w.end_minute) || w.start_minute > w.end_minute) throw new Error('Invalid calendar record');
  let next: Slot | null = null;
  if (c.enabled) {
    const slot = record(c.next);
    if (typeof slot.local_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(slot.local_date) ||
      typeof slot.at_utc_ms !== 'number' || !Number.isSafeInteger(slot.at_utc_ms) ||
      !Number.isFinite(new Date(slot.at_utc_ms).getTime())) throw new Error('Invalid calendar slot');
    next = {local_date:slot.local_date,at_utc_ms:slot.at_utc_ms};
  } else if (c.next !== null) throw new Error('Unexpected disabled slot');
  return {status,calendar:{enabled:c.enabled,plan_revision:c.plan_revision,timezone:c.timezone,
    window:{start_minute:w.start_minute,end_minute:w.end_minute},next}};
}
async function read(path:string, signal:AbortSignal, input?: object) {
  const response = await fetch(path,{method:input?'PUT':'GET',body:input && JSON.stringify(input),signal,
    headers:input ? {...authHeaders(),'Content-Type':'application/json'} : authHeaders(),
    credentials:'same-origin',redirect:'error',cache:'no-store'});
  if (response.status===401) handleUnauthorized();
  if (!response.ok) throw Object.assign(new Error('Calendar request failed'),{status:response.status});
  const envelope=record(await response.json());
  if(envelope.success!==true) throw new Error('Invalid calendar envelope');
  return readStored(envelope.data);
}
export async function pauseCheckinCalendarWindow(accountId: string, accountRevision: number, planRevision: number, signal: AbortSignal): Promise<void> {
  const path = '/api/plugins/checkins/accounts/' + encodeURIComponent(accountId) + '/calendar-window';
  const prior = (await read(path, signal)).calendar;
  signal.throwIfAborted();
  if (!prior?.enabled || prior.plan_revision !== planRevision) {
    throw Object.assign(new Error('Calendar changed'), { status: 409 });
  }
  const { calendar } = await read(path, signal, { expected_account_revision: accountRevision,
    expected_plan_revision: planRevision, enabled: false, timezone: prior.timezone, window: prior.window });
  if (!calendar || calendar.enabled || calendar.plan_revision <= planRevision) throw new Error('Calendar pause not confirmed');
}

function localizedInstant(slot:Slot, timezone:string, locale:string) {
  try {
    return new Intl.DateTimeFormat(locale, {timeZone:timezone, hour:'2-digit',minute:'2-digit',
      hourCycle:'h23',timeZoneName:'shortOffset'}).format(slot.at_utc_ms);
  } catch {
    // The authoritative local date and UTC instant are still shown when browser tzdata is older than the server.
    return null;
  }
}

export default function CheckinCalendarWindow({accountId, accountRevision, planRevision, timezone, legacyEnabled, mayEnable, disabled, refreshAccount}: {
  accountId:string;accountRevision:number;planRevision:number;timezone:string;legacyEnabled:boolean;mayEnable:boolean;
  disabled:boolean;refreshAccount:() => void;
}) {
  const {t,i18n}=useTranslation();
  const id=useId(), lock=useRef<AbortController|null>(null);
  const [open,setOpen]=useState(false);
  const [stored,setStored]=useState<Stored|null>(null);
  const [tz,setTz]=useState(timezone);
  const [start,setStart]=useState('08:00');
  const [end,setEnd]=useState('09:00');
  const [optIn,setOptIn]=useState(false);
  const [loading,setLoading]=useState(false);
  const [saving,setSaving]=useState(false);
  const [readFailed,setReadFailed]=useState(false);
  const [notice,setNotice]=useState('');
  const [generation,reload]=useState(0);
  const [needsReread,setNeedsReread]=useState(false);
  const path='/api/plugins/checkins/accounts/'+encodeURIComponent(accountId)+'/calendar-window';
  useEffect(() => {
    if(!open) return;
    const ctrl=new AbortController();
    setLoading(true);setReadFailed(false);setOptIn(false);setStored(null);
    read(path,ctrl.signal).then(value=>{
      if (ctrl.signal.aborted) return;
      setStored(value);setTz(value.calendar?.timezone??timezone);
      setStart(value.calendar ? fromMinute(value.calendar.window.start_minute) : '08:00');
      setEnd(value.calendar ? fromMinute(value.calendar.window.end_minute) : '09:00');
      setNeedsReread(value.calendar !== null && value.calendar.plan_revision !== planRevision);
    }).catch(()=>{if(!ctrl.signal.aborted)setReadFailed(true);})
      .finally(()=>{if(!ctrl.signal.aborted)setLoading(false);});
    return ()=>ctrl.abort();
  },[open,path,timezone,accountRevision,planRevision,generation]);
  useEffect(()=>()=>{lock.current?.abort();},[]);
  const startMinute=toMinute(start),endMinute=toMinute(end);
  const invalidWindow=startMinute<0||endMinute<startMinute;
  const editBlocked=disabled||loading||saving||needsReread||!stored;
  const save=async(enabled:boolean)=>{
    if(lock.current||editBlocked||!stored||(!enabled&&!stored.calendar?.enabled) ||
      (enabled&&(!mayEnable||!optIn||invalidWindow||!tz.trim())))return;
    const ctrl=new AbortController();lock.current=ctrl;
    const prior=stored.calendar;
    setSaving(true);setNotice('');setOptIn(false);
    try{
      const value=await read(path,ctrl.signal,{expected_account_revision:accountRevision,
        expected_plan_revision:planRevision,enabled,timezone:enabled ? tz.trim() : prior?.timezone,
        window:enabled ? {start_minute:startMinute,end_minute:endMinute} : prior?.window});
      if(ctrl.signal.aborted)return;
      if(value.calendar?.enabled!==enabled || value.calendar.plan_revision<=planRevision) throw new Error('Stale calendar response');
      setStored(value);setNeedsReread(true);
      setNotice(enabled?t('已保存签到时段，尚未签到。'):t('已停用每日签到时段。'));
      refreshAccount();
    }catch(error){
      if(ctrl.signal.aborted)return;
      setNeedsReread(true);setStored(null);
      setNotice(error&&typeof error==='object'&&'status' in error&&error.status===409
        ?t('账号或状态已变化，请重新读取后再试。'):t('无法确认修改结果，请重新读取签到时段。'));
    }finally{lock.current=null;if(!ctrl.signal.aborted)setSaving(false);}
  };
  const slot=stored?.calendar?.next;
  const time=slot&&stored?.calendar ? localizedInstant(slot,stored.calendar.timezone,i18n?.resolvedLanguage||'zh-CN') : null;
  return <div className="space-y-2">
    <Button size="sm" variant="outline" aria-expanded={open} aria-controls={id} disabled={saving}
      onClick={()=>{setNotice('');setOpen(value=>!value);}}>{t('每日签到时段')}</Button>
    {open&&<section id={id} aria-label={t('每日签到时段')} className="space-y-2">
      <p>{t('按账号时区每天保存一个执行时间，错过不补签。不适用于滚动奖励。')}</p>
      {loading&&<p role="status">{t('处理中…')}</p>}
      {notice&&<p role="status">{notice}</p>}
      {readFailed&&<p role="alert">{t('无法读取每日签到时段。')}</p>}
      {(needsReread||readFailed)&&!loading&&<Button size="sm" variant="outline" disabled={saving||disabled} onClick={()=>{
        setNotice('');refreshAccount();reload(v=>v+1);
      }}>{t('重新读取签到状态')}</Button>}
      {stored&&<>
        {(!stored.calendar||stored.status==='disabled')&&<p>{t('每日签到时段未启用。')}</p>}
        {stored.status==='past_slot_awaiting_rollover'&&<p>{t('已保存的时间已过，等待排定下一次；不会补签。')}</p>}
        {slot&&stored.calendar&&<div>
          <p>{stored.status==='planned'?t('已保存的下次执行时间（不代表签到成功）'):t('已过的执行时间（不代表签到成功）')}</p>
          <time dateTime={new Date(slot.at_utc_ms).toISOString()}>{slot.local_date}{time?' '+time:''} · {stored.calendar.timezone}</time>
          <p>UTC: <code>{new Date(slot.at_utc_ms).toISOString()}</code></p>
        </div>}
        {legacyEnabled&&<p>{t('启用时段将停用旧 Cron。保存旧 Cron 设置也会替换每日时段。')}</p>}
        {!legacyEnabled&&stored.calendar?.enabled&&<p>{t('保存旧 Cron 设置也会替换每日时段。')}</p>}
        <div className="grid gap-2 sm:grid-cols-3">
          <Input label={t('计划时区')} value={tz} onChange={e=>{setTz(e.target.value);setOptIn(false);}} disabled={editBlocked||!mayEnable} spellCheck={false}/>
          <Input type="time" label={t('时段开始')} value={start} onChange={e=>{setStart(e.target.value);setOptIn(false);}} disabled={editBlocked||!mayEnable}/>
          <Input type="time" label={t('时段结束')} value={end} onChange={e=>{setEnd(e.target.value);setOptIn(false);}} disabled={editBlocked||!mayEnable}/>
        </div>
        {invalidWindow&&<p role="status">{t('时段须在同一天内，结束时间不能早于开始时间。')}</p>}
        <label className="flex min-h-10 items-center gap-2">
          <input type="checkbox" disabled={editBlocked||!mayEnable} checked={optIn} onChange={e=>setOptIn(e.target.checked)}/>
          {t('确认按所选时段自动签到')}
        </label>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={editBlocked||!mayEnable||!optIn||invalidWindow||!tz.trim()} onClick={()=>void save(true)}>{t('保存并启用签到时段')}</Button>
          {stored.calendar?.enabled&&<Button size="sm" variant="outline" disabled={editBlocked} onClick={()=>void save(false)}>{t('停用签到时段')}</Button>}
        </div>
      </>}
    </section>}
  </div>;
}
