import { useMemo, useState } from 'react';
import Modal from '../../../components/ui/Modal';
import Button from '../../../components/ui/Button';
import Badge from '../../../components/ui/Badge';
import type { ProviderUsageItem } from '../api';
import type { Account } from '../types';
import AccountUsageHistory from '../AccountUsageHistory';
import { formatMinute, formatNumber, useCellsT, type CellsT } from './utils';
import { unitLabel, parseCredits, parseModelQuotas, parseUsageWindows, type CreditItem } from './usageParsing';
import { hasActiveWindowCountdown } from '../usageWindowCountdown';
import './cells.css';

export type UsageDetailModalProps = {
  open: boolean;
  account: Account;
  item: ProviderUsageItem | null;
  loading?: boolean;
  onClose: () => void;
  onRefresh: () => void;
};

function MeterBar({ percent, label }: { percent: number | undefined; label: string }) {
  const value = percent === undefined ? undefined : Math.round(percent);
  return (
    <div
      className="pa-meter"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value}
    >
      <div
        className={`pa-meter-bar${value !== undefined && value < 20 ? ' warn' : ''}`}
        style={{ width: `${value ?? 0}%` }}
      />
    </div>
  );
}

function CreditRowView({ row, now, t }: { row: CreditItem; now: number; t: CellsT }) {
  const uLabel = row.unit ? unitLabel(row.unit, t) : '';
  const withUnit = (s: string) => (uLabel && s !== t('不限') ? `${s} ${uLabel}` : s);

  let headline: string;
  let subLine: string;
  if (row.record) {
    const amountText = row.amount !== undefined ? `${row.amount > 0 ? '+' : ''}${formatNumber(row.amount)}` : '—';
    headline = withUnit(amountText);
    const parts: string[] = [];
    if (row.atMs !== undefined) parts.push(formatMinute(row.atMs));
    if (row.expireAtMs !== undefined) parts.push(row.expired ? t('已过期') : t('{{time}} 到期', { time: formatMinute(row.expireAtMs) }));
    if (row.remark) parts.push(row.remark);
    subLine = parts.join(' · ');
  } else if (row.snapshot) {
    const val = row.used ?? row.remain ?? (row as CreditItem & { balance?: number }).total;
    headline = val !== undefined ? withUnit(formatNumber(val)) : '—';
    subLine = row.daily ? t('每日重置') : '';
  } else {
    const parts: string[] = [];
    if (row.unlimited) parts.push(t('不限'));
    else {
      if (row.total !== undefined) parts.push(`${t('面值')} ${formatNumber(row.total)}`);
      if (row.used !== undefined) parts.push(`${t('已用')} ${formatNumber(row.used)}`);
      if (row.remain !== undefined) parts.push(`${t('剩余')} ${formatNumber(row.remain)}`);
    }
    if (uLabel && parts.length) parts.push(uLabel);
    headline = parts.join(' · ') || '—';

    const timeParts: string[] = [];
    if (row.grantAtMs !== undefined) timeParts.push(`${t('领取')} ${formatMinute(row.grantAtMs)}`);
    else if (row.startAtMs !== undefined) timeParts.push(`${t('生效')} ${formatMinute(row.startAtMs)}`);
    if (row.daily) {
      timeParts.push(t('每日重置'));
    } else if (row.rolling && row.resetAtMs !== undefined) {
      timeParts.push(t('重置 {{time}}', { time: formatMinute(row.resetAtMs) }));
    } else if (row.expireAtMs !== undefined) {
      timeParts.push(row.expired ? t('已过期') : t('到期 {{time}}', { time: formatMinute(row.expireAtMs) }));
    }
    if (row.reason) timeParts.push(row.reason);
    subLine = timeParts.join(' → ');
  }

  const percent = row.remain !== undefined && row.total !== undefined && row.total > 0
    ? (row.remain / row.total) * 100
    : row.remainingPercent;

  return (
    <div className="pa-usage-card" title={subLine}>
      <div className="pa-usage-card-head">
        <strong>{row.name}</strong>
        {row.soon && !row.spent && row.expireAtMs !== undefined && row.expireAtMs - now < 3 * 86400_000 && (
          <Badge tone="warning">{t('即将过期')}</Badge>
        )}
      </div>
      <div>{headline}</div>
      {subLine ? <div className="pa-usage-card-sub">{subLine}</div> : null}
      {percent !== undefined && !row.unlimited && !row.record && !row.spent ? (
        <MeterBar percent={percent} label={`${row.name} · ${t('剩余')} ${Math.round(percent)}%`} />
      ) : null}
    </div>
  );
}

