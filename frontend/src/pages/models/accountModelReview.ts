/**
 * 模型审核视图的纯函数与类型（组 1，任务 #25）。
 *
 * 数据来自 GET /api/plugins/account-catalog（组 2 冻结契约）。口径：
 * - 行粒度 = (account_id, model_id)：两个账号同上游模型 ID 是两行；
 * - `model_key` 由后端返回，前端只透传（不要用 provider+model 拼）；
 * - 四布尔独立、互不冒充：audited / published / route_available / customer_available；
 * - 公开别名 = public_model；alias_key = public_model 的 ASCII 小写；
 * - 「来源」= 服务端标识的账号（source.kind=plugin_account / source.source_id）。
 */
import type {
  AccountCatalogAlias,
  AccountCatalogAliasSource,
  AccountCatalogProjection,
  CustomerReason,
} from '../../api/pluginAccountCatalog';
import type { CatalogState, SyncState } from '../../api/pluginAccountCatalog';
import type { PublicationBlocker, RouteReason } from '../../api/pluginRouteNetwork';

/** public_model → alias_key：网关只折叠 ASCII 大小写（与 pluginRouteNetwork.asciiLower 同口径）。 */
export function aliasKeyOf(publicModel: string): string {
  return publicModel.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export type ReviewFilters = {
  /** 来源：source.source_id（缺省回落 provider）。'' = 全部。 */
  source: string;
  /** 供应商：provider（plugin_id）。'' = 全部。 */
  provider: string;
  /** 账号：account_id（pre-enrollment UUID）。'' = 全部。 */
  account: string;
  /** 公开别名查询（子串，不区分大小写）。'' = 全部。 */
  alias: string;
};

export const EMPTY_REVIEW_FILTERS: ReviewFilters = { source: '', provider: '', account: '', alias: '' };

export type ReviewRow = {
  /** 稳定主键（后端 model_key）。 */
  key: string;
  accountId: string;
  accountLabel: string;
  provider: string;
  providerLabel: string;
  pluginVersion: string;
  accountStatus: 'pre_enrolled' | 'revoked';
  providerAccountId: string | null;
  providerAccountStatus: string | null;
  catalogRevision: number;
  catalogState: CatalogState;
  origin: 'manual_staging' | 'plugin_sync';
  syncState: SyncState;
  /** 来源标识：source.source_id（缺省回落 provider）。 */
  sourceId: string;
  sourceLabel: string;
  /** 上游模型 ID（供应商实际接收名）。 */
  modelId: string;
  /** 公开别名（ModelRow.aliases）。 */
  aliases: string[];
  /** 已发布的公开别名（ModelRow.published_aliases）。 */
  publishedAliases: string[];
  audited: boolean;
  published: boolean;
  routeAvailable: boolean;
  reasonCode: RouteReason;
  publicationBlockers: PublicationBlocker[];
};

/** 某公开别名的可用线路（跨账号）。 */
export type ReviewAliasLine = {
  alias: string;
  aliasKey: string;
  routeAvailable: boolean;
  conflict: boolean;
  sources: AccountCatalogAliasSource[];
  customerAvailable?: boolean;
  customerReasonCode?: AccountCatalogAlias['customer_reason_code'];
};

export type ReviewIndex = {
  rows: ReviewRow[];
  aliases: AccountCatalogAlias[];
  aliasesByKey: Map<string, AccountCatalogAlias>;
  /** 账号元信息（account_id → 账号对象），用于定位已撤销/空草稿账号。 */
  accounts: Map<string, AccountCatalogProjection['accounts'][number]>;
};

function rowFromAccount(projection: AccountCatalogProjection): ReviewRow[] {
  const rows: ReviewRow[] = [];
  for (const account of projection.accounts) {
    const providerLabel = account.provider_label || account.provider;
    const accountLabel = account.account_label || account.provider_account_id || account.account_id;
    const sourceId = account.source.source_id || account.provider;
    const sourceLabel = account.source.source_label || account.source.source_id || providerLabel;
    for (const model of account.models) {
      rows.push({
        key: model.model_key,
        accountId: account.account_id,
        accountLabel,
        provider: account.provider,
        providerLabel,
        pluginVersion: account.plugin_version,
        accountStatus: account.account_status,
        providerAccountId: account.provider_account_id ?? null,
        providerAccountStatus: account.provider_account_status ?? null,
        catalogRevision: model.catalog_revision,
        catalogState: account.catalog_state,
        origin: model.origin,
        syncState: account.sync_state,
        sourceId,
        sourceLabel,
        modelId: model.model_id,
        aliases: model.aliases,
        publishedAliases: model.published_aliases,
        audited: model.audited,
        published: model.published,
        routeAvailable: model.route_available,
        reasonCode: model.reason_code,
        publicationBlockers: model.publication_blockers,
      });
    }
  }
  return rows;
}

/** 把投影拍平成「一行一 (账号, 上游模型)」的审核表。 */
export function buildReviewIndex(projection: AccountCatalogProjection): ReviewIndex {
  const aliasesByKey = new Map<string, AccountCatalogAlias>();
  for (const alias of projection.aliases) aliasesByKey.set(alias.alias_key, alias);
  const accounts = new Map<string, AccountCatalogProjection['accounts'][number]>();
  for (const account of projection.accounts) accounts.set(account.account_id, account);
  return { rows: rowFromAccount(projection), aliases: projection.aliases, aliasesByKey, accounts };
}

/** 行关联的公开别名（去重，保持顺序）：aliases ∪ published_aliases。 */
export function rowAliases(row: ReviewRow): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const alias of [...row.publishedAliases, ...row.aliases]) {
    const key = aliasKeyOf(alias);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(alias);
  }
  return out;
}

