import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

type Window = {days:number[]; start:string; end:string};
export type PoolRule = { id:string; name:string; provider:string; autoInclude:boolean; fallback:boolean; period:string; schedule?:{mode:'allow'|'exclude'; windows:Window[]} };
export type Binding = { id:string; keyLabel:string; model:string; account:string;
  candidates:{id:string; label:string; selectable:boolean; current:boolean; reason:string}[] };
export type AdvancedState = {revision:string; timezone:string; pools:PoolRule[]; bindings:Binding[]};
export type RouteCommand = {kind:'pool'; id:string; autoInclude:boolean; fallback:boolean} |
  {kind:'schedule'; id:string; mode:'allow'|'exclude'; windows:Window[]} |
  {kind:'rebind'; id:string; candidateId:string};
export type AdvancedAdapter = {state:AdvancedState; submit:(revision:string, command:RouteCommand)=>Promise<void>};

export default function AdvancedPluginRouting({adapter,onOpenStickyOverview}:{adapter?:AdvancedAdapter;onOpenStickyOverview?:()=>void}) {
  const {t}=useTranslation();
  return <details><summary>{t('高级插件路由')}</summary>
    {adapter ? <Controls key={adapter.state.revision} adapter={adapter}/> :
      <>
        <p>{t('可用时段、提供商纳入规则、兜底和粘滞改绑尚未接入。现有路由不变。')}</p>
        {onOpenStickyOverview && <button type="button" className="underline" onClick={onOpenStickyOverview}>{t('查看全局粘滞会话')}</button>}
      </>}
  </details>;
}
function Controls({adapter}:{adapter:AdvancedAdapter}) {
  const {t}=useTranslation(), {state}=adapter;
  const [filter,setFilter]=useState(''),[draft,setDraft]=useState<RouteCommand|null>(null);
  const lock=useRef(false),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
  async function confirm() {
    if (!draft || lock.current) return;
    const cmd=draft;
    lock.current=true;setBusy(true);setDraft(null);setMessage('');
    try {await adapter.submit(state.revision,cmd);setMessage('已提交，请核对最新状态。');}
    catch {setMessage('提交未确认。请重新读取，不会自动重试。');}
    finally {lock.current=false;setBusy(false);}
  }
  return <fieldset disabled={busy}><legend>{t('插件账号池与粘滞绑定')}</legend>
    <p>{t('时区')}：{state.timezone}</p>
    {state.pools.map(p=><section key={p.id}><h5>{p.name}</h5><p>{p.provider} · {t('可用时段')}：{p.period}</p>
      <label><input type="checkbox" checked={draft?.kind==='pool' && draft.id===p.id?draft.autoInclude:p.autoInclude} onChange={e=>setDraft({kind:'pool',id:p.id,autoInclude:e.target.checked,fallback:draft?.kind==='pool' && draft.id===p.id?draft.fallback:p.fallback})}/>{t('按提供商自动纳入')}</label>
      <label><input type="checkbox" checked={draft?.kind==='pool' && draft.id===p.id?draft.fallback:p.fallback} onChange={e=>setDraft({kind:'pool',id:p.id,fallback:e.target.checked,autoInclude:draft?.kind==='pool' && draft.id===p.id?draft.autoInclude:p.autoInclude})}/>{t('允许兜底')}</label>
      {p.schedule && <Schedule key={p.id} initial={p.schedule} onReview={(mode,windows)=>setDraft({kind:'schedule',id:p.id,mode,windows})} onChange={()=>setDraft(null)}/>}
    </section>)}
    <label>{t('按 Key 标签或模型筛选绑定')}<input type="search" value={filter} onChange={e=>{setFilter(e.target.value);setDraft(null);}}/></label>
    {state.bindings.filter(b=>(b.keyLabel+' '+b.model).toLowerCase().includes(filter.trim().toLowerCase())).map(b=><section key={b.id}>
      <h5>{b.keyLabel} · {b.model}</h5><p>{t('当前账号')}：{b.account}</p>
      {b.candidates.map(c=><label key={c.id}><input type="radio" name={'candidate:'+b.id} disabled={!c.selectable||c.current} checked={draft?.kind==='rebind'&&draft.id===b.id&&draft.candidateId===c.id}
        onChange={()=>setDraft({kind:'rebind',id:b.id,candidateId:c.id})}/>{c.label}{c.reason && ' · '+c.reason}</label>)}
    </section>)}
    {draft && <div><button type="button" onClick={()=>setDraft(null)}>{t('取消')}</button><button type="button" onClick={()=>void confirm()}>{t('确认路由变更')}</button></div>}
    {message && <p role="status">{t(message)}</p>}
  </fieldset>;
}

function Schedule({initial,onReview,onChange}:{initial:NonNullable<PoolRule['schedule']>;onReview:(mode:'allow'|'exclude',windows:Window[])=>void;onChange:()=>void}) {
  const {t}=useTranslation(),[mode,setMode]=useState(initial.mode),[windows,setWindows]=useState(initial.windows);
  const valid=windows.length>0 && windows.length<=12 && windows.every(w=>w.days.length>0 && [w.start,w.end].every(v=>/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) && w.start!==w.end);
  function change(i:number, next:Window) {onChange();setWindows(windows.map((w,j)=>i===j?next:w));}
  return <fieldset><legend>{t('周期可用时段')}</legend>
    <label>{t('时段模式')}<select value={mode} onChange={e=>{onChange();setMode(e.target.value as typeof mode);}}><option value="allow">{t('仅时段内可用')}</option><option value="exclude">{t('排除所选时段')}</option></select></label>
    {windows.map((w,i)=><fieldset key={i}><legend>{t('时段')} {i+1}</legend>
      {['周日','周一','周二','周三','周四','周五','周六'].map((d,n)=><label key={n}><input type="checkbox" checked={w.days.includes(n)} onChange={e=>change(i,{...w,days:e.target.checked?[...w.days,n]:w.days.filter(v=>v!==n)})}/>{t(d)}</label>)}
      <label>{t('开始时间')}<input type="time" value={w.start} onChange={e=>change(i,{...w,start:e.target.value})}/></label>
      <label>{t('结束时间')}<input type="time" value={w.end} onChange={e=>change(i,{...w,end:e.target.value})}/></label>
      <button type="button" onClick={()=>{onChange();setWindows(windows.filter((_,j)=>j!==i));}}>{t('移除时段')}</button></fieldset>)}
    <button type="button" disabled={windows.length>=12} onClick={()=>{onChange();setWindows([...windows,{days:[],start:'',end:''}]);}}>{t('添加时段')}</button>
    <button type="button" disabled={!valid} onClick={()=>onReview(mode,windows)}>{t('审核时段变更')}</button>
  </fieldset>;
}
