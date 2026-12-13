const COMMON_FIRST = ['/chat', '/dreamland', '/'];
const ADMIN_FIRST = [...COMMON_FIRST, '/channels', '/model-manage', '/routing', '/logs', '/agent'];
const USER_FIRST = [...COMMON_FIRST, '/keys', '/pricing', '/logs', '/wallet'];

/** Input has already been filtered for role and user preference. Never reintroduce a hidden item. */
export function mobileMenuOrder<T extends { key: string; end?: boolean }>(
  visible: readonly T[],
  admin: boolean,
  pathname: string,
): { primary: T[]; more: T[] } {
  const byKey = new Map(visible.map((item) => [item.key, item]));
  const primary = (admin ? ADMIN_FIRST : USER_FIRST).flatMap((key) => {
    const item = byKey.get(key);
    return item ? [item] : [];
  });
  const current = visible.find((item) =>
    pathname === item.key || (!item.end && pathname.startsWith(item.key + '/')),
  );
  if (current && !primary.includes(current)) primary.push(current);
  const pinned = new Set(primary);
  return { primary, more: visible.filter((item) => !pinned.has(item)) };
}
