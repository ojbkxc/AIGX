import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Badge, Button, EmptyState, Modal } from '../../components/ui';
import { checkinOccurrenceLabel, checkinVerificationLabel } from '../../lib/pluginStatus';
import { checkinVerifyNotice, requestCheckin } from '../../components/PluginAccountCheckin';
import type { CheckinAccount, CheckinIndex } from './types';
import { formatTime, needsCheckinReconcile } from './shared';

function accountHref(accountId: string, plugin = ''): string {
  const query = new URLSearchParams({ tab: 'makeup' });
  if (plugin) query.set('plugin', plugin);
  query.set('account', accountId);
  return '/channels/checkins?' + query.toString();
}

/**
 * 「核对（不补签）」弹窗：调 POST /api/plugins/checkins/accounts/:id/verify。
 *
 * A2A 的 makeup editor 在这里做的是「设置定时补签时刻」。AIGX 后端没有自动补签
 * （不会自动重发签到），只有只读 verify：对发起过但结果未确认的账号，向上游查
 * 今日是否真的签上。本弹窗如实调用 verify 并展示结果 —— 不伪装补签、不落账为
 * 成功；verify 的 checked_in 恒为 false（见后端 verify 契约）。
 */
function VerifyDialog({ account, onClose, onVerified }: {
  account: CheckinAccount;
  onClose: () => void;
  onVerified?: () => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const run = async () => {
    if (busy) return;
    const controller = new AbortController();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const data = await requestCheckin(controller.signal, `/api/plugins/checkins/accounts/${encodeURIComponent(account.account_id)}/verify`, {
        expected_account_revision: account.account_revision,
        occurrence_day: account.latest?.occurrence_day ?? null,
      });
      if (controller.signal.aborted) return;
      setNotice(checkinVerifyNotice(data, account.account_id, t));
      onVerified?.();
    } catch {
      if (!controller.signal.aborted) {
        setError(t('核对失败，请刷新后核对。'));
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  return <Modal open onClose={onClose} title={t('核对上游状态（不补签）')} disabledClose={busy} size="md"
    footer={<>
      <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>{t('关闭')}</Button>
      <Button size="sm" variant="outline" loading={busy} disabled={busy} onClick={() => void run()}>{t('核对上游状态（不补签）')}</Button>
    </>}>
    <p className="ck-task-lead">{t('{{name}} · 结果待核对，需人工核对，不自动补签', { name: account.current_display_name ?? account.plugin_id })}</p>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
  </Modal>;
}

/**
 * 「定时补签」tab。
 *
 * AIGX 后端**没有**自动补签接口（不会自动重发签到），但有 `verify`（联机核对）：
 * 对发起过但结果未确认的账号，可核对上游今日是否真的签上。本页如实呈现「待核对」
 * 账号并提供「核对（不补签）」入口 —— 不伪造自动补签，口径与 pluginStatus 一致。
 */
export default function MakeupTab({ index, scoped, stale = false, activePlugin = '', onChanged }: {
  index: CheckinIndex;
  scoped: CheckinAccount[];
  stale?: boolean;
  activePlugin?: string;
  onChanged?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [verifyTarget, setVerifyTarget] = useState<CheckinAccount | null>(null);
  // 核对弹窗挂在 body，不能依靠页面的 disabled fieldset 禁用它。
  useEffect(() => { if (stale) setVerifyTarget(null); }, [stale]);
  const pending = scoped.filter(needsCheckinReconcile);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const [batchSummary, setBatchSummary] = useState('');
  const batchCtrl = useRef<AbortController | null>(null);
  useEffect(() => () => batchCtrl.current?.abort(), []);

  // 逐一调真实只读 verify（间隔 250ms 避免瞬时打满上游），不重新派发签到、不自动补签。
  const canVerify = (row: CheckinAccount) => index.hostAvailable && row.capability.status_query !== false
    && (row.latest?.status === 'started' || row.latest?.status === 'indeterminate');
  const targets = pending.filter(canVerify);
  const verifyAll = async (): Promise<void> => {
    if (batchBusy || targets.length === 0) return;
    const ctrl = new AbortController();
    batchCtrl.current?.abort();
    batchCtrl.current = ctrl;
    setBatchBusy(true);
    setBatchSummary('');
    let checkedIn = 0;
    let failed = 0;
    try {
      for (let i = 0; i < targets.length; i += 1) {
        if (ctrl.signal.aborted) return;
        const row = targets[i];
        setBatchProgress({ done: i, total: targets.length });
        try {
          const data = await requestCheckin(ctrl.signal, `/api/plugins/checkins/accounts/${encodeURIComponent(row.account_id)}/verify`, {
            expected_account_revision: row.account_revision,
            occurrence_day: row.latest?.occurrence_day ?? null,
          });
          if (ctrl.signal.aborted) return;
          const rawV: unknown = data.verification;
          const vOutcome = typeof rawV === 'string'
            ? rawV
            : (rawV && typeof rawV === 'object' && 'outcome' in rawV ? String((rawV as { outcome: unknown }).outcome) : '');
          if (vOutcome === 'checked_in') checkedIn += 1;
          else failed += 1;
        } catch {
          if (ctrl.signal.aborted) return;
          failed += 1;
        }
        setBatchProgress({ done: i + 1, total: targets.length });
        if (i + 1 < targets.length) await new Promise(resolve => setTimeout(resolve, 250));
      }
      onChanged?.();
      setBatchSummary(t('逐一核对完成：上游已显示已签 {{ok}} 个，仍需人工核对 {{fail}} 个（未补签）。', {
        ok: checkedIn, fail: failed,
      }));
    } finally {
      if (!ctrl.signal.aborted) setBatchBusy(false);
    }
  };

  // A captcha still needs manual attention, but the server only accepts
  // verification for an already started or indeterminate occurrence.
  const firstVerifiable = pending.find(canVerify);
  return <section className="ck-task-panel" aria-label={t('定时补签')}>
    <header className="ck-task-head">
      <div>
        <h2>{t('定时补签')}</h2>
        <span className="ck-task-summary">{t('{{n}} 个账号待核对', { n: pending.length })}</span>
      </div>
      {firstVerifiable && <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={batchBusy} onClick={() => void verifyAll()} loading={batchBusy}>
          {t('逐一核对全部（不补签）')}
        </Button>
        <Button size="sm" variant="ghost" disabled={batchBusy} onClick={() => setVerifyTarget(firstVerifiable)}>
          {t('核对第一个账号（不补签）')}
        </Button>
      </div>}
    </header>
    <p className="ck-task-lead">{t('AIGX 不会自动补签：结果待核对时请到账号详情核对上游状态，再决定是否手动签到。')}</p>
    {batchProgress && <p role="status">{t('核对进度：{{done}} / {{total}}', batchProgress)}</p>}
    {batchSummary && <p role="status">{batchSummary}</p>}
    {pending.length === 0
      ? <EmptyState message={t('没有需要核对的账号。')} />
      : <ul className="ck-schedule-list">{pending.map(row => {
        const href = accountHref(row.account_id, activePlugin);
        return <li key={row.account_id} className="ck-schedule-line">
          <Link className="ck-schedule-name break-all underline" to={href}>
            {row.current_display_name && <>{row.current_display_name} · </>}{row.plugin_id} · <code>{row.account_id}</code>
          </Link>
          {row.latest && <Badge tone="warning">{checkinOccurrenceLabel(row.latest.status, t)}</Badge>}
          {row.latest?.verification && <span className="ck-account-time">{checkinVerificationLabel(row.latest.verification.outcome, t)}</span>}
          {row.latest && <span className="ck-account-time">{formatTime(row.latest.claimed_utc_ms, i18n?.language)}</span>}
          {canVerify(row) && <Button size="xs" variant="ghost" onClick={() => setVerifyTarget(row)}>{t('核对（不补签）')}</Button>}
          <Link className="ck-schedule-edit underline" to={href}>{t('账号详情')}</Link>
        </li>;
      })}</ul>}
    {verifyTarget && <VerifyDialog account={verifyTarget} onClose={() => setVerifyTarget(null)} onVerified={onChanged} />}
    <footer className="ck-task-foot">{t('核对只读查询上游，不重新派发、不计为新签到成功。')}</footer>
  </section>;
}
