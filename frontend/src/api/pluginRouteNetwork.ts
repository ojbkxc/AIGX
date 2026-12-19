import { authHeaders, handleUnauthorized } from './auth-session';

export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export async function request(signal: AbortSignal, path = '/api/plugins/accounts/pre-enrollments', body?: object, method = body ? 'POST' : 'GET') {
  const response = await fetch(path, {
    method,
    body: body && JSON.stringify(body),
    headers: body ? { ...authHeaders(), 'Content-Type': 'application/json' } : authHeaders(),
    signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (response.status === 401) handleUnauthorized();
  if (!response.ok) throw Object.assign(new Error('Registry request failed'), { status: response.status });
  const envelope = object(await response.json());
  const data = object(envelope?.data);
  if (envelope?.success !== true || !data) throw new Error('Invalid registry response');
  return data;
}

export const PUBLICATION_BLOCKER_TEXT = {
  not_staged: '尚未暂存模型',
  model_not_approved: '模型尚未审核通过',
  review_revoked: '审核已撤回',
  alias_binding_missing: '缺少已审核的模型别名绑定',
  account_binding_missing: '缺少账号绑定审核',
  catalog_stale: '模型同步已过期，请重新同步或手工暂存',
  runner_unavailable: '隔离执行器尚未就绪',
  validation_missing: '缺少原包运行验收',
  shared_authority_unavailable: '共享授权存储尚未接入',
} as const;
export type PublicationBlocker = keyof typeof PUBLICATION_BLOCKER_TEXT;

export const ROUTE_REASON_TEXT = {
  eligible: '可参与路由',
  account_revoked: '账号已撤销',
  account_missing: '账号不存在',
  not_staged: '尚未暂存模型',
  model_not_approved: '模型未审核通过',
  review_revoked: '审核已撤回',
  alias_binding_missing: '缺少别名绑定',
  account_binding_missing: '缺少账号绑定审核',
  account_binding_mismatch: '账号绑定不一致',
  publication_blocked: '发布条件未就绪',
  publication_stale: '发布快照已失效',
  catalog_stale: '模型同步已过期，请重新同步或手工暂存',
  runner_unavailable: '隔离执行器尚未就绪',
  validation_missing: '缺少原包运行验收',
  shared_authority_unavailable: '尚未配置可用路由渠道',
  channel_account_disabled: '路由渠道中的账号已停用',
  route_version_changed: '路由版本已变化',
  route_binding_changed: '路由绑定已变化',
  route_changed: '路由已变化',
  route_corrupt: '路由配置损坏',
} as const;
export type RouteReason = keyof typeof ROUTE_REASON_TEXT;

type NetworkAccount = {
  account_id: string; role: 'primary' | 'backup'; priority: number; weight: number;
  available: boolean; account_status: string; reason: string | null;
};
export type NetworkChannel = {
  channel_id: string; name: string; mode: 'ordinary' | 'single_key' | 'upstream_managed';
  revision: number; accounts: NetworkAccount[];
};
type NetworkCandidate = {
  public_model: string; model_id: string; account_id: string; plugin_id: string;
  plugin_version: string; target: string; catalog_revision: number; route_version: number;
  channel_id: string | null; channel_name: string | null;
  mode: 'ordinary' | 'single_key' | 'upstream_managed' | null;
  role: 'primary' | 'backup' | null; priority: number | null; weight: number | null;
  eligible: boolean; reason: string;
};
export type RouteNetwork = {
  route_version: number; runner_ready: boolean; channels: NetworkChannel[];
  models: Array<{ public_model: string; candidates: NetworkCandidate[] }>;
};

export const MODE_TEXT = {
  ordinary: '普通多账号（首字/工具前可切换）',
  single_key: '单键原地重试',
  upstream_managed: '上游托管（不叠加重试）',
} as const;

export function routeReasonText(reason: string): string {
  if (Object.prototype.hasOwnProperty.call(ROUTE_REASON_TEXT, reason)) {
    return ROUTE_REASON_TEXT[reason as RouteReason];
  }
  if (Object.prototype.hasOwnProperty.call(PUBLICATION_BLOCKER_TEXT, reason)) {
    return PUBLICATION_BLOCKER_TEXT[reason as PublicationBlocker];
  }
  return '不可用';
}

export function readNetwork(value: unknown): RouteNetwork {
  const row = object(value);
  const network = object(row?.network ?? value);
  if (!network || typeof network.route_version !== 'number' || typeof network.runner_ready !== 'boolean' ||
      !Array.isArray(network.channels) || !Array.isArray(network.models)) {
    throw new Error('Invalid route network');
  }
  const channels = network.channels.map(item => {
    const channel = object(item);
    if (!channel || typeof channel.channel_id !== 'string' || typeof channel.name !== 'string' ||
        typeof channel.mode !== 'string' || typeof channel.revision !== 'number' ||
        !Array.isArray(channel.accounts)) throw new Error('Invalid route channel');
    return {
      channel_id: channel.channel_id, name: channel.name,
      mode: channel.mode as NetworkChannel['mode'], revision: channel.revision,
      accounts: channel.accounts.map(entry => {
        const account = object(entry);
        if (!account || typeof account.account_id !== 'string' || typeof account.role !== 'string' ||
            typeof account.priority !== 'number' || typeof account.weight !== 'number' ||
            typeof account.available !== 'boolean' || typeof account.account_status !== 'string' ||
            (account.reason !== null && typeof account.reason !== 'string')) {
          throw new Error('Invalid route channel account');
        }
        return {
          account_id: account.account_id, role: account.role as NetworkAccount['role'],
          priority: account.priority, weight: account.weight, available: account.available,
          account_status: account.account_status, reason: account.reason,
        };
      }),
    };
  });
  const models = network.models.map(item => {
    const model = object(item);
    if (!model || typeof model.public_model !== 'string' || !Array.isArray(model.candidates)) {
      throw new Error('Invalid route model');
    }
    return {
      public_model: model.public_model,
      candidates: model.candidates.map(entry => {
        const candidate = object(entry);
        if (!candidate || typeof candidate.public_model !== 'string' || typeof candidate.model_id !== 'string' ||
            typeof candidate.account_id !== 'string' || typeof candidate.plugin_id !== 'string' ||
            typeof candidate.plugin_version !== 'string' || typeof candidate.eligible !== 'boolean' ||
            typeof candidate.reason !== 'string') {
          throw new Error('Invalid route candidate');
        }
        return candidate as unknown as NetworkCandidate;
      }),
    };
  });
  return {
    route_version: network.route_version,
    runner_ready: network.runner_ready,
    channels,
    models,
  };
}

export type AccountLine = {
  account_id: string; role: 'primary' | 'backup'; priority: number; weight: number; available: boolean;
};
