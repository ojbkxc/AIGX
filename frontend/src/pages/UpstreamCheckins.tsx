import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import PluginAccountCheckin, { fetchCheckinIndex } from '../components/PluginAccountCheckin';
import { Badge, Button, Card, SkeletonList } from '../components/ui';
import { checkinCapabilityStateLabel, checkinOccurrenceLabel } from '../lib/pluginStatus';

type Index = Awaited<ReturnType<typeof fetchCheckinIndex>>;
export default function UpstreamCheckins() {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const account = params.get('account');
  const [index, setIndex] = useState<Index | null>(null);
  const [failed, setFailed] = useState(false);
  const [generation, reload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    setIndex(null);
    fetchCheckinIndex(controller.signal).then(value => {
      if (!controller.signal.aborted) setIndex(value);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [generation, account]);
  const selected = index?.accounts.find(row => row.account_id === account);
  return <div className="space-y-4">
    <nav aria-label={t('供应渠道')}><Link to="/channels">{t('供应渠道')}</Link>
      {account && <> / <Link to="/channels/checkins">{t('上游签到')}</Link></>}</nav>
    <h1>{t('上游签到')}</h1>
    <p>{t('仅管理员管理上游账号的签到，与客户每日领额度签到完全分离。')}</p>
    <Button variant="outline" size="sm" onClick={() => reload(n => n + 1)}>{t('刷新')}</Button>
    {failed ? <p role="alert">{t('无法读取上游签到状态。')}</p> : !index ? <SkeletonList rows={2} /> :
      <Card>
        {!index.hostAvailable && <p role="status">{t('运行器未就绪：不会执行签到')}</p>}
        {account ? selected ? <>
          <h2>{selected.plugin_id} · <code>{selected.account_id}</code></h2>
          <PluginAccountCheckin key={selected.account_id} accountId={selected.account_id} standalone hostAvailable={index.hostAvailable} />
        </> : <p role="alert">{t('未找到该上游账号。')}</p> :
        index.accounts.length === 0 ? <p>{t('暂无上游签到账号。')}</p> :
        <ul className="divide-y">{index.accounts.map(row => <li key={row.account_id} className="flex flex-wrap items-center gap-2 py-3">
          <Link to={'?account=' + encodeURIComponent(row.account_id)} className="break-all underline">
            {row.plugin_id} · <code>{row.account_id}</code></Link>
          <Badge>{checkinCapabilityStateLabel(row.capability.state, t)}</Badge>
          <span>{row.plan.auto_enabled ? t('自动签到已开启') : t('自动签到关闭')}</span>
          {row.latest && <span>{row.latest.occurrence_day} · {checkinOccurrenceLabel(row.latest.status, t)}</span>}
        </li>)}</ul>}
      </Card>}
  </div>;
}
