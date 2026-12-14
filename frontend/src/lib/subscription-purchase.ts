import type { SubscriptionPurchaseResponse } from '../api/endpoints/subscriptions';
import { subscriptionOperationKey } from './storage-keys';

export interface PendingSubscriptionPurchase {
  plan_id: string;
  operation_id: string;
}

export class SubscriptionPurchaseConflict extends Error {}

const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function newOperationId(): string {
  // getRandomValues also works on HTTP deployments without randomUUID.
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export function readPendingSubscription(
  accountId: string,
  storage: Pick<Storage, 'getItem'> = window.localStorage,
): PendingSubscriptionPurchase | null {
  const raw = storage.getItem(subscriptionOperationKey(accountId));
  if (raw === null) return null;
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || !('plan_id' in parsed) || !('operation_id' in parsed)
    || typeof parsed.plan_id !== 'string' || !parsed.plan_id
    || typeof parsed.operation_id !== 'string' || !OPERATION_ID.test(parsed.operation_id)) {
    // Unlike preferences, corrupt/missing storage must not silently generate
    // a fresh payment ID instead of recovering an earlier one.
    throw new Error('Invalid stored subscription operation');
  }
  return { plan_id: parsed.plan_id, operation_id: parsed.operation_id };
}

export function savePendingSubscription(
  accountId: string,
  planId: string,
  retryOperationId?: string,
  storage: Pick<Storage, 'getItem' | 'setItem'> = window.localStorage,
): PendingSubscriptionPurchase {
  const previous = readPendingSubscription(accountId, storage);
  if (previous) {
    if (previous.plan_id !== planId
      || (retryOperationId !== undefined && previous.operation_id !== retryOperationId)) {
      throw new SubscriptionPurchaseConflict();
    }
    return previous;
  }
  if (retryOperationId !== undefined) {
    // A stale retry may have been resolved in another tab. Never interpret it
    // as consent to create a new purchase.
    throw new SubscriptionPurchaseConflict();
  }
  const operation = { plan_id: planId, operation_id: newOperationId() };
  storage.setItem(subscriptionOperationKey(accountId), JSON.stringify(operation));
  if (readPendingSubscription(accountId, storage)?.operation_id !== operation.operation_id) {
    throw new SubscriptionPurchaseConflict();
  }
  return operation;
}

export function clearPendingSubscription(
  accountId: string,
  operationId: string,
  storage: Pick<Storage, 'getItem' | 'removeItem'> = window.localStorage,
): void {
  if (readPendingSubscription(accountId, storage)?.operation_id === operationId) {
    storage.removeItem(subscriptionOperationKey(accountId));
  }
}

/** Tabs must not queue a new purchase behind a completed operation. */
export async function withSubscriptionPurchaseLock(accountId: string, run: () => Promise<void>): Promise<boolean> {
  const locks = globalThis.navigator?.locks;
  if (!locks) {
    // On HTTP, use the persisted slot, same-tab guard and backend pending
    // operation fence; the optional cross-tab Web Lock requires HTTPS.
    await run();
    return true;
  }
  return locks.request(subscriptionOperationKey(accountId), { ifAvailable: true }, async (lock) => {
    if (!lock) return false;
    await run();
    return true;
  });
}

export function isDefinitiveSubscriptionRejection(error: unknown): boolean {
  // These statuses are terminal, pre-debit rejections of this operation on the
  // balance-pay endpoint. In particular, never turn 409 or 5xx into a fresh ID.
  if (!error || typeof error !== 'object' || !('status' in error)) return false;
  return error.status === 400 || error.status === 404;
}

export function confirmsSubscription(
  result: SubscriptionPurchaseResponse | null | undefined,
  operation: PendingSubscriptionPurchase,
  accountId: string,
): boolean {
  return result?.success === true && result.operation_id === operation.operation_id
    && result.data?.plan_id === operation.plan_id && result.data.user_id === accountId
    && typeof result.data.id === 'string' && !!result.data.id;
}
