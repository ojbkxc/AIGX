import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { getPlatformPlanCoverage, type PlanCoverageRow, type PlatformSchedule } from '../../api/checkinPlatform';
import { Badge, Button, Input } from '../../components/ui';
import { registryWorkbenchHref } from '../../lib/registryCheckinNavigation';
import { checkinSnapshotName } from '../../api/checkinRegistry';
import type { CheckinIndex } from './types';

type Preview = { index: CheckinIndex } & (
  | { kind: 'loading' | 'error' }
  | { kind: 'ready'; rows: PlanCoverageRow[] }
);

/** An explicit read of stored configuration, not an enrollment, plan write,
 * live provider check or promise that the next check-in will execute. */
export default function PlatformPlanCoverage({ schedule, index }: { schedule: PlatformSchedule; index: CheckinIndex }) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(25);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), [index]);
  const read = () => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setPreview({ index, kind: 'loading' });
    getPlatformPlanCoverage(controller.signal, schedule).then(rows => {
      if (!controller.signal.aborted) setPreview({ index, kind: 'ready', rows });
    }, () => {
      if (!controller.signal.aborted) setPreview({ index, kind: 'error' });
    });
  };
  const current = preview?.index === index ? preview : null;
  const enrollmentIds = useMemo(() => new Set(index.accounts.filter(row =>
    row.account_active && row.plugin_id === schedule.plugin_id).map(row => row.account_id)), [index.accounts, schedule.plugin_id]);
  const registryIndex = useMemo(() => new Map(index.registryAccounts?.map(row => [row.provider_account_id, row])), [index.registryAccounts]);
  const states = {
    matches: t('与平台计划一致'), differs: t('与平台计划不同'), not_configured: t('未配置账号计划'),
    unknown: t('签到计划状态未知'), not_linked: t('未关联签到记录'), binding_mismatch: t('无法确认签到关联'),
    calendar_window: t('优先使用账号签到时段'),
  };
  const rowName = (row: PlanCoverageRow) => row.registry_account
    ? checkinSnapshotName(row.registry_account, registryIndex.get(row.registry_account.provider_account_id)) : undefined;
  const term = search.trim().toLowerCase();
  const matches = current?.kind === 'ready' ? current.rows.filter(row =>
    !term || [row.account_id, rowName(row), row.registry_account?.provider_account_id]
      .some(value => value?.toLowerCase().includes(term))) : [];
  return <div className="ck-platform-detail">
    <Button size="xs" variant="outline" aria-expanded={!!current} onClick={() => {
      if (current) { pending.current?.abort(); setPreview(null); }
      else { setLimit(25); setSearch(''); read(); }
    }}>{t('账号计划覆盖')}</Button>
    {current && <section aria-label={t('账号计划覆盖')}>
      <p className="ck-task-lead">{t('这里比较当前保存的配置。一致不代表由平台写入，也不代表会实际执行签到。')}</p>
      {current.kind === 'loading' ? <p role="status">{t('加载中…')}</p>
        : current.kind === 'error' ? <p role="alert">{t('无法核对账号计划覆盖。请刷新后重试。')}</p> : null}
      {current.kind !== 'loading' && <Button size="xs" variant="ghost" onClick={read}>{t('重新读取')}</Button>}
      {current.kind === 'ready' && <>
        <Input type="search" label={t('搜索插件账号')} value={search} onChange={e => { setSearch(e.target.value); setLimit(25); }} />
        {!matches.length ? <p>{t('没有匹配的上游账号。')}</p> :
          <ul className="ck-schedule-list">{matches.slice(0, limit).map(row => {
            const reg = row.registry_account, id = row.account_id;
            const indexed = reg && registryIndex.get(reg.provider_account_id);
            const exactRegistry = !reg || (reg.status === 'active' && indexed?.status === 'active'
              && indexed.plugin_id === schedule.plugin_id && indexed.tenant_id === reg.tenant_id
              && indexed.provider === reg.provider && indexed.generation === reg.generation && indexed.revision === reg.revision
              && indexed.binding_state === 'linked' && indexed.checkin_account_id === id);
            const canEdit = id && enrollmentIds.has(id) && row.state !== 'unknown' && exactRegistry;
            return <li key={reg ? 'registry:' + reg.provider_account_id : 'enrollment:' + id} className="ck-schedule-line">
              {reg && rowName(row) !== reg.provider_account_id && <strong className="break-all">{rowName(row)}</strong>}
              <code className="ck-schedule-name break-all">{reg?.provider_account_id ?? id}</code>
              <Badge tone={row.state === 'matches' ? 'success' : 'neutral'}>{states[row.state]}</Badge>
              {row.saved_plan && <span className="ck-account-time break-all">
                <code>{row.saved_plan.cron}</code> · {row.saved_plan.timezone} · {row.saved_plan.auto_enabled ? t('已启用') : t('已关闭')}
              </span>}
              {canEdit && <Link className="underline" to={'/channels/checkins?' + new URLSearchParams({
                tab: 'schedule', plugin: schedule.plugin_id, account: id,
              })}>{t('编辑账号签到计划')}</Link>}
              {reg && <Link className="underline" to={registryWorkbenchHref({
                id: reg.provider_account_id, tenant_id: reg.tenant_id, provider: reg.provider, generation: reg.generation,
              })}>{t('前往账号页')}</Link>}
            </li>;
          })}</ul>}
        {matches.length > limit && <Button size="xs" variant="outline" onClick={() => setLimit(n => n + 25)}>{t('加载更多')}</Button>}
      </>}
    </section>}
  </div>;
}
