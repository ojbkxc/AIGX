import { sameEvidence } from '../../api/pluginPreview';
import type { Account } from './types';

export function canRenew(account: Account): boolean {
  return account.status === 'active' && account.credential?.present === true && account.login_session?.phase !== 'pending';
}

// Refresh and renew share the same runner. A successful HTTP response alone does not
// establish that this account received a new credential.
export function confirmedRenewal(item: Account, row: Account) {
  return row.id === item.id && row.provider === item.provider && row.tenant_id === item.tenant_id &&
    row.channel_id === item.channel_id && sameEvidence(row.source_lock, item.source_lock) && canRenew(row) &&
    row.revision > item.revision && row.generation > item.generation && row.credential.version === row.generation;
}

// Use the same revision-fenced single-account endpoint as the row action.
// Never resubmit on a timeout, disconnect, revision conflict, or incomplete receipt.
export async function renewSelected(
  signal: AbortSignal, items: readonly Account[], renew: (a: Account) => Promise<Account>,
  onConfirmed: (id: string) => void,
): Promise<{ confirmed: number; stoppedAt: string | null; unattempted: number }> {
  let confirmed = 0;
  for (const item of items) {
    if (signal.aborted) break;
    if (!canRenew(item)) return { confirmed, stoppedAt: item.id, unattempted: items.length - confirmed };
    try {
      const row = await renew(item);
      if (signal.aborted) break;
      if (!confirmedRenewal(item, row)) throw new Error('unconfirmed');
    } catch {
      return { confirmed, stoppedAt: item.id, unattempted: items.length - confirmed - 1 };
    }
    confirmed += 1;
    onConfirmed(item.id);
  }
  return { confirmed, stoppedAt: null, unattempted: items.length - confirmed };
}
