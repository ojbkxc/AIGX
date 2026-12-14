import type { UserSubscriptionItem } from '../../types';

type PlanQuota =
  | { kind: 'unlimited' }
  | { kind: 'unknown' }
  | { kind: 'quota'; remaining: number };

const validCounter = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;

export function currentCustomerPlans(
  rows: UserSubscriptionItem[],
  owner: string,
  now: number,
): Array<{ id: string; name: string; expires: number; quota: PlanQuota }> {
  return rows
    .filter((row) => row?.user_id === owner && typeof row.id === 'string' && row.status === 'active' &&
      Number.isSafeInteger(row.start_time) && Number.isSafeInteger(row.end_time) &&
      row.start_time <= now && now < row.end_time)
    .sort((a, b) => a.end_time - b.end_time || a.id.localeCompare(b.id))
    .map((row) => {
      let quota: PlanQuota = { kind: 'unknown' };
      if (validCounter(row.amount_total) && validCounter(row.amount_used)) {
        if (row.amount_total === 0) quota = { kind: 'unlimited' };
        // The entitlement store can reset on the next use. Don't invent a
        // post-reset amount (or show an exhausted prior window as current).
        else if (validCounter(row.next_reset_time) && (row.next_reset_time === 0 || row.next_reset_time > now)) {
          quota = { kind: 'quota', remaining: Math.max(0, row.amount_total - row.amount_used) };
        }
      }
      return {
        id: row.id,
        name: typeof row.plan_name === 'string' && row.plan_name.trim() ? row.plan_name : '',
        expires: row.end_time,
        quota,
      };
    });
}
