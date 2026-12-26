import { describe, expect, it } from 'vitest';
import {
  creditByDay, creditDayStats, creditDayWindow, creditValueForMode, projectCreditAccounts,
  type CreditAccount,
} from './creditSplit';

const accounts: CreditAccount[] = [
  {
    id: 'a', label: 'A', creditUsed: 10, creditExpired: 5, resets: 1, partial: false,
    daily: [
      { date: '2026-05-10', creditUsed: 4, creditExpired: 5, resets: 1, partial: false },
      { date: '2026-05-11', creditUsed: 6, creditExpired: 0, resets: 0, partial: false },
    ],
  },
  {
    id: 'b', label: 'B', creditUsed: 0, creditExpired: 8, resets: 0, partial: false,
    daily: [{ date: '2026-05-10', creditUsed: 0, creditExpired: 8, resets: 0, partial: false }],
  },
];

describe('creditSplit (A2A v3.7.6 credit-data parity)', () => {
  it('computes mode values without dropping expired-only accounts', () => {
    expect(creditValueForMode(10, 5, 'usage')).toBe(10);
    expect(creditValueForMode(10, 5, 'expired')).toBe(5);
    expect(creditValueForMode(10, 5, 'all')).toBe(15);

    const usage = projectCreditAccounts(accounts, 'usage');
    expect(usage.total).toBe(10);
    expect(usage.accounts.map(a => a.id)).toEqual(['a']);
    expect(usage.accounts[0].resets).toBe(1);

    const exp = projectCreditAccounts(accounts, 'expired');
    expect(exp.total).toBe(13);
    expect(exp.accounts.map(a => a.id)).toEqual(['b', 'a']);
    expect(exp.accounts.every(a => a.resets === 0)).toBe(true);

    const all = projectCreditAccounts(accounts, 'all');
    expect(all.total).toBe(23);
    expect(all.accounts.map(a => a.id)).toEqual(['a', 'b']);
  });

  it('aggregates daily points per mode and computes day stats and windows', () => {
    const byDayAll = creditByDay(accounts, 'all');
    const p10 = byDayAll.get('2026-05-10');
    expect(p10?.value).toBe(17);
    expect(p10?.used).toBe(4);
    expect(p10?.expired).toBe(13);

    const byDayExp = creditByDay(accounts, 'expired');
    expect(byDayExp.get('2026-05-11')).toBeUndefined();
    expect(creditDayStats(byDayExp).measured).toBe(1);
    expect(creditDayStats(byDayExp).peak?.date).toBe('2026-05-10');

    const win = creditDayWindow('2026-05-10', '2026-05-12', 0, byDayAll);
    expect(win.rows).toHaveLength(3);
    expect(win.rows[0].value).toBe(17);
    // 未返回的自然日不当作 0（value 保持 null）
    expect(win.rows[2].value).toBeNull();
  });

  it('partial single-snapshot days without measurable value do not fabricate 0', () => {
    const partialOnly = creditByDay([
      { id: 'p', label: 'P', creditUsed: 0, creditExpired: 0, resets: 0, partial: true,
        daily: [{ date: '2026-05-10', creditUsed: 0, creditExpired: 0, resets: 0, partial: true }] },
    ], 'all');
    expect(partialOnly.get('2026-05-10')?.value).toBeNull();
  });
});
