import { describe, expect, it } from 'vitest';
import {
  CHANNEL_SEARCH_MAX_CHARS,
  buildChannelListQuery,
  normalizeChannelFilters,
  normalizeChannelSearch,
} from './channel-filters';

describe('channel filter contract', () => {
  it('keeps valid persisted values', () => {
    expect(normalizeChannelFilters({
      state: 'on', kind: 'key', type: 'anthropic', sort: 'priority', search: 'gpt',
    })).toEqual({
      state: 'on', kind: 'key', type: 'anthropic', sort: 'priority', search: 'gpt',
    });
  });

  it('falls back to safe defaults for stale or malformed stored values', () => {
    expect(normalizeChannelFilters({
      state: 'enabled', kind: 'pool', type: 'account', sort: 'bogus', search: 42,
    })).toEqual({
      state: 'all', kind: 'all', type: 'all', sort: 'default', search: '',
    });
    expect(normalizeChannelFilters(null)).toEqual({
      state: 'all', kind: 'all', type: 'all', sort: 'default', search: '',
    });
  });

  it('bounds search by backend character limit and trims whitespace', () => {
    const long = '渠'.repeat(CHANNEL_SEARCH_MAX_CHARS + 20);
    const bounded = normalizeChannelSearch(`  ${long}  `);
    expect(Array.from(bounded)).toHaveLength(CHANNEL_SEARCH_MAX_CHARS);
    expect(normalizeChannelSearch('  gpt-4o  ')).toBe('gpt-4o');
  });

  it('builds the exact backend list query with bounded search', () => {
    expect(buildChannelListQuery({
      state: 'off', kind: 'account', type: 'plugin', sort: 'balance', search: '  模型  ',
    })).toEqual({
      search: '模型',
      state: 'off',
      kind: 'account',
      channel_type: 'plugin',
      sort: 'balance',
    });
  });
});
