import { makeupHistoryLabels } from './PluginAccountCheckin';
import FilterDisclosure from './ui/FilterDisclosure';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { authHeaders, handleUnauthorized } from '../api/auth-session';
import { useCheckinMobile } from '../pages/checkin/shared';
import { Button, Input, Select } from './ui';

type Trigger = 'manual'|'scheduled'|null;
type Row = {account_id:string;current_plugin_id:string;current_account_label:string|null;reason_code:string|null;event:{seq:number;at_utc_ms:number;trigger:Trigger;occurrence_day:string|null;outcome:string}};
type Cursor = {before_utc_ms:number;before_account_id:string;before_seq:number};
type Result = {rows:Row[];cursor:Cursor|null;retained:number;matched:number|null};
const PAGE_SIZES=[25,50,100] as const;
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const safeNumber=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;
const obj=(x:unknown)=>{
  if(!x||typeof x!=='object'||Array.isArray(x))throw new Error('Invalid history object');
  return x as Record<string,unknown>;
};
function parse(data:unknown,limit:number): Result {
  const d=obj(data);
  if(!Array.isArray(d.events)||d.events.length>limit||!safeNumber(d.retained_per_account)||d.retained_per_account<1)
    throw new Error('Invalid retained history');
  if(d.matched_count!=null&&(!safeNumber(d.matched_count)||d.matched_count<d.events.length))throw new Error('Invalid matched count');
  const rows:Row[]=d.events.map(x=>{
    const r=obj(x),e=obj(r.event);
    if(typeof r.account_id!=='string'||!UUID.test(r.account_id)||typeof r.current_plugin_id!=='string'||!r.current_plugin_id.trim()||
      (r.current_account_label!=null&&typeof r.current_account_label!=='string')||
      (r.reason_code!=null&&typeof r.reason_code!=='string')||
      !safeNumber(e.seq)||e.seq===0||!safeNumber(e.at_utc_ms)||!Number.isFinite(new Date(e.at_utc_ms).getTime())||
      (e.trigger!==null&&e.trigger!=='manual'&&e.trigger!=='scheduled')||
      (e.occurrence_day!==null&&(typeof e.occurrence_day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(e.occurrence_day)))||
      typeof e.outcome!=='string')throw new Error('Invalid event');
    return {account_id:r.account_id,current_plugin_id:r.current_plugin_id,current_account_label:r.current_account_label??null,reason_code:r.reason_code??null,
      event:{seq:e.seq,at_utc_ms:e.at_utc_ms,trigger:e.trigger,occurrence_day:e.occurrence_day,outcome:e.outcome}};
  });
  let cursor:Cursor|null=null;
  if(d.next_cursor!==null){
    const c=obj(d.next_cursor),last=rows[rows.length-1];
    if(!last||c.before_utc_ms!==last.event.at_utc_ms||c.before_account_id!==last.account_id||
      c.before_seq!==last.event.seq)throw new Error('Cursor does not match last record');
    cursor={before_utc_ms:last.event.at_utc_ms,before_account_id:last.account_id,before_seq:last.event.seq};
  }
  return {rows,cursor,retained:d.retained_per_account,matched:d.matched_count??null};
}
async function query(q:URLSearchParams,signal:AbortSignal){
  const r=await fetch('/api/plugins/checkins/history?'+q,{method:'GET',signal,headers:authHeaders(),
    credentials:'same-origin',cache:'no-store',redirect:'error'});
  if(r.status===401) handleUnauthorized();
  if(!r.ok) throw Object.assign(new Error('History read failed'),{status:r.status});
  const json=obj(await r.json());
  if(json.success!==true)throw new Error('Invalid API envelope');
  return parse(json.data,Number(q.get('limit')));
}
function utcDateOffset(daysAgo: number): string {
  const date = new Date();
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() - daysAgo);
  return date.toISOString().slice(0, 10);
}