export default function UsageDetailModal({
  open,
  account,
  item,
  loading = false,
  onClose,
  onRefresh,
}: UsageDetailModalProps) {
  const t = useCellsT();
  const [expiryFirst, setExpiryFirst] = useState(true);
  const [spentOpen, setSpentOpen] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  const now = Date.now();

  const usage = item?.usage;
  const referenceNow = useMemo(() => {
    const raw = (usage?.fetched_at_ms ?? usage?.updated_at_ms ?? usage?.updatedAt) as unknown;
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : now;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [usage, item]);
  const windows = useMemo(() => parseUsageWindows(usage, t), [usage, t]);
  const quotas = useMemo(() => parseModelQuotas(usage, t), [usage, t]);
  const allCredits = useMemo(() => parseCredits(usage, now), [usage, now]);

  const liveCredits = useMemo(() => {
    const rows = allCredits.filter(row => !row.spent);
    if (!expiryFirst) return rows;
    return [...rows].sort((a, b) => {
      if (a.soon && b.soon) return (a.expireAtMs ?? 0) - (b.expireAtMs ?? 0);
      if (a.soon !== b.soon) return a.soon ? -1 : 1;
      return a.index - b.index;
    });
  }, [allCredits, expiryFirst]);
  const spentCredits = useMemo(() => allCredits.filter(row => row.spent), [allCredits]);

  const title = t('用量与额度明细');
  const accountLabel = account.label || account.email || account.id;

  return (
    <Modal open={open} onClose={onClose} title={title} size="lg">
      <div className="pa-toolbar">
        <span className="pa-cell-muted">
          {t('账号')}：{accountLabel} · <code>{account.id}</code>
        </span>
        <Button size="xs" variant="outline" disabled={loading} onClick={onRefresh}>
          {loading ? t('查询中…') : t('重查')}
        </Button>
      </div>

      {loading && !item ? <p role="status">{t('查询中…')}</p> : null}
      {!item && !loading ? <p className="pa-cell-muted">{t('尚未查询余额，点击「重查」获取该账号的用量读数。')}</p> : null}
      {item && !item.supported ? (
        <p role="status" className="pa-cell-muted">
          {t('暂不支持')} · {item.reason || item.message || t('该提供商不支持用量查询')}
        </p>
      ) : null}

      {open && <AccountUsageHistory account={account} />}

      <section className="pa-section-block" aria-label={t('用量窗口')}>
        <h3>{t('用量窗口')}</h3>
        {windows.length ? windows.map(row => {
          const activeReset = hasActiveWindowCountdown({
            unlimited: row.unlimited,
            resetsAtMs: row.resetAtMs,
            remainingPercent: row.remainingPercent,
            windowSeconds: row.windowSeconds,
            windowCode: row.windowCode,
            countdownActive: row.countdownActive,
          }, referenceNow);
          const showFullHint = !activeReset && !row.unlimited && row.remainingPercent !== undefined && row.remainingPercent >= 100 && row.resetAtMs !== undefined;
          return (
          <div key={row.id} className="pa-usage-card" data-window={row.windowCode || row.label}>
            <div className="pa-usage-card-head">
              <strong>{row.group ? `${row.group} · ` : ''}{row.label}</strong>
              <span>{row.summary}</span>
            </div>
            {row.percentRemainingForBar !== undefined ? (
              <MeterBar percent={row.percentRemainingForBar} label={`${row.label} · ${t('剩余比例')}`} />
            ) : null}
            {row.used !== undefined || row.limit !== undefined || row.remaining !== undefined ? (
              <div className="pa-usage-card-sub">
                {row.used !== undefined ? `${t('已用')} ${formatNumber(row.used)}` : ''}
                {row.limit !== undefined ? `${row.used !== undefined ? ' · ' : ''}${t('总量')} ${formatNumber(row.limit)}` : ''}
                {row.remaining !== undefined ? `${row.used !== undefined || row.limit !== undefined ? ' · ' : ''}${t('剩余')} ${formatNumber(row.remaining)}` : ''}
              </div>
            ) : null}
            <div className="pa-usage-card-sub">
              {activeReset && row.resetAtMs !== undefined
                ? t('重置时间：{{time}}', { time: formatMinute(row.resetAtMs) })
                : row.expiresAtMs !== undefined
                  ? t('到期时间：{{time}}', { time: formatMinute(row.expiresAtMs) })
                  : showFullHint
                    ? t('当前满额，无需等待恢复')
                    : t('未返回重置时间')}
            </div>
          </div>
          );
        }) : <p className="pa-cell-muted">{t('未返回该项读数')}</p>}
        {windows.length > 0 ? <p className="pa-cell-muted">{t('各窗口独立限制请求，不相加为总余额。')}</p> : null}
      </section>

      <section className="pa-section-block" aria-label={t('模型配额')}>
        <h3>{t('模型配额')}</h3>
        {quotas.length ? quotas.map(row => (
          <div key={row.id} className="pa-usage-card">
            <div className="pa-usage-card-head">
              <strong>{row.name}</strong>
              <span className="pa-cell-inline">
                {row.limited ? <span title={row.limitReason || undefined}><Badge tone="warning">{t('已限流')}</Badge></span> : null}
                <span>{row.summary}</span>
              </span>
            </div>
            {row.percentRemainingForBar !== undefined ? (
              <MeterBar percent={row.percentRemainingForBar} label={`${row.name} · ${t('剩余比例')}`} />
            ) : null}
            <div className="pa-usage-card-sub">
              {row.windowLabel ? `${row.windowLabel} · ` : ''}
              {row.used !== undefined ? `${t('已用')} ${formatNumber(row.used)} · ` : ''}
              {row.remaining !== undefined ? `${t('剩余')} ${formatNumber(row.remaining)}` : ''}
              {row.resetAtMs !== undefined
                ? ` · ${t('重置时间：{{time}}', { time: formatMinute(row.resetAtMs) })}`
                : ''}
            </div>
          </div>
        )) : <p className="pa-cell-muted">{t('未返回该项读数')}</p>}
      </section>

      <section className="pa-section-block" aria-label={t('积分明细')}>
        <div className="pa-toolbar">
          <h3 style={{ margin: 0 }}>{t('积分明细')}</h3>
          {allCredits.length > 0 ? (
            <label className="pa-cell-inline" style={{ fontSize: 12, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={expiryFirst}
                onChange={event => setExpiryFirst(event.target.checked)}
              />
              {t('即将过期优先')}
            </label>
          ) : null}
        </div>
        {allCredits.length ? (
          <>
            {liveCredits.map(row => <CreditRowView key={`live-${row.id}`} row={row} now={now} t={t} />)}
            {spentCredits.length > 0 ? (
              <div style={{ marginTop: 8 }}>
                <Button size="xs" variant="ghost" aria-expanded={spentOpen} onClick={() => setSpentOpen(value => !value)}>
                  {t('已用完 / 已过期')}（{spentCredits.length}）
                </Button>
                {spentOpen ? spentCredits.map(row => <CreditRowView key={`spent-${row.id}`} row={row} now={now} t={t} />) : null}
              </div>
            ) : null}
          </>
        ) : <p className="pa-cell-muted">{t('未返回该项读数')}</p>}
      </section>

      <section className="pa-section-block">
        <Button size="xs" variant="ghost" aria-expanded={rawOpen} onClick={() => setRawOpen(value => !value)}>
          {rawOpen ? t('收起原始读数') : t('原始读数')}
        </Button>
        {rawOpen ? <pre className="pa-raw-pre">{JSON.stringify(item?.usage ?? item ?? {}, null, 2)}</pre> : null}
      </section>
    </Modal>
  );
}
