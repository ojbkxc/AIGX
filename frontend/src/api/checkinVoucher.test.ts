import { afterEach, describe, expect, it, vi } from 'vitest';
import { getActiveCheckinVoucher, parseVoucherHistory } from './checkinVoucher';

describe('checkinVoucher history parsing', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parseVoucherHistory tolerates missing/invalid input and non-https inviteUrl', () => {
    expect(parseVoucherHistory(undefined)).toEqual([]);
    expect(parseVoucherHistory(null)).toEqual([]);
    expect(parseVoucherHistory('bad')).toEqual([]);
    expect(
      parseVoucherHistory([
        null,
        { code: '' },
        { campaignId: 'c1', code: ' CODE-A ', inviteUrl: 'http://example.com/', claimedAt: 123 },
        { campaignId: 'c2', code: 'CODE-B', inviteUrl: 'https://example.com/r', claimedAt: 'x' },
      ]),
    ).toEqual([
      { campaignId: 'c1', code: 'CODE-A', inviteUrl: '', claimedAt: 123 },
      { campaignId: 'c2', code: 'CODE-B', inviteUrl: 'https://example.com/r', claimedAt: 0 },
    ]);
  });

  it('getActiveCheckinVoucher defaults history to [] and keeps history on active:false fetch payload', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: true, data: { active: false } }) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            active: false,
            history: [{ campaignId: 'c1', code: 'CODE-1', inviteUrl: 'https://example.com/', claimedAt: 1700000000000 }],
          },
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const missing = await getActiveCheckinVoucher();
    expect(missing.history).toEqual([]);

    const withHistory = await getActiveCheckinVoucher();
    expect(withHistory.active).toBe(false);
    expect(withHistory.history).toEqual([
      { campaignId: 'c1', code: 'CODE-1', inviteUrl: 'https://example.com/', claimedAt: 1700000000000 },
    ]);
  });
});
