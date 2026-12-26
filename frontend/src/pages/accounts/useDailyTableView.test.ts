import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useDailyTableView } from './useDailyTableView';
import type { Account } from './types';
import type { ProviderUsageItem } from './api';

describe('local daily-use sort', () => {
  afterEach(() => { vi.useRealTimers(); });
  it('returns to saved order at local midnight without another read or provider request', () => {
    const midnight = new Date(2026, 11, 27).getTime();
    vi.useFakeTimers(); vi.setSystemTime(midnight - 1000);
    const make = (id: string) => ({ id, tenant_id:'t', provider:'p', generation:1, status:'active', credential:{ present:true } } as Account);
    const first = make('first'), second = make('second');
    const groups = [{ provider:'p', accounts:[first,second] }];
    const usage = new Map<string,ProviderUsageItem>([[second.id, { account_id:second.id, provider:'p', supported:true,
      dailyUsage:{ account_id:second.id, tenant_id:'t', provider:'p', generation:1, unit:'points', used:0,
        started_at_ms:midnight-2000, checked_at_ms:midnight-1500, resets_at_ms:midnight } }]]);
    const { result } = renderHook(() => useDailyTableView(groups, usage, true));
    act(() => result.current.setUnit('points'));
    expect(result.current.groups[0]?.accounts.map(a => a.id)).toEqual(['second','first']);
    act(() => vi.advanceTimersByTime(1000));
    expect(result.current.activeUnit).toBe('');
    expect(result.current.units).toEqual([]);
    expect(result.current.groups).toBe(groups);
  });
});
