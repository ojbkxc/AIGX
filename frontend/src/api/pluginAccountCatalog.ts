import { modelRegistryName, readModelRegistryRows, type ModelRegistryRow } from './modelRegistryDirectory';
import { object, PUBLICATION_BLOCKER_TEXT, ROUTE_REASON_TEXT, type PublicationBlocker, type RouteReason } from './pluginRouteNetwork';
import { isSourceEvidence, type PluginSourceMatch } from './pluginPreview';
import { authHeaders, handleUnauthorized } from './auth-session';

/** Must match `src/plugin_package/account_registry.rs` catalog states. */
export const CATALOG_STATE_TEXT = {
  not_staged: '尚未暂存',
  draft: '草稿',
  approved: '已审核',
  revoked: '已撤回',
} as const;
export type CatalogState = keyof typeof CATALOG_STATE_TEXT;

export function readPublicationBlockers(value: unknown): PublicationBlocker[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((reason): reason is PublicationBlocker =>
    typeof reason === 'string' && Object.prototype.hasOwnProperty.call(PUBLICATION_BLOCKER_TEXT, reason)))];
}

export type CatalogSummary = {
  revision: number;
  state: CatalogState;
  modelCount: number;
  approvedModelCount: number;
  aliasCount: number;
  publishedModelCount: number;
  publishedModels: Array<{ public_model: string; model_id: string }>;
  published: boolean;
  customerVisible: boolean;
  routeEligible: boolean;
  blockers: PublicationBlocker[];
};

const MAX_MODELS = 1024;
const MAX_ALIASES = 1024;

function isBoundedId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && value.trim() === value;
}

function readAliasBindings(value: unknown): Array<{ alias: string; model_id: string }> | null {
  if (!Array.isArray(value) || value.length > MAX_ALIASES) return null;
  const rows: Array<{ alias: string; model_id: string }> = [];
  for (const entry of value) {
    const row = object(entry);
    if (!row || !isBoundedId(row.alias) || !isBoundedId(row.model_id)) return null;
    rows.push({ alias: row.alias, model_id: row.model_id });
  }
  return rows;
}

/** Validate the catalog receipt before showing any summary; never echo raw error text. */
export function readCatalogSummary(value: unknown, accountId: string): CatalogSummary {
  const row = object(value);
  if (!row || row.account_id !== accountId ||
      typeof row.catalog_revision !== 'number' || !Number.isSafeInteger(row.catalog_revision) ||
      row.catalog_revision < 0 || row.catalog_revision > 4096 ||
      typeof row.state !== 'string' || !Object.prototype.hasOwnProperty.call(CATALOG_STATE_TEXT, row.state) ||
      !Array.isArray(row.model_ids) || row.model_ids.length > MAX_MODELS ||
      !row.model_ids.every(isBoundedId) ||
      !Array.isArray(row.approved_model_ids) || row.approved_model_ids.length > MAX_MODELS ||
      !row.approved_model_ids.every(isBoundedId) ||
      !Array.isArray(row.approved_aliases) || readAliasBindings(row.approved_aliases) === null ||
      typeof row.published !== 'boolean' || typeof row.customer_visible !== 'boolean' ||
      typeof row.route_eligible !== 'boolean' ||
      !Array.isArray(row.published_models) || row.published_models.length > MAX_ALIASES) {
    throw new Error('Invalid catalog summary');
  }
  const approvedAliases = readAliasBindings(row.approved_aliases) ?? [];
  const publishedModels: Array<{ public_model: string; model_id: string }> = [];
  for (const entry of row.published_models) {
    const model = object(entry);
    if (!model || !isBoundedId(model.public_model) || !isBoundedId(model.model_id) ||
        model.account_id !== accountId) throw new Error('Invalid catalog summary');
    publishedModels.push({ public_model: model.public_model, model_id: model.model_id });
  }
  return {
    revision: row.catalog_revision,
    state: row.state as CatalogState,
    modelCount: row.model_ids.length,
    approvedModelCount: row.approved_model_ids.length,
    aliasCount: approvedAliases.length,
    publishedModelCount: publishedModels.length,
    publishedModels,
    published: row.published,
    customerVisible: row.customer_visible,
    routeEligible: row.route_eligible,
    blockers: readPublicationBlockers(row.publication_blockers),
  };
}

