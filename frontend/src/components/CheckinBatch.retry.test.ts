import { describe, expect, it } from 'vitest';
import { retryableReceiptIds } from './CheckinBatch';
import type { Receipt } from '../api/checkinBatch';

/**
 * 批量重跑「重选未成功账号」的选路：确认成功/已占位成功与已排除账号不重跑，
 * 人机验证账号绝不自动重试（A2A 同口径）。
 */
describe('checkin batch retry selection', () => {
  const r = (over: Partial<Receipt>): Receipt => ({
    account_id: '00000000-0000-0000-0000-000000000001',
    outcome: 'confirmed',
    checked: true,
    reason: null,
    ...over,
  });

  it('keeps only non-success, non-excluded, non-captcha receipts', () => {
    const receipts = [
      r({ account_id: 'a' }),
      r({ account_id: 'b', outcome: 'already_claimed', checked: true }),
      r({ account_id: 'c', outcome: 'rejected', checked: false }),
      r({ account_id: 'd', outcome: 'captcha', checked: false }),
      r({ account_id: 'e', outcome: 'excluded', checked: false }),
      r({ account_id: 'f', outcome: 'unconfirmed', checked: false }),
      r({ account_id: 'g', outcome: 'confirmed', checked: false }),
    ];
    expect(retryableReceiptIds(receipts)).toEqual(['c', 'f', 'g']);
  });

  it('returns nothing when every receipt succeeded', () => {
    expect(retryableReceiptIds([
      r({ account_id: 'a' }),
      r({ account_id: 'b', outcome: 'already_claimed', checked: true }),
    ])).toEqual([]);
  });
});
