import { A2A_PROTOCOLS } from '../addwizard/customProtocol';
import { object, type Account } from '../types';

export type ConnectionScope = Pick<Account, 'id' | 'tenant_id' | 'provider' | 'channel_id' | 'revision' | 'generation'>;
export type SharedConnection = {
  origin: string | null; protocol: string | null; headers: number; fields: number;
  mode: 'override' | 'default' | 'other'; count: number;
  checkedAt?: number; channelUpdatedAt?: number | null;
};

function quantity(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Project only the scoped, closed-shape display fields; not a general channel editor. */
export function readSharedConnection(data: Record<string, unknown>, scope: ConnectionScope): SharedConnection {
  const c = object(data.connection);
  const count = data.tenant_bound_accounts;
  if (!scope.channel_id || data.account_id !== scope.id || data.tenant_id !== scope.tenant_id ||
      data.provider !== scope.provider || data.channel_id !== scope.channel_id ||
      data.revision !== scope.revision || data.generation !== scope.generation ||
      !quantity(count) || count < 1 || !c || !quantity(c.configured_headers) || !quantity(c.configured_body_fields) ||
      (c.body_mode !== 'override' && c.body_mode !== 'default' && c.body_mode !== 'other')) {
    throw new Error('Invalid shared connection receipt');
  }
  const origin = c.origin;
  if (origin !== null) {
    if (typeof origin !== 'string') throw new Error('Invalid connection origin');
    const url = new URL(origin);
    if (!['https:', 'http:'].includes(url.protocol) || url.origin !== origin) throw new Error('Invalid connection origin');
  }
  const protocol = c.declared_protocol;
  const label = A2A_PROTOCOLS.find(p => p.id === protocol)?.label;
  if (protocol !== null && protocol !== 'other' && !label) throw new Error('Invalid declared protocol');
  const time = (v: unknown): v is number => quantity(v) && v > 0 && v <= 8.64e15;
  const checked = data.checked_at_ms, updated = data.channel_updated_at_ms;
  // Legacy receipts may omit both timestamps; do not invent a version for them.
  if ((checked !== undefined || updated !== undefined) &&
    (!time(checked) || (updated !== null && (!time(updated) || updated > checked)))) {
    throw new Error('Invalid connection timestamps');
  }
  return { ...(time(checked) ? { checkedAt: checked, channelUpdatedAt: updated as number | null } : {}),
    origin, protocol: label ?? (protocol === 'other' ? 'other' : null),
    headers: c.configured_headers, fields: c.configured_body_fields, mode: c.body_mode, count };
}

export const sharedFields = [
  ['origin', '主机'], ['protocol', '配置中声明的协议'],
  ['headers', '已配置的附加请求头数'], ['fields', '已配置的附加请求体字段数'],
  ['mode', '请求体合并方式'], ['count', '本租户绑定此渠道的在册账号数'],
] as const;

export function compareSharedConnection(previous: SharedConnection, current: SharedConnection) {
  const fields = sharedFields.filter(([field]) => previous[field] !== current[field]).map(([, label]) => label);
  const versionChanged = previous.channelUpdatedAt != null && current.channelUpdatedAt != null &&
    previous.channelUpdatedAt !== current.channelUpdatedAt;
  return { fields, versionChanged };
}
