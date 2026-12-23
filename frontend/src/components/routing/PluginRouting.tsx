import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router-dom';
import { PLUGIN_SOURCE_ID, PLUGIN_SOURCE_VERSION } from '../../api/pluginPreview';
import { Button } from '../ui';
import { request, readNetwork, readImpact, type DraftRoute, type RouteImpact, object, routeReasonText, MODE_TEXT, type NetworkChannel, type RouteNetwork, type AccountLine } from '../../api/pluginRouteNetwork';
import AdvancedPluginRouting, {type AdvancedAdapter} from './AdvancedPluginRouting';
import RouteHistory from './PluginRouteHistory';
import RouteImpactModels from './PluginRouteImpactModels';
import './PluginRouting.css';

type Editor = { useAccountOrder: boolean; id: string; name: string; revision: number; mode: NetworkChannel['mode']; accounts: AccountLine[] };
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fresh = (): Editor => ({ useAccountOrder: false, id: '', name: '', revision: 0, mode: 'ordinary', accounts: [] });
const line = (account_id: string): AccountLine => ({ account_id, role: 'primary', priority: 0, weight: 1, available: true });
function fromChannel(c: NetworkChannel): Editor {
  return { useAccountOrder: c.use_account_order === true, id: c.channel_id, name: c.name, revision: c.revision, mode: c.mode, accounts: c.accounts.map(({account_id,role,priority,weight,available}) => ({account_id,role,priority,weight,available})) };
}