/** 行对应的别名线路（来自投影 aliases[]；未命中则空数组）。 */
export function rowLines(row: ReviewRow, index: ReviewIndex): ReviewAliasLine[] {
  const out: ReviewAliasLine[] = [];
  for (const alias of rowAliases(row)) {
    const key = aliasKeyOf(alias);
    const entry = index.aliasesByKey.get(key);
    if (!entry) continue;
    out.push({
      alias: entry.public_model,
      aliasKey: entry.alias_key,
      routeAvailable: entry.route_available,
      conflict: entry.conflict,
      sources: entry.sources,
      ...(entry.customer_available === undefined ? {} : { customerAvailable: entry.customer_available }),
      ...(entry.customer_reason_code === undefined ? {} : { customerReasonCode: entry.customer_reason_code }),
    });
  }
  return out;
}

/** 行可用线路数：该行每个公开别名下 route_available 的来源数之和。 */
export function rowLineCounts(row: ReviewRow, index: ReviewIndex): { available: number; total: number } {
  let available = 0;
  let total = 0;
  for (const line of rowLines(row, index)) {
    total += line.sources.length;
    available += line.sources.filter((source) => source.route_available).length;
  }
  return { available, total };
}

/** 「对当前测试 Key 可用」状态：仅当投影里带 customer_* 字段时才有结论；null = 未计算。 */
export type CustomerState = { available: boolean; reasonCode?: CustomerReason } | null;

export function rowCustomerState(row: ReviewRow, index: ReviewIndex): CustomerState {
  let fallback: CustomerState = null;
  for (const line of rowLines(row, index)) {
    for (const source of line.sources) {
      if (source.account_id !== row.accountId || source.model_id !== row.modelId) continue;
      if (typeof source.customer_available === 'boolean') {
        if (source.customer_available) return { available: true, ...(source.customer_reason_code ? { reasonCode: source.customer_reason_code } : {}) };
        if (!fallback) fallback = { available: false, ...(source.customer_reason_code ? { reasonCode: source.customer_reason_code } : {}) };
      }
    }
    if (line.customerAvailable === true) return { available: true, ...(line.customerReasonCode ? { reasonCode: line.customerReasonCode } : {}) };
    if (line.customerAvailable === false && !fallback) {
      fallback = { available: false, ...(line.customerReasonCode ? { reasonCode: line.customerReasonCode } : {}) };
    }
  }
  return fallback;
}

