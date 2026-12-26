import { describe, expect, it } from 'vitest';
import {
  CHECKIN_ACCOUNT_STATUSES,
  checkinAccountStatusHint,
  checkinAccountStatusLabel,
  deriveCheckinAccountStatus, deriveDailyCheckinStatus,
  type CheckinStatusAccount,
} from './checkinAccountStatus';

const account = (overrides: Partial<CheckinStatusAccount> = {}): CheckinStatusAccount => ({
  account_active: true,
  capability: { state: 'supported' },
  latest: null,
  ...overrides,
});
const latest = (status: string, verification?: string | null): CheckinStatusAccount['latest'] => ({
  status,
  verification: verification === undefined ? null : verification === null ? null : { outcome: verification },
});

describe('deriveCheckinAccountStatus', () => {
  it('maps inactive accounts to disabled before any history or capability', () => {
    expect(deriveCheckinAccountStatus(account({ account_active: false, latest: latest('confirmed') }))).toBe('disabled');
    expect(deriveCheckinAccountStatus(account({
      account_active: false, capability: { state: 'unsupported' }, latest: latest('rejected'),
    }))).toBe('disabled');
  });

  it('maps unsupported or unconfirmed capabilities to unsupported, never failed or done', () => {
    expect(deriveCheckinAccountStatus(account({ capability: { state: 'unsupported' }, latest: latest('confirmed') }))).toBe('unsupported');
    expect(deriveCheckinAccountStatus(account({ capability: { state: 'unsupported' }, latest: latest('rejected') }))).toBe('unsupported');
    expect(deriveCheckinAccountStatus(account({ capability: { state: 'unknown' }, latest: latest('confirmed') }))).toBe('unsupported');
    expect(deriveCheckinAccountStatus(account({ capability: { state: 'unknown' }, latest: latest('indeterminate') }))).toBe('unsupported');
  });

  it('keeps prior results for history, but requires scoped day evidence for daily status', () => {
    const yesterday = account({ latest: latest('confirmed') });
    expect(deriveCheckinAccountStatus(yesterday)).toBe('done');
    expect(deriveDailyCheckinStatus(yesterday)).toBe('unknown');
    expect(deriveDailyCheckinStatus({ ...yesterday, today: null })).toBe('unknown');
    expect(deriveDailyCheckinStatus({ ...yesterday, today: { occurrence: null } })).toBe('pending');
    expect(deriveDailyCheckinStatus({ ...yesterday, today: { occurrence: latest('rejected') } })).toBe('failed');
    expect(deriveDailyCheckinStatus({ ...yesterday, today: { occurrence: latest('confirmed') } })).toBe('done');
  });

  it('maps no history to pending', () => {
    expect(deriveCheckinAccountStatus(account())).toBe('pending');
  });

  it('maps confirmed or verified checked-in results to done', () => {
    expect(deriveCheckinAccountStatus(account({ latest: latest('confirmed') }))).toBe('done');
    expect(deriveCheckinAccountStatus(account({ latest: latest('started', 'checked_in') }))).toBe('done');
    expect(deriveCheckinAccountStatus(account({ latest: latest('indeterminate', 'checked_in') }))).toBe('done');
    expect(deriveCheckinAccountStatus(account({ latest: latest('claimed', 'checked_in') }))).toBe('done');
  });

  it('maps upstream rejection to failed, even when a stale verification says checked in', () => {
    expect(deriveCheckinAccountStatus(account({ latest: latest('rejected') }))).toBe('failed');
    expect(deriveCheckinAccountStatus(account({ latest: latest('rejected', 'checked_in') }))).toBe('failed');
  });

  it('maps a captcha requirement to manual without auto-solving or retrying', () => {
    expect(deriveCheckinAccountStatus(account({ latest: latest('captcha') }))).toBe('manual');
    expect(deriveCheckinAccountStatus(account({ latest: latest('captcha', 'unknown') }))).toBe('manual');
    expect(deriveCheckinAccountStatus(account({ latest: latest('captcha', 'checked_in') }))).toBe('manual');
  });

  it('maps in-flight or claimed occurrences without unresolved verification to processing', () => {
    expect(deriveCheckinAccountStatus(account({ latest: latest('claimed') }))).toBe('processing');
    expect(deriveCheckinAccountStatus(account({ latest: latest('started') }))).toBe('processing');
    expect(deriveCheckinAccountStatus(account({ latest: latest('started', null) }))).toBe('processing');
  });

  it('maps indeterminate, unresolved verification and unknown states to manual without auto retry', () => {
    expect(deriveCheckinAccountStatus(account({ latest: latest('indeterminate') }))).toBe('manual');
    expect(deriveCheckinAccountStatus(account({ latest: latest('indeterminate', 'unknown') }))).toBe('manual');
    expect(deriveCheckinAccountStatus(account({ latest: latest('indeterminate', 'not_checked_in') }))).toBe('manual');
    expect(deriveCheckinAccountStatus(account({ latest: latest('started', 'unknown') }))).toBe('manual');
    expect(deriveCheckinAccountStatus(account({ latest: latest('started', 'not_checked_in') }))).toBe('manual');
    expect(deriveCheckinAccountStatus(account({ latest: latest('mystery') }))).toBe('manual');
  });

  it('provides labels and hints for every derived status', () => {
    const t = (key: string) => key;
    expect(CHECKIN_ACCOUNT_STATUSES.map(status => checkinAccountStatusLabel(status, t))).toEqual([
      '已签', '处理中', '待人工处理', '失败', '待签', '已撤销', '不适用', '状态未知',
    ]);
    expect(CHECKIN_ACCOUNT_STATUSES.map(status => checkinAccountStatusHint(status, t))).toEqual([
      '今日已签到成功',
      '已发起，结果待核对',
      '结果待核对，需人工核对，不自动补签',
      '上游拒绝',
      '今日尚未签到',
      '账号已撤销',
      '不适用签到（能力未确认或不支持）',
      '状态未知',
    ]);
  });
});
