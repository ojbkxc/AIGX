import { object, PUBLICATION_BLOCKER_TEXT, type PublicationBlocker } from './pluginRouteNetwork';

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
