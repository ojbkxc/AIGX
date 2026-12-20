import { describe, expect, it } from 'vitest';
import { summarizeChannelHealth, type BreakerInfo, type ChannelItem } from './Channels';

type Row = Partial<ChannelItem> & { id: string | number };
const rows = (items: Row[]): ChannelItem[] => items.map((item) => ({
  name: String(item.id), channel_type: 'openai_compatible', status: 'enabled', priority: 0, weight: 1,
  ...item,
}) as ChannelItem);
const breaker = (state: string): BreakerInfo => ({ state, failure_count: 0, cooldown_remaining_secs: 0 });
const key = (status: string, cooldown_until: number | null = null) => ({ id: 'k', key_hint: '••••', status, cooldown_until } as never);

describe('summarizeChannelHealth — 只聚合真实字段', () => {
  it('counts enabled/disabled, breakers, latency samples and key health from loaded rows', () => {
    const now = Math.floor(Date.now() / 1000);
    const summary = summarizeChannelHealth(rows([
      { id: 'a', status: 'enabled', response_time: 120, key_count: 2, api_keys: [key('enabled'), key('enabled', now + 60)] },
      { id: 'b', status: 'disabled', response_time: 900 },
      { id: 'c', status: 'enabled', response_time: 2400, api_keys: [key('disabled')], key_count: 3 },
    ]), {
      a: breaker('closed'),
      b: breaker('open'),
      c: breaker('halfopen'),
    });
    expect(summary).toMatchObject({
      total: 3, enabled: 2, disabled: 1,
      breakerTracked: 3, breakerOpen: 1, breakerHalfOpen: 1,
      responseSamples: 3, avgResponseMs: 1140,
      responseFast: 1, responseMedium: 1, responseSlow: 1,
      keysAvailable: 1, keysCooling: 1, keysDisabled: 1, keysUnknown: 2,
    });
    expect(summary.knownKeys).toBe(5);
  });

  it('keeps missing evidence explicit instead of zero-filling as healthy', () => {
    const summary = summarizeChannelHealth(rows([
      { id: 'a', status: 'enabled' },
      { id: 'b', status: 'disabled', channel_type: 'account', api_keys: [key('enabled')], key_count: 1 },
    ]), {});
    expect(summary.total).toBe(2);
    expect(summary.breakerTracked).toBe(0);
    expect(summary.breakerOpen + summary.breakerHalfOpen).toBe(0);
    expect(summary.responseSamples).toBe(0);
    expect(summary.avgResponseMs).toBeNull();
    // 账号池型不计入无独立 Key 池的健康汇总
    expect(summary.knownKeys).toBe(0);
    expect(summary.keysAvailable).toBe(0);
  });

  it('counts balance check failures and ignores non-finite latency values', () => {
    const summary = summarizeChannelHealth(rows([
      { id: 'a', response_time: Number.NaN, balance_last_error: 'quota denied' },
      { id: 'b', response_time: 50, balance_last_error: null },
      { id: 'c', balance_last_error: '' },
    ]), {});
    expect(summary.responseSamples).toBe(1);
    expect(summary.responseFast).toBe(1);
    expect(summary.avgResponseMs).toBe(50);
    expect(summary.balanceErrors).toBe(1);
  });

  it('counts partial key snapshots as unknown coverage', () => {
    const summary = summarizeChannelHealth(rows([
      { id: 'a', key_count: 4, api_keys: [key('enabled')] },
    ]), {});
    expect(summary.keysAvailable).toBe(1);
    expect(summary.keysUnknown).toBe(3);
    expect(summary.knownKeys).toBe(4);
  });

  it('returns an honest empty summary for no rows', () => {
    expect(summarizeChannelHealth([], {})).toMatchObject({
      total: 0, enabled: 0, disabled: 0, breakerTracked: 0, responseSamples: 0,
      avgResponseMs: null, knownKeys: 0, balanceErrors: 0,
    });
  });
});
