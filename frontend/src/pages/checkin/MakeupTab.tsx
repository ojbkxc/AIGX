import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Badge, EmptyState } from '../../components/ui';
import { checkinOccurrenceLabel, checkinVerificationLabel } from '../../lib/pluginStatus';
import type { CheckinAccount, CheckinIndex } from './types';
import { formatTime } from './shared';

function accountHref(accountId: string): string {
  const query = new URLSearchParams({ account: accountId });
  return '/channels/checkins?' + query.toString();
}

/** 需要人工核对 / 补签的账号：发起过但结果未确认，或上游未显示已签到。 */
function needsReconcile(row: CheckinAccount): boolean {
  const status = row.latest?.status;
  const verification = row.latest?.verification?.outcome;
  return status === 'started' || status === 'indeterminate' || status === 'captcha'
    || (status === 'confirmed' && verification === 'not_checked_in');
}

/**
 * 「定时补签」tab。
 *
 * AIGX 后端**没有**自动补签接口（不会自动重发签到），但有 `verify`（联机核对）：
 * 对发起过但结果未确认的账号，可核对上游今日是否真的签上。本页如实呈现「待核对」
 * 账号并提供「核对（不补签）」入口 —— 不伪造自动补签，口径与 pluginStatus 一致。
 */
export default function MakeupTab({ scoped }: { index: CheckinIndex; scoped: CheckinAccount[] }) {
  const { t } = useTranslation();
  const pending = scoped.filter(needsReconcile);
  return <section className="ck-task-panel" aria-label={t('定时补签')}>
    <header className="ck-task-head">
      <div>
        <h2>{t('定时补签')}</h2>
        <span className="ck-task-summary">{t('{{n}} 个账号待核对', { n: pending.length })}</span>
      </div>
    </header>
    <p className="ck-task-lead">{t('AIGX 不会自动补签：结果待核对时请到账号详情核对上游状态，再决定是否手动签到。')}</p>
    {pending.length === 0
      ? <EmptyState message={t('没有需要核对的账号。')} />
      : <ul className="ck-schedule-list">{pending.map(row => <li key={row.account_id} className="ck-schedule-line">
        <Link className="ck-schedule-name break-all underline" to={accountHref(row.account_id)}>
          {row.plugin_id} · <code>{row.account_id}</code>
        </Link>
        {row.latest && <Badge tone="warning">{checkinOccurrenceLabel(row.latest.status, t)}</Badge>}
        {row.latest?.verification && <span className="ck-account-time">{checkinVerificationLabel(row.latest.verification.outcome, t)}</span>}
        {row.latest && <span className="ck-account-time">{formatTime(row.latest.claimed_utc_ms)}</span>}
        <Link className="ck-schedule-edit underline" to={accountHref(row.account_id)}>{t('核对（不补签）')}</Link>
      </li>)}</ul>}
    <footer className="ck-task-foot">{t('核对只读查询上游，不重新派发、不计为新签到成功。')}</footer>
  </section>;
}
