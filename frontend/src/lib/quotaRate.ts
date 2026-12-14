import { useSyncExternalStore } from 'react';

type QuotaRate =
  | { status: 'loading' | 'unavailable'; rate: null }
  | { status: 'ready'; rate: number };

let snapshot: QuotaRate = { status: 'loading', rate: null };
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getSnapshot(): QuotaRate {
  return snapshot;
}

function publish(next: QuotaRate): void {
  if (next.status === snapshot.status && next.rate === snapshot.rate) return;
  snapshot = next;
  listeners.forEach((listener) => listener());
}

/** Bind a view that formats quota values to asynchronous rate changes. */
export function useQuotaRate(): QuotaRate {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function getQuotaPerYuan(): number | null {
  return snapshot.rate;
}

/** Wallet configuration or a successful admin save is authoritative. */
export function setQuotaPerYuan(value: unknown): void {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    publish({ status: 'ready', rate: value });
  }
}

/** A late startup fetch must not overwrite a newer authoritative update. */
export function settleInitialQuotaRate(value?: unknown): void {
  if (snapshot.status !== 'loading') return;
  setQuotaPerYuan(value);
  if (snapshot.status === 'loading') publish({ status: 'unavailable', rate: null });
}
