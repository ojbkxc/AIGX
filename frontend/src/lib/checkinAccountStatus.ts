/**
 * 上游供应商签到账号的统一派生状态。
 *
 * 账号列表与详情共用这一份口径，避免各页面从 latest.status / verification /
 * account_active / capability.state 各自拼出不同结论：
 * - 未撤销与能力不支持优先于历史记录，绝不把不支持或未确认显示成失败/成功；
 * - 已确认（confirmed）或上游核对已签（verification=checked_in）才是「已签」；
 * - 上游要求人机验证（captcha）时只标「待人工处理」，不自动解、不自动重试；
 * - 未确认、查证无结果或查证未签都归入「待人工处理」，不自动补签；
 * - 上游明确拒绝才是「失败」。
 */
export type CheckinAccountStatus =
  | 'done'
  | 'processing'
  | 'manual'
  | 'failed'
  | 'pending'
  | 'disabled'
  | 'unsupported'
  | 'unknown';

export const CHECKIN_ACCOUNT_STATUSES: readonly CheckinAccountStatus[] = [
  'done', 'processing', 'manual', 'failed', 'pending', 'disabled', 'unsupported', 'unknown',
];

export type CheckinStatusAccount = {
  account_active: boolean;
  capability: { state: string };
  latest: null | {
    status: string;
    verification?: { outcome: string } | null;
  };
};

export function deriveCheckinAccountStatus(account: CheckinStatusAccount): CheckinAccountStatus {
  if (!account.account_active) return 'disabled';
  if (account.capability.state !== 'supported') return 'unsupported';
  const latest = account.latest;
  if (!latest) return 'pending';
  if (latest.status === 'confirmed') return 'done';
  // A captcha is never auto-solved or retried; a human must handle it.
  if (latest.status === 'captcha') return 'manual';
  if (latest.status === 'rejected') return 'failed';
  const verification = latest.verification?.outcome;
  if (verification === 'checked_in') return 'done';
  if (latest.status === 'indeterminate') return 'manual';
  if (latest.status === 'started') {
    return verification === 'not_checked_in' || verification === 'unknown' ? 'manual' : 'processing';
  }
  if (latest.status === 'claimed') return 'processing';
  return 'manual';
}

/** The legacy latest field is a historical observation, not a same-day
 * receipt. With no day evidence a prior success must not be labelled today. */
export function deriveDailyCheckinStatus(account: CheckinStatusAccount & {
  today?: { occurrence: CheckinStatusAccount['latest'] } | null;
}): CheckinAccountStatus {
  if (!account.account_active) return 'disabled';
  if (account.capability.state !== 'supported') return 'unsupported';
  if (!account.today) return account.today === undefined && !account.latest ? 'pending' : 'unknown';
  return deriveCheckinAccountStatus({ ...account, latest: account.today.occurrence });
}

export const CHECKIN_ACCOUNT_STATUS_TEXT: Record<CheckinAccountStatus, string> = {
  done: '已签',
  processing: '处理中',
  manual: '待人工处理',
  failed: '失败',
  pending: '待签',
  disabled: '已撤销',
  unknown: '状态未知',
  unsupported: '不适用',
};

export const CHECKIN_ACCOUNT_STATUS_HINT: Record<CheckinAccountStatus, string> = {
  done: '今日已签到成功',
  processing: '已发起，结果待核对',
  manual: '结果待核对，需人工核对，不自动补签',
  failed: '上游拒绝',
  pending: '今日尚未签到',
  disabled: '账号已撤销',
  unknown: '状态未知',
  unsupported: '不适用签到（能力未确认或不支持）',
};

export function checkinAccountStatusLabel(status: CheckinAccountStatus, t: (key: string) => string): string {
  return t(CHECKIN_ACCOUNT_STATUS_TEXT[status]);
}

export function checkinAccountStatusHint(status: CheckinAccountStatus, t: (key: string) => string): string {
  return t(CHECKIN_ACCOUNT_STATUS_HINT[status]);
}
