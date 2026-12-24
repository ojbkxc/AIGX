import {useEffect, useState} from 'react';
import {Link} from 'react-router-dom';
import {useTranslation} from 'react-i18next';
import {api} from '../../api';
import Button from '../../components/ui/Button';
import Skeleton from '../../components/ui/Skeleton';
import {parseChannelPage} from '../../lib/channel-page-result';
import {normalizeChannelSearch} from '../../lib/channel-filters';
import {NATIVE_CHANNEL_LIST, NATIVE_CHANNEL_TEMPLATE} from '../../lib/channelTemplateEntry';

const pageSize = 20;
type Rows = {page: number; search: string; rows: {id:string; name:string}[]; total:number};
export default function SavedApiPicker({query}: {query:string}) {
  const {t}=useTranslation();
  const search=normalizeChannelSearch(query);
  const [position,setPosition]=useState({search,page:1});
  const page=search===position.search ? position.page : 1;
  const [attempt,setAttempt]=useState(0);
  const [result,setResult]=useState<Rows|null>(null);
  const [error,setError]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    setResult(null); setError(false);
    const timeout=window.setTimeout(()=>{
      void api.listChannels({view:'page',kind:'key', sort:'name',search,page,page_size:pageSize},controller.signal).then(raw=>{
        if(controller.signal.aborted) return;
        const data=parseChannelPage(raw,page,pageSize);
        if(!data){setError(true);return;}
        setResult({page,search,total:data.total,rows:data.rows.map(({id,name})=>({id,name}))});
      },()=>{if(!controller.signal.aborted)setError(true);});
    },150);
    return ()=>{controller.abort();window.clearTimeout(timeout);};
  },[attempt,page,search]);
  const current=result && result.search===search && result.page===page ? result : null;
  return <section aria-label={t('供应商列表')}>
    <p><Link to={NATIVE_CHANNEL_TEMPLATE}>{t('添加供应商')}</Link></p>
    {error ? <p role="alert">{t('加载失败')} <Button size="xs" onClick={()=>setAttempt(a=>a+1)}>{t('重试')}</Button></p> :
      !current ? <Skeleton/> : <>
        {!current.rows.length && <p role="status">{t('没有匹配的提供商')}</p>}
        <ul className="pa-cards">{current.rows.map(({id,name})=><li key={id}>
          <Link className="pa-card" to={NATIVE_CHANNEL_LIST+'&'+new URLSearchParams({channel_id:id})}>{name || id}</Link>
        </li>)}</ul>
        {(page>1 || current.total>pageSize) && <div className="pa-login-actions">
          <Button size="xs" disabled={page===1} onClick={()=>setPosition({search,page:page-1})}>{t('上一页')}</Button>
          <span>{page} / {Math.max(1,Math.ceil(current.total/pageSize))}</span>
          <Button size="xs" disabled={page*pageSize>=current.total} onClick={()=>setPosition({search,page:page+1})}>{t('下一页')}</Button>
        </div>}
      </>}
  </section>;
}
