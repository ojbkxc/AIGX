export type ConsoleReadiness = 'ready' | 'not-ready' | 'unavailable';

/** Recognize the readiness response, not an HTTP-200 HTML fallback or proxy page. */
export function mapReadinessResponse(
  status: number,
  mediaType: string | null,
  body: string,
): ConsoleReadiness {
  if (mediaType?.split(';')[0]?.trim().toLowerCase() !== 'text/plain') return 'unavailable';
  const value = body.trim();
  if (status === 200 && value === 'ok') return 'ready';
  if (status === 503 && value.endsWith('readyz check failed')) return 'not-ready';
  return 'unavailable';
}
