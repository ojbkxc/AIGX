import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Badge, EmptyState } from '../../components/ui';
import { readCheckinSchedule } from '../../components/PluginAccountCheckin';
import type { CheckinAccount, CheckinIndex } from './CheckinCenterPage';

function accountLink(accountId: string): string {
  const query = new URLSearchParams();
  query.set('tab', 'schedule');
  query.set('account', accountId);
  return '/channels/checkins?' + query.toString();
}

function ScheduleRow({ row }: { row: CheckinAccount }) {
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
  return <li className="checkin-schedule-row">
    <Link className="break-all underline" to={accountLink(row.account_id)}>
      {row.plugin_id} · <code>{row.account_id}</code>
    </Link>
    <Badge>{labels[schedule.state]}</Badge>
    {schedule.timezone && <span className="break-all">
      {schedule.cron && <><code>{schedule.cron}</code> · </>}{schedule.timezone}
    </span>}
    {!row.account_active && <Badge>{t('已撤销')}</Badge>}
  </li>;
}

/** Timed check-in plans, mirroring A2A checkin-page.tsx "定时签到" tab. Editing opens the account detail. */
export default function ScheduleTab({ index, scoped }: {
  index: CheckinIndex;
  scoped: CheckinAccount[];
}) {
  const { t } = useTranslation();
  const planned = scoped.filter(row => readCheckinSchedule(row).state !== 'unconfigured');
  const unplanned = scoped.filter(row => readCheckinSchedule(row).state === 'unconfigured');
  return <div className="checkin-center-tab space-y-4">
    {!index.hostAvailable && <p role="status" className="checkin-center-warn">{t('运行器未就绪：不会执行签到')}</p>}
    <p>{t('定时签到由管理员为已确认支持签到的账号单独开启，默认关闭。点账号可编辑计划。')}</p>
    {planned.length === 0
      ? <EmptyState message={t('暂无已开启定时签到的账号')} />
      : <ul className="checkin-schedule-list divide-y">{planned.map(row => <ScheduleRow key={row.account_id} row={row} />)}</ul>}
    {unplanned.length > 0 && <details className="checkin-schedule-rest">
      <summary>{t('未配置计划的账号')}（{unplanned.length}）</summary>
      <ul className="divide-y">{unplanned.map(row => <ScheduleRow key={row.account_id} row={row} />)}</ul>
    </details>}
  </div>;
}
