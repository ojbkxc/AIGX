import { describe, expect, it } from 'vitest';
import { deriveCheckinAccountStatus } from './checkinAccountStatus';

/**
 * 「今日已签」严格比对账号本地日（A2A todayDone/todayEligible 口径）：
 * 昨天 confirmed 的账号在今日必须回到待签，不能靠 latest 状态冒充今日完成。
 * 旧快照未带 today_day/done_today 时保持既有派生（避免回归旧接口的单位行为）。
 */
function account(overrides: Record<string, unknown> = {}) {
  return {
    account_active: true,
    capability: { state: 'supported' },
    latest: null,
    ...overrides,
  } as never;
}

describe('checkin account status — today gate', () => {
  it('counts a confirmed occurrence on today_day as done', () => {
    const row = account({
      today_day: '2026-12-26',
      latest: { status: 'confirmed', occurrence_day: '2026-12-26' },
    });
    expect(deriveCheckinAccountStatus(row)).toBe('done');
  });

  it('does not count yesterday confirmed as done today', () => {
    const row = account({
      today_day: '2026-12-26',
      latest: { status: 'confirmed', occurrence_day: '2026-12-25' },
    });
    expect(deriveCheckinAccountStatus(row)).toBe('pending');
  });

  it('honors the backend done_today flag when present (checked_in occurrence)', () => {
    const row = account({
      done_today: false,
      today_day: '2026-12-26',
      latest: { status: 'indeterminate', occurrence_day: '2026-12-26', verification: { outcome: 'checked_in' } },
    });
    expect(deriveCheckinAccountStatus(row)).toBe('pending');
  });

  it('keeps legacy snapshots (no today fields) on the previous derivation', () => {
    const row = account({
      latest: { status: 'confirmed', occurrence_day: '2026-12-01' },
    });
    expect(deriveCheckinAccountStatus(row)).toBe('done');
  });

  it('does not treat a prior-day rejection as today failed', () => {
    const row = account({
      today_day: '2026-12-26',
      latest: { status: 'rejected', occurrence_day: '2026-12-25' },
    });
    // 历史失败不变更今日派生：今日未发起即待签（不保留昨日的失败徽标冒充今日失败）。
    expect(deriveCheckinAccountStatus(row)).toBe('pending');
  });
});
