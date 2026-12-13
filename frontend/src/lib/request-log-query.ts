type RequestLogFilters = {
  user: string;
  model: string;
  channel: string;
  status: string;
  keyword: string;
  client: string;
  start: string;
  end: string;
};

/** The table and the paginated export must send exactly the same server-side filters. */
export function requestLogFiltersQuery(filters: RequestLogFilters): Record<string, string | number> {
  const query: Record<string, string | number> = {};
  for (const field of ['user', 'model', 'channel', 'status'] as const) {
    if (filters[field]) query[field] = filters[field];
  }
  for (const field of ['keyword', 'client'] as const) {
    const value = filters[field].trim();
    if (value) query[field] = value;
  }
  for (const field of ['start', 'end'] as const) {
    if (!filters[field]) continue;
    const seconds = Math.floor(new Date(filters[field]).getTime() / 1000);
    if (Number.isFinite(seconds)) query[field] = seconds;
  }
  return query;
}

export function matchesRequestKey(keyId: unknown, normalizedSuffix: string): boolean {
  return !normalizedSuffix || (typeof keyId === 'string' && keyId.toLowerCase().endsWith(normalizedSuffix));
}
