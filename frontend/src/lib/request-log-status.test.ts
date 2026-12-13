import { describe, expect, it } from 'vitest';
import { chatSurfaceLabel, purgeObservationLabel } from './request-log-status';

describe('recorded request observations', () => {
  it('distinguishes not run, evaluated with no application, applied and unknown', () => {
    expect(purgeObservationLabel(false, false)).toBe('处理链未运行');
    expect(purgeObservationLabel(false, true)).toBe('已检查，未应用');
    expect(purgeObservationLabel(true, true)).toBe('已标记应用');
    expect(purgeObservationLabel(true, undefined)).toBe('已标记应用');
    expect(purgeObservationLabel(false, undefined)).toBe('未记录');
    expect(purgeObservationLabel(undefined, undefined)).toBe('未记录');
    expect(purgeObservationLabel('true', true)).toBe('未记录');
  });

  it('only recognizes known chat surfaces', () => {
    expect(['dreamland', 'web_chat', 'chat_debug', 'other', undefined].map(chatSurfaceLabel))
      .toEqual(['心动梦境', '网页聊天', '聊天调试', null, null]);
  });
});
