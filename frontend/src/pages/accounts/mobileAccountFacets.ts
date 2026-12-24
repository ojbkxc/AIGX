import type { ProviderUsageItem } from './api';
import type { CredentialStatus } from './types';

export type MobileExpiry = 'all' | 'soon' | 'expired' | 'later' | 'no_date';
export type MobileUsage = 'all' | 'observed' | 'no_reading';
export type MobileFacets = { expiry: MobileExpiry; usage: MobileUsage };
export const noMobileFacets: MobileFacets = { expiry: 'all', usage: 'all' };
const WEEK = 7 * 86400000;

// A2A accounts_list::expiry_flags has a seven-day inclusive window. An
// unspecified timestamp is not evidence of a long-lived credential.
export function mobileExpiry(credential: CredentialStatus, now: number): Exclude<MobileExpiry,'all'> {
  const ms = credential.expires_at_ms;
  if (!credential.present || ms == null || !Number.isSafeInteger(ms) || ms <= 0) return 'no_date';
  return ms <= now ? 'expired' : ms <= now + WEEK ? 'soon' : 'later';
}

// These are display facets on the current validated query result, not
// assertions about account balance or the outcome of previous requests.
export function hasBalanceReading(row: ProviderUsageItem): boolean {
  if (!row.supported || !row.usage) return false;
  return ['balance','remaining','available','totalLeft'].some(key => {
    const v = row.usage?.[key];
    return (typeof v === 'number' && Number.isFinite(v)) ||
      (typeof v === 'string' && v.length <= 32 && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v) && Number.isFinite(Number(v)));
  });
}
