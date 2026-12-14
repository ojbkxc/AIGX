/** A first-party correlation ID, not a user prompt, raw header or arbitrary URL. */
export function parseRequestId(value: unknown): string | null {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.exec(value)?.[0] === value ? value : null;
}
