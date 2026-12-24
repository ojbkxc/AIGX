import { useEffect, useReducer } from 'react';
import type { Account } from './types';

// Re-evaluate at timestamp boundaries even with network auto-refresh off.
// Long waits are capped at the browser's signed 32-bit timer maximum.
export function useExpiryClock(accounts: readonly Pick<Account, 'credential'>[]) {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const now = Date.now();
  useEffect(() => {
    let next = Infinity;
    for (const { credential } of accounts) {
      const expiry = credential.expires_at_ms;
      if (!credential.present || expiry == null || !Number.isSafeInteger(expiry) || expiry <= 0) continue;
      for (const boundary of [expiry - 7 * 86_400_000, expiry]) {
        if (boundary > now) next = Math.min(next, boundary);
      }
    }
    if (!Number.isFinite(next)) return;
    const delay = Math.max(0, Math.min(next - Date.now(), 2_147_483_647));
    const timer = setTimeout(tick, delay);
    return () => clearTimeout(timer);
  }, [accounts, now]);
  return now;
}
