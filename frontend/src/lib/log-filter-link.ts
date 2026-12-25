/** The only filter values that can be written to a shareable log URL. */
export const LOG_PRESET_RANGES = ['today', 'yesterday', '7', '30', 'month', 'all', 'custom'] as const;

function encodeBoundary(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

function localBoundary(value: string | null, end: boolean): string {
  if (!value) return '';
  // Existing reporting links carry a local calendar day rather than a timestamp.
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(value + 'T00:00:00Z');
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return '';
    return value + (end ? 'T23:59' : 'T00:00');
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/.test(value)) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function readLogLinkFilters(params: URLSearchParams) {
  const status = params.get('status');
  const rawRange = params.get('range');
  const start = localBoundary(params.get('start'), false);
  const end = localBoundary(params.get('end'), true);
  // Legacy dates are an explicit interval and take precedence over an old preset.
  const range = start || end ? 'custom' : LOG_PRESET_RANGES.find((value) => value === rawRange);
  return {
    status: status === 'ok' || status === 'error' ? status : undefined,
    range,
    start,
    end,
  };
}

export function writeLogLink(filters: { range: string; status: string; start: string; end: string }, view: {
  tab: string;
  view: string;
  page: number;
}) {
  const next = new URLSearchParams();
  if (view.tab === 'audits' || view.tab === 'runtime') next.set('tab', view.tab);
  else {
    if (view.view === 'timeline') next.set('view', 'timeline');
    if (filters.status === 'ok' || filters.status === 'error') next.set('status', filters.status);
    if (LOG_PRESET_RANGES.some((range) => range === filters.range) && filters.range !== 'all') {
      next.set('range', filters.range);
    }
    if (filters.range === 'custom') {
      const start = encodeBoundary(filters.start);
      const end = encodeBoundary(filters.end);
      if (start) next.set('start', start);
      if (end) next.set('end', end);
    }
  }
  if (Number.isSafeInteger(view.page) && view.page > 1) next.set('page', String(view.page));
  return next;
}