// ============================================================================
// 统一账号级模型目录投影：GET /api/plugins/account-catalog（组 2 冻结契约）
//
// 四个布尔互相独立、互不冒充：
//   audited           已审核（模型审核通过）
//   published         已发布（管理员发布快照 live）
//   route_available   路由可用（真实路由判据为真）
//   customer_available 仅当请求带 key_id / group 时由后端计算（≠ 路由可用）
// 稳定 ID：account_id = pre-enrollment UUID；model_key = "<account_id>:<model_id>"；
// public_model = 公开别名；alias_key = public_model.to_ascii_lowercase()。
// ============================================================================

export const ACCOUNT_CATALOG_PATH = '/api/plugins/account-catalog';

export const SYNC_STATE_TEXT = {
  manual: '手工暂存',
  fresh: '同步最新',
  stale: '同步已过期',
} as const;
export type SyncState = keyof typeof SYNC_STATE_TEXT;

/** 客户侧可用性原因（未传 key_id/group 时不返回 customer_*，不得当成「不可用」）。 */
export const CUSTOMER_REASON_TEXT = {
  eligible: '对当前测试 Key 可用',
  route_unavailable: '路由尚不可用',
  model_not_priced: '模型未定价',
  model_not_listed: '模型未上架',
  hidden: '模型已隐藏',
  group_not_allowed: '当前分组不允许该模型',
  key_model_not_allowed: 'Key 白名单不含该模型',
  key_provider_not_allowed: 'Key 白名单不含该供应商',
  key_disabled: 'Key 已停用',
  key_expired: 'Key 已过期',
  key_quota_exhausted: 'Key 额度已用尽',
} as const;
export type CustomerReason = keyof typeof CUSTOMER_REASON_TEXT;

export type AccountCatalogSource = {
  kind: 'plugin_account';
  account_id: string;
  provider: string;
  plugin_version: string;
  target: string;
  source_id?: string | null;
  source_label?: string | null;
};

export type AccountCatalogModelRow = {
  model_key: string;
  account_id: string;
  provider: string;
  model_id: string;
  catalog_revision: number;
  origin: 'manual_staging' | 'plugin_sync';
  audited: boolean;
  aliases: string[];
  published: boolean;
  published_aliases: string[];
  route_available: boolean;
  reason_code: RouteReason;
  publication_blockers: PublicationBlocker[];
  source: AccountCatalogSource;
};

export type AccountCatalogAccount = {
  account_id: string;
  instance_id: string;
  provider: string;
  provider_label?: string | null;
  plugin_version: string;
  target: string;
  source_lock: PluginSourceMatch;
  account_revision: number;
  account_status: 'pre_enrolled' | 'revoked';
  provider_account_id?: string | null;
  provider_account_status?: 'pending_login' | 'active' | 'disabled' | 'revoked' | null;
  account_label?: string | null;
  tenant_id?: string | null;
  dispatch_eligible?: boolean | null;
  catalog_revision: number;
  catalog_state: CatalogState;
  origin: 'manual_staging' | 'plugin_sync';
  sync_state: SyncState;
  sync_error?: string | null;
  staged_models: string[];
  audited_model_ids: string[];
  approved_aliases: Array<{ alias: string; model_id: string }>;
  published: boolean;
  published_models: Array<{ public_model: string; model_id: string; account_id: string }>;
  publication_blockers: PublicationBlocker[];
  route_available: boolean;
  models: AccountCatalogModelRow[];
  source: AccountCatalogSource;
};

