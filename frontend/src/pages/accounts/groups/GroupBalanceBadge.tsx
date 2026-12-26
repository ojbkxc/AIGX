import type { ProviderUsageItem } from '../api';
import type { Account } from '../types';
import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ensureGroupsI18n } from './groupsI18n';

ensureGroupsI18n();

export type GroupBalanceItem = { balance: number | null; unit?: string; lowRatio?: number } | null;

export type GroupBalanceSummary = {
  total: number | null;
  knownCount: number;
  totalCount: number;
  minRatio: number | null;
  partial: boolean;
  unit?: string;
};

/** 组级余额聚合：null 不计入求和但计入 totalCount 以判断部分读数；比例取各账号已知最低比例的最小值。 */
export function computeGroupBalance(items: GroupBalanceItem[]): GroupBalanceSummary {
  let total = 0;
  let knownCount = 0;
  let minRatio: number | null = null;
  let unit: string | undefined;
  let compatible = true;
  for (const item of items) {
    if (item && typeof item.balance === 'number' && Number.isFinite(item.balance)) {
      total += item.balance;
      knownCount += 1;
      if (!item.unit || !balanceUnits.has(item.unit) || (unit !== undefined && item.unit !== unit)) compatible = false;
      else unit = item.unit;
    }
    if (item && typeof item.lowRatio === 'number' && Number.isFinite(item.lowRatio)) {
      minRatio = minRatio === null ? item.lowRatio : Math.min(minRatio, item.lowRatio);
    }
  }
  const totalCount = items.length;
  return {
    total: knownCount > 0 && compatible && Math.abs(total) <= Number.MAX_SAFE_INTEGER ? (Number.isSafeInteger(total) ? total : Number(total.toPrecision(15))) : null,
    knownCount,
    totalCount,
    minRatio: minRatio === null ? null : Number(minRatio.toFixed(2)),
    partial: knownCount < totalCount,
    ...(compatible && unit ? { unit } : {}),
  };
}

/** 转成 GroupBandRow 的 groupBalance prop 形态。 */
export function groupBalanceTextOf(summary: GroupBalanceSummary): {
  totalText: string;
  lowRatioText?: string;
  partial: boolean;
} {
  return {
    totalText: summary.total === null ? '—' : `${summary.total}${summary.unit ? ` ${summary.unit}` : ''}`,
    ...(summary.minRatio !== null ? { lowRatioText: `${summary.minRatio}%` } : {}),
    partial: summary.partial,
  };
}

export type GroupBalanceBadgeProps = {
  balance: GroupBalanceSummary;
  className?: string;
  snapshot?: boolean;
};

export default function GroupBalanceBadge({ balance, className, snapshot }: GroupBalanceBadgeProps) {
  const { t } = useTranslation();
  const title = [
    snapshot ? t('仅合计当前筛选账号的最近快照读数，不代表实时可用资金。') : '',
    t(snapshot ? '快照覆盖 {{counted}}/{{total}} 个账号' : '已计入 {{counted}}/{{total}} 个账号的可用余额', { counted: balance.knownCount, total: balance.totalCount }),
    balance.partial ? t('部分读数：有 {{count}} 个账号尚未查到余额，合计不代表整组总额', { count: balance.totalCount - balance.knownCount }) : '',
  ].filter(Boolean).join('；');
  return (
    <span className={`pa-group-balance${className ? ` ${className}` : ''}`} title={title} data-testid="group-balance-badge">
      <span>{snapshot ? t('快照读数合计') : t('可用')}</span>
      {' '}
      <strong>{balance.total === null ? '—' : `${balance.total}${balance.unit ? ` ${balance.unit}` : ''}`}</strong>
      {snapshot && <small> ({balance.knownCount}/{balance.totalCount})</small>}
      {balance.minRatio !== null ? (
        <>
          <span aria-hidden> · </span>
          <span>{t('最低比例')}</span>
          {' '}
          <strong>{balance.minRatio}%</strong>
        </>
      ) : null}
      {balance.partial ? (
        <span className="pa-group-balance-partial" role="img" aria-label={t('部分读数')} title={t('部分读数：仅统计已查到的账号')}>
          <AlertTriangle size={12} aria-hidden />
          <span>{t('部分读数')}</span>
        </span>
      ) : null}
    </span>
  );
}

const balanceUnits = new Set(['USD', 'CNY', 'EUR', 'JPY', 'HKD', 'GBP', 'points', 'credits', 'tokens', 'requests', '积分', '次']);

/** Only backend-projected, same-round saved receipts; never add percentages, windows or inferred currency. */
export function savedGroupBalance(accounts: readonly Account[], rows: readonly ProviderUsageItem[], roundAt: number | null) {
  if (roundAt === null || !Number.isSafeInteger(roundAt) || roundAt<=0 || !accounts.length || new Set(accounts.map(a => a.tenant_id)).size !== 1 ||
      new Set(accounts.map(a => a.provider)).size !== 1 || new Set(accounts.map(a => a.id)).size !== accounts.length) return null;
  const byId = new Map<string, ProviderUsageItem | null>();
  for (const r of rows) byId.set(r.account_id, byId.has(r.account_id) ? null : r);
  const items = accounts.map(a => {
    const row = byId.get(a.id), u = row?.usage;
    if (a.status !== 'active' || !a.credential.present || !row?.supported || row.provider !== a.provider || u?.generation !== a.generation ||
      typeof u?.checked_at !== 'number' || !Number.isSafeInteger(u.checked_at) || u.checked_at < roundAt || a.credential.updated_at_ms === null ||
      u.checked_at < a.credential.updated_at_ms ||
      (a.credential.expires_at_ms !== null && a.credential.expires_at_ms <= Date.now()) ||
      typeof u.balance !== 'number' || Math.abs(u.balance) > Number.MAX_SAFE_INTEGER || !Number.isFinite(u.balance)) return null;
    return {balance: u.balance, unit: typeof u.unit === 'string' ? u.unit : undefined};
  });
  const result = computeGroupBalance(items);
  return result.total !== null ? result : null;
}