export type ReviewOptions = {
  sources: Array<{ value: string; label: string }>;
  providers: Array<{ value: string; label: string }>;
  accounts: Array<{ value: string; label: string }>;
};

/** 筛选下拉的候选（来自全部行；按 label 排序去重）。 */
export function reviewFilterOptions(rows: readonly ReviewRow[]): ReviewOptions {
  const pick = (pairs: Array<[string, string]>) => {
    const map = new Map<string, string>();
    for (const [value, label] of pairs) if (value && !map.has(value)) map.set(value, label);
    return [...map.entries()].map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value));
  };
  return {
    sources: pick(rows.map((row) => [row.sourceId, row.sourceLabel])),
    providers: pick(rows.map((row) => [row.provider, row.providerLabel])),
    accounts: pick(rows.map((row) => [row.accountId, row.accountLabel])),
  };
}

/** 按「来源 / 供应商 / 账号 / 公开别名」过滤行。 */
export function filterReviewRows(rows: readonly ReviewRow[], index: ReviewIndex, filters: ReviewFilters): ReviewRow[] {
  const aliasQuery = filters.alias.trim().toLowerCase();
  return rows.filter((row) => {
    if (filters.source && row.sourceId !== filters.source) return false;
    if (filters.provider && row.provider !== filters.provider) return false;
    if (filters.account && row.accountId !== filters.account) return false;
    if (!aliasQuery) return true;
    const names = new Set<string>();
    for (const alias of rowAliases(row)) names.add(alias);
    for (const line of rowLines(row, index)) names.add(line.alias);
    for (const name of names) {
      if (name.toLowerCase().includes(aliasQuery)) return true;
    }
    return false;
  });
}

/** 行级公开别名是否命中（用于按别名定位行，精确匹配、区分大小写）。 */
export function rowHasAlias(row: ReviewRow, index: ReviewIndex, alias: string): boolean {
  for (const line of rowLines(row, index)) {
    if (line.alias === alias) return true;
  }
  return row.aliases.includes(alias) || row.publishedAliases.includes(alias);
}

export type ReviewSummary = {
  total: number;
  audited: number;
  published: number;
  routeAvailable: number;
};

export function summarizeReview(rows: readonly ReviewRow[]): ReviewSummary {
  const summary: ReviewSummary = { total: rows.length, audited: 0, published: 0, routeAvailable: 0 };
  for (const row of rows) {
    if (row.audited) summary.audited += 1;
    if (row.published) summary.published += 1;
    if (row.routeAvailable) summary.routeAvailable += 1;
  }
  return summary;
}

// ---------------------------------------------------------------------------
// 旧链接定位（account / model 参数）：不靠名称猜匹配、不自动落到第一条
// ---------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type ReviewFocus = {
  /** 单值且合法的 account 参数（否则 null）。 */
  account: string | null;
  /** 单值且合法的 model 参数（否则 null）。 */
  alias: string | null;
  /** account 参数格式非法或重复。 */
  invalid: boolean;
  /** 单值且合法的 fromProvider（accounts 页来源）。 */
  fromProvider: string | null;
};

export type ReviewUrlState = { filters: ReviewFilters; focus: ReviewFocus };

