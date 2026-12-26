import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCheckinBatchMonitor } from './checkinBatchMonitor';
import type { BatchReceipt } from './checkinBatch';

const BASE = '/api/plugins/checkins/batch';
const reply = (data: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => status >= 200 && status < 300
    ? { success: true, data }
    : { success: false, error: 'request failed' },
});
const receipt = (overrides: Partial<BatchReceipt> = {}): BatchReceipt => ({
  id: 'batch-1', revision: 1, phase: 'running', total: 2, done: 0, failed: 0,
  remainingSeconds: 45, manualAccountIds: [], ...overrides,
});
async function until(check: () => boolean, timeoutMs = 500) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for monitor state');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
afterEach(() => { vi.unstubAllGlobals(); });

describe('checkin batch monitor adapter', () => {
  it('hydrates the current receipt and detaches without stopping the job', async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push((init?.method ?? 'GET') + ' ' + String(input));
      return reply({ receipt: receipt({ id: 'batch-hydrate', revision: 2, done: 1 }) });
    });
    const monitor = createCheckinBatchMonitor({ fetchImpl: fetchImpl as unknown as typeof fetch, pollMs: 30 });
    const seen: (BatchReceipt | null)[] = [];
    const off = monitor.subscribe(value => seen.push(value));
    await until(() => seen.some(value => value?.id === 'batch-hydrate'));
    expect(calls).toEqual(['GET ' + BASE + '/status']);
    off();
    const settled = calls.length;
    await wait(50);
    expect(calls.length).toBe(settled);
    expect(calls.some(call => call.includes('/stop'))).toBe(false);
  });

  it('starts reviewed selections explicitly, polls progress and stops after terminal state', async () => {
    const calls: { method: string; url: string; body?: string }[] = [];
    let polls = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ method: init?.method ?? 'GET', url, body: init?.body as string | undefined });
      if (url === BASE + '/start') return reply({ receipt: receipt({ id: 'batch-run', revision: 1 }) });
      if (url === BASE + '/status/batch-run') {
        polls += 1;
        return reply({ receipt: polls === 1
          ? receipt({ id: 'batch-run', revision: 2, done: 1, remainingSeconds: 20, manualAccountIds: ['manual-1'] })
          : receipt({ id: 'batch-run', revision: 3, phase: 'completed', done: 2, remainingSeconds: 0, manualAccountIds: ['manual-1'] }) });
      }
      if (url === BASE + '/status') return reply({ receipt: null });
      throw new Error('unexpected ' + url);
    });
    const monitor = createCheckinBatchMonitor({ fetchImpl: fetchImpl as unknown as typeof fetch, pollMs: 5 });
    const seen: (BatchReceipt | null)[] = [];
    const off = monitor.subscribe(value => seen.push(value));
    await until(() => calls.some(call => call.url === BASE + '/status'));
    const selection = [{ account_id: 'a', excluded: false, fence: {
      account_id: 'a', account_revision: 1, account_generation: 1, authority_revision: 1,
      plan_revision: 0, package_digest: 'a'.repeat(64), occurrence_day: '2026-12-19',
    } }];
    await monitor.start?.(selection);
    expect(JSON.parse(calls.find(call => call.url === BASE + '/start')!.body!)).toEqual({ accounts: selection });
    await until(() => seen.some(value => value?.phase === 'completed'));
    const final = seen[seen.length - 1]!;
    expect(final.done).toBe(2);
    expect(final.manualAccountIds).toEqual(['manual-1']);
    expect(calls.filter(call => call.url === BASE + '/start')).toHaveLength(1);
    expect(calls.some(call => call.url.includes('/stop'))).toBe(false);
    const settled = calls.length;
    await wait(30);
    expect(calls.length).toBe(settled);
    off();
  });

  it('stops with the expected revision and follows stopping to cancelled', async () => {
    const calls: { method: string; url: string; body?: string }[] = [];
    let stopped = false;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ method: init?.method ?? 'GET', url, body: init?.body as string | undefined });
      if (url === BASE + '/status') return reply({ receipt: receipt({ id: 'batch-stop', revision: 4 }) });
      if (url === BASE + '/stop') {
        stopped = true;
        return reply({ receipt: receipt({ id: 'batch-stop', revision: 5, phase: 'stopping' }) });
      }
      if (url === BASE + '/status/batch-stop') {
        return reply({ receipt: stopped
          ? receipt({ id: 'batch-stop', revision: 6, phase: 'cancelled', done: 1, remainingSeconds: 0 })
          : receipt({ id: 'batch-stop', revision: 4 }) });
      }
      throw new Error('unexpected ' + url);
    });
    const monitor = createCheckinBatchMonitor({ fetchImpl: fetchImpl as unknown as typeof fetch, pollMs: 5 });
    const seen: (BatchReceipt | null)[] = [];
    const off = monitor.subscribe(value => seen.push(value));
    await until(() => seen.some(value => value?.id === 'batch-stop'));
    await monitor.stop?.('batch-stop', 4);
    expect(JSON.parse(calls.find(call => call.url === BASE + '/stop')!.body!)).toEqual({
      id: 'batch-stop', expected_revision: 4,
    });
    await until(() => seen.some(value => value?.phase === 'cancelled'));
    expect(seen[seen.length - 1]!.revision).toBe(6);
    expect(calls.filter(call => call.url === BASE + '/stop')).toHaveLength(1);
    off();
  });

  it('hydrates the active job on a start conflict without retrying the start', async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push((init?.method ?? 'GET') + ' ' + url);
      if (url === BASE + '/status') return reply({ receipt: receipt({ id: 'batch-active', revision: 7 }) });
      if (url === BASE + '/start') return reply(null, 409);
      throw new Error('unexpected ' + url);
    });
    const monitor = createCheckinBatchMonitor({ fetchImpl: fetchImpl as unknown as typeof fetch, pollMs: 30 });
    const seen: (BatchReceipt | null)[] = [];
    const off = monitor.subscribe(value => seen.push(value));
    await until(() => seen.some(value => value?.id === 'batch-active'));
    await expect(monitor.start?.([{ account_id: 'a', excluded: false }])).rejects.toMatchObject({ status: 409 });
    await until(() => seen.some(value => value?.id === 'batch-active' && value.revision === 7));
    expect(calls.filter(call => call === 'POST ' + BASE + '/start')).toHaveLength(1);
    expect(calls.filter(call => call === 'GET ' + BASE + '/status')).toHaveLength(2);
    off();
  });

  it('rejects malformed receipts instead of faking progress or success', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === BASE + '/status') {
        return reply({ receipt: receipt({ total: 1, done: 3 }) });
      }
      if (url === BASE + '/start') {
        return reply({ receipt: receipt({ failed: 2, done: 1 }) });
      }
      if (url === BASE + '/stop') {
        return reply({ receipt: receipt({ id: 'other', revision: 9, phase: 'stopping' }) });
      }
      throw new Error('unexpected ' + url);
    });
    const monitor = createCheckinBatchMonitor({ fetchImpl: fetchImpl as unknown as typeof fetch, pollMs: 5 });
    const seen: (BatchReceipt | null)[] = [];
    const off = monitor.subscribe(value => seen.push(value));
    await until(() => seen.length > 0);
    expect(seen.every(value => value === null)).toBe(true);
    await expect(monitor.start?.([{ account_id: 'a', excluded: false }])).rejects.toThrow(/Invalid/);
    await expect(monitor.stop?.('batch-1', 1)).rejects.toThrow(/Invalid/);
    off();
  });

  it('keeps an in-flight status read when the viewer leaves and returns', async () => {
    let release: ((value: unknown) => void) | undefined;
    const fetchImpl = vi.fn(() => new Promise<unknown>(resolve => { release = resolve; }));
    const monitor = createCheckinBatchMonitor({ fetchImpl: fetchImpl as unknown as typeof fetch, pollMs: 30 });
    const seen: (BatchReceipt | null)[] = [];
    const off = monitor.subscribe(value => seen.push(value));
    off();
    release!(reply({ receipt: receipt({ id: 'batch-return', revision: 4, done: 2 }) }));
    await wait(10);
    const again: (BatchReceipt | null)[] = [];
    const offAgain = monitor.subscribe(value => again.push(value));
    expect(again[0]?.id).toBe('batch-return');
    offAgain();
  });

  it('ignores stale revisions for the same job', async () => {
    let polls = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === BASE + '/status') {
        return reply({ receipt: receipt({ id: 'batch-stale', revision: 5, done: 2 }) });
      }
      if (url === BASE + '/status/batch-stale') {
        polls += 1;
        return reply({ receipt: receipt({ id: 'batch-stale', revision: 4, done: 1 }) });
      }
      throw new Error('unexpected ' + url);
    });
    const monitor = createCheckinBatchMonitor({ fetchImpl: fetchImpl as unknown as typeof fetch, pollMs: 5 });
    const seen: (BatchReceipt | null)[] = [];
    const off = monitor.subscribe(value => seen.push(value));
    await until(() => polls > 0);
    await wait(20);
    expect(seen.every(value => value === null || value.revision >= 5)).toBe(true);
    expect(seen[seen.length - 1]?.revision).toBe(5);
    off();
  });
});

