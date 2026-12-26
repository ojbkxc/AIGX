import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { checkinCapabilityStateLabel, checkinOccurrenceLabel, checkinVerificationLabel } from '../../lib/pluginStatus';
import {
  checkinAccountStatusLabel, deriveCheckinAccountStatus, deriveDailyCheckinStatus, type CheckinAccountStatus,
} from '../../lib/checkinAccountStatus';
import type { CheckinIndex } from './types';

export type CheckinAccount = CheckinIndex['accounts'][number];

/** 毫秒时间戳 → 本地可读时间；缺失 / 非法给 `—`（照 A2A checkin-types formatTime）。 */
export function formatTime(value: unknown, locale?: string): string {
  const stamp = Number(value);
  if (!Number.isFinite(stamp) || stamp <= 0) return '—';
  const date = new Date(stamp);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(locale || undefined, { hour12: false });
}

const pad = (n: number) => String(n).padStart(2, '0');
/** 毫秒 → `MM-DD HH:MM`（记录表时间列，照 A2A formatShort）。 */
export function formatShort(value: unknown): string {
  const stamp = Number(value);
  if (!Number.isFinite(stamp) || stamp <= 0) return '—';
  const date = new Date(stamp);
  if (Number.isNaN(date.getTime())) return '—';
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 状态徽标色调（与 A2A checkin-result 同档；这里映射 AIGX 的状态字典）。 */
export type StatusTone = 'success' | 'warning' | 'destructive' | 'outline' | 'brand';
export function accountStatusTone(status: CheckinAccountStatus): StatusTone {
  switch (status) {
    case 'done': return 'success';
    case 'processing': return 'brand';
    case 'manual': return 'warning';
    case 'failed': return 'destructive';
    default: return 'outline';
  }
}

/** `doneOf` 由各 tab 自己给判据；按 all/done/pending 过滤（照 A2A byStatus）。 */
export type StatusFilter = 'all' | 'done' | 'pending';
export function byStatus<T>(rows: T[], filter: StatusFilter, doneOf: (row: T) => boolean): T[] {
  if (filter === 'all') return rows;
  return rows.filter(row => (filter === 'done') === doneOf(row));
}

/** 一条筛选器的三档：全部 / 已完成 / 未完成（计数一起算，照 A2A filterOptions）。 */
export function filterOptions(t: TFunction, labels: readonly [string, string, string], total: number, done: number) {
  return [
    { value: 'all' as const, label: t(labels[0]), count: total },
    { value: 'done' as const, label: t(labels[1]), count: done },
    { value: 'pending' as const, label: t(labels[2]), count: Math.max(0, total - done) },
  ];
}

/** 账号行的「今日已签」判据：每日签到 tab 的完成判定与徽标共用。 */
export function accountIsDone(row: CheckinAccount): boolean {
  return deriveDailyCheckinStatus(row) === 'done';
}

/** 需要人工核对 / 补签的账号判据：总览「待核对」与「定时补签」列表共用同一口径。 */
export function needsCheckinReconcile(row: CheckinAccount): boolean {
  return deriveCheckinAccountStatus(row) === 'manual';
}

const MOBILE_QUERY = '(max-width: 767px)';
function subscribeMobile(notify: () => void) {
  const media = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(MOBILE_QUERY)
    : undefined;
  media?.addEventListener?.('change', notify);
  return () => media?.removeEventListener?.('change', notify);
}

/** 响应式移动端断点检测（<=767px），与 useAccountMobile 同模式。 */
export function useCheckinMobile(): boolean {
  return useSyncExternalStore(
    subscribeMobile,
    () => typeof window !== 'undefined' && !!window.matchMedia?.(MOBILE_QUERY).matches,
    () => false,
  );
}

export function useStatusLabels() {
  const { t } = useTranslation();
  return {
    status: (row: CheckinAccount) => checkinAccountStatusLabel(deriveCheckinAccountStatus(row), t),
    capability: (state: string) => checkinCapabilityStateLabel(state, t),
    occurrence: (status: string) => checkinOccurrenceLabel(status, t),
    verification: (outcome: string) => checkinVerificationLabel(outcome, t),
  };
}