/** 从 URL 查询参数解析筛选与旧链接定位。 */
export function parseReviewUrl(params: URLSearchParams): ReviewUrlState {
  const accounts = params.getAll('account');
  const models = params.getAll('model');
  const fromProviders = params.getAll('fromProvider');
  const invalid = accounts.length > 1 || models.length > 1
    || (fromProviders.length > 0 && (accounts.length !== 1 || fromProviders.length !== 1 || !UUID.test(fromProviders[0])))
    || (accounts.length === 1 && !UUID.test(accounts[0]))
    || (models.length === 1 && (accounts.length !== 1 || models[0].length === 0 || models[0].length > 512));
  const account = accounts.length === 1 && UUID.test(accounts[0]) ? accounts[0] : null;
  const alias = models.length === 1 && models[0].length > 0 && models[0].length <= 512 ? models[0] : null;
  const fromProvider = fromProviders.length === 1 && UUID.test(fromProviders[0]) ? fromProviders[0] : null;
  return {
    filters: {
      source: params.get('source') ?? '',
      provider: params.get('provider') ?? '',
      account: account ?? '',
      alias: params.get('alias') ?? '',
    },
    focus: { account, alias, invalid, fromProvider },
  };
}

export type FocusResolution =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'account-missing'; account: string }
  | { kind: 'account-revoked'; account: string }
  | { kind: 'alias-missing'; account: string; alias: string }
  | { kind: 'alias-unpublished'; account: string; alias: string }
  | { kind: 'resolved'; account: string; alias: string | null; rows: ReviewRow[]; focusedRowKey: string | null };

/**
 * 解析旧链接定位。
 * - 参数重复/非法 → invalid（提示，不自动落到第一条）
 * - 账号不存在 → account-missing；账号已撤销 → account-revoked
 * - 带 model 时只在该账号内按公开别名精确匹配（区分大小写）：
 *   找不到 → alias-missing；命中但没有任何已发布线路 → alias-unpublished；
 *   命中多行（同一别名在多个模型/账号）时按 (account, alias) 逐行匹配（不静默取第一条）。
 */
export function resolveReviewFocus(index: ReviewIndex, focus: ReviewFocus): FocusResolution {
  if (focus.invalid) return { kind: 'invalid' };
  if (focus.account === null) {
    if (focus.alias === null) return { kind: 'none' };
    return { kind: 'invalid' };
  }
  const account = index.accounts.get(focus.account);
  if (!account) return { kind: 'account-missing', account: focus.account };
  if (focus.fromProvider !== null && focus.fromProvider !== account.provider_account_id) return { kind: 'invalid' };
  if (account.account_status === 'revoked' || account.provider_account_status === 'revoked') return { kind: 'account-revoked', account: focus.account };
  const accountRows = index.rows.filter((row) => row.accountId === focus.account);
  if (accountRows.length === 0) {
    // 账号存在但没有模型行（草稿为空）：仍算定位到账号，只是没有可审核行。
    if (focus.alias !== null) return { kind: 'alias-missing', account: focus.account, alias: focus.alias };
    return { kind: 'resolved', account: focus.account, alias: null, rows: [], focusedRowKey: null };
  }
  if (focus.alias === null) {
    return { kind: 'resolved', account: focus.account, alias: null, rows: accountRows, focusedRowKey: null };
  }
  const matched = accountRows.filter((row) => rowHasAlias(row, index, focus.alias as string));
  if (matched.length === 0) return { kind: 'alias-missing', account: focus.account, alias: focus.alias };
  const published = matched.filter((row) => row.published || row.publishedAliases.includes(focus.alias as string));
  if (published.length === 0) return { kind: 'alias-unpublished', account: focus.account, alias: focus.alias };
  return {
    kind: 'resolved', account: focus.account, alias: focus.alias,
    rows: matched, focusedRowKey: matched.length === 1 ? matched[0].key : null,
  };
}

/** 是否有任何筛选生效（用于「清除筛选/查看全部」）。 */
export function hasActiveReviewFilter(filters: ReviewFilters): boolean {
  return filters.source !== '' || filters.provider !== '' || filters.account !== '' || filters.alias.trim() !== '';
}
