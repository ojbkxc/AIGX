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
  for (const item of items) {
    if (item && typeof item.balance === 'number' && Number.isFinite(item.balance)) {
      total += item.balance;
      knownCount += 1;
      if (!unit && item.unit) unit = item.unit;
    }
    if (item && typeof item.lowRatio === 'number' && Number.isFinite(item.lowRatio)) {
      minRatio = minRatio === null ? item.lowRatio : Math.min(minRatio, item.lowRatio);
    }
  }
  const totalCount = items.length;
  return {
    total: knownCount > 0 ? Number(total.toFixed(2)) : null,
    knownCount,
    totalCount,
    minRatio: minRatio === null ? null : Number(minRatio.toFixed(2)),
    partial: knownCount < totalCount,
    ...(unit ? { unit } : {}),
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
};

export default function GroupBalanceBadge({ balance, className }: GroupBalanceBadgeProps) {
  const { t } = useTranslation();
  const title = [
    t('已计入 {{counted}}/{{total}} 个账号的可用余额', { counted: balance.knownCount, total: balance.totalCount }),
    balance.partial ? t('部分读数：有 {{count}} 个账号尚未查到余额，合计不代表整组总额', { count: balance.totalCount - balance.knownCount }) : '',
  ].filter(Boolean).join('；');
  return (
    <span className={`pa-group-balance${className ? ` ${className}` : ''}`} title={title} data-testid="group-balance-badge">
      <span>{t('可用')}</span>
      {' '}
      <strong>{balance.total === null ? '—' : `${balance.total}${balance.unit ? ` ${balance.unit}` : ''}`}</strong>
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
