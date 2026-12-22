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
  shared_authority_unavailable: '尚未配置可用路由渠道',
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
  revision: number; accounts: NetworkAccount[]; use_account_order?: boolean;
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
  route_version: number; runner_ready: boolean; channels: NetworkChannel[]; supports_account_order?: boolean;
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
      (network.supports_account_order !== undefined && typeof network.supports_account_order !== 'boolean') ||
      !Array.isArray(network.channels) || !Array.isArray(network.models)) {
    throw new Error('Invalid route network');
  }
  const channels = network.channels.map(item => {
    const channel = object(item);
    if (!channel || typeof channel.channel_id !== 'string' || typeof channel.name !== 'string' ||
        typeof channel.mode !== 'string' || typeof channel.revision !== 'number' ||
        (network.supports_account_order === true && typeof channel.use_account_order !== 'boolean') ||
        !Array.isArray(channel.accounts)) throw new Error('Invalid route channel');
    return {
      ...(network.supports_account_order === true ? {use_account_order: channel.use_account_order as boolean} : {}),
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
    ...(network.supports_account_order === true ? {supports_account_order:true} : {}),
    route_version: network.route_version,
    runner_ready: network.runner_ready,
    channels,
    models,
  };
}

export type AccountLine = {
  account_id: string; role: 'primary' | 'backup'; priority: number; weight: number; available: boolean;
};

export type DraftRoute = { use_account_order?: boolean; name: string; mode: NetworkChannel['mode']; accounts: AccountLine[]; expected_revision: number; expected_route_version: number };
type ImpactCandidate = Pick<NetworkCandidate,'account_id'|'model_id'|'eligible'|'role'|'reason'|'channel_name'>;
type ModelImpact = { alias: string; before: number; after: number; lost: boolean; candidates: ImpactCandidate[]; beforeCandidates?: ImpactCandidate[] };
export type RouteImpact = { token: string; changes: ModelImpact[] };

// The gateway folds only ASCII case; Å and å are distinct public aliases.
function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, letter => letter.toLowerCase());
}