export type AccountCatalogAliasSource = {
  account_id: string;
  provider: string;
  model_id: string;
  alias: string;
  audited: boolean;
  published: boolean;
  route_available: boolean;
  reason_code: RouteReason;
  customer_available?: boolean;
  customer_reason_code?: CustomerReason;
};

export type AccountCatalogAlias = {
  alias_key: string;
  public_model: string;
  route_available: boolean;
  conflict: boolean;
  sources: AccountCatalogAliasSource[];
  customer_available?: boolean;
  customer_reason_code?: CustomerReason;
};

export type AccountCatalogProjection = {
  registry_accounts?: ModelRegistryRow[];
  route_version: number;
  runner_ready: boolean;
  accounts: AccountCatalogAccount[];
  aliases: AccountCatalogAlias[];
};

function bad(): never {
  throw new Error('Invalid account catalog projection');
}

function isRouteReason(value: unknown): value is RouteReason {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ROUTE_REASON_TEXT, value);
}

function isCustomerReason(value: unknown): value is CustomerReason {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CUSTOMER_REASON_TEXT, value);
}

function optText(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'string' && value.length <= 1024) return value;
  return bad();
}

function optBool(value: unknown): boolean | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'boolean') return value;
  return bad();
}

function strArray(value: unknown, max = 4096): string[] {
  if (!Array.isArray(value) || value.length > max || !value.every((v): v is string => typeof v === 'string')) bad();
  return [...(value as string[])];
}

function readSource(value: unknown): AccountCatalogSource {
  const row = object(value);
  if (!row || row.kind !== 'plugin_account' ||
      typeof row.account_id !== 'string' || typeof row.provider !== 'string' ||
      typeof row.plugin_version !== 'string' || typeof row.target !== 'string') bad();
  return {
    kind: 'plugin_account',
    account_id: row.account_id as string,
    provider: row.provider as string,
    plugin_version: row.plugin_version as string,
    target: row.target as string,
    source_id: optText(row.source_id),
    source_label: optText(row.source_label),
  };
}

function readAccountSource(source: unknown, expectedAccount: string, expectedProvider: string): AccountCatalogSource {
  const parsed = readSource(source);
  if (parsed.account_id !== expectedAccount || parsed.provider !== expectedProvider) bad();
  return parsed;
}

function readModelRow(value: unknown, accountId: string, provider: string): AccountCatalogModelRow {
  const row = object(value);
  if (!row || typeof row.model_key !== 'string' || typeof row.model_id !== 'string' ||
      row.account_id !== accountId || row.provider !== provider ||
      typeof row.catalog_revision !== 'number' || !Number.isSafeInteger(row.catalog_revision) || row.catalog_revision < 0 ||
      typeof row.audited !== 'boolean' || typeof row.published !== 'boolean' ||
      typeof row.route_available !== 'boolean' || !isRouteReason(row.reason_code) ||
      (row.origin !== 'manual_staging' && row.origin !== 'plugin_sync')) bad();
  return {
    model_key: row.model_key as string,
    account_id: row.account_id as string,
    provider: row.provider as string,
    model_id: row.model_id as string,
    catalog_revision: row.catalog_revision as number,
    origin: row.origin,
    audited: row.audited as boolean,
    aliases: strArray(row.aliases),
    published: row.published as boolean,
    published_aliases: strArray(row.published_aliases),
    route_available: row.route_available as boolean,
    reason_code: row.reason_code as RouteReason,
    publication_blockers: readPublicationBlockers(row.publication_blockers),
    source: readAccountSource(row.source, accountId, provider),
  };
}

