import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import CheckinBatch from '../components/CheckinBatch';
import CheckinRetainedHistory from '../components/CheckinRetainedHistory';
import PluginAccountCheckin, { fetchCheckinIndex } from '../components/PluginAccountCheckin';
import { Badge, Button, Card, Input, Select, SkeletonList } from '../components/ui';
import { checkinCapabilityStateLabel, checkinOccurrenceLabel, checkinVerificationLabel } from '../lib/pluginStatus';

type Index = Awaited<ReturnType<typeof fetchCheckinIndex>>;
const OCCURRENCES = ['claimed', 'started', 'indeterminate', 'confirmed', 'rejected'] as const;

export default function UpstreamCheckins() {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const account = params.get('account');
  const [index, setIndex] = useState<Index | null>(null);
  const [query, setQuery] = useState('');
  const [outcome, setOutcome] = useState('all');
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
  const filter = query.trim().toLowerCase();
  const visible = index?.accounts.filter(row =>
    (!filter || [row.account_id, row.plugin_id].some(value => value.toLowerCase().includes(filter))) &&
    (outcome === 'all' || (row.latest?.status ?? 'none') === outcome)
  ) ?? [];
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
        <>
          <CheckinRetainedHistory plugins={[...new Set(index.accounts.map(row => row.plugin_id))].sort()} />
          <div className="grid gap-2 sm:grid-cols-2">
            <Input type="search" label={t('按账号或插件搜索')} value={query} onChange={event => setQuery(event.target.value)} />
            <Select label={t('最近一次签到状态')} value={outcome} onChange={event => setOutcome(event.target.value)}>
              <option value="all">{t('全部状态')}</option>
              <option value="none">{t('暂无签到历史。')}</option>
              {OCCURRENCES.map(status => <option key={status} value={status}>{checkinOccurrenceLabel(status, t)}</option>)}
            </Select>
          </div>
          {visible.length === 0 && <p role="status">{t('没有匹配的上游账号。')}</p>}
          <CheckinBatch accounts={index.accounts} visible={visible}>{row => <>
          <Link to={'?account=' + encodeURIComponent(row.account_id)} className="break-all underline">
            {row.plugin_id} · <code>{row.account_id}</code></Link>
          <Badge>{checkinCapabilityStateLabel(row.capability.state, t)}</Badge>
          {!row.account_active && <Badge>{t('已撤销')}</Badge>}
          <span>{row.plan.auto_enabled ? t('自动签到已开启') : t('自动签到关闭')}</span>
          {row.latest && <span>{row.latest.occurrence_day} · {checkinOccurrenceLabel(row.latest.status, t)}</span>}
          {row.latest?.verification && <span>{checkinVerificationLabel(row.latest.verification.outcome, t)}</span>}
        </>}</CheckinBatch>
        </>}
      </Card>}
  </div>;
}
