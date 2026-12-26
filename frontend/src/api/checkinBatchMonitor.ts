import type { BatchMonitor, BatchReceipt, Selection } from './checkinBatch';
import { readBatchReceipt } from './checkinBatch';
import { authHeaders, handleUnauthorized } from './auth-session';

// Async batch job contract: src/api/admin/plugin_catalog/checkin.rs.
// POST /api/plugins/checkins/batch/start | stop, GET /api/plugins/checkins/batch/status[/:id].
const BASE = '/api/plugins/checkins/batch';
export const CHECKIN_BATCH_POLL_MS = 1000;
export const CHECKIN_JOB_EVENT = 'wb:checkin-job';

export type CheckinJobEventDetail = {
  running: boolean;
  phase: BatchReceipt['phase'];
  batchId: string;
  done: number;
  total: number;
  failed: number;
  remaining: number;
};

/** 把真实批次进度广播为 window CustomEvent（A2A v3.7.5 checkin-store.ts wb:checkin-job 同口径），
 * 供同页其它浮层/徽标无需额外轮询即可同步进度；监听器异常不影响批次订阅。 */
function emitCheckinJob(receipt: BatchReceipt | null): void {
  if (!receipt) return;
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  if (typeof CustomEvent !== 'function') return;
  const detail: CheckinJobEventDetail = {
    running: active(receipt),
    phase: receipt.phase,
    batchId: receipt.id,
    done: receipt.done,
    total: receipt.total,
    failed: receipt.failed,
    remaining: Math.max(0, receipt.total - receipt.done),
  };
  try {
    window.dispatchEvent(new CustomEvent<CheckinJobEventDetail>(CHECKIN_JOB_EVENT, { detail }));
  } catch {
    // ignore broken event consumers
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

async function request(fetchImpl: typeof fetch, path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetchImpl(path, {
    ...init,
    headers: init?.body ? { ...authHeaders(), 'Content-Type': 'application/json' } : authHeaders(),
    credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (response.status === 401) handleUnauthorized();
  const payload: unknown = await response.json().catch(() => null);
  const envelope = object(payload);
  if (!response.ok || envelope?.success !== true) {
    const message = typeof envelope?.error === 'string' ? envelope.error : 'Plugin check-in batch request failed';
    throw Object.assign(new Error(message), { status: response.status });
  }
  const data = object(envelope.data);
  if (!data) throw new Error('Invalid plugin check-in batch response');
  return data;
}

function receiptFrom(data: Record<string, unknown>): BatchReceipt | null {
  return Object.prototype.hasOwnProperty.call(data, 'receipt') ? readBatchReceipt(data.receipt) : null;
}

function active(receipt: BatchReceipt): boolean {
  return receipt.phase === 'running' || receipt.phase === 'stopping'
    || (receipt.phase === 'deadline' && receipt.settled === false);
}

export function createCheckinBatchMonitor(options: {
  fetchImpl?: typeof fetch;
  pollMs?: number;
} = {}): BatchMonitor {
  const fetcher = options.fetchImpl ?? fetch;
  const pollMs = options.pollMs ?? CHECKIN_BATCH_POLL_MS;
  const listeners = new Set<(receipt: BatchReceipt | null) => void>();
  let current: BatchReceipt | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let hydrated = false;
  let hydrating: Promise<void> | null = null;
  let generation = 0;
  let explicit = 0;

  const emit = () => {
    for (const notify of [...listeners]) {
      try { notify(current); } catch { /* A broken viewer must not break the job subscription. */ }
    }
  };
  const cancelTimer = () => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    generation += 1;
  };
  const apply = (next: BatchReceipt | null) => {
    // Ignore out-of-order receipts for the same job; a new job replaces the old one.
    if (next && current && next.id === current.id && next.revision < current.revision) return;
    current = next;
    emitCheckinJob(next);
    emit();
    schedule();
  };
  const getStatus = async (id?: string, signal?: AbortSignal): Promise<BatchReceipt | null> => {
    const data = await request(fetcher, BASE + '/status' + (id === undefined ? '' : '/' + encodeURIComponent(id)), { signal });
    return receiptFrom(data);
  };
  const schedule = () => {
    cancelTimer();
    if (listeners.size === 0 || !current || !active(current)) return;
    const token = generation;
    const id = current.id;
    timer = setTimeout(async () => {
      timer = null;
      if (token !== generation || listeners.size === 0 || !current || current.id !== id || !active(current)) return;
      try {
        const next = await getStatus(id);
        if (token !== generation || listeners.size === 0 || !current || current.id !== id) return;
        if (next && next.id === id) apply(next);
      } catch (error) {
        const status = object(error)?.status;
        if (token === generation && (status === 404 || status === 401 || status === 403)) {
          apply(null);
          return;
        }
        // Keep the last known receipt and retry transient read failures while subscribed.
      }
      if (token === generation && listeners.size > 0 && current?.id === id && active(current)) schedule();
    }, pollMs);
  };
  const hydrate = (): Promise<void> => {
    if (hydrated) return Promise.resolve();
    if (hydrating) return hydrating;
    hydrating = (async () => {
      const explicitAtStart = explicit;
      try {
        const next = await getStatus();
        // Keep the fetched receipt even if the viewer unmounted while the read was in
        // flight, so returning to the page can show the running job. An explicit
        // start/stop that landed in the meantime wins over this stale read.
        if (explicit === explicitAtStart) apply(next);
        if (listeners.size > 0) hydrated = true;
      } catch {
        // Backend not ready or status unavailable: keep current=null; never fake a receipt.
      } finally {
        hydrating = null;
      }
    })();
    return hydrating;
  };

  return {
    subscribe(notify, batchId) {
      if (batchId !== undefined) {
        // A pinned view reads only this ID; neither cached nor newer batches can replace it.
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let last: BatchReceipt | undefined;
        const poll = async () => {
          try {
            const next = await getStatus(batchId, controller.signal);
            if (controller.signal.aborted) return;
            if (!next || next.id !== batchId) {
              notify(null);
              return;
            }
            if (!last || next.revision >= last.revision) {
              last = next;
              notify(next);
            }
          } catch (error) {
            if (controller.signal.aborted) return;
            const status = object(error)?.status;
            if (!last || status === 404 || status === 401 || status === 403) {
              notify(null);
              return;
            }
          }
          if (!controller.signal.aborted && last && active(last)) timer = setTimeout(poll, pollMs);
        };
        notify(null);
        if (batchId) void poll();
        return () => {
          controller.abort();
          clearTimeout(timer);
        };
      }
      listeners.add(notify);
      notify(current);
      if (current && active(current)) schedule();
      if (!hydrated) void hydrate();
      return () => {
        listeners.delete(notify);
        if (listeners.size === 0) {
          // Detach only: the server-side job keeps running when the page is closed or left.
          cancelTimer();
          hydrated = false;
        }
      };
    },
    async start(accounts: readonly Selection[]) {
      try {
        const data = await request(fetcher, BASE + '/start', {
          method: 'POST', body: JSON.stringify({ accounts }),
        });
        const receipt = receiptFrom(data);
        if (!receipt) throw new Error('Invalid plugin check-in batch receipt');
        hydrated = true;
        explicit += 1;
        apply(receipt);
      } catch (error) {
        if (object(error)?.status === 409) {
          hydrated = false;
          await hydrate();
        }
        throw error;
      }
    },
    async stop(id: string, expectedRevision: number) {
      const data = await request(fetcher, BASE + '/stop', {
        method: 'POST', body: JSON.stringify({ id, expected_revision: expectedRevision }),
      });
      const receipt = receiptFrom(data);
      if (!receipt || receipt.id !== id || receipt.revision < expectedRevision) {
        throw new Error('Invalid plugin check-in batch receipt');
      }
      hydrated = true;
      explicit += 1;
      apply(receipt);
    },
  };
}

// Shared real adapter injected by the admin route; unit tests mount pages without it.
export const checkinBatchMonitor = createCheckinBatchMonitor();
