import type { ManagedModel } from '../types';
import { routingAliasKey } from './routingAlias';

type SupplyChannel = {
  id: string | number;
  name: string;
  status?: string;
  channel_type?: string;
  plugin_provider?: string;
};
type CatalogRow = Pick<ManagedModel, 'enabled' | 'sources' | 'aliases' | 'alias_entries'>;

export interface SupplyRoutingAccount {
  channelId: string;
  name: string;
  aliases: string[];
}

/** Read-only inventory projection, not an eligibility decision or a plugin routing write target. */
export function buildSupplyRoutingAccounts(
  channels: readonly SupplyChannel[],
  models: readonly CatalogRow[],
  pluginAccountChannelIds: Iterable<string> = [],
): SupplyRoutingAccount[] {
  const unavailable = new Set(pluginAccountChannelIds);
  const rows = new Map<string, SupplyRoutingAccount>();
  for (const channel of channels) {
    const channelId = String(channel.id);
    if (rows.has(channelId)) unavailable.add(channelId);
    if (!channelId || channel.status !== 'enabled'
      || !channel.channel_type || ['plugin', 'account', 'accounts'].includes(channel.channel_type.toLowerCase())
      || channel.plugin_provider) {
      unavailable.add(channelId);
      continue;
    }
    rows.set(channelId, { channelId, name: channel.name, aliases: [] });
  }
  for (const id of unavailable) rows.delete(id);

  const spellings = new Map<string, string | null>();
  const channelKeys = new Map<string, Set<string>>();
  for (const model of models) {
    if (!model.enabled) continue;
    const aliases = (model.alias_entries?.length
      ? model.alias_entries.filter(entry => entry.enabled === true).map(entry => entry.alias)
      : model.aliases ?? []).filter(alias => alias && alias.trim() === alias && [...alias].every((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127));
    if (!aliases.length) continue;
    for (const alias of aliases) {
      const key = routingAliasKey(alias);
      if (!spellings.has(key)) spellings.set(key, alias);
      else if (spellings.get(key) !== alias) spellings.set(key, null);
    }
    for (const source of model.sources) {
      if (source.kind !== 'channel' || !rows.has(source.channel_id)) continue;
      let keys = channelKeys.get(source.channel_id);
      if (!keys) channelKeys.set(source.channel_id, keys = new Set());
      for (const alias of aliases) keys.add(routingAliasKey(alias));
    }
  }
  for (const [id, keys] of channelKeys) {
    const row = rows.get(id)!;
    for (const key of keys) {
      const alias = spellings.get(key);
      if (alias) row.aliases.push(alias);
    }
  }
  return [...rows.values()];
}
