import { api } from '../../api';

const nativeTypes = ['cloudflare', 'openai_compatible', 'anthropic', 'gemini', 'zai', 'vertex'] as const;
type NativeType = typeof nativeTypes[number];

export interface SupplyRoutingChannel {
  id: string;
  name: string;
  channelType: NativeType;
  channel_type: NativeType;
  status: 'enabled' | 'disabled';
  priority?: number;
  weight?: number;
  failure_policy?: 'inherit' | 'request_only' | 'upstream_managed';
  balance?: number;
  balance_unit?: string;
  /** Configured model scope, not verified availability or public aliases. */
  models: string[];
}

function isNative(value: unknown): value is NativeType {
  return nativeTypes.some((type) => type === value);
}

export function parseSupplyRoutingChannels(raw: unknown, includeDisabled = false): SupplyRoutingChannel[] {
  const result = raw as { success?: boolean; data?: unknown; page?: number; page_size?: number; total?: number } | null;
  if (result?.success !== true || !Array.isArray(result.data) || result.page !== 1
    || result.page_size !== 0 || result.total !== result.data.length) {
    throw new Error('Incomplete supply channel snapshot');
  }
  const seen = new Set<string>();
  const rows: SupplyRoutingChannel[] = [];
  for (const channel of result.data) {
    if (typeof channel?.id !== 'string' || !channel.id.trim() || seen.has(channel.id)) {
      throw new Error('Invalid supply channel identity');
    }
    seen.add(channel.id);
    if ((channel.status !== 'enabled' && !(includeDisabled && channel.status === 'disabled')) || !isNative(channel.channel_type)) continue;
    if (typeof channel.name !== 'string' || !Array.isArray(channel.models)
      || !channel.models.every((model: unknown) => typeof model === 'string')) {
      throw new Error('Invalid enabled supply channel');
    }
    const row: SupplyRoutingChannel = { id: channel.id, name: channel.name, status: channel.status,
      channelType: channel.channel_type, channel_type: channel.channel_type, models: [...channel.models] };
    for (const field of ['priority', 'weight', 'balance'] as const) {
      const value = channel[field];
      if (typeof value === 'number' && Number.isFinite(value)) row[field] = value;
    }
    if (typeof channel.balance_unit === 'string') row.balance_unit = channel.balance_unit;
    const policy = channel.failure_policy;
    if (policy === 'inherit' || policy === 'request_only' || policy === 'upstream_managed') row.failure_policy = policy;
    rows.push(row);
  }
  return rows;
}

export async function loadSupplyRoutingChannels(signal?: AbortSignal, includeDisabled = false): Promise<SupplyRoutingChannel[]> {
  // Unfiltered, unpaginated legacy contract: single server snapshot, no page drift.
  return parseSupplyRoutingChannels(await api.listChannels({}, signal), includeDisabled);
}