export default function PluginRouting({model, onModel, advanced, onSaved}: {model: string; onModel: (value: string) => void; advanced?: AdvancedAdapter; onSaved?: () => void}) {
  const { t } = useTranslation();
  const [network, setNetwork] = useState<RouteNetwork | null>(null);
  const [labels, setLabels] = useState<Map<string,string>>(new Map());
  const [unavailable, setUnavailable] = useState(false);
  const [reload, setReload] = useState(0);
  const [historyId, setHistoryId] = useState('');
  const [editor, setEditor] = useState<Editor | null>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [choice, setChoice] = useState('');
  const [conflict, setConflict] = useState(false);

  const [params] = useSearchParams();
  const channelHints = params.getAll('channel');
  const accountHints = params.getAll('account');
  // Reject ambiguous hints; only server-backed channel/account matches may prefill a draft.
  const channelHint = channelHints.length === 1 ? channelHints[0] : '';
  const accountHint = accountHints.length === 1 && ACCOUNT_ID.test(accountHints[0]) ? accountHints[0] : '';
  const originCatalog = params.get('fromCatalog');
  const opened = useRef('');
  const op = useRef<AbortController | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const [review, setReview] = useState<{id:string; body:DraftRoute; impact:RouteImpact} | null>(null);
  const reviewTitle = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (review) reviewTitle.current?.focus(); }, [review]);
  useEffect(() => () => op.current?.abort(), []);
  const restoreReturnFocus = (): void => {
    const target = returnFocusRef.current;
    returnFocusRef.current = null;
    if (target) window.requestAnimationFrame(() => target.focus());
  };
  useEffect(() => {
    if (!channelHint || opened.current === channelHint || !network || editor) return;
    opened.current = channelHint;
    const channel = network.channels.find(c => c.channel_id === channelHint);
    if (channel) setEditor(fromChannel(channel));
  }, [network, channelHint, editor]);
  useEffect(() => {
    const ac = new AbortController();
    setNotice(''); setNetwork(null); setLabels(new Map()); setUnavailable(false);
    request(ac.signal, '/api/plugins/route-network').then(readNetwork).then(n => {
      if (!ac.signal.aborted) setNetwork(n);
    }).catch(() => { if (!ac.signal.aborted) setNotice('无法读取路由网络。'); });
    request(ac.signal).then(data => {
      if (!Array.isArray(data.accounts)) throw new Error();
      const options = new Map<string,string>();
      for (const raw of data.accounts) {
        const a = object(raw), src = object(a?.source_lock);
        if (a?.status === 'pre_enrolled' && typeof a.id === 'string' && ACCOUNT_ID.test(a.id) &&
          typeof src?.id === 'string' && PLUGIN_SOURCE_ID.test(src.id) &&
          typeof src.version === 'string' && PLUGIN_SOURCE_VERSION.test(src.version))
          options.set(a.id, `${src.id}@${src.version} · ${a.id.slice(-8)}`);
      }
      if (!ac.signal.aborted) setLabels(options);
    }).catch(() => { if (!ac.signal.aborted) setUnavailable(true); });
    return () => ac.abort();
  }, [reload]);

  const edit = (value:Editor | null, trigger?: HTMLElement | null) => {
    if (value) returnFocusRef.current = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    else restoreReturnFocus();
    setEditor(value); setReview(null); setChoice(labels.has(accountHint) && !value?.accounts.some(a => a.account_id === accountHint) ? accountHint : ''); setNotice(''); setConflict(false);
  };
  const patch = (id:string, values:Partial<AccountLine>) => setEditor(old => old && ({...old,accounts:old.accounts.map(a => a.account_id === id ? {...a,...values} : a)}));
  const historyChannel = network?.channels.find(c => c.channel_id === historyId);
  const groups = network?.models ?? [];
  const selected = groups.find(group => group.public_model === (model || groups[0]?.public_model));
  const matched = selected?.candidates ?? [];
  // The incoming account only provides visual context, never an editor default.
  const focusedCatalog = model && originCatalog && params.getAll('fromCatalog').length === 1
    && ACCOUNT_ID.test(originCatalog) && labels.has(originCatalog)
    && matched.some(candidate => candidate.account_id === originCatalog) ? originCatalog : null;
  const preview = async (event:React.FormEvent) => {
    event.preventDefault();
    if (!editor || !network || op.current || review || conflict || !editor.accounts.length) return;
    const ac = new AbortController(); op.current = ac;
    const {id,name,mode,accounts,revision} = editor;
    const body = {...(network.supports_account_order ? {use_account_order:editor.useAccountOrder} : {}),name:name.trim(), mode, accounts, expected_revision:revision, expected_route_version:network.route_version};
    setBusy(true); setNotice('');
    try {
      const data = await request(ac.signal, '/api/plugins/route-channels/' + encodeURIComponent(id) + '/preview', body);
      if (!ac.signal.aborted) setReview({id,body,impact:readImpact(data,id,body)});
    } catch (e) {
      if (!ac.signal.aborted) {
        const stale = object(e)?.status === 409; setConflict(stale);
        setNotice(stale ? '配置已变化。请重新读取，再预演修改。' : '无法验证草稿影响，未保存。');
      }
    } finally { if (!ac.signal.aborted) { op.current = null; setBusy(false); } }
  };
  const confirm = async () => {
    if (!review || op.current || conflict) return;
    const ac = new AbortController(); op.current = ac;
    setBusy(true); setNotice('');
    try {
      const data = await request(ac.signal, '/api/plugins/route-channels/' + encodeURIComponent(review.id),
        {...review.body, expected_impact_token:review.impact.token}, 'PUT');
      if (!ac.signal.aborted) {
        const saved = readNetwork(data);
        if (review.body.use_account_order !== undefined &&
            saved.channels.find(channel => channel.channel_id === review.id)?.use_account_order !== review.body.use_account_order)
          throw new Error('Unconfirmed account order policy');
        setNetwork(saved); edit(null); setNotice('路由渠道已保存。'); onSaved?.();
      }
    } catch (e) {
      if (!ac.signal.aborted) {
        const stale = object(e)?.status === 409;
        setReview(null); setConflict(true);
        setNotice(stale ? '配置已变化。请重新读取，再预演修改。' : '未能确认保存结果。请重新读取配置。');
      }
    } finally { if (!ac.signal.aborted) { op.current = null; setBusy(false); } }
  };

  return <section className="pr-work" aria-label={t('插件路由')}>
    <AdvancedPluginRouting adapter={advanced}/>
    <div className="pr-head"><h2>{t('插件路由')}</h2><Button variant="outline" size="sm" disabled={!!editor || busy || (!!historyId && !!network)} onClick={() => setReload(x => x + 1)}>{t('刷新路由网络')}</Button></div>
    {notice && <p role="status">{t(notice)}</p>}
    {!network && !notice && <p role="status">{t('加载中…')}</p>}
    {network && <>
      <p>{t('按已保存配置')} · {t('路由快照版本')} {network.route_version} · {t('隔离执行器')}：{network.runner_ready ? t('已就绪') : t('未就绪')}</p>
      <div className="pr-layout"><section><h3>{t('逐模型候选与排除原因')}</h3>
        <label>{t('统一模型别名')}<select value={model || groups[0]?.public_model || ''} onChange={e => onModel(e.target.value)}>
          {model && !selected && <option value={model}>{model}</option>}
          {groups.map(g => <option key={g.public_model}>{g.public_model}</option>)}
        </select></label>
        {focusedCatalog && <p className="pr-return-link">
          <Link to={`/model-manage?${new URLSearchParams({tab:'review', account:focusedCatalog, model})}`}>{t('返回来源账号的模型')}</Link>
        </p>}
        {!selected ? <p>{t('没有与此别名匹配的已审核模型。')}</p> : [true,false].map(ok => <div key={String(ok)}>
          <h4>{ok ? t('可参与路由') : t('已排除')} ({matched.filter(c => c.eligible === ok).length})</h4>
          <ul className="pr-candidates">{matched.filter(c => c.eligible === ok).map(c => <li key={JSON.stringify([c.channel_id,c.account_id,c.model_id])} className={`pr-candidate${c.eligible ? ' is-eligible' : ' is-excluded'}`}>
            {c.role && <span className={`pr-role-tag${c.role === 'primary' ? ' is-primary' : ''}`}>{c.role === 'primary' ? t('主') : t('备')}</span>}
            <strong>{c.public_model || c.model_id}</strong>
            {c.public_model && c.public_model !== c.model_id && <> · {t('上游模型')} <code>{c.model_id}</code></>}
            {' · '}{c.plugin_id}@{c.plugin_version}<br/>
            <small title={c.account_id}>{t('账号')}：{labels.get(c.account_id) ?? c.account_id} · {c.channel_name || t('未绑定渠道')}</small>
            {c.account_id === focusedCatalog && <span> · {t('来源账号')}</span>}
            {labels.has(c.account_id) && <div><Link to={`/model-manage?${new URLSearchParams({tab:'review',account:c.account_id})}`}>{t('查看此账号的模型')}</Link>{' · '}<Link to={`/channels/checkins?${new URLSearchParams({tab:'records',account:c.account_id})}`}>{t('签到记录')}</Link></div>}
            {c.role && <div className="pr-candidate-meta">{t('优先级')} {c.priority} · {t('权重')} {c.weight}</div>}
            {!ok && <div className="pr-candidate-reason">{t(routeReasonText(c.reason))} <code>{c.reason}</code></div>}
          </li>)}</ul>
        </div>)}
      </section><section><div className="pr-head"><h3>{t('路由渠道与账号')}</h3>
        <Button variant="outline" size="sm" disabled={!!editor || !!historyId} onClick={(e) => edit(fresh(), e.currentTarget)}>{t('新增渠道')}</Button></div>
        {!network.channels.length && <p>{t('尚未配置路由渠道。')}</p>}
        {network.channels.map(c => <div key={c.channel_id} className="pr-channel"><strong>{c.name}</strong> · {t(MODE_TEXT[c.mode])}<br/>
          <small>{c.accounts.length} {t('账号')} · {t('版本')} {c.revision}</small>{' '}
          <Button variant="outline" size="sm" disabled={!!editor || !!historyId} onClick={(e) => edit(fromChannel(c), e.currentTarget)}>{t('编辑该渠道')}</Button>{' '}
          <Button variant="outline" size="sm" disabled={!!editor || !!historyId} onClick={(e) => {returnFocusRef.current = e.currentTarget; setNotice('');setHistoryId(c.channel_id);}}>{t('版本记录')}</Button>
          {c.accounts.length > 0 && <div className="pr-account-list" aria-label={t('主备账号')}>
            {c.accounts.map(a => <span key={a.account_id} className={`pr-account-chip${a.role === 'primary' ? ' is-primary' : ''}`}>
              <span className={`pr-role-tag${a.role === 'primary' ? ' is-primary' : ''}`}>{a.role === 'primary' ? t('主') : t('备')}</span>
              <span className="pr-account-name" title={a.account_id}>{labels.get(a.account_id) ?? a.account_id}</span>
              <small>{t('优先级')} {a.priority} · {t('权重')} {a.weight}{a.available === false ? ` · ${t('不可用')}` : ''}</small>
            </span>)}
          </div>}
        </div>)}
        {historyChannel && <RouteHistory key={historyId+':'+network.route_version} channel={historyChannel} routeVersion={network.route_version}
          labels={labels} onClose={() => {setHistoryId(''); restoreReturnFocus();}} onReload={() => {setNetwork(null);setReload(x=>x+1);}}
          onSaved={updated => {setHistoryId('');setNetwork(updated);setNotice('渠道已恢复为新版本。');onSaved?.();restoreReturnFocus();}}/>}
        {historyId && !historyChannel && <Button type="button" size="sm" variant="outline" onClick={() => {setHistoryId(''); restoreReturnFocus();}}>{t('关闭版本记录')}</Button>}
        {editor && <form onSubmit={preview}><fieldset disabled={busy || !!review || conflict}><legend>{t('配置路由渠道')}</legend>
          <label>{t('渠道标识')}<input required pattern="[a-zA-Z0-9_.\-]{1,64}" maxLength={64} disabled={editor.revision > 0} value={editor.id} onChange={e => setEditor({...editor,id:e.target.value})}/></label>
          <label>{t('渠道名称')}<input required maxLength={128} value={editor.name} onChange={e => setEditor({...editor,name:e.target.value})}/></label>
          <label>{t('路由模式')}<select value={editor.mode} onChange={e => setEditor({...editor,mode:e.target.value as Editor['mode']})}>
            {Object.entries(MODE_TEXT).map(([key,text]) => <option key={key} value={key}>{t(text)}</option>)}</select></label>
          {network.supports_account_order && <div>
            <label><input type="checkbox" checked={editor.useAccountOrder} onChange={event => setEditor({...editor,useAccountOrder:event.target.checked})}/>{t('使用本渠道的账号顺序')}</label>
            <p>{t('默认关闭。只在本渠道中模型、来源、主备、优先级和权重均相同的候选间调整顺序。其他候选位置不变。')}</p>
          </div>}
          {editor.accounts.map((a,index) => <fieldset key={a.account_id}><legend>{labels.get(a.account_id) || a.account_id}</legend>
            {network.supports_account_order && editor.useAccountOrder && <div>
              <code>{a.account_id}</code>{' '}
              {([-1,1] as const).map(delta => <Button type="button" size="sm" variant="outline" key={delta}
                disabled={index + delta < 0 || index + delta >= editor.accounts.length}
                onClick={() => {
                  const reordered = [...editor.accounts];
                  [reordered[index],reordered[index+delta]] = [reordered[index+delta],reordered[index]];
                  setEditor({...editor,accounts:reordered});
                }}>{delta < 0 ? t('上移') : t('下移')}</Button>)}
            </div>}
            <label>{t('角色')}<select value={a.role} onChange={e => patch(a.account_id,{role:e.target.value as AccountLine['role']})}><option value="primary">{t('主')}</option><option value="backup">{t('备')}</option></select></label>
            <label>{t('优先级')}<input type="number" required min={-1000000} max={1000000} value={a.priority} onChange={e => patch(a.account_id,{priority:Number(e.target.value)})}/></label>
            <label>{t('权重')}<input type="number" required min={1} max={1000} value={a.weight} onChange={e => patch(a.account_id,{weight:Number(e.target.value)})}/></label>
            <label><input type="checkbox" checked={a.available} onChange={e => patch(a.account_id,{available:e.target.checked})}/> {t('启用')}</label>
            <Button type="button" size="sm" variant="outline" onClick={() => setEditor({...editor,accounts:editor.accounts.filter(v => v.account_id !== a.account_id)})}>{t('移除账号')}</Button>
          </fieldset>)}
          {unavailable && <p>{t('无法读取账号列表。')}</p>}
          <label>{t('选择账号')}<select value={choice} onChange={e => setChoice(e.target.value)}><option value="">{t('选择账号')}</option>
            {Array.from(labels).filter(([id]) => !editor.accounts.some(a => a.account_id === id)).map(([id,text]) => <option key={id} value={id}>{text}</option>)}</select></label>
          <Button type="button" size="sm" variant="outline" disabled={!choice || editor.accounts.length >= 64} onClick={() => {setEditor({...editor,accounts:[...editor.accounts,line(choice)]});setChoice('');}}>{t('添加账号')}</Button>
          <div className="pr-actions"><Button type="button" size="sm" variant="outline" onClick={() => edit(null)}>{t('取消')}</Button>
          <Button type="submit" size="sm" disabled={conflict || !editor.accounts.length || !editor.name.trim() || !editor.id}>{t('预演草稿影响')}</Button></div>
        </fieldset>
        {conflict && <Button type="button" size="sm" onClick={() => {edit(null); opened.current=''; setNetwork(null); setReload(x => x + 1);}}>{t('放弃草稿并重新读取')}</Button>}
        {review && <section className="pr-review" aria-label={t('草稿影响')}>
          <h4 ref={reviewTitle} tabIndex={-1}>{t('草稿影响')}</h4><p>{t('仅比较插件路由，不影响原生渠道。尚未保存。')}</p>
          {review.body.use_account_order !== undefined && <p>{review.body.use_account_order
            ? t('保存后启用本渠道的账号顺序。') : t('保存后不使用本渠道的账号顺序。')}</p>}
          <RouteImpactModels impact={review.impact} labels={labels}/>
          <div className="pr-actions"><Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setReview(null)}>{t('返回修改')}</Button>
          <Button type="button" size="sm" disabled={busy} onClick={() => void confirm()}>{t('确认并保存草稿')}</Button></div>
        </section>}
        </form>}
      </section></div>
    </>}
  </section>;
}
