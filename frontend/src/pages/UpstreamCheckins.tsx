import FilterDisclosure from '../components/ui/FilterDisclosure';
import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import AsyncCheckinProgress, { type BatchMonitor } from '../components/AsyncCheckinProgress';
import CheckinBatch from '../components/CheckinBatch';
import CheckinRetainedHistory from '../components/CheckinRetainedHistory';
import PluginAccountCheckin, { fetchCheckinIndex, readCheckinSchedule } from '../components/PluginAccountCheckin';
import { Badge, Button, Card, Input, Select, SkeletonList } from '../components/ui';
import { checkinCapabilityStateLabel, checkinOccurrenceLabel, checkinVerificationLabel } from '../lib/pluginStatus';
import { CHECKIN_ACCOUNT_STATUSES, checkinAccountStatusHint, checkinAccountStatusLabel, deriveCheckinAccountStatus } from '../lib/checkinAccountStatus';

type Index = Awaited<ReturnType<typeof fetchCheckinIndex>>;
const OCCURRENCES = ['claimed', 'started', 'indeterminate', 'confirmed', 'rejected', 'captcha'] as const;

function CheckinScheduleBadge({ row, details = false }: { row: Index['accounts'][number]; details?: boolean }) {
  const { t } = useTranslation();
  const schedule = readCheckinSchedule(row);
  const labels = {
    legacy_active: t('自动签到已开启'),
    legacy_disabled: t('自动签到关闭'),
    window_active: t('每日签到时段已开启'),
    window_disabled: t('每日签到时段未启用。'),
    unconfigured: t('未配置'),
    unknown: t('签到计划状态未知'),
  };
  return <><Badge>{labels[schedule.state]}</Badge>
    {details && schedule.timezone && <span className="break-all">
      {schedule.cron && <><code>{schedule.cron}</code> · </>}{schedule.timezone}
    </span>}
  </>;
}

