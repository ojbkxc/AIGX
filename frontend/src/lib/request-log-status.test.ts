import { describe, expect, it } from 'vitest';
import { requestFlagLabel } from './request-log-status';

describe('request log recorded flag', () => {
  it('does not treat a missing or malformed field as a negative result', () => {
    expect([true, false, undefined, null, 'true'].map(requestFlagLabel))
      .toEqual(['已标记', '无标记', '未记录', '未记录', '未记录']);
  });
});
