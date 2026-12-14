/** Navigation state is untrusted; it is a draft subject, never an order lookup or permission. */
export function supportOrderNumber(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 128 && /^[A-Za-z0-9]/.test(value)
    && !/[^A-Za-z0-9_-]/.test(value) ? value : null;
}
