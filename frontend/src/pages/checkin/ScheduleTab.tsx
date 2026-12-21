import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Badge, EmptyState } from '../../components/ui';
import { readCheckinSchedule } from '../../components/PluginAccountCheckin';
import { checkinCapabilityStateLabel } from '../../lib/pluginStatus';
import type { CheckinAccount, CheckinIndex } from './types';
import { formatTime } from './shared';

type ScheduleState = ReturnType<typeof readCheckinSchedule>;

function accountHref(accountId: string): string {
  const query = new URLSearchParams({ tab: 'schedule', account: accountId });
  return '/channels/checkins?' + query.toString();
}

const ENABLED_STATES: ReadonlyArray<ScheduleState['state']> = ['legacy_active', 'window_active'];

function stateLabel(state: ScheduleState['state'], t: (k: string) => string): string {
  switch (state) {
    case 'legacy_active': return t('自动签到已开启');
    case 'legacy_disabled': return t('自动签到关闭');
    case 'window_active': return t('每日签到时段已开启');
    case 'window_disabled': return t('每日签到时段未启用。');
    case 'unconfigured': return t('未配置');
    default: return t('签到计划状态未知');
  }
}

function ScheduleLine({ row }: { row: CheckinAccount }) {
  const { t } = useTranslation();
  const schedule = readCheckinSchedule(row);
  const enabled = ENABLED_STATES.includes(schedule.state);
  return <li className="ck-schedule-line">
    <Link className="ck-schedule-name break-all underline" to={accountHref(row.account_id)}>
      {row.plugin_id} · <code>{row.account_id}</code>
    </Link>
    <Badge tone={enabled ? 'success' : 'neutral'}>{stateLabel(schedule.state, t)}</Badge>
    <Badge>{checkinCapabilityStateLabel(row.capability.state, t)}</Badge>
    {schedule.cron && <code className="ck-schedule-cron">{schedule.cron}</code>}
    {schedule.timezone && <span className="ck-schedule-tz">{schedule.timezone}</span>}
    {row.plan.updated_utc_ms && <span className="ck-schedule-updated">{t('更新于 {{time}}', { time: formatTime(row.plan.updated_utc_ms) })}</span>}
    {!row.account_active && <Badge>{t('已撤销')}</Badge>}
    <Link className="ck-schedule-edit underline" to={accountHref(row.account_id)}>{t('编辑计划')}</Link>
  </li>;
}

/** 「定时签到」tab：已开启计划的账号列表（照 A2A schedule 档的「今日主签到」区，按 AIGX 计划口径）。 */
export default function ScheduleTab({ index, scoped }: { index: CheckinIndex; scoped: CheckinAccount[] }) {
  const { t } = useTranslation();
  const enabled = scoped.filter(row => ENABLED_STATES.includes(readCheckinSchedule(row).state));
  const rest = scoped.filter(row => !ENABLED_STATES.includes(readCheckinSchedule(row).state));
  return <section className="ck-task-panel" aria-label={t('定时签到')}>
    <header className="ck-task-head">
      <div>
        <h2>{t('定时签到')}</h2>
        <span className="ck-task-summary">{t('{{n}} 个账号已开启 · 各账号按计划独立执行', { n: enabled.length })}</span>
      </div>
    </header>
    <p className="ck-task-lead">{t('定时签到由管理员为已确认支持签到的账号单独开启，默认关闭。点账号可编辑计划。')}</p>
    {!index.hostAvailable && <p role="status" className="ck-warn">{t('运行器未就绪：不会执行签到')}</p>}
    {enabled.length === 0
      ? <EmptyState message={t('暂无已开启定时签到的账号')} />
      : <ul className="ck-schedule-list">{enabled.map(row => <ScheduleLine key={row.account_id} row={row} />)}</ul>}
    {rest.length > 0 && <details className="ck-schedule-rest">
      <summary>{t('未开启计划的账号')}（{rest.length}）</summary>
      <ul className="ck-schedule-list">{rest.map(row => <ScheduleLine key={row.account_id} row={row} />)}</ul>
    </details>}
    <footer className="ck-task-foot">{t('这里只管理签到计划；补签与联机核验在「定时补签」页。')}</footer>
  </section>;
}