it('reads only the requested batch through deadline drainage and stops on settlement', async () => {
  let polls = 0;
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(init?.method ?? 'GET').toBe('GET');
    expect(String(input)).toBe(BASE + '/status/batch%2Fpin');
    const settled = ++polls > 1;
    return reply({ receipt: receipt({
      id: 'batch/pin', revision: settled ? 5 : 4, phase: 'deadline', settled,
      done: settled ? 1 : 0, failed: settled ? 1 : 0,
      remainingSeconds: 0, manualAccountIds: settled ? ['late-account'] : [],
    }) });
  });
  const monitor = createCheckinBatchMonitor({ fetchImpl: fetchImpl as unknown as typeof fetch, pollMs: 5 });
  const seen: (BatchReceipt | null)[] = [];
  const off = monitor.subscribe(value => seen.push(value), 'batch/pin');
  try {
    await until(() => seen.some(value => value?.settled === true));
    expect(seen.some(value => value?.phase === 'deadline' && !value.settled)).toBe(true);
    expect(seen[seen.length - 1]?.manualAccountIds).toEqual(['late-account']);
    await wait(25);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  } finally {
    off();
  }
});

it('never falls back to latest for missing or mismatched pinned IDs', async () => {
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/missing')) return reply(null, 404);
    return reply({ receipt: receipt({ id: 'unrelated-latest' }) });
  });
  const monitor = createCheckinBatchMonitor({ fetchImpl: fetchImpl as unknown as typeof fetch, pollMs: 5 });
  const seen: (BatchReceipt | null)[] = [];
  const offMissing = monitor.subscribe(value => seen.push(value), 'missing');
  const offMismatch = monitor.subscribe(value => seen.push(value), 'mismatch');
  try {
    await until(() => seen.length === 4);
    expect(seen.every(value => value === null)).toBe(true);
    expect(fetchImpl.mock.calls.map(([path]) => path)).toEqual([BASE + '/status/missing', BASE + '/status/mismatch']);
  } finally {
    offMissing();
    offMismatch();
  }
});

