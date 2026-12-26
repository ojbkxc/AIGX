import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Badge, Button, EmptyState, Input, Select, Switch } from '../../components/ui';
import FilterDisclosure from '../../components/ui/FilterDisclosure';
import PluginIcon from '../../components/plugins/PluginIcon';
import AsyncCheckinProgress from '../../components/AsyncCheckinProgress';
import CheckinBatch from '../../components/CheckinBatch';
import { readCheckinSchedule, requestCheckin, runMessage, updateCheckinParticipation } from '../../components/PluginAccountCheckin';
import type { BatchMonitor } from '../../api/checkinBatch';
import {
  CLIENT_PAGE_SIZES, TablePaginationFooter, usePageSize,
} from '../../components/ui/TableShell';
import { tablePageSizeKey } from '../../lib/storage-keys';
import { CHECKIN_ACCOUNT_STATUSES, checkinAccountStatusHint, checkinAccountStatusLabel, deriveDailyCheckinStatus } from '../../lib/checkinAccountStatus';
import { checkinCapabilityStateLabel, checkinOccurrenceLabel, checkinVerificationLabel } from '../../lib/pluginStatus';
import { participates, type CheckinAccount, type CheckinIndex } from './types';
import { accountIsDone, accountStatusTone, formatShort, byStatus, useCheckinMobile, type StatusFilter } from './shared';

const OCCURRENCES = ['claimed', 'started', 'indeterminate', 'confirmed', 'rejected', 'captcha'] as const;

