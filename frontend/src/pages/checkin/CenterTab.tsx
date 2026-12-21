import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Badge, Input, Select, StatCard } from '../../components/ui';
import FilterDisclosure from '../../components/ui/FilterDisclosure';
import AsyncCheckinProgress from '../../components/AsyncCheckinProgress';
import CheckinBatch from '../../components/CheckinBatch';
import { readCheckinSchedule } from '../../components/PluginAccountCheckin';
import type { BatchMonitor } from '../../api/checkinBatch';
import { checkinCapabilityStateLabel, checkinOccurrenceLabel, checkinVerificationLabel } from '../../lib/pluginStatus';
import {
  CHECKIN_ACCOUNT_STATUSES, checkinAccountStatusHint, checkinAccountStatusLabel, deriveCheckinAccountStatus,
} from '../../lib/checkinAccountStatus';
import type { CheckinAccount, CheckinIndex } from './CheckinCenterPage';

const OCCURRENCES = ['claimed', 'started', 'indeterminate', 'confirmed', 'rejected', 'captcha'] as const;

function accountLink(accountId: string, plugin: string): string {
  const query = new URLSearchParams();
  if (plugin !== 'all') query.set('plugin', plugin);
  query.set('account', accountId);
  return '/channels/checkins?' + query.toString();
}

function ScheduleBadge({ row }: { row: CheckinAccount }) {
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
  return <Badge>{labels[schedule.state]}</Badge>;
}

export default function CenterTab({ index, scoped, filter, monitor }: {
  index: CheckinIndex;
  scoped: CheckinAccount[];
  filter: string;
  monitor?: BatchMonitor;
}) {
  const { t } = useTranslation();
  const [mobile] = useState(() => !!window.matchMedia?.('(max-width: 767px)').matches);
  const [query, setQuery] = useState('');
  const [outcome, setOutcome] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');

  const filterText = query.trim().toLowerCase();
  const visible = scoped.filter(row =>
    (!filterText || [row.account_id, row.plugin_id].some(value => value.toLowerCase().includes(filterText))) &&
    (outcome === 'all' || (row.latest?.status ?? 'none') === outcome) &&
    (statusFilter === 'all' || deriveCheckinAccountStatus(row) === statusFilter)
  );

  const counts = {
    total: scoped.length,
    done: scoped.filter(row => deriveCheckinAccountStatus(row) === 'done').length,
    pending: scoped.filter(row => deriveCheckinAccountStatus(row) === 'pending').length,
    manual: scoped.filter(row => deriveCheckinAccountStatus(row) === 'manual').length,
  };

  const searchField = <Input type="search" label={t('按账号或插件搜索')} value={query}
    onChange={event => setQuery(event.target.value)} />;
  const advanced = <div className="checkin-filters">
    <Select label={t('最近一次签到状态')} value={outcome} onChange={event => setOutcome(event.target.value)}>
      <option value="all">{t('全部状态')}</option>
      <option value="none">{t('暂无签到历史。')}</option>
      {OCCURRENCES.map(status => <option key={status} value={status}>{checkinOccurrenceLabel(status, t)}</option>)}
    </Select>
    <Select label={t('签到处理状态')} value={statusFilter} onChange={event => setStatusFilter(event.target.value)}>
      <option value="all">{t('全部状态')}</option>
      {CHECKIN_ACCOUNT_STATUSES.map(status => <option key={status} value={status}>{checkinAccountStatusLabel(status, t)}</option>)}
    </Select>
  </div>;

  return <div className="checkin-center-tab space-y-4">
    {!index.hostAvailable && <p role="status" className="checkin-center-warn">{t('运行器未就绪：不会执行签到')}</p>}
    <div className="checkin-stats">
      <StatCard title={t('账号总数')} value={counts.total} />
      <StatCard title={t('已签')} value={counts.done} />
      <StatCard title={t('待签')} value={counts.pending} />
      <StatCard title={t('待人工处理')} value={counts.manual} />
    </div>
    <AsyncCheckinProgress monitor={monitor} />
    {mobile ? <FilterDisclosure primary={searchField}
      activeCount={[outcome !== 'all', statusFilter !== 'all'].filter(Boolean).length}
      onResetAdvanced={() => { setOutcome('all'); setStatusFilter('all'); }}>{advanced}</FilterDisclosure>
      : <div className="checkin-search-row">{searchField}{advanced}</div>}
    {visible.length === 0 ? <p role="status">{t('没有匹配的上游账号。')}</p>
      : <CheckinBatch accounts={scoped} visible={visible} monitor={monitor}>{row => {
        const derived = deriveCheckinAccountStatus(row);
        const rawVisible = derived !== 'unsupported' && derived !== 'disabled';
        return <>
          <Link to={accountLink(row.account_id, filter)} className="break-all underline">
            {row.plugin_id} · <code>{row.account_id}</code></Link>
          <Badge>{checkinAccountStatusLabel(derived, t)}</Badge>
          <span>{checkinAccountStatusHint(derived, t)}</span>
          <Badge>{checkinCapabilityStateLabel(row.capability.state, t)}</Badge>
          {!row.account_active && <Badge>{t('已撤销')}</Badge>}
          <ScheduleBadge row={row} />
          {rawVisible && row.latest && <span>{row.latest.occurrence_day} · {checkinOccurrenceLabel(row.latest.status, t)}</span>}
          {rawVisible && row.latest?.verification && <span>{checkinVerificationLabel(row.latest.verification.outcome, t)}</span>}
        </>;
      }}</CheckinBatch>}
  </div>;
}
