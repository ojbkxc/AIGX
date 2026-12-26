import { PLUGIN_ACCOUNTS } from '../../lib/storage-keys';
import { displayName } from './mappers';
import type { Account } from './types';

export function readBatchAccountMask(): boolean {
  try { return localStorage.getItem(PLUGIN_ACCOUNTS.MASK_LIST_NAMES) === '1'; }
  catch { return true; }
}

export function batchAccountProfile(account: Account, primaryName: string): string[] {
  const profile = account.display_profile;
  return [...new Set([profile?.nickname, profile?.name, profile?.email]
    .map(value => value?.trim())
    .filter((value): value is string => Boolean(value && value !== primaryName)))];
}

export function maskedBatchAccountName(ordinal?: number): string {
  return ordinal ? `•••• · #${ordinal}` : '••••';
}

export function batchAccountName(account: Account, masked: boolean, ordinal?: number): string {
  return masked ? maskedBatchAccountName(ordinal) : displayName(account);
}

export function matchesMaskedAccount(account: Account, query: string, ordinal?: number): boolean {
  const term = query.trim().toLowerCase();
  if (!term || (ordinal !== undefined && term === '#' + ordinal)) return true;
  return [account.provider, account.status, account.group, account.source_lock?.id]
    .some(value => value?.toLowerCase().includes(term));
}
