import {useEffect,useRef,useState} from 'react';
import {useTranslation} from 'react-i18next';
import Button from '../../components/ui/Button';
import {accountUsageSchedule} from './api';
import type {Account} from './types';

export default function AccountUsageSchedule({account,disabled,onSaving}:{account:Account;disabled:boolean;onSaving:(busy:boolean)=>void}) {
  const {t,i18n}=useTranslation();
  const [policy,setPolicy]=useState<Awaited<ReturnType<typeof accountUsageSchedule>>|null>(null);
  const [minutes,setMinutes]=useState('');
  const [enabled,setEnabled]=useState(false);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  const [confirmRebind,setConfirmRebind]=useState(false);
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>{request.current?.abort();onSaving(false);},[onSaving]);
  const interval=Number(minutes);
  const canEnable=policy?.available && policy.queryEnabled && account.dispatch.eligible && policy.pinned;
  const valid=!!policy && (!enabled || canEnable) && /^\d+$/.test(minutes) && interval>=15 && interval<=720 &&
    (enabled!==policy.enabled || (enabled && interval!==policy.interval));
  const rebindable=!!policy && !policy.pinned && !policy.enabled && !enabled && policy.available && policy.queryEnabled && account.dispatch.eligible;
  async function run(write:boolean,rebind=false) {
    if(disabled || request.current || (write && !(rebind ? rebindable && confirmRebind : valid)))return;
    const ctl=new AbortController(); request.current=ctl;setConfirmRebind(false);setBusy(true);setNotice('');
    if(write)onSaving(true);
    try{
      const p=await accountUsageSchedule(ctl.signal,account,write&&policy?{
        expected_revision:account.revision,expected_generation:account.generation,expected_policy_revision:policy.revision,
        enabled:rebind?false:enabled,interval_minutes:rebind?policy.interval:interval,
      }:undefined);
      if(!ctl.signal.aborted){setPolicy(p);setEnabled(p.enabled);setMinutes(String(p.interval));if(write)setNotice('查询计划已保存。');}
    }catch{
      if(!ctl.signal.aborted){setPolicy(null);setNotice(write?'保存未确认。请重新读取计划，不会自动重试。':'无法读取此账号的查询计划。');}
    }finally{
      if(!ctl.signal.aborted){setBusy(false);if(write)onSaving(false);} request.current=null;
    }
  }
  return <section className="pa-usage-schedule" aria-label={t('定时查询额度')}><h3>{t('定时查询额度')}</h3>
    <Button size="sm" disabled={busy||disabled} onClick={()=>void run(false)}>{t('读取查询计划')}</Button>
    {policy && <>
      <p>{policy.paused || (policy.enabled && (!policy.available || !policy.queryEnabled || !policy.pinned))
        ? t('计划已暂停') : policy.enabled ? t('计划已开启') : t('计划已关闭')}</p>
      {!policy.queryEnabled && <p>{t('该账号已关闭自动查询。请先开启并保存账号设置，再读取计划。')}</p>}
      {!policy.available && <p>{t('当前部署未提供定时执行。')}</p>}
      {!policy.pinned && <p>{t('计划绑定的账号版本已变化。')}</p>}
      <p>{t('开启后会按间隔查询此账号的上游额度；失败或结果不明时不自动重试。')}</p>
      {canEnable && policy.enabled && policy.next!==null && <p>{t('计划时间')}：{new Date(policy.next).toLocaleString(i18n?.language || undefined)}</p>}
      {policy.last && <p>{t('最近任务 ID')}：<code>{policy.last}</code></p>}
      <label className="pa-schedule-check"><input type="checkbox" checked={enabled} disabled={busy||disabled||(!canEnable&&!enabled)} onChange={e=>setEnabled(e.target.checked)}/>{t('启用此账号的定时查询')}</label>
      <label className="pa-field">{t('间隔（分钟）')} <input className="form-input pa-input pa-schedule-input" type="number" min={15} max={720} step={1} value={minutes} disabled={!enabled||busy||disabled}
        onChange={e=>setMinutes(e.target.value)}/></label>
      {policy.enabled && !policy.pinned && <p>{t('请先关闭旧计划。保存关闭时会绑定当前账号版本，不会开启查询。')}</p>}
      {rebindable && <div>
        <Button size="sm" disabled={busy||disabled||confirmRebind} onClick={()=>setConfirmRebind(true)}>{t('重新绑定已关闭的计划')}</Button>
        {confirmRebind && <div role="group" aria-label={t('确认重新绑定')}>
          <p>{t('仅更新绑定，不开启查询。账号 ID、修订号、代次：')} <code>{account.id}</code> · {account.revision} / {account.generation}</p>
          <Button size="sm" disabled={busy||disabled} onClick={()=>void run(true,true)}>{t('确认重新绑定')}</Button>
          <Button size="sm" onClick={()=>setConfirmRebind(false)}>{t('取消')}</Button>
        </div>}
      </div>}
      <Button size="sm" disabled={!valid||busy||disabled} onClick={()=>void run(true)}>{t('保存查询计划')}</Button>
    </>}
    {notice && <p role="status">{t(notice)}</p>}
  </section>;
}