function nonnegative(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

// This response authorizes a *subsequent confirmation*, never a write on its own.
type RouteVersion = { use_account_order?: boolean; expected_revision: number; expected_route_version: number };
export type RollbackDraft = RouteVersion & {target_revision: number};
export type RollbackImpact = RouteImpact & { forced: Array<{account_id:string; reason:string}> };
export function readImpact(data: unknown, id: string, draft: RouteVersion): RouteImpact {
  return parseImpact(data,id,draft,'draft_impact');
}
export function readRollbackImpact(data:unknown, id:string, draft:RollbackDraft, target:HistoryRow): RollbackImpact {
  const impact = parseImpact(data,id,draft,'rollback_impact');
  const row = object(object(data)?.impact);
  if (target.revision !== draft.target_revision || row?.restored_from_revision !== draft.target_revision ||
      !Array.isArray(row.forced_unavailable)) throw new Error('Invalid rollback target');
  const seen = new Set<string>();
  const forced = row.forced_unavailable.map(raw => {
    const account = object(raw);
    if (!account || typeof account.account_id !== 'string' || seen.has(account.account_id) ||
        typeof account.reason !== 'string' || !account.reason ||
        !target.accounts.some(a => a.account_id === account.account_id && a.available))
      throw new Error('Invalid forced-unavailable account');
    seen.add(account.account_id);
    return { account_id:account.account_id, reason:account.reason };
  });
  return {...impact,forced};
}
function parseImpact(data: unknown, id: string, draft: RouteVersion, kind: 'draft_impact' | 'rollback_impact'): RouteImpact {
  const r = object(object(data)?.impact);
  if (!r || r.kind !== kind || r.scope !== 'plugin_routes_only' || r.channel_id !== id ||
      r.base_channel_revision !== draft.expected_revision || r.base_route_version !== draft.expected_route_version ||
      (draft.use_account_order !== undefined && r.use_account_order !== draft.use_account_order) ||
      typeof r.impact_token !== 'string' || !/^[a-f0-9]{64}$/.test(r.impact_token) || !Array.isArray(r.changed_models))
    throw new Error('Invalid route impact');
  const seen = new Set<string>();
  const changes = r.changed_models.map(entry => {
    const m = object(entry);
    if (!m || typeof m.public_model !== 'string' || !m.public_model || seen.has(asciiLower(m.public_model)) ||
        !nonnegative(m.before_eligible_count) || !nonnegative(m.after_eligible_count) ||
        m.lost_last_eligible_plugin_route !== (m.before_eligible_count > 0 && m.after_eligible_count === 0) ||
        !Array.isArray(m.candidates)) throw new Error('Invalid route impact model');
    seen.add(asciiLower(m.public_model));
    const decodeCandidates = (items: unknown[]): ImpactCandidate[] => items.map(raw => {
      const c = object(raw);
      if (!c || typeof c.public_model !== 'string' || asciiLower(c.public_model) !== asciiLower(String(m.public_model)) ||
          typeof c.account_id !== 'string' || typeof c.model_id !== 'string' || typeof c.eligible !== 'boolean' ||
          typeof c.reason !== 'string' || (c.channel_name !== null && typeof c.channel_name !== 'string') ||
          (c.role !== 'primary' && c.role !== 'backup' && c.role !== null) || (c.eligible && c.role === null))
        throw new Error('Invalid route impact candidate');
      return { account_id:c.account_id, model_id:c.model_id, eligible:c.eligible, role:c.role, reason:c.reason, channel_name:c.channel_name };
    });
    const candidates = decodeCandidates(m.candidates);
    let beforeCandidates: ImpactCandidate[] | undefined;
    if (draft.use_account_order !== undefined) {
      if (!Array.isArray(m.before_candidates)) throw new Error('Missing prior account order');
      beforeCandidates = decodeCandidates(m.before_candidates);
      if (beforeCandidates.filter(c => c.eligible).length !== m.before_eligible_count ||
          [...beforeCandidates, ...candidates].some(c => !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(c.account_id)))
        throw new Error('Invalid account order evidence');
    }
    if (candidates.filter(c => c.eligible).length !== m.after_eligible_count) throw new Error('Inconsistent route impact');
    return {alias:m.public_model, before:m.before_eligible_count, after:m.after_eligible_count, lost:m.lost_last_eligible_plugin_route as boolean, candidates, ...(beforeCandidates ? {beforeCandidates} : {})};
  });
  return { token:r.impact_token, changes };
}

type HistoryRow = {revision:number;name:string;mode:NetworkChannel['mode'];accounts:AccountLine[]};
export function readRouteHistory(data:unknown, id:string, currentRevision:number, routeVersion:number) {
  const history = object(object(data)?.history);
  if (!history || history.channel_id !== id || !nonnegative(history.current_revision) || !nonnegative(history.route_version) ||
      !nonnegative(history.retention) || history.retention < 1 || !Array.isArray(history.revisions) ||
      history.revisions.length > history.retention) throw new Error('Invalid route history');
  if (history.current_revision !== currentRevision || history.route_version !== routeVersion)
    throw Object.assign(new Error('History snapshot changed'),{status:409});
  let prior = history.current_revision;
  const revisions: HistoryRow[] = history.revisions.map(raw => {
    const r=object(raw);
    if (!r || !nonnegative(r.revision) || r.revision < 1 || r.revision >= prior ||
        currentRevision-r.revision > Number(history.retention) || typeof r.name !== 'string' ||
        (r.mode !== 'ordinary' && r.mode !== 'single_key' && r.mode !== 'upstream_managed') ||
        !Array.isArray(r.accounts) || !r.accounts.length || r.accounts.length > 64) throw new Error('Invalid route revision');
    prior=r.revision;
    const seen=new Set<string>();
    const accounts: AccountLine[] = r.accounts.map(entry => {
      const a=object(entry);
      if(!a || typeof a.account_id !== 'string' || seen.has(a.account_id) || (a.role !== 'primary' && a.role !== 'backup') ||
         typeof a.priority !== 'number' || !Number.isSafeInteger(a.priority) || Math.abs(a.priority)>1000000 ||
         !nonnegative(a.weight) || a.weight<1 || a.weight>1000 || typeof a.available !== 'boolean') throw new Error('Invalid archived account');
      seen.add(a.account_id);
      return {account_id:a.account_id, role:a.role, priority:a.priority, weight:a.weight, available:a.available};
    });
    return {revision:r.revision,name:r.name,mode:r.mode,accounts};
  });
  return {retention:history.retention,revisions};
}