function eventKey(r:Row){return r.account_id+':'+r.event.seq;}
export type CheckinHistoryInitialFilters = {outcome?:string;from?:string;to?:string;keyword?:string};
const DATE_ONLY=/^\d{4}-\d{2}-\d{2}$/;
function recordHref(row:Row,rail:string) {
  const q=new URLSearchParams({tab:'records',account:row.account_id,account_plugin:row.current_plugin_id});
  if(rail)q.set('plugin',rail);
  return '?'+q.toString();
}
export default function CheckinRetainedHistory({plugins,accounts=[],visible=true,pluginContext='',initialFilters}:{plugins:string[];accounts?:ReadonlyArray<{account_id:string;plugin_id:string;current_display_name?:string}>;visible?:boolean;pluginContext?:string;initialFilters?:CheckinHistoryInitialFilters}){
  const {t}=useTranslation();
  const mobile=useCheckinMobile();
  const validContext=pluginContext;
  const [plugin,setPlugin]=useState(validContext);
  const [account,setAccount]=useState('');
  const prevPluginContext=useRef(validContext);
  useEffect(()=>{
    if(prevPluginContext.current===validContext)return;
    prevPluginContext.current=validContext;
    inflight.current?.abort();
    inflight.current=null;
    setLoading(false);
    setPlugin(validContext);
    setAccount('');
    setPage(null);
    setFilters(null);
    setError('');
  },[validContext]);
  const accountOptions=accounts.filter(a=>UUID.test(a.account_id)&&(!plugin||a.plugin_id===plugin));
  const selectedAccount=accountOptions.some(a=>a.account_id===account)?account:'';
  const initialOutcome=initialFilters?.outcome??'';
  const initialFrom=initialFilters?.from&&DATE_ONLY.test(initialFilters.from)?initialFilters.from:'';
  const initialTo=initialFilters?.to&&DATE_ONLY.test(initialFilters.to)?initialFilters.to:'';
  const initialKeyword=initialFilters?.keyword??'';
  const [source,setSource]=useState('');
  const [outcome,setOutcome]=useState(initialOutcome);
  const [from,setFrom]=useState(initialFrom);
  const [to,setTo]=useState(initialTo);
  const [keyword,setKeyword]=useState(initialKeyword);
  const [pageSize,setPageSize]=useState<number>(PAGE_SIZES[0]);
  const [page,setPage]=useState<Result|null>(null);
  const [filters,setFilters]=useState<URLSearchParams|null>(null);
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState('');
  const inflight=useRef<AbortController|null>(null);
  useEffect(()=>()=>{
    inflight.current?.abort();
    inflight.current=null;
  },[]);
  const lastRecordLink=useRef<HTMLAnchorElement|null>(null);
  useEffect(()=>{
    if(!visible)return;
    const link=lastRecordLink.current;
    lastRecordLink.current=null;
    if(!link?.isConnected)return;
    link.focus({preventScroll:true});
    link.scrollIntoView?.({block:'nearest'});
  },[visible]);
  const labels:Record<string,string>={
    ...makeupHistoryLabels(t),
    confirmed:t('已确认签到成功'),rejected:t('上游拒绝'),captcha:t('需人工处理（人机验证）'),unconfirmed:t('结果待核对（不会自动补签）'),
    already_claimed:t('当日已有记录（未重复发起）'),claimed:t('已占用当日签到名额'),dispatched:t('已发起一次签到'),
    verified:t('已核对上游状态'),capability_recorded:t('已记录能力声明'),schedule_updated:t('签到计划已更新'),
    calendar_window_updated:t('每日签到时段已更新'),authority_updated:t('账号授权状态已更新'),
    start_denied:t('未允许发起'),stale_completion:t('完成记录已过期'),revoked:t('账号已撤销'),
    participation_updated:t('签到参与设置已更新'),
  };
  const reasons:Record<string,string>={
    same_day_already_claimed:t('该日已有签到占用记录'),
    missing_occurrence:t('找不到执行记录'),not_claimed:t('未占用签到名额'),
    owner_mismatch:t('执行记录归属不符'),authority_revoked:t('执行权限已撤销'),
    stale_authority:t('执行权限版本已变化'),outside_due_window:t('超出本次签到执行时段'),
    not_started_or_owner_mismatch:t('未发起执行或记录归属不符'),authority_changed:t('执行权限版本已变化'),
    checked_in:t('上游核对：已签到'),not_checked_in:t('上游核对：未签到'),unknown:t('上游核对：未知'),
    active:t('账号授权有效'),inactive:t('账号授权无效'),
    auto_enabled:t('已启用自动签到'),auto_disabled:t('已停用自动签到'),
    enabled:t('已启用签到参与'),disabled:t('已停用签到参与'),
  };
  const load=async(more:boolean)=>{
    if(inflight.current)return;
    let current:URLSearchParams;
    if(more){if(!filters||!page?.cursor)return;current=new URLSearchParams(filters);}
    else{
      const start=from?Date.parse(from+'T00:00:00.000Z'):null;
      const end=to?Date.parse(to+'T23:59:59.999Z'):null;
      if((start!==null&&!safeNumber(start))||(end!==null&&!safeNumber(end))||(start!==null&&end!==null&&start>end)){
        setError(t('请选择有效的 UTC 日期范围。'));return;
      }
      current=new URLSearchParams({limit:String(pageSize)});
      if(plugin)current.set('plugin_id',plugin);
      if(selectedAccount)current.set('account_id',selectedAccount);
      if(source)current.set('source',source);
      if(outcome)current.set('outcome',outcome);
      const term=keyword.trim();
      if(term){
        current.set('keyword',term);
        const matching=Object.entries(labels).filter(([,label])=>label.toLowerCase().includes(term.toLowerCase()));
        if(matching.length)current.set('keyword_outcomes',matching.map(([code])=>code).join(','));
      }
      if(start!==null)current.set('from_utc_ms',String(start));
      if(end!==null)current.set('through_utc_ms',String(end));
      setFilters(current);setPage(null);
    }
    const request=new URLSearchParams(current);
    if(more&&page?.cursor) for(const [key,value] of Object.entries(page.cursor))request.set(key,String(value));
    const ctrl=new AbortController();inflight.current=ctrl;setLoading(true);setError('');
    try{
      const value=await query(request,ctrl.signal);
      if(ctrl.signal.aborted)return;
      if(more && page) {
        const previous=new Set(page.rows.map(eventKey));
        if(value.rows.some(r=>previous.has(eventKey(r))))throw new Error('History service returned repeated records');
        setPage({...value,rows:[...page.rows,...value.rows]});
      } else setPage(value);
    }catch(reason){
      if(!ctrl.signal.aborted)setError(reason&&typeof reason==='object'&&'status' in reason&&reason.status===429?
        t('签到记录读取繁忙，请稍后重试。'):t('无法读取跨账号签到历史。'));
    }finally{if(!ctrl.signal.aborted){inflight.current=null;setLoading(false);}}
  };
  // 带深链筛选（如 ?tab=records&outcome=rejected&from=...）打开时自动查询一次。
  useEffect(()=>{
    if(initialOutcome||initialFrom||initialTo||initialKeyword)void load(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[]);
  const edit=()=>{setPage(null);setFilters(null);setError('');};
  const applyPreset=(daysAgo:number|null)=>{
    edit();
    if(daysAgo===null){setFrom('');setTo('');return;}
    setFrom(utcDateOffset(daysAgo));
    setTo(utcDateOffset(0));
  };
  const hasAnyFilter=Boolean(plugin||selectedAccount||source||outcome||from||to||keyword.trim());
  const resetAll=()=>{
    edit();setPlugin('');setAccount('');setSource('');setOutcome('');setFrom('');setTo('');setKeyword('');
  };
  const visibleRows=page?.rows??[];
  const todayUtc=utcDateOffset(0);
  const weekUtc=utcDateOffset(6);
  const monthUtc=utcDateOffset(29);
  const monthStartUtc=todayUtc.slice(0,7)+'-01';
  const presets:Array<{label:string;days:number|null|'month';active:boolean}>=[
    {label:t('今天'),days:0,active:from===todayUtc&&to===todayUtc},
    {label:t('近 7 天'),days:6,active:from===weekUtc&&to===todayUtc},
    {label:t('近 30 天'),days:29,active:from===monthUtc&&to===todayUtc},
    {label:t('本月'),days:'month',active:from===monthStartUtc&&to===todayUtc},
    {label:t('全部时间'),days:null,active:!from&&!to},
  ];
  const historyFilters=(
    <div className="grid gap-2 sm:grid-cols-3">
      <Select label={t('插件')} value={plugin} disabled={loading} onChange={e=>{edit();setPlugin(e.target.value);setAccount('');}}>
        <option value="">{t('全部插件')}</option>{(validContext&&!plugins.includes(validContext)?[validContext,...plugins]:plugins).map(p=><option value={p} key={p}>{p}</option>)}
      </Select>
      {accounts.length>0&&<Select label={t('账号')} value={selectedAccount} disabled={loading||accountOptions.length===0}
        onChange={e=>{edit();setAccount(e.target.value);}}>
        <option value="">{t('全部账号')}</option>
        {accountOptions.map(a=><option key={a.account_id} value={a.account_id}>{a.current_display_name && <>{a.current_display_name} · </>}{a.plugin_id} · {a.account_id}</option>)}
      </Select>}
      <Select label={t('执行来源')} value={source} disabled={loading} onChange={e=>{edit();setSource(e.target.value);}}>
        <option value="">{t('全部来源')}</option><option value="manual">{t('手动签到')}</option>
        <option value="scheduled">{t('定时计划')}</option><option value="configuration">{t('配置变更')}</option>
      </Select>
      <Select label={t('签到记录结果')} value={outcome} disabled={loading} onChange={e=>{edit();setOutcome(e.target.value);}}>
        <option value="">{t('全部状态')}</option>{Object.entries(labels).map(([name,label])=><option key={name} value={name}>{label}</option>)}
      </Select>
      <Input type="date" label={t('起始日期（UTC）')} value={from} disabled={loading} onChange={e=>{edit();setFrom(e.target.value);}}/>
      <Input type="date" label={t('结束日期（UTC）')} value={to} disabled={loading} onChange={e=>{edit();setTo(e.target.value);}}/>
    </div>
  );
  return <section aria-label={t('跨账号签到历史')} className="space-y-3">
      <form className="space-y-2" onSubmit={e=>{e.preventDefault();void load(false);}}>
        {mobile ? (
          <FilterDisclosure
            activeCount={[plugin,selectedAccount,source,outcome,from,to].filter(Boolean).length}
            onResetAdvanced={loading ? undefined : () => {
              edit(); setPlugin(''); setAccount(''); setSource(''); setOutcome(''); setFrom(''); setTo('');
            }}
          >
            {historyFilters}
          </FilterDisclosure>
        ) : historyFilters}
        <div className="ck-history-presets" role="group" aria-label={t('快速日期范围')}>
          {presets.map(preset=><button
            key={preset.label}
            type="button"
            className="ck-history-preset"
            aria-pressed={preset.active}
            disabled={loading}
            onClick={()=>{
              if(preset.days==='month'){edit();setFrom(monthStartUtc);setTo(todayUtc);}
              else applyPreset(preset.days);
            }}
          >{preset.label}</button>)}
        </div>
        <div className="ck-history-actions">
          <Button type="submit" size="sm" variant="outline" loading={loading}>{t('查询签到记录')}</Button>
          {hasAnyFilter && <Button type="button" size="sm" variant="ghost" disabled={loading} onClick={resetAll}>{t('重置筛选')}</Button>}
          <div className="ck-history-keyword">
            <Input
              type="search"
              label={t('搜索保留记录（账号名称或 ID、插件、结果、本地日期）')}
              disabled={loading}
              maxLength={128}
              value={keyword}
              onChange={e=>{edit();setKeyword(e.target.value);}}
            />
          </div>
          <Select label={t('每次加载条数')} value={String(pageSize)} disabled={loading} onChange={e=>{
            const size=Number(e.target.value);
            if(PAGE_SIZES.some(value=>value===size)){edit();setPageSize(size);}
          }}>
            {PAGE_SIZES.map(size=><option key={size} value={size}>{size}</option>)}
          </Select>
        </div>
      </form>
      {error&&<p role="alert">{error}</p>}
      {page&&<>
        <p role="status">{t('每个账号最多保留 {{count}} 条记录。', {count:page.retained})}</p>
        <p role="status">{page.matched===null
          ?t('已加载 {{loaded}} 条历史记录。',{loaded:page.rows.length})
          :t('已加载 {{loaded}} 条历史记录；最近一次查询匹配 {{total}} 条保留记录（记录数随保留策略变化）。',{loaded:page.rows.length,total:page.matched})}</p>
        {!visibleRows.length&&<p>{t('筛选范围内没有已保留的签到记录。')}</p>}
        {visibleRows.length>0&&<>
          <div className="ck-history-head" aria-hidden="true">
            <span>{t('时间（UTC）')}</span>
            <span>{t('账号')}</span>
            <span>{t('来源')}</span>
            <span>{t('结果')}</span>
            <span>{t('本地日期')}</span>
          </div>
          <ul className="ck-history-list divide-y">{visibleRows.map(r=><li key={eventKey(r)} className="ck-history-row">
            <time dateTime={new Date(r.event.at_utc_ms).toISOString()}>{new Date(r.event.at_utc_ms).toISOString().slice(0,16).replace('T',' ')} UTC</time>
            <Link className="break-all underline" to={recordHref(r,pluginContext)}
              onClick={e=>{if(e.button===0&&!e.metaKey&&!e.ctrlKey&&!e.altKey&&!e.shiftKey)lastRecordLink.current=e.currentTarget;}}>{r.current_account_label && <>{r.current_account_label} · </>}{r.current_plugin_id} · {r.account_id}</Link>
            <span>{r.event.trigger==='manual'?t('手动签到'):r.event.trigger==='scheduled'?t('定时计划'):t('配置变更')}</span>
            <span>
              {Object.prototype.hasOwnProperty.call(labels,r.event.outcome)?labels[r.event.outcome]:t('其他记录')}
              {r.reason_code&&Object.prototype.hasOwnProperty.call(reasons,r.reason_code)&&<small className="block text-muted-foreground">{reasons[r.reason_code]}</small>}
            </span>
            <span>{r.event.occurrence_day?<>{t('账号本地日期')} {r.event.occurrence_day}</>:'—'}</span>
          </li>)}</ul>
        </>}
        {page.cursor&&<Button size="sm" variant="outline" loading={loading} onClick={()=>void load(true)}>{t('加载更多记录')}</Button>}
      </>}
    </section>;
}
