export type SearchEntity = 'channel' | 'user' | 'token' | 'model';

function url(path: string, key: string, value: string): string {
  return path + '?' + new URLSearchParams([[key, value]]).toString();
}

/** These targets carry record IDs, never display names, email addresses, or credentials. */
export function searchDestination(kind: SearchEntity, id: string | number | undefined, admin: boolean): string | null {
  const value = String(id ?? '');
  if (!value || value.length > 256 || !value.trim()) return null;
  if (kind === 'model') return url(admin ? '/model-manage' : '/pricing', 'model', value);
  if (kind === 'token') {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) return null;
    return '/keys?' + new URLSearchParams([['tab', 'keys'], ['key_id', value]]).toString();
  }
  if (!admin || !/^[a-z0-9_-]+$/i.test(value)) return null;
  return kind === 'channel' ? url('/channels', 'channel_id', value) : url('/users', 'user_id', value);
}