function readAccount(value: unknown): AccountCatalogAccount {
  const row = object(value);
  if (!row || typeof row.account_id !== 'string' || typeof row.instance_id !== 'string' ||
      typeof row.provider !== 'string' || typeof row.plugin_version !== 'string' ||
      typeof row.target !== 'string' || !isSourceEvidence(row.source_lock) ||
      typeof row.account_revision !== 'number' || !Number.isSafeInteger(row.account_revision) ||
      (row.account_status !== 'pre_enrolled' && row.account_status !== 'revoked') ||
      typeof row.catalog_revision !== 'number' || !Number.isSafeInteger(row.catalog_revision) || row.catalog_revision < 0 ||
      !Object.prototype.hasOwnProperty.call(CATALOG_STATE_TEXT, row.catalog_state as string) ||
      (row.origin !== 'manual_staging' && row.origin !== 'plugin_sync') ||
      !Object.prototype.hasOwnProperty.call(SYNC_STATE_TEXT, row.sync_state as string) ||
      typeof row.published !== 'boolean' || typeof row.route_available !== 'boolean') bad();
  const accountId = row.account_id as string;
  const provider = row.provider as string;
  const source = readAccountSource(row.source, accountId, provider);
  const providerAccountStatus = row.provider_account_status === undefined || row.provider_account_status === null
    ? row.provider_account_status
    : (row.provider_account_status === 'pending_login' || row.provider_account_status === 'active' ||
        row.provider_account_status === 'disabled' || row.provider_account_status === 'revoked')
      ? row.provider_account_status : bad();
  if (!Array.isArray(row.models) || row.models.length > 4096) bad();
  if (!Array.isArray(row.approved_aliases) || !Array.isArray(row.published_models)) bad();
  if (!row.approved_aliases.every((a) => {
    const alias = object(a);
    return !!alias && typeof alias.alias === 'string' && typeof alias.model_id === 'string';
  })) bad();
  if (!row.published_models.every((m) => {
    const model = object(m);
    return !!model && typeof model.public_model === 'string' && typeof model.model_id === 'string' &&
      model.account_id === accountId;
  })) bad();
  return {
    account_id: accountId,
    instance_id: row.instance_id as string,
    provider,
    provider_label: optText(row.provider_label),
    plugin_version: row.plugin_version as string,
    target: row.target as string,
    source_lock: row.source_lock,
    account_revision: row.account_revision as number,
    account_status: row.account_status,
    provider_account_id: optText(row.provider_account_id),
    provider_account_status: providerAccountStatus,
    account_label: optText(row.account_label),
    tenant_id: optText(row.tenant_id),
    dispatch_eligible: optBool(row.dispatch_eligible),
    catalog_revision: row.catalog_revision as number,
    catalog_state: row.catalog_state as CatalogState,
    origin: row.origin,
    sync_state: row.sync_state as SyncState,
    sync_error: optText(row.sync_error),
    staged_models: strArray(row.staged_models),
    audited_model_ids: strArray(row.audited_model_ids),
    approved_aliases: (row.approved_aliases as Array<Record<string, unknown>>).map((a) => ({
      alias: a.alias as string, model_id: a.model_id as string,
    })),
    published: row.published as boolean,
    published_models: (row.published_models as Array<Record<string, unknown>>).map((m) => ({
      public_model: m.public_model as string, model_id: m.model_id as string, account_id: m.account_id as string,
    })),
    publication_blockers: readPublicationBlockers(row.publication_blockers),
    route_available: row.route_available as boolean,
    models: (row.models as unknown[]).map((m) => readModelRow(m, accountId, provider)),
    source,
  };
}

function readAliasSource(value: unknown): AccountCatalogAliasSource {
  const row = object(value);
  if (!row || typeof row.account_id !== 'string' || typeof row.provider !== 'string' ||
      typeof row.model_id !== 'string' || typeof row.alias !== 'string' ||
      typeof row.audited !== 'boolean' || typeof row.published !== 'boolean' ||
      typeof row.route_available !== 'boolean' || !isRouteReason(row.reason_code)) bad();
  const customerAvailable = optBool(row.customer_available);
  const customerReason = row.customer_reason_code === undefined || row.customer_reason_code === null
    ? undefined
    : isCustomerReason(row.customer_reason_code) ? row.customer_reason_code : bad();
  const result: AccountCatalogAliasSource = {
    account_id: row.account_id as string,
    provider: row.provider as string,
    model_id: row.model_id as string,
    alias: row.alias as string,
    audited: row.audited as boolean,
    published: row.published as boolean,
    route_available: row.route_available as boolean,
    reason_code: row.reason_code as RouteReason,
  };
  if (typeof customerAvailable === 'boolean') result.customer_available = customerAvailable;
  if (customerReason !== undefined) result.customer_reason_code = customerReason;
  return result;
}