it('broadcasts real wb:checkin-job progress events on start/poll/terminal transitions', async () => {
  const events: Array<Record<string, unknown> | null> = [];
  const onJob = (e: Event) => events.push((e as CustomEvent).detail);
  window.addEventListener('wb:checkin-job', onJob);
  let polls = 0;
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST' && url.endsWith('/start')) return reply({ receipt: receipt({ id: 'batch-evt', revision: 1 }) });
    if (url.endsWith('/status/batch-evt')) {
      polls += 1;
      return reply({ receipt: receipt({ id: 'batch-evt', revision: 2, phase: 'completed', done: 2, remainingSeconds: 0 }) });
    }
    return reply({ receipt: null });
  });
  const monitor = createCheckinBatchMonitor({ fetchImpl: fetchImpl as unknown as typeof fetch, pollMs: 10 });
  const off = monitor.subscribe(() => {});
  try {
    await until(() => polls === 0 && fetchImpl.mock.calls.length >= 1);
    expect(monitor.start).toBeDefined();
    await monitor.start?.([{ account_id: 'a1', excluded: false }]);
    await until(() => events.some(d => d?.running === false));
    expect(events[0]).toMatchObject({ running: true, phase: 'running', batchId: 'batch-evt', done: 0, total: 2, remaining: 2 });
    expect(events[events.length - 1]).toMatchObject({ running: false, phase: 'completed', done: 2, remaining: 0 });
  } finally {
    off();
    window.removeEventListener('wb:checkin-job', onJob);
  }
});
