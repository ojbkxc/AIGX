import type { api } from '../api';

export type CheckinView = { kind: 'loading' | 'checked' | 'disabled' | 'unknown' | 'error' }
  | { kind: 'ready' | 'locked'; completed: number; required: number };

const ERROR: CheckinView = { kind: 'error' };

export function readCheckinView(result: Awaited<ReturnType<typeof api.checkinStatus>>): CheckinView {
  const data = result?.data;
  if (data?.enabled === false || (result?.success === false && result.message === '签到功能未启用')) {
    return { kind: 'disabled' };
  }
  if (result?.success !== true || data?.enabled !== true || typeof data.checked_today !== 'boolean') return ERROR;
  if (data.checked_today) return { kind: 'checked' };
  const { completed_calls: completed, required_calls: required, eligible } = data;
  if (typeof completed !== 'number' || !Number.isSafeInteger(completed) || completed < 0
    || typeof required !== 'number' || !Number.isSafeInteger(required) || required < 1
    || eligible !== (completed >= required)) return { kind: 'unknown' };
  return { kind: eligible ? 'ready' : 'locked', completed, required };
}