function readAlias(value: unknown): AccountCatalogAlias {
  const row = object(value);
  if (!row || typeof row.alias_key !== 'string' || typeof row.public_model !== 'string' ||
      typeof row.route_available !== 'boolean' || typeof row.conflict !== 'boolean' ||
      !Array.isArray(row.sources) || row.sources.length > 4096) bad();
  const customerAvailable = optBool(row.customer_available);
  const customerReason = row.customer_reason_code === undefined || row.customer_reason_code === null
    ? undefined
    : isCustomerReason(row.customer_reason_code) ? row.customer_reason_code : bad();
  const result: AccountCatalogAlias = {
    alias_key: row.alias_key as string,
    public_model: row.public_model as string,
    route_available: row.route_available as boolean,
    conflict: row.conflict as boolean,
    sources: (row.sources as unknown[]).map(readAliasSource),
  };
  if (typeof customerAvailable === 'boolean') result.customer_available = customerAvailable;
  if (customerReason !== undefined) result.customer_reason_code = customerReason;
  return result;
}

/** 解析 GET /api/plugins/account-catalog 的 data 载荷；校验失败抛出（不展示半截数据）。 */
export function readAccountCatalogProjection(value: unknown): AccountCatalogProjection {
  const row = object(value);
  if (!row || typeof row.route_version !== 'number' || !Number.isSafeInteger(row.route_version) ||
      typeof row.runner_ready !== 'boolean' || !Array.isArray(row.accounts) || !Array.isArray(row.aliases)) bad();
  const accounts = (row.accounts as unknown[]).map(readAccount);
  const registry = row.registry_accounts === undefined ? undefined : readModelRegistryRows(row.registry_accounts, accounts, row.registry_profiles);
  // The registry reader already checked the exact catalog/tenant/plugin/registry association.
  const byCatalog = new Map(registry?.filter(r => r.binding_state === 'linked').map(r => [r.catalog_account_id, r]));
  for (const a of accounts) {
    const linked = byCatalog.get(a.account_id);
    if (linked) a.account_label = modelRegistryName(linked);
  }
  return {
    ...(registry === undefined ? {} : { registry_accounts: registry }),
    route_version: row.route_version as number,
    runner_ready: row.runner_ready as boolean,
    accounts,
    aliases: (row.aliases as unknown[]).map(readAlias),
  };
}

export type AccountCatalogQuery = { keyId?: string | null; group?: string | null };

export async function getAccountCatalog(
  signal: AbortSignal, query?: AccountCatalogQuery,
): Promise<AccountCatalogProjection> {
  const params = new URLSearchParams();
  if (query?.keyId) params.set('key_id', query.keyId);
  if (query?.group) params.set('group', query.group);
  const suffix = params.toString() ? `?${params.toString()}` : '';
  const response = await fetch(`${ACCOUNT_CATALOG_PATH}${suffix}`, {
    method: 'GET', headers: authHeaders(), signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (response.status === 401) handleUnauthorized();
  if (!response.ok) {
    // 404 有两层含义：接口未部署，或 key_id 不存在（契约：404 "API key not found"）。
    let code: string | null = null;
    try {
      const body = object(await response.json());
      if (typeof body?.error === 'string') code = body.error;
      else if (typeof body?.message === 'string') code = body.message;
    } catch { /* non-JSON error body */ }
    throw Object.assign(new Error(code ?? 'Account catalog request failed'), { status: response.status, code });
  }
  const payload = object(await response.json());
  const data = object(payload?.data);
  if (payload?.success !== true || !data) throw new Error('Invalid account catalog response');
  return readAccountCatalogProjection(data);
}