function accountHref(accountId: string, plugin: string): string {
  const query = new URLSearchParams();
  if (plugin) query.set('plugin', plugin);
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

/** 参与签到开关：关闭后跳过定时与批量，仍可手动单签（照 A2A checkinEnabled 开关）。 */
function ParticipationSwitch({ row, onChanged, disabled }: {
  row: CheckinAccount;
  onChanged?: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const enabled = participates(row);
  const toggle = async (next: boolean) => {
    if (busy) return;
    const controller = new AbortController();
    setBusy(true);
    setNotice('');
    try {
      await updateCheckinParticipation(controller.signal, row.account_id, row.account_revision, next);
      onChanged?.();
    } catch {
      if (!controller.signal.aborted) setNotice(t('切换未确认，请刷新后核对。'));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  return <span className="ck-participation">
    <Switch
      checked={enabled}
      disabled={busy || disabled}
      ariaLabel={t('{{name}}参与签到开关', { name: row.current_display_name ?? row.plugin_id })}
      title={t('关闭后跳过定时与全部签到，仍可手动单签')}
      onChange={(next) => void toggle(next)}
    />
    {notice && <span role="alert" className="ck-account-time">{notice}</span>}
  </span>;
}

export function inlineRunNotice(data: Record<string, unknown>, t: (key: string, opts?: Record<string, unknown>) => string): string {
  const outcome = typeof data.outcome === 'string' ? data.outcome : '';
  const checkedIn = data.checked_in === true;
  const reason = typeof data.reason === 'string' && data.reason ? data.reason : null;
  const base = runMessage({ outcome, checked_in: checkedIn, reason }, (key) => t(key));
  if (reason && reason !== 'provider_account_unavailable') {
    return `${base} · ${t('原因：{{reason}}', { reason })}`;
  }
  return base;
}

function InlineRunButton({ row, hostAvailable, done, onChanged }: {
  row: CheckinAccount;
  hostAvailable: boolean;
  done: boolean;
  onChanged?: () => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const canRun = hostAvailable && row.account_active && row.capability.state === 'supported';

  const run = async () => {
    if (!canRun || busy) return;
    const controller = new AbortController();
    setBusy(true);
    setNotice('');
    try {
      const data = await requestCheckin(
        controller.signal,
        `/api/plugins/checkins/accounts/${encodeURIComponent(row.account_id)}/run`,
        { expected_account_revision: row.account_revision },
      );
      if (controller.signal.aborted) return;
      setNotice(inlineRunNotice(data, t));
      onChanged?.();
    } catch (error) {
      if (controller.signal.aborted) return;
      const status = error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined;
      setNotice(status === 409 ? t('账号或状态已变化，请刷新后核对。') : t('签到结果未确认，请刷新后核对。'));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  return <span className="ck-inline-run">
    <Button
      size="xs"
      variant={done ? 'ghost' : 'outline'}
      loading={busy}
      disabled={!canRun || busy}
      onClick={() => void run()}
    >
      {done ? t('已签') : t('签到')}
    </Button>
    {notice && <span role="status" className="ck-account-time">{notice}</span>}
  </span>;
}

function AccountLine({ row, plugin, hostAvailable, onChanged }: {
  row: CheckinAccount;
  plugin: string;
  hostAvailable: boolean;
  onChanged?: () => void;
}) {
  const { t } = useTranslation();
  const derived = deriveDailyCheckinStatus(row);
  const rawVisible = derived !== 'unsupported' && derived !== 'disabled';
  const tone = accountStatusTone(derived);
  const needsAuthAttention = derived === 'failed' || derived === 'manual' || derived === 'disabled' || !row.account_active;
  return <div className="ck-account-line">
    <PluginIcon pluginId={row.plugin_id} label={row.account_label || row.plugin_id} size={20} />
    <Link to={accountHref(row.account_id, plugin)} className="ck-account-name break-all underline">
      {row.current_display_name && <>{row.current_display_name} · </>}{row.plugin_id} · <code>{row.account_id}</code>

    </Link>
    <span className="ck-account-hint" title={row.today ? `${row.today.day} · ${row.plan.timezone}` : undefined}>{checkinAccountStatusHint(derived, t)}</span>
    <Badge>{checkinCapabilityStateLabel(row.capability.state, t)}</Badge>
    {!row.account_active && <Badge>{t('已撤销')}</Badge>}
    <ScheduleBadge row={row} />
    {rawVisible && row.today?.occurrence && <span className="ck-account-time">{formatShort(row.today.occurrence.claimed_utc_ms)} · {checkinOccurrenceLabel(row.today.occurrence.status, t)}</span>}
    {rawVisible && row.today?.occurrence?.verification && <span className="ck-account-time">{checkinVerificationLabel(row.today.occurrence.verification.outcome, t)}</span>}
    <Badge tone={tone === 'success' ? 'success' : tone === 'destructive' ? 'danger' : tone === 'warning' ? 'warning' : 'neutral'}>
      {checkinAccountStatusLabel(derived, t)}
    </Badge>
    <InlineRunButton row={row} hostAvailable={hostAvailable} done={derived === 'done'} onChanged={onChanged} />
    {needsAuthAttention && <Link className="ck-schedule-edit underline" to={`/channels?tab=provider-accounts&account=${encodeURIComponent(row.account_id)}`}>
      {t('前往账号授权/详情')}
    </Link>}
    {onChanged && <ParticipationSwitch row={row} onChanged={onChanged} />}
  </div>;
}

/** 「签到中心 → 每日签到」右栏主体（照 A2A daily 档：状态筛选 + 账号列表 + 全部签到批量）。 */
export default function CenterTab({ index, scoped, filter, monitor, onChanged }: {
  index: CheckinIndex;
  scoped: CheckinAccount[];
  filter: string;
  monitor?: BatchMonitor;
  /** 参与签到切换后刷新索引。 */
  onChanged?: () => void;
}) {
  const { t } = useTranslation();
  const mobile = useCheckinMobile();
  const [searchParams, setSearchParams] = useSearchParams();
  const initStatus = searchParams.get('cstatus');
  const [query, setQuery] = useState(() => searchParams.get('q') ?? '');
  const [outcome, setOutcome] = useState(() => searchParams.get('coutcome') ?? 'all');
  const [status, setStatus] = useState<StatusFilter>(() => initStatus === 'done' || initStatus === 'pending' ? initStatus : 'all');
  const [statusFilter, setStatusFilter] = useState(() => searchParams.get('cf') ?? 'all');
  const syncFilterUrl = (patch: Record<string, string | null>) => {
    setSearchParams(prev => {
      const next = new URLSearchParams(prev);
      for (const [k, v] of Object.entries(patch)) {
        if (!v || v === 'all') next.delete(k); else next.set(k, v);
      }
      return next;
    }, { replace: true });
  };
  // 每日签到账号列表分页（照 A2A useClientPaging('checkin-daily')）。
  const [pageSize, setPageSize] = usePageSize(tablePageSizeKey('checkin'), CLIENT_PAGE_SIZES, 50);
  const [page, setPage] = useState(1);
  const hasActiveFilters = Boolean(query.trim()) || outcome !== 'all' || status !== 'all' || statusFilter !== 'all';
  const resetFilters = () => {
    setQuery('');
    setOutcome('all');
    setStatus('all');
    setStatusFilter('all');
    setPage(1);
    syncFilterUrl({ q: null, coutcome: null, cstatus: null, cf: null });
  };

  const total = scoped.length;
  const done = scoped.filter(accountIsDone).length;
  const filterText = query.trim().toLowerCase();
  const searched = scoped.filter(row =>
    (!filterText || [row.account_id, row.plugin_id, row.current_display_name].some(value => value?.toLowerCase().includes(filterText))) &&
    (outcome === 'all' || (row.today?.occurrence?.status ?? 'none') === outcome)
  );
  const visible = byStatus(searched, status, accountIsDone)
    .filter(row => statusFilter === 'all' || deriveDailyCheckinStatus(row) === statusFilter);

  // 分页切片：'all' 视为全量；越界钳回最后一页（照 TablePaginationFooter 口径）。
  const effectiveSize = pageSize === 'all' ? Math.max(1, visible.length) : pageSize;
  const pageCount = Math.max(1, Math.ceil(visible.length / effectiveSize));
  const pageNo = Math.min(page, pageCount);
  const pageStart = (pageNo - 1) * effectiveSize;
  const paged = pageSize === 'all' ? visible : visible.slice(pageStart, pageStart + effectiveSize);

  const searchField = <Input type="search" label={t('按账号或插件搜索')} value={query}
    onChange={event => { setQuery(event.target.value); setPage(1); syncFilterUrl({ q: event.target.value }); }} />;
  const advanced = <div className="ck-filters">
    <Select label={t('最近一次签到状态')} value={outcome}
      onChange={event => { setOutcome(event.target.value); setPage(1); syncFilterUrl({ coutcome: event.target.value }); }}>
      <option value="all">{t('全部状态')}</option>
      <option value="none">{t('暂无签到历史。')}</option>
      {OCCURRENCES.map(value => <option key={value} value={value}>{checkinOccurrenceLabel(value, t)}</option>)}
    </Select>
    <Select label={t('签到处理状态')} value={statusFilter}
      onChange={event => { setStatusFilter(event.target.value); setPage(1); syncFilterUrl({ cf: event.target.value }); }}>
      <option value="all">{t('全部状态')}</option>
      {CHECKIN_ACCOUNT_STATUSES.map(value => <option key={value} value={value}>{checkinAccountStatusLabel(value, t)}</option>)}
    </Select>
  </div>;

  return <section className="ck-task-panel" aria-label={t('每日签到')}>
    <header className="ck-task-head">
      <div>
        <h2>{t('每日签到')}</h2>
        <span className="ck-task-summary">{total > 0 ? t('{{done}} / {{total}} 个账号今日已签', { done, total }) : t('今天没有需要签到的账号')}</span>
      </div>
      <div className="ck-segmented" role="group" aria-label={t('按签到状态筛选')}>
        {(['all', 'done', 'pending'] as const).map(value => <button key={value} type="button"
          aria-pressed={status === value} onClick={() => { setStatus(value); setPage(1); syncFilterUrl({ cstatus: value }); }}>
          {value === 'all' ? `${t('全部')} ${total}` : value === 'done' ? `${t('已签到')} ${done}` : `${t('未签到')} ${total - done}`}
        </button>)}
      </div>
    </header>
    {!index.hostAvailable && <p role="status" className="ck-warn">{t('运行器未就绪：不会执行签到')}</p>}
    <AsyncCheckinProgress monitor={monitor} onSettled={() => onChanged?.()} />
    {mobile ? <FilterDisclosure primary={searchField}
      activeCount={[outcome !== 'all', statusFilter !== 'all'].filter(Boolean).length}
      onResetAdvanced={() => { setOutcome('all'); setStatusFilter('all'); setPage(1); syncFilterUrl({ coutcome: null, cf: null }); }}>{advanced}</FilterDisclosure>
      : <div className="ck-search-row">{searchField}{advanced}</div>}
    {visible.length === 0
      ? <EmptyState
          message={status === 'done' ? t('今天还没有账号签到，切到「全部」看看哪些还没签。') : t('没有匹配的上游账号。')}
          action={hasActiveFilters ? <Button size="sm" variant="outline" onClick={resetFilters}>{t('重置筛选')}</Button> : undefined}
        />
      : <CheckinBatch accounts={scoped} visible={paged} monitor={monitor} pluginContext={filter} tabContext="center">{row => <AccountLine row={row} plugin={filter} hostAvailable={index.hostAvailable} onChanged={onChanged} />}</CheckinBatch>}
    {visible.length > 0 && (pageSize !== 'all' || visible.length > effectiveSize) && <TablePaginationFooter
      total={visible.length} page={pageNo} totalPages={pageCount} size={pageSize}
      onSizeChange={(n) => { setPageSize(n); setPage(1); }} onPageChange={setPage} />}
    <footer className="ck-task-foot">{t('单账号签到不受范围限制')}</footer>
  </section>;
}
