import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { PLUGIN_SOURCE_ID, PLUGIN_SOURCE_VERSION } from '../../api/pluginPreview';
import { Button } from '../ui';
import { request, readNetwork, object, routeReasonText, MODE_TEXT, type NetworkChannel, type RouteNetwork, type AccountLine } from '../../api/pluginRouteNetwork';
import './PluginRouting.css';

type Editor = { id: string; name: string; revision: number; mode: NetworkChannel['mode']; accounts: AccountLine[] };
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fresh = (): Editor => ({ id: '', name: '', revision: 0, mode: 'ordinary', accounts: [] });
const line = (account_id: string): AccountLine => ({ account_id, role: 'primary', priority: 0, weight: 1, available: true });
function fromChannel(c: NetworkChannel): Editor {
  return { id: c.channel_id, name: c.name, revision: c.revision, mode: c.mode, accounts: c.accounts.map(({account_id,role,priority,weight,available}) => ({account_id,role,priority,weight,available})) };
}

export default function PluginRouting({model, onModel}: {model: string; onModel: (value: string) => void}) {
  const { t } = useTranslation();
  const [network, setNetwork] = useState<RouteNetwork | null>(null);
  const [labels, setLabels] = useState<Map<string,string>>(new Map());
  const [unavailable, setUnavailable] = useState(false);
  const [reload, setReload] = useState(0);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [choice, setChoice] = useState('');
  const [conflict, setConflict] = useState(false);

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

  const edit = (value:Editor | null) => { setEditor(value); setChoice(''); setNotice(''); setConflict(false); };
  const patch = (id:string, values:Partial<AccountLine>) => setEditor(old => old && ({...old,accounts:old.accounts.map(a => a.account_id === id ? {...a,...values} : a)}));
  const groups = network?.models ?? [];
  const selected = groups.find(group => group.public_model === (model || groups[0]?.public_model));
  const matched = selected?.candidates ?? [];
  const save = async (event:React.FormEvent) => {
    event.preventDefault();
    if (!editor || busy || conflict || !editor.accounts.length) return;
    setBusy(true); setNotice('');
    try {
      const {id, name, mode, accounts, revision} = editor;
      const data = await request(new AbortController().signal, '/api/plugins/route-channels/' + encodeURIComponent(id),
        { name:name.trim(), mode, accounts, expected_revision:revision }, 'PUT');
      setNetwork(readNetwork(data)); edit(null); setNotice('路由渠道已保存。');
    } catch (e) {
      const stale = object(e)?.status === 409;
      setConflict(stale);
      setNotice(stale ? '配置已变化。请取消编辑并刷新路由网络，再重新应用修改。' : '无法保存路由渠道配置，请核对版本与账号。');
    } finally { setBusy(false); }
  };

  return <section className="pr-work" aria-label={t('插件路由')}>
    <div className="pr-head"><h2>{t('插件路由')}</h2><Button variant="outline" size="sm" disabled={!!editor || busy} onClick={() => setReload(x => x + 1)}>{t('刷新路由网络')}</Button></div>
    {notice && <p role="status">{t(notice)}</p>}
    {!network && !notice && <p role="status">{t('加载中…')}</p>}
    {network && <>
      <p>{t('按已保存配置')} · {t('路由快照版本')} {network.route_version} · {t('隔离执行器')}：{network.runner_ready ? t('已就绪') : t('未就绪')}</p>
      <div className="pr-layout"><section><h3>{t('逐模型候选与排除原因')}</h3>
        <label>{t('统一模型别名')}<select value={model || groups[0]?.public_model || ''} onChange={e => onModel(e.target.value)}>
          {model && !selected && <option value={model}>{model}</option>}
          {groups.map(g => <option key={g.public_model}>{g.public_model}</option>)}
        </select></label>
        {!selected ? <p>{t('没有与此别名匹配的已审核模型。')}</p> : [true,false].map(ok => <div key={String(ok)}>
          <h4>{ok ? t('可参与路由') : t('已排除')} ({matched.filter(c => c.eligible === ok).length})</h4>
          <ul>{matched.filter(c => c.eligible === ok).map(c => <li key={JSON.stringify([c.channel_id,c.account_id,c.model_id])}>
            <strong>{c.model_id}</strong> · {c.plugin_id}@{c.plugin_version}<br/>
            <small title={c.account_id}>{t('账号')}：{labels.get(c.account_id) ?? c.account_id} · {c.channel_name || t('未绑定渠道')}</small>
            {labels.has(c.account_id) && <div><Link to={`/channels/checkins?${new URLSearchParams({account:c.account_id})}`}>{t('签到记录')}</Link></div>}
            {c.role && <div>{c.role === 'primary' ? t('主') : t('备')} · {t('优先级')} {c.priority} · {t('权重')} {c.weight}</div>}
            {!ok && <div>{t(routeReasonText(c.reason))} <code>{c.reason}</code></div>}
          </li>)}</ul>
        </div>)}
      </section><section><div className="pr-head"><h3>{t('路由渠道与账号')}</h3>
        <Button variant="outline" size="sm" disabled={!!editor} onClick={() => edit(fresh())}>{t('新增渠道')}</Button></div>
        {!network.channels.length && <p>{t('尚未配置路由渠道。')}</p>}
        {network.channels.map(c => <div key={c.channel_id} className="pr-channel"><strong>{c.name}</strong> · {t(MODE_TEXT[c.mode])}<br/>
          <small>{c.accounts.length} {t('账号')} · {t('版本')} {c.revision}</small>{' '}
          <Button variant="outline" size="sm" disabled={!!editor} onClick={() => edit(fromChannel(c))}>{t('编辑该渠道')}</Button>
        </div>)}
        {editor && <form onSubmit={save}><p>{t('有未保存修改，预演仍按已保存配置。')}</p><fieldset disabled={busy}><legend>{t('配置路由渠道')}</legend>
          <label>{t('渠道标识')}<input required pattern="[a-zA-Z0-9_.\-]{1,64}" maxLength={64} disabled={editor.revision > 0} value={editor.id} onChange={e => setEditor({...editor,id:e.target.value})}/></label>
          <label>{t('渠道名称')}<input required maxLength={128} value={editor.name} onChange={e => setEditor({...editor,name:e.target.value})}/></label>
          <label>{t('路由模式')}<select value={editor.mode} onChange={e => setEditor({...editor,mode:e.target.value as Editor['mode']})}>
            {Object.entries(MODE_TEXT).map(([key,text]) => <option key={key} value={key}>{t(text)}</option>)}</select></label>
          {editor.accounts.map(a => <fieldset key={a.account_id}><legend>{labels.get(a.account_id) || a.account_id}</legend>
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
          <Button type="submit" size="sm" disabled={conflict || !editor.accounts.length || !editor.name.trim() || !editor.id}>{t('保存路由渠道')}</Button></div>
        </fieldset></form>}
      </section></div>
    </>}
  </section>;
}
