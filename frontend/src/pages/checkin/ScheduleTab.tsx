import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { pauseCheckinCalendarWindow } from '../../components/CheckinCalendarWindow';
import { Badge, Button, EmptyState } from '../../components/ui';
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

type PauseTarget = Pick<CheckinAccount, 'account_id' | 'plugin_id' | 'account_revision'>
  & { revision: number };
const PAUSE_LIMIT = 10;
const resultLabels = {
  paused: '已停用时段', conflict: '计划已变化，未停用', uncertain: '停用结果未确认', skipped: '未尝试停用',
} as const;

function PauseWindows({ rows, refresh }: { rows: CheckinAccount[]; refresh: () => void }) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [preview, setPreview] = useState<PauseTarget[] | null>(null);
  const [results, setResults] = useState<Array<{ target: PauseTarget; status: keyof typeof resultLabels }>>([]);
  const [busy, setBusy] = useState(false);
  const lock = useRef<AbortController | null>(null);
  const candidates = rows.filter(row => row.account_active && readCheckinSchedule(row).state === 'window_active');
  const matches = candidates.filter(row => selected.has(row.account_id));
  useEffect(() => () => lock.current?.abort(), []);
  const confirm = async () => {
    if (lock.current || !preview?.length) return;
    const controller = new AbortController();
    lock.current = controller;
    setBusy(true); setPreview(null); setSelected(new Set());
    const outcome: typeof results = [];
    let denied = false;
    try {
      for (const target of preview) {
        if (controller.signal.aborted) return;
        const fresh = candidates.find(row => row.account_id === target.account_id);
        if (denied) {
          outcome.push({ target, status: 'skipped' });
        } else if (!fresh || fresh.account_revision !== target.account_revision || fresh.plan.revision !== target.revision) {
          outcome.push({ target, status: 'conflict' });
        } else {
          try {
            await pauseCheckinCalendarWindow(target.account_id, target.account_revision, target.revision, controller.signal);
            outcome.push({ target, status: 'paused' });
          } catch (error) {
            if (controller.signal.aborted) return;
            const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined;
            denied = status === 401 || status === 403;
            outcome.push({ target, status: status === 409 ? 'conflict' : 'uncertain' });
          }
        }
      }
      if (!controller.signal.aborted) {
        setResults(outcome);
        if (!denied) refresh();
      }
    } finally {
      lock.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  if (!candidates.length && !results.length && !busy) return null;
  return <details className="ck-schedule-rest">
    <summary>{t('批量停用每日签到时段')}</summary>
    <p>{t('每次最多停用 10 个账号的未来签到时段，不会补签，也不会重试。')}</p>
    <fieldset disabled={busy || !!preview} className="space-y-2">
      <legend>{t('选择账号')}</legend>
      {candidates.map(row => <label key={row.account_id} className="block break-all">
        <input type="checkbox" checked={selected.has(row.account_id)} disabled={!selected.has(row.account_id) && matches.length >= PAUSE_LIMIT}
          onChange={e => {
            const checked = e.currentTarget.checked;
            setSelected(previous => {
              const next = new Set(previous);
              if (checked) next.add(row.account_id); else next.delete(row.account_id);
              return next;
            });
          }} /> {row.plugin_id} · {row.account_id}
      </label>)}
      <Button size="sm" variant="outline" disabled={!matches.length}
        onClick={() => setPreview(matches.slice(0, PAUSE_LIMIT).map(row => ({
          account_id: row.account_id, plugin_id: row.plugin_id, account_revision: row.account_revision,
          revision: row.plan.revision,
        })))}>{t('预览停用范围')}</Button>
    </fieldset>
    {preview && <div>
      <ul>{preview.map(row => <li key={row.account_id}>{row.plugin_id} · {row.account_id}</li>)}</ul>
      <Button size="sm" onClick={() => void confirm()}>{t('确认停用所选时段')}</Button>
      <Button size="sm" variant="ghost" onClick={() => setPreview(null)}>{t('取消')}</Button>
    </div>}
    {busy && <p role="status">{t('正在停用所选时段…')}</p>}
    {results.length > 0 && <ul aria-live="polite">{results.map(({ target, status }) =>
      <li key={target.account_id}>{target.plugin_id} · {target.account_id}：{t(resultLabels[status])}</li>)}</ul>}
  </details>;
}

/** 「定时签到」tab：已开启计划的账号列表（照 A2A schedule 档的「今日主签到」区，按 AIGX 计划口径）。 */
export default function ScheduleTab({ index, scoped, refresh }: { index: CheckinIndex; scoped: CheckinAccount[]; refresh: () => void }) {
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
    <PauseWindows rows={scoped} refresh={refresh} />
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
