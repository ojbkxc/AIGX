import { describe, expect, it } from 'vitest';
import {
  buildProviderGroups,
  channelEnabled,
  channelStatusPatch,
  filterGroups,
  sortRowsByPriority,
  type ProviderGroup,
} from './routeChannelGroups';
import type { ChannelItem } from '../../types';

const ch = (overrides: Partial<ChannelItem> = {}): ChannelItem => ({
  id: 'c1', name: '渠道一', channel_type: 'openai', status: 'enabled', priority: 0, weight: 1, ...overrides,
});

describe('channelEnabled / channelStatusPatch', () => {
  it('treats missing or non-disabled status as enabled', () => {
    expect(channelEnabled(ch({ status: undefined }))).toBe(true);
    expect(channelEnabled(ch({ status: 'enabled' }))).toBe(true);
    expect(channelEnabled(ch({ status: 'disabled' }))).toBe(false);
  });
  it('maps boolean to the PATCH body status enum', () => {
    expect(channelStatusPatch(true)).toEqual({ status: 'enabled' });
    expect(channelStatusPatch(false)).toEqual({ status: 'disabled' });
  });
});

describe('buildProviderGroups', () => {
  it('groups by channel_type, keeps order, counts enabled/total', () => {
    const groups = buildProviderGroups([
      ch({ id: 'c1', channel_type: 'openai', status: 'enabled' }),
      ch({ id: 'c2', channel_type: 'openai', status: 'disabled' }),
      ch({ id: 'c3', channel_type: 'anthropic', status: 'enabled' }),
    ]);
    expect(groups.map((g) => g.provider)).toEqual(['openai', 'anthropic']);
    expect(groups[0].total).toBe(2);
    expect(groups[0].enabledCount).toBe(1);
    expect(groups[1].rows.map((r) => r.id)).toEqual(['c3']);
  });

  it('flags inconsistent balance units within a group', () => {
    const groups = buildProviderGroups([
      ch({ id: 'c1', balance_unit: 'USD' }),
      ch({ id: 'c2', balance_unit: 'CNY' }),
    ]);
    expect(groups[0].balanceUnitConsistent).toBe(false);
    const same = buildProviderGroups([
      ch({ id: 'c1', balance_unit: 'usd' }),
      ch({ id: 'c2', balance_unit: 'USD' }),
    ]);
    expect(same[0].balanceUnitConsistent).toBe(true);
  });

  it('normalizes % units and leaves unknown units uppercase', () => {
    const [g] = buildProviderGroups([ch({ id: 'c1', balance_unit: 'percent' }), ch({ id: 'c2', balance_unit: '%' })]);
    expect(g.rows[0].balanceUnit).toBe('%');
    expect(g.rows[1].balanceUnit).toBe('%');
    expect(g.balanceUnitConsistent).toBe(true);
  });
});

describe('filterGroups', () => {
  const groups: ProviderGroup[] = buildProviderGroups([
    ch({ id: 'c1', name: '主账号', channel_type: 'openai' }),
    ch({ id: 'c2', name: '备用', channel_type: 'openai' }),
    ch({ id: 'c3', name: 'claude 账号', channel_type: 'anthropic' }),
  ]);
  it('matches provider name and narrows rows within a matched group', () => {
    const hit = filterGroups(groups, 'openai');
    expect(hit).toHaveLength(1);
    expect(hit[0].rows).toHaveLength(2);
    const row = filterGroups(groups, '主账号');
    expect(row).toHaveLength(1);
    expect(row[0].rows.map((r) => r.id)).toEqual(['c1']);
    expect(row[0].total).toBe(1);
  });
  it('returns all groups on empty query', () => {
    expect(filterGroups(groups, '  ')).toHaveLength(2);
  });
});

describe('sortRowsByPriority', () => {
  it('orders by priority then id without mutating input', () => {
    const rows = buildProviderGroups([
      ch({ id: 'b', priority: 2 }),
      ch({ id: 'a', priority: 2 }),
      ch({ id: 'c', priority: 1 }),
    ])[0].rows;
    expect(sortRowsByPriority(rows).map((r) => r.id)).toEqual(['c', 'a', 'b']);
    expect(rows.map((r) => r.id)).toEqual(['b', 'a', 'c']);
  });
});