export default function UpstreamCheckins({ batchMonitor }: { batchMonitor?: BatchMonitor } = {}) {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const account = params.get('account');
  const batch = params.get('batch');
  const historyView = params.get('tab') === 'history';
  // The history list and its account drill-down use the same admin index.
  // The selected account component fetches its detail independently.
  const indexAccount = historyView ? null : account;
  const plansView = params.get('tab') === 'plans';
  const pinned = batch !== null && !account && !historyView && !plansView;
  const overviewLink = plansView ? '/channels/checkins?tab=plans' : historyView ? '/channels/checkins?tab=history' : '/channels/checkins';
  const [index, setIndex] = useState<Index | null>(null);
  const [mobile] = useState(() => !!window.matchMedia?.('(max-width: 767px)').matches);
  const [query, setQuery] = useState('');
  const [outcome, setOutcome] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [plugin, setPlugin] = useState('');
  const [failed, setFailed] = useState(false);
  const [generation, reload] = useState(0);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const selected = index?.accounts.find(row => row.account_id === account);
  const selectedAccountId = selected?.account_id;
  useEffect(() => {
    if (historyView && selectedAccountId) detailHeading.current?.focus();
  }, [historyView, selectedAccountId]);
  useEffect(() => {
    if (pinned) return;
    const controller = new AbortController();
    setFailed(false);
    setIndex(null);
    fetchCheckinIndex(controller.signal).then(value => {
      if (!controller.signal.aborted) setIndex(value);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [generation, indexAccount, pinned]);
  if (pinned) return <div className="space-y-4">
    <Link to="/channels/checkins">{t('返回上游签到总览')}</Link>
    <h1>{t('上游签到')}</h1>
    <AsyncCheckinProgress monitor={batchMonitor} batchId={batch}/>
  </div>;
  const plugins = [...new Set(index?.accounts.map(row => row.plugin_id))].sort();
  const activePlugin = plugins.includes(plugin) ? plugin : '';
  const filter = query.trim().toLowerCase();
  const visible = index?.accounts.filter(row =>
    (!activePlugin || row.plugin_id === activePlugin) &&
    (!filter || [row.account_id, row.plugin_id].some(value => value.toLowerCase().includes(filter))) &&
    (outcome === 'all' || (row.latest?.status ?? 'none') === outcome) &&
    (statusFilter === 'all' || deriveCheckinAccountStatus(row) === statusFilter)
  ) ?? [];
  const searchField = <Input type="search" label={t('按账号或插件搜索')} value={query} onChange={event => setQuery(event.target.value)} />;
  const accountFilters = (
    <div className={mobile ? 'grid gap-2' : 'grid gap-2 sm:grid-cols-2 lg:grid-cols-4'}>
      <Select label={t('按插件筛选')} value={activePlugin} onChange={event => setPlugin(event.target.value)}>
        <option value="">{t('全部插件')}</option>
        {plugins.map(id => <option key={id} value={id}>{id}</option>)}
      </Select>
      {!mobile && searchField}
      <Select label={t('最近一次签到状态')} value={outcome} onChange={event => setOutcome(event.target.value)}>
        <option value="all">{t('全部状态')}</option>
        <option value="none">{t('暂无签到历史。')}</option>
        {OCCURRENCES.map(status => <option key={status} value={status}>{checkinOccurrenceLabel(status, t)}</option>)}
      </Select>
      <Select label={t('签到处理状态')} value={statusFilter} onChange={event => setStatusFilter(event.target.value)}>
        <option value="all">{t('全部状态')}</option>
        {CHECKIN_ACCOUNT_STATUSES.map(status => <option key={status} value={status}>{checkinAccountStatusLabel(status, t)}</option>)}
      </Select>
    </div>
  );
  return <div className="space-y-4">
    <nav aria-label={t('供应渠道')}><Link to="/channels">{t('供应渠道')}</Link>
      {account && <> / <Link to={overviewLink}>{plansView ? t('签到计划') : historyView ? t('签到记录') : t('上游签到')}</Link></>}</nav>
    <h1>{t('上游签到')}</h1>
    {!account && <nav aria-label={t('签到视图')} className="flex flex-wrap gap-2">
      <Link className={`btn btn-sm ${historyView || plansView ? 'btn-outline' : 'btn-primary'}`} aria-current={!historyView && !plansView ? 'page' : undefined} to="/channels/checkins">{t('账号签到')}</Link>
      <Link className={`btn btn-sm ${plansView ? 'btn-primary' : 'btn-outline'}`} aria-current={plansView ? 'page' : undefined} to="/channels/checkins?tab=plans">{t('签到计划')}</Link>
      <Link className={`btn btn-sm ${historyView ? 'btn-primary' : 'btn-outline'}`} aria-current={historyView ? 'page' : undefined} to="/channels/checkins?tab=history">{t('签到记录')}</Link>
    </nav>}
    <p>{t('仅管理员管理上游账号的签到，与客户每日领额度签到完全分离。')}</p>
    <Button variant="outline" size="sm" onClick={() => reload(n => n + 1)}>{t('刷新')}</Button>
    {failed ? <p role="alert">{t('无法读取上游签到状态。')}</p> : !index ? <SkeletonList rows={2} /> : historyView && !account ? null :
      <Card>
        {!index.hostAvailable && <p role="status">{t('运行器未就绪：不会执行签到')}</p>}
        {account ? selected ? <>
          <h2 ref={detailHeading} tabIndex={historyView ? -1 : undefined}>{selected.plugin_id} · <code>{selected.account_id}</code></h2>
          <nav aria-label={t('返回')} className="flex flex-wrap gap-3 py-2">
            <Link className="underline" to={overviewLink}>{historyView ? t('返回签到记录') : t('返回上游签到总览')}</Link>
            <Link className="underline" to="/channels/checkins#batch-progress">{t('返回批次进度')}</Link>
            {batch && <Link className="underline" to={`/channels/checkins?batch=${encodeURIComponent(batch)}#batch-progress`}>{t('返回批次 {{id}}', { id: batch })}</Link>}
          </nav>
          <PluginAccountCheckin key={selected.account_id} accountId={selected.account_id} standalone showPlan={plansView} showHistory={historyView} hostAvailable={index.hostAvailable} />
        </> : <p role="alert">{t('未找到该上游账号。')}</p> :
        index.accounts.length === 0 ? <p>{t('暂无上游签到账号。')}</p> :
        plansView ? <ul className="divide-y">
          {index.accounts.map(row => <li key={row.account_id} className="flex flex-wrap items-center gap-3 py-3">
            <Link to={'?tab=plans&account=' + encodeURIComponent(row.account_id)} className="break-all underline">
              {row.plugin_id} · <code>{row.account_id}</code>
            </Link>
            <CheckinScheduleBadge row={row} details />
            {!row.account_active && <Badge>{t('已撤销')}</Badge>}
          </li>)}
        </ul> : <>
          {mobile ? (
            <FilterDisclosure
              primary={searchField}
              activeCount={[activePlugin, outcome !== 'all', statusFilter !== 'all'].filter(Boolean).length}
              onResetAdvanced={() => { setPlugin(''); setOutcome('all'); setStatusFilter('all'); }}
            >
              {accountFilters}
            </FilterDisclosure>
          ) : accountFilters}
          {visible.length === 0 && <p role="status">{t('没有匹配的上游账号。')}</p>}
          <AsyncCheckinProgress monitor={batchMonitor}/>
          <CheckinBatch accounts={index.accounts} visible={visible} monitor={batchMonitor}>{row => {
            const derived = deriveCheckinAccountStatus(row);
            const rawVisible = derived !== 'unsupported' && derived !== 'disabled';
            return <>
          <Link to={'?account=' + encodeURIComponent(row.account_id)} className="break-all underline">
            {row.plugin_id} · <code>{row.account_id}</code></Link>
          <Badge>{checkinAccountStatusLabel(derived, t)}</Badge>
          <span>{checkinAccountStatusHint(derived, t)}</span>
          <Badge>{checkinCapabilityStateLabel(row.capability.state, t)}</Badge>
          {!row.account_active && <Badge>{t('已撤销')}</Badge>}
          <CheckinScheduleBadge row={row} />
          {rawVisible && row.latest && <span>{row.latest.occurrence_day} · {checkinOccurrenceLabel(row.latest.status, t)}</span>}
          {rawVisible && row.latest?.verification && <span>{checkinVerificationLabel(row.latest.verification.outcome, t)}</span>}
        </>;}}</CheckinBatch>
        </>}
      </Card>}
    {/* Keep the read-only history and its loaded pages mounted across account drill-down. */}
    {historyView && <div hidden={!!account || failed || !index}>
      <Card>
        {index && !index.hostAvailable && <p role="status">{t('运行器未就绪：不会执行签到')}</p>}
        <CheckinRetainedHistory key={generation} plugins={plugins} visible={!account && !failed && !!index} />
      </Card>
    </div>}
  </div>;
}
