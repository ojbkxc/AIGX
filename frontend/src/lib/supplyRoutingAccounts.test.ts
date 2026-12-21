import { describe, expect, it } from 'vitest';
import { buildSupplyRoutingAccounts } from './supplyRoutingAccounts';

const channel = (id: string, extra = {}) =>
  ({ id, name: 'Same name', channel_type: 'openai', status: 'enabled', ...extra });
const source = (channel_id: string, kind = 'channel') => ({ channel_id, kind, name: '' });
const model = (channelIds: string[], aliases: string[]) => ({
  enabled: true, sources: channelIds.map(id => source(id)), aliases, alias_entries: [],
});

describe('buildSupplyRoutingAccounts', () => {
  it('keeps independent channels and never exposes credential or upstream identifiers', () => {
    expect(buildSupplyRoutingAccounts(
      [channel('a', { api_key: 'example', models: ['upstream-model'] }), channel('b')],
      [model(['a', 'b'], ['Public/Name'])],
    )).toEqual([
      { channelId: 'a', name: 'Same name', aliases: ['Public/Name'] },
      { channelId: 'b', name: 'Same name', aliases: ['Public/Name'] },
    ]);
  });

  it('excludes disabled, plugin-owned, account-kind, and ambiguous duplicate channels', () => {
    expect(buildSupplyRoutingAccounts([
      channel('disabled', { status: 'disabled' }), channel('plugin', { channel_type: 'plugin' }),
      channel('legacy', { channel_type: 'account' }), channel('claimed'), channel('dupe'), channel('dupe'), channel('a'),
    ], [], ['claimed'])).toEqual([{ channelId: 'a', name: 'Same name', aliases: [] }]);
  });

  it('does not infer routes from legacy account sources, disabled mappings, or case collisions', () => {
    expect(buildSupplyRoutingAccounts([channel('a')], [
      model(['a'], ['Example', 'Example']),
      model(['a'], ['example']),
      { ...model(['a'], ['LegacyFallback']), alias_entries: [{ alias: 'Off', target: 'raw', enabled: false }] },
      { ...model([], ['Legacy']), sources: [source('a', 'account')] },
      { ...model(['a'], ['No']), enabled: false },
      model(['a'], ['Canonical']),
    ])[0]?.aliases).toEqual(['Canonical']);
  });
});
