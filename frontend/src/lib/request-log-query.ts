type RequestLogFilters = {
  user: string;
  model: string;
  channel: string;
  status: string;
  keyword: string;
  client: string;
  start: string;
  end: string;
  key?: string;
  ownedKey?: string;
};

/** Whole-day presets and report links represent their inclusive end date as T23:59.
 * Use the next local calendar midnight as the exclusive boundary, then convert it
 * to the API's inclusive Unix-second end. Adding 24h breaks on DST transitions.
 */
function inclusiveEndSeconds(value: string): number {
  if (/^\d{4}-\d{2}-\d{2}T23:59$/.test(value)) {
    const day = value.slice(0, 10);
    const calendar = new Date(day + 'T00:00Z');
    if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== day) return NaN;
    calendar.setUTCDate(calendar.getUTCDate() + 1);
    const nextDate = calendar.toISOString().split('T')[0];
    return Math.floor(new Date(nextDate + 'T00:00').getTime() / 1000) - 1;
  }
  return Math.floor(new Date(value).getTime() / 1000);
}

/** The table and the export must send exactly the same server-side filters. */
export function requestLogFiltersQuery(filters: RequestLogFilters, admin = false): Record<string, string | number> {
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
    const seconds = field === 'end'
      ? inclusiveEndSeconds(filters.end)
      : Math.floor(new Date(filters.start).getTime() / 1000);
    if (Number.isFinite(seconds)) query[field] = seconds;
  }
  const keySuffix = admin ? filters.key?.trim() : '';
  if (keySuffix) query.key_suffix = keySuffix;
  if (!admin && filters.ownedKey) query.key_id = filters.ownedKey;
  return query;
}
