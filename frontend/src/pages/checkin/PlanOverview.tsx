import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Input, Select } from '../../components/ui';
import { getCheckinPlanOverview, type OverviewGroup, type PlanOverview as Snapshot } from '../../api/checkinPlanOverview';
import { registryWorkbenchHref } from '../../lib/registryCheckinNavigation';
import { checkinSnapshotName } from '../../api/checkinRegistry';
import type { CheckinIndex } from './types';
import { formatTime } from './shared';

type Load = { index: CheckinIndex; scope: string } & ({ kind: 'loading' | 'error' } | { kind: 'ready'; data: Snapshot });
const clock = (minutes: number) => String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0');

export default function PlanOverview({ index, scope }: { index: CheckinIndex; scope: string }) {
  const { t, i18n } = useTranslation();
  const [load, setLoad] = useState<Load | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [limit, setLimit] = useState(25);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), [index, scope]);
  const current = load?.index === index && load.scope === scope ? load : null;
  const read = () => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setLoad({ index, scope, kind: 'loading' });
    getCheckinPlanOverview(controller.signal).then(data => {
      if (!controller.signal.aborted) setLoad({ index, scope, kind: 'ready', data });
    }, () => {
      if (!controller.signal.aborted) setLoad({ index, scope, kind: 'error' });
    });
  };
  const registryIndex = useMemo(() => new Map(index.registryAccounts?.map(row => [row.provider_account_id, row])), [index.registryAccounts]);
  const accountLabel = (a: OverviewGroup['accounts'][number]) =>
    a.registry_account ? checkinSnapshotName(a.registry_account, registryIndex.get(a.registry_account.provider_account_id)) : a.account_id;
  const labels = {
    cron: t('签到计划（Cron）'), calendar_window: t('每日签到时段'), not_configured: t('未配置账号计划'),
    unknown: t('签到计划状态未知'), not_linked: t('未关联签到记录'), binding_mismatch: t('无法确认签到关联'),
  };
  const relations = {
    matches: t('与平台计划一致'), differs: t('与平台计划不同'), calendar_window: t('优先使用账号签到时段'),
    not_configured: labels.not_configured, unknown: labels.unknown, not_linked: labels.not_linked,
    binding_mismatch: labels.binding_mismatch, no_platform: t('无平台级计划'),
  };
  const plugins = current?.kind === 'ready' ? current.data.plugins.filter(p => !scope || p.plugin_id === scope) : [];
  const snapshotValid = (plugin: string, a: OverviewGroup['accounts'][number]) => {
    if (!a.account_id || a.plan_revision === null) return false;
    const matches = index.accounts.filter(row => row.account_id === a.account_id && row.plugin_id === plugin);
    if (matches.length !== 1 || !matches[0].account_active) return false;
    const reg = a.registry_account;
    if (!reg) return true;
    const rows = index.registryAccounts?.filter(row => row.provider_account_id === reg.provider_account_id) ?? [];
    return rows.length === 1 && reg.status === 'active' && rows[0].status === 'active' && rows[0].binding_state === 'linked'
      && rows[0].plugin_id === plugin && rows[0].checkin_account_id === a.account_id && rows[0].tenant_id === reg.tenant_id
      && rows[0].provider === reg.provider && rows[0].generation === reg.generation && rows[0].revision === reg.revision;
  };
  const matched = plugins.flatMap(p => p.groups.map((g, n) => ({
    key: p.plugin_id + ':' + n, plugin: p.plugin_id, platform: p.platform_schedule, group: g,
    accounts: g.accounts.filter(a => {
      const term = query.trim().toLowerCase();
      const found = !term || [p.plugin_id, accountLabel(a), a.account_id, a.registry_account?.provider_account_id]
        .some(v => v?.toLowerCase().includes(term));
      return found && (filter === 'all' || (filter === 'differs' ? a.platform_relation === 'differs' || a.platform_relation === 'calendar_window'
        : filter === g.kind));
    })
  })).filter(g => g.accounts.length));
  return <section aria-label={t('实际账号计划总览')} className="ck-platform-detail">
    <div className="ck-platform-actions">
      <Button size="sm" variant="outline" aria-expanded={!!current} onClick={() => {
        if (current) { pending.current?.abort(); setLoad(null); }
        else { setQuery(''); setFilter('all'); setLimit(25); read(); }
      }}>{t('实际账号计划总览')}</Button>
      {current && current.kind !== 'loading' && <Button size="xs" variant="ghost" onClick={read}>{t('重新读取')}</Button>}
    </div>
    <p className="ck-task-lead">{t('查看不同账号独立保存的签到计划及冲突。每个插件仍仅有一个平台级计划；此总览不会创建、启用或执行任何计划。')}</p>
    {current?.kind === 'loading' && <p role="status">{t('加载中…')}</p>}
    {current?.kind === 'error' && <p role="alert">{t('无法读取实际账号计划总览，服务器可能尚不支持。')}</p>}
    {current?.kind === 'ready' && <>
      <p className="ck-account-time">{t('读取于 {{time}}', { time: formatTime(current.data.as_of_utc_ms, i18n?.language) })}</p>
      {!current.data.master_enabled && <Badge>{t('自动执行已暂停')}</Badge>}
      <div className="ck-platform-actions">
        <Input label={t('搜索插件账号')} type="search" value={query} onChange={e => { setQuery(e.target.value); setLimit(25); }} />
        <Select label={t('计划状态')} value={filter} onChange={e => { setFilter(e.target.value); setLimit(25); }}>
          <option value="all">{t('全部')}</option>
          <option value="differs">{t('与平台计划不同或时段优先')}</option>
          {Object.entries(labels).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
        </Select>
      </div>
      {filter === 'all' && !query.trim() && plugins.filter(p => !p.groups.length && p.platform_schedule).map(p =>
        <p key={p.plugin_id} className="ck-account-time"><strong>{p.plugin_id}</strong> · {t('该平台暂无账号。')}</p>)}
      {matched.length === 0 && <p>{t('没有匹配的上游账号。')}</p>}
      <ul className="ck-platform-list">{matched.slice(0, limit).map(({ key, plugin, platform, group, accounts }) => <li key={key} className="ck-platform-card">
        <div className="ck-platform-head">
          <strong className="break-all">{plugin}</strong>
          <Badge>{labels[group.kind]}</Badge>
          {group.cron && <code>{group.cron}</code>}
          {group.window && <code>{clock(group.window.start_minute)}–{clock(group.window.end_minute)}</code>}
          {group.timezone && <span>{group.timezone}</span>}
          {group.auto_enabled !== null && <Badge>{group.auto_enabled ? t('已启用') : t('已关闭')}</Badge>}
          <span>{t('{{n}} 个账号', { n: accounts.length })}</span>
        </div>
        <p className="ck-account-time">{platform
          ? <>{t('平台级计划')}：<code>{platform.cron}</code> · {platform.timezone} · {platform.enabled ? t('已启用') : t('已关闭')}</>
          : relations.no_platform}</p>
        <details className="ck-schedule-rest" open={accounts.length <= 3 ? true : undefined}>
          <summary>{t('账号范围')}</summary>
          <ul className="ck-schedule-list">{accounts.map(a => <li key={a.registry_account?.provider_account_id ?? a.account_id} className="ck-schedule-line">
            <strong className="break-all">{accountLabel(a)}</strong>
            {a.registry_account && accountLabel(a) !== a.registry_account.provider_account_id && <code className="break-all">{a.registry_account.provider_account_id}</code>}
            <Badge tone={a.platform_relation === 'differs' || a.platform_relation === 'calendar_window' ? 'warning' : 'neutral'}>{relations[a.platform_relation]}</Badge>
            {a.plan_revision !== null && <small>rev {a.plan_revision}</small>}
            {snapshotValid(plugin, a) && <Link className="underline" to={'/channels/checkins?' + new URLSearchParams({
              tab: 'schedule', plugin, account: a.account_id!,
            })}>{t('编辑账号签到计划')}</Link>}
            {a.registry_account && <Link className="underline" to={registryWorkbenchHref({
              id: a.registry_account.provider_account_id, tenant_id: a.registry_account.tenant_id,
              provider: a.registry_account.provider, generation: a.registry_account.generation,
            })}>{t('前往账号页')}</Link>}
          </li>)}</ul>
        </details>
      </li>)}</ul>
      {matched.length > limit && <Button size="sm" variant="outline" onClick={() => setLimit(n => n + 25)}>{t('加载更多')}</Button>}
    </>}
  </section>;
}
