import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui';
import { MODE_TEXT, object, readNetwork, readRollbackImpact, readRouteHistory, request, routeReasonText, type NetworkChannel,
  type RollbackDraft, type RollbackImpact, type RouteNetwork } from '../../api/pluginRouteNetwork';
import RouteImpactModels from './PluginRouteImpactModels';

const reasonText: Record<string,string> = {
  account_revoked:'账号已撤销',
  no_current_publication:'当前没有有效模型发布',
  catalog_or_validation_stale:'模型目录或运行验收已过期',
};

type Props = {channel:NetworkChannel;routeVersion:number;labels:Map<string,string>;onClose:()=>void;onReload:()=>void;onSaved:(n:RouteNetwork)=>void};
export default function RouteHistory({channel,routeVersion,labels,onClose,onReload,onSaved}:Props) {
  const {t}=useTranslation();
  const [history,setHistory]=useState<ReturnType<typeof readRouteHistory> | null>(null);
  const [target,setTarget]=useState<number | null>(null);
  const [receipt,setReceipt]=useState<{draft:RollbackDraft;impact:RollbackImpact} | null>(null);
  const [notice,setNotice]=useState('');
  const [stale,setStale]=useState(false);
  const [busy,setBusy]=useState(false);
  const op=useRef<AbortController | null>(null);
  const heading=useRef<HTMLHeadingElement>(null);
  const reviewHeading=useRef<HTMLHeadingElement>(null);
  const id=channel.channel_id, revision=channel.revision;
  const path='/api/plugins/route-channels/'+encodeURIComponent(id);
  useEffect(() => {heading.current?.focus();return () => op.current?.abort();},[]);
  useEffect(() => {if(receipt) reviewHeading.current?.focus();},[receipt]);
  useEffect(() => {
    const ac=new AbortController();
    request(ac.signal,path+'/history').then(data=>readRouteHistory(data,id,revision,routeVersion)).then(result=>{
      if(!ac.signal.aborted) setHistory(result);
    }).catch(error=>{
      if (!ac.signal.aborted) {
        const conflict=object(error)?.status===409;
        setStale(true);setNotice(conflict ? '配置已变化。请重新读取，再预演恢复。' : '无法读取该渠道的版本记录。');
      }
    });
    return ()=>ac.abort();
  },[id,path,revision,routeVersion]);

  const selected=history?.revisions.find(r=>r.revision===target);
  const fail=(error:unknown,writing:boolean) => {
    const status=object(error)?.status;
    const changed=status===409 || status===404;
    setReceipt(null);setStale(changed || writing);
    setNotice(changed ? '配置已变化。请重新读取，再预演恢复。' :
      writing ? '未能确认保存结果。请重新读取配置。' : '无法验证恢复影响，未保存。');
  };
  const preview=async () => {
    if(!selected || receipt || op.current || stale) return;
    const ac=new AbortController();op.current=ac;setBusy(true);setNotice('');
    const draft={expected_revision:revision,expected_route_version:routeVersion,target_revision:selected.revision};
    try {
      const data=await request(ac.signal,path+'/rollback/preview',draft);
      if(!ac.signal.aborted) setReceipt({draft,impact:readRollbackImpact(data,id,draft,selected)});
    } catch(e) {if(!ac.signal.aborted) fail(e,false);}
    finally {if(!ac.signal.aborted){op.current=null;setBusy(false);}}
  };
  const restore=async () => {
    if(!receipt || stale || op.current) return;
    const ac=new AbortController();op.current=ac;setBusy(true);setNotice('');
    try {
      const data=await request(ac.signal,path+'/rollback',{...receipt.draft,expected_impact_token:receipt.impact.token});
      if(!ac.signal.aborted) {
        const network=readNetwork(data);
        if (network.route_version<=routeVersion || !network.channels.some(c=>c.channel_id===id && c.revision>revision))
          throw new Error('No confirmed new revision');
        onSaved(network);
      }
    } catch(e) {if(!ac.signal.aborted) fail(e,true);}
    finally {if(!ac.signal.aborted){op.current=null;setBusy(false);}}
  };

  return <section className="pr-review" aria-label={t('渠道版本记录')}>
    <div className="pr-head"><h4 ref={heading} tabIndex={-1}>{t('渠道版本记录')}</h4>
      <Button size="sm" variant="outline" disabled={busy} onClick={onClose}>{t('关闭版本记录')}</Button></div>
    <p><strong>{channel.name}</strong> · {t('当前渠道版本')} {revision} · {t('路由快照版本')} {routeVersion}</p>
    <p>{t('恢复会创建新版本，不会恢复凭据或重新发布模型。')}</p>
    {notice && <p role="status">{t(notice)}</p>}
    {stale && <Button size="sm" disabled={busy} onClick={onReload}>{t('重新读取路由与版本记录')}</Button>}
    {!notice && !history && <p role="status">{t('加载中…')}</p>}
    {history && !stale && <>
      <p>{t('最多保留 {{count}} 个历史版本。',{count:history.retention})}</p>
      {!history.revisions.length ? <p>{t('暂无可恢复的历史版本。')}</p> : <>
        <label>{t('选择历史版本')}<select value={target ?? ''} disabled={busy || !!receipt} onChange={e=>{setTarget(e.target.value?Number(e.target.value):null);setNotice('');}}>
          <option value="">{t('选择历史版本')}</option>
          {history.revisions.map(r=><option key={r.revision} value={r.revision}>{t('版本')} {r.revision} · {r.name}</option>)}
        </select></label>
        {selected && <details><summary>{t('查看归档配置（非当前状态）')}</summary>
          <p>{t(MODE_TEXT[selected.mode])}</p>
          <ul>{selected.accounts.map(a=><li key={a.account_id}>{labels.get(a.account_id) ?? a.account_id} · {a.role==='primary'?t('主'):t('备')} · {t('优先级')} {a.priority} · {t('权重')} {a.weight} · {a.available?t('启用'):t('停用')}</li>)}</ul>
        </details>}
        {!receipt && <Button size="sm" disabled={!selected || busy} loading={busy} onClick={()=>void preview()}>{t('预演恢复影响')}</Button>}
      </>}
    </>}
    {receipt && <section className="pr-review" aria-label={t('恢复影响')}>
      <h5 ref={reviewHeading} tabIndex={-1}>{t('恢复影响')}</h5>
      <p>{t('仅比较插件路由，不影响原生渠道。尚未保存。')}</p>
      {receipt.impact.forced.length>0 && <div><strong>{t('以下账号会保持停用')}</strong>
        <ul>{receipt.impact.forced.map(a=><li key={a.account_id}>{labels.get(a.account_id) ?? a.account_id} · {t(Object.prototype.hasOwnProperty.call(reasonText,a.reason)?reasonText[a.reason]:routeReasonText(a.reason))}</li>)}</ul>
      </div>}
      <RouteImpactModels impact={receipt.impact} labels={labels}/>
      <div className="pr-actions">
        <Button size="sm" variant="outline" disabled={busy} onClick={()=>setReceipt(null)}>{t('返回选择版本')}</Button>
        <Button size="sm" loading={busy} onClick={()=>void restore()}>{t('确认恢复并创建新版本')}</Button>
      </div>
    </section>}
  </section>;
}
