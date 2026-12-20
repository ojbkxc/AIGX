import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button } from '../ui';
import { officialTarget, type Release } from '../../api/officialTaskCustody';
import type { PluginSource } from '../../api/pluginCenter';
import OfficialTaskCustody from './OfficialTaskCustody';
import PluginCatalogControls, { DEFAULT_CATALOG_FILTER, matchesPluginCatalog, PluginCatalogCategory, type CatalogFilter } from './PluginCatalogControls';

const KIND = {
  official:'A2A 官方目录',
  community_native_v1:'A2A 社区原生目录（v1）',
  community_native_v2:'A2A 社区原生目录（v2）',
} as const;
const STATE = {
  listed_only:'仅发现',
  upstream_disabled:'上游已停用',
  unsupported_family:'暂不支持此插件类型',
  unsupported_protocol:'暂不支持此协议',
} as const;
function obj(value:unknown) {
  return value && typeof value==='object' && !Array.isArray(value) ? value as Record<string,unknown> : null;
}
function known<K extends string>(value:unknown, names:Record<K,string>):value is K {
  return typeof value==='string' && Object.prototype.hasOwnProperty.call(names,value);
}
function bounded(text:unknown):text is string {
  return typeof text==='string' && text.length>0 && text.length<=128;
}
type Artifact={version:string;target:string;sha256:string;size:number};
type Entry={id:string;name:string;family:string;enabled:boolean;require_signed?:boolean;status:keyof typeof STATE;releases:Release[]};
type Feed={feed_kind:keyof typeof KIND;reported_revision?:number;packages:Entry[]};

function artifact(value:unknown):value is Artifact {
  const a=obj(value);
  return !!a && bounded(a.version) && bounded(a.target) && typeof a.sha256==='string' && /^[a-f0-9]{64}$/.test(a.sha256) &&
    typeof a.size==='number' && Number.isSafeInteger(a.size) && a.size>0;
}
function release(value:unknown):value is Release {
  const r=obj(value);
  return !!r && bounded(r.release_ref) && typeof r.prerelease==='boolean' && (r.artifact===undefined || artifact(r.artifact));
}
function entry(value:unknown):value is Entry {
  const p=obj(value);
  return !!p && bounded(p.id) && bounded(p.name) && bounded(p.family) && typeof p.enabled==='boolean' &&
    (p.require_signed===undefined || typeof p.require_signed==='boolean') && known(p.status,STATE) &&
    p.enabled===(p.status!=='upstream_disabled') && Array.isArray(p.releases) && p.releases.length<=32 && p.releases.every(release);
}
export function parsePluginDiscovery(value:unknown):Feed | null {
  const f=obj(value);
  if (!f || !known(f.feed_kind,KIND) ||
      (f.reported_revision!==undefined && (typeof f.reported_revision!=='number' || !Number.isSafeInteger(f.reported_revision) || f.reported_revision<0)) ||
      !Array.isArray(f.packages) || f.packages.length>200 || !f.packages.every(entry) ||
      new Set(f.packages.map(p=>p.id)).size!==f.packages.length) return null;
  return {feed_kind:f.feed_kind,reported_revision:f.reported_revision as number | undefined,packages:f.packages};
}
export function discoverySummary(data:unknown) {
  const packages=obj(data)?.packages;
  // Counting declared rows does not elevate them to verified rows. Validate
  // nested fields only for the source that the administrator actually opened.
  return Array.isArray(packages) && packages.length<=200 ? packages.length : undefined;
}

export default function PluginSourceDiscovery({value,snapshotRevision,source,initialGroup='all',entryId}:{value:unknown;snapshotRevision:number;source?:PluginSource;initialGroup?:CatalogFilter['group'];entryId?:string}) {
  const {t,i18n}=useTranslation();
  const [filter,setFilter]=useState<CatalogFilter>(() => ({...DEFAULT_CATALOG_FILTER,group:initialGroup}));
  const [openRelease,setOpenRelease]=useState('');
  const feed=useMemo(()=>parsePluginDiscovery(value),[value]);
  if(!feed) return <p role="status">{t('无法读取上游发现结果；不会把未知数据用于安装。')}</p>;
  const hasCustody=feed.packages.some(p=>p.releases.some(r=>officialTarget(source,feed.feed_kind,p,r)!==null));
  const english=i18n?.language?.startsWith('en');
  const rows=feed.packages.filter(p=>(!entryId || p.id === entryId) && matchesPluginCatalog(filter,p.family,[
    p.id,p.name,p.family,...p.releases.flatMap(r=>r.artifact?[r.release_ref,r.artifact.version]:[r.release_ref]),
  ]));
  return <>
    <h5>{t(KIND[feed.feed_kind])}</h5>
    <p className="form-hint">{hasCustody
      ? (english ? `Directory revision ${snapshotRevision} · ${feed.packages.length} entries. Only eligible official task packages support custody review.` : `目录快照 ${snapshotRevision} · ${feed.packages.length} 项，仅符合条件的官方任务原包可复核保管。`)
      : t('目录快照 {{revision}} · {{count}} 项，仅供发现，不能从此目录校验、安装或启用。',{revision:snapshotRevision,count:feed.packages.length})}
      {feed.reported_revision!==undefined && <> · {t('上游版本标记 {{revision}}',{revision:feed.reported_revision})}</>}
    </p>
    <PluginCatalogControls filter={filter} onChange={setFilter} searchLabel={t('筛选上游插件')} />
    {!rows.length && <p>{t('没有匹配的上游插件。')}</p>}
    <div className="plugin-center-entries">
      {rows.map(p=><details key={p.id} className="plugin-center-entry" open={entryId ? true : undefined}>
        <summary><strong>{p.name}</strong>{p.name!==p.id && <> · <code>{p.id}</code></>}{' '}
          <PluginCatalogCategory category={p.family} />{' '}<Badge tone={p.status==='listed_only'?'neutral':'warning'}>{t(STATE[p.status])}</Badge>
        </summary>
        {p.require_signed===true && <p className="form-hint">{hasCustody ? (english?'Publisher signature required; a directory entry is not verification.':'上游要求签名；目录声明不是验签结果。') : t('上游要求签名；此处未验签。')}</p>}
        {p.releases.length===0 ? <p>{t('暂无上游版本声明。')}</p> : <ul className="plugin-center-list">
          {p.releases.map((r,i)=>{
            const target=officialTarget(source,feed.feed_kind,p,r);
            const targetKey=target?JSON.stringify(target):'';
            return <li className="plugin-center-row" key={r.release_ref+':'+i}>
            <div className="plugin-center-row-main">
              <code>{r.release_ref}</code>{' '}{r.prerelease && <Badge tone="neutral">{t('预发布')}</Badge>}
              {r.artifact ? <div className="form-hint">{target ? (english?'Archive declared by the directory':'目录声明的原包') : t('上游声明的包（未下载）')} · <code>{r.artifact.version}</code> · {r.artifact.target} · {r.artifact.size} B
                <br/><code className="plugin-center-digest">{r.artifact.sha256}</code></div>
                : <p className="form-hint">{t('没有可识别的原包固定信息。')}</p>}
              {target && <><Button variant="outline" size="sm" aria-expanded={openRelease===targetKey}
                onClick={()=>setOpenRelease(openRelease===targetKey?'':targetKey)}>{english?'Manage package custody':'管理原包保管'}</Button>
                {openRelease===targetKey && <OfficialTaskCustody key={targetKey} target={target}/>}</>}
            </div>
          </li>;})}
        </ul>}
      </details>)}
    </div>
  </>;
}
