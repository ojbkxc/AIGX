import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../../components/ui/Button';
import { getProviderGroups, saveProviderGroups, type ProviderGroups } from '../api';
import { ensureGroupsI18n } from './groupsI18n';

const colors = ['blue', 'emerald', 'amber', 'violet', 'rose', 'slate'];
const colorNames = ['蓝色', '绿色', '琥珀色', '紫色', '玫红色', '灰色'];
function same(a: ProviderGroups,b: ProviderGroups) {
  const sorted = (x: ProviderGroups) => JSON.stringify([x.groups.map(g => [g.id,g.name,g.color]), Object.entries(x.assignments).sort(([k],[l])=>k.localeCompare(l))]);
  return sorted(a)===sorted(b);
}
export function validProviderGroups(x: ProviderGroups) {
  return x.groups.length<=64 && x.groups.every(g=>/^[a-zA-Z0-9._-]{1,64}$/.test(g.id) && g.name===g.name.trim() &&
    Array.from(g.name).length>0 && Array.from(g.name).length<=48 && !Array.from(g.name).some(c=>c.charCodeAt(0)<32) && colors.includes(g.color)) &&
    new Set(x.groups.map(g=>g.name.toLowerCase())).size===x.groups.length &&
    new Set(x.groups.map(g=>g.id)).size===x.groups.length && Object.entries(x.assignments).length<=512 &&
    Object.entries(x.assignments).every(([provider,id])=>/^[a-zA-Z0-9_.:-]{1,128}$/.test(provider) && x.groups.some(g=>g.id===id));
}
export default function ProviderGroupsPanel({providers,onFilter,onSaveSettled}:{providers:string[];onFilter?:(ids:string[])=>void;onSaveSettled?:()=>void}) {
  ensureGroupsI18n();
  const {t}=useTranslation();
  const [saved,setSaved]=useState<ProviderGroups|null>(null);
  const [draft,setDraft]=useState<ProviderGroups|null>(null);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  const [remove,setRemove]=useState<string|null>(null);
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>request.current?.abort(),[]);
  async function load() {
    if(request.current) return;
    const c=new AbortController(); request.current=c; setBusy(true); setNotice(''); setRemove(null);
    setSaved(null); setDraft(null);
    try {
      const result=await getProviderGroups(c.signal);
      if(!validProviderGroups(result)) throw new Error('invalid groups');
      if(!c.signal.aborted) {setSaved(result);setDraft(result);}
    } catch { if(!c.signal.aborted) setNotice('读取失败'); }
    finally {if(!c.signal.aborted) setBusy(false); request.current=null;}
  }
  async function save() {
    if(request.current||!saved||!draft||!validProviderGroups(draft)||same(saved,draft)) return;
    const c=new AbortController();request.current=c;setBusy(true);setNotice('');
    try {
      const result=await saveProviderGroups(c.signal,draft,saved);
      if(!validProviderGroups(result)||!same(result,draft)) throw new Error('unconfirmed save');
      if(!c.signal.aborted) {setSaved(result);setDraft(result);setNotice('已保存');}
    } catch {if(!c.signal.aborted){setSaved(null);setDraft(null);setNotice('未确认保存，请重新读取后再编辑。');}}
    finally {if(!c.signal.aborted) {setBusy(false);onSaveSettled?.();} request.current=null;}
  }
  const dirty=!!saved&&!!draft&&!same(saved,draft);
  return <section className="pa-group-section" aria-label={t('供应商展示分组')}>
    <h4>{t('供应商展示分组')}</h4>
    <p className="pa-muted">{t('用于整理供应商，不改变账号分组、用户权限或派发顺序。')}</p>
    <Button size="sm" variant="outline" disabled={busy||dirty} onClick={()=>void load()}>{t('读取供应商展示分组')}</Button>
    {draft && <fieldset disabled={busy}>
      {draft.groups.map(g=><div key={g.id} className="pa-group-order-row">
        <input className="pa-input" aria-label={t('分组名称')} value={g.name} maxLength={48} onChange={e=>setDraft({...draft,groups:draft.groups.map(row=>row.id===g.id?{...row,name:e.target.value}:row)})}/>
        <select className="pa-input" aria-label={t('颜色')} value={g.color} onChange={e=>setDraft({...draft,groups:draft.groups.map(row=>row.id===g.id?{...row,color:e.target.value}:row)})}>
          {colors.map((c,i)=><option key={c} value={c}>{t(colorNames[i])}</option>)}
        </select>
        {onFilter && <Button size="xs" variant="outline" disabled={dirty || !providers.some(id=>draft.assignments[id]===g.id)}
          onClick={()=>{const ids=providers.filter(id=>draft.assignments[id]===g.id);if(ids.length) onFilter(ids);}}>{t('筛选此组供应商')}</Button>}
        <Button size="xs" variant="ghost" onClick={()=>setRemove(g.id)}>{t('删除分组')}</Button>
        {remove===g.id && <><Button size="xs" variant="danger" onClick={()=>{setDraft({groups:draft.groups.filter(row=>row.id!==g.id),assignments:Object.fromEntries(Object.entries(draft.assignments).filter(([,id])=>id!==g.id))});setRemove(null);}}>{t('确认移除该分组及其供应商关联')}</Button><Button size="xs" onClick={()=>setRemove(null)}>{t('取消')}</Button></>}
      </div>)}
      <Button size="sm" variant="outline" disabled={draft.groups.length>=64} onClick={()=>{
        let n=1;while(draft.groups.some(g=>g.id==='group-'+n)) n++;
        setDraft({...draft,groups:[...draft.groups,{id:'group-'+n,name:'',color:'blue'}]});
      }}>{t('新建分组')}</Button>
      {[...new Set([...providers,...Object.keys(draft.assignments)])].sort().map(p=><label key={p} className="pa-field">{p}
        <select className="pa-input" aria-label={p} value={Object.prototype.hasOwnProperty.call(draft.assignments,p)?draft.assignments[p]:''} onChange={e=>{
          const assignments={...draft.assignments,[p]:e.target.value}; if(!e.target.value) delete assignments[p];setDraft({...draft,assignments});
        }}><option value="">{t('未分组')}</option>{draft.groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}</select>
      </label>)}
      {!validProviderGroups(draft)&&<p role="status">{t('请填写不重复的有效分组名称。')}</p>}
      <Button size="sm" disabled={!dirty||!validProviderGroups(draft)} onClick={()=>void save()}>{t('保存供应商分组')}</Button>
      <Button size="sm" variant="ghost" disabled={!dirty} onClick={()=>{setDraft(saved);setRemove(null);}}>{t('放弃修改')}</Button>
    </fieldset>}
    {notice&&<p role="status">{t(notice)}</p>}
  </section>;
}
