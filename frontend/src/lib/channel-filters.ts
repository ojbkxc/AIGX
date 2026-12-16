/**
 * Channel-list filter contract shared by the channels page and its tests.
 *
 * The backend `ChannelPageQuery` rejects unknown `state` / `kind` /
 * `channel_type` / `sort` values and searches longer than 256 characters with
 * HTTP 400. Persisted filters come from localStorage (older builds or manual
 * edits may leave stale values), so sanitize before any request is issued.
 */
export const CHANNEL_SEARCH_MAX_CHARS = 256;

export const CHANNEL_STATE_FILTERS = ['all', 'on', 'off'] as const;
export const CHANNEL_KIND_FILTERS = ['all', 'key', 'account'] as const;
export const CHANNEL_TYPE_FILTERS = [
  'all',
  'cloudflare',
  'openai_compatible',
  'anthropic',
  'gemini',
  'vertex',
  'zai',
  'plugin',
] as const;
export const CHANNEL_SORT_MODES = ['default', 'priority', 'response', 'balance', 'name'] as const;

export type ChannelStateFilter = (typeof CHANNEL_STATE_FILTERS)[number];
export type ChannelKindFilter = (typeof CHANNEL_KIND_FILTERS)[number];
export type ChannelTypeFilter = (typeof CHANNEL_TYPE_FILTERS)[number];
export type ChannelSortMode = (typeof CHANNEL_SORT_MODES)[number];

export interface ChannelFilterState {
  state: ChannelStateFilter;
  kind: ChannelKindFilter;
  type: ChannelTypeFilter;
  sort: ChannelSortMode;
  search: string;
}

function pick<T extends string>(raw: unknown, allowed: readonly T[], fallback: T): T {
  return typeof raw === 'string' && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;
}

/** Validate persisted filter values; unknown values fall back to safe defaults. */
export function normalizeChannelFilters(raw: Record<string, unknown> | null | undefined): ChannelFilterState {
  return {
    state: pick(raw?.state, CHANNEL_STATE_FILTERS, 'all'),
    kind: pick(raw?.kind, CHANNEL_KIND_FILTERS, 'all'),
    type: pick(raw?.type, CHANNEL_TYPE_FILTERS, 'all'),
    sort: pick(raw?.sort, CHANNEL_SORT_MODES, 'default'),
    search: typeof raw?.search === 'string' ? raw.search : '',
  };
}

/** Trim and bound search to the backend's character limit (Unicode code points). */
export function normalizeChannelSearch(raw: string): string {
  return Array.from(raw.trim()).slice(0, CHANNEL_SEARCH_MAX_CHARS).join('');
}

export interface ChannelListQuery {
  search: string;
  state: ChannelStateFilter;
  kind: ChannelKindFilter;
  channel_type: ChannelTypeFilter;
  sort: ChannelSortMode;
}

/** Build the wire query for GET /api/channels?view=page/selection. */
export function buildChannelListQuery(filters: ChannelFilterState): ChannelListQuery {
  return {
    search: normalizeChannelSearch(filters.search),
    state: filters.state,
    kind: filters.kind,
    channel_type: filters.type,
    sort: filters.sort,
  };
}
