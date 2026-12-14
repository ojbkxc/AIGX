/** The API supplies a request-level percentage, not a cached-token percentage. */
export function requestCacheRate({ requests, rate }: {
  requests?: number;
  rate?: number;
}): number | null {
  return typeof requests === 'number' && Number.isFinite(requests) && requests > 0
    && typeof rate === 'number' && Number.isFinite(rate) && rate >= 0
    ? rate
    : null;
}
