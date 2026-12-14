import { describe, expect, it, vi } from 'vitest';
import { runChannelBatch, type ChannelBatchProgress } from './channel-batch-test';

function fixture() {
  const controller = new AbortController();
  const events: ChannelBatchProgress[] = [];
  const pending = new Map<number, (result: boolean) => void>();
  const probe = vi.fn((id: number) => new Promise<boolean>((resolve, reject) => {
    pending.set(id, id === 1 ? () => reject(new Error('fixture failed')) : resolve);
  }));
  const job = runChannelBatch([0, 1, 2, 3, 4, 5], probe, controller.signal, (p) => events.push(p));
  return { controller, events, pending, probe, job };
}

describe('channel batch tests', () => {
  it('caps in-flight provider tests at four and handles failures without stopping other work', async () => {
    const { events, pending, probe, job } = fixture();
    expect(probe.mock.calls.map(([id]) => id)).toEqual([0, 1, 2, 3]);
    pending.get(1)!(false);
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(5));
    pending.get(0)!(true);
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(6));
    for (let id = 2; id < 6; id++) pending.get(id)!(id !== 3);
    expect(await job).toEqual({ total: 6, started: 6, completed: 6, passed: 4 });
    expect(events.every(({ started, completed }) => started - completed <= 4)).toBe(true);
  });

  it('stops only queued tests, waits for requests already sent, and distinguishes skipped from failed', async () => {
    const { controller, events, pending, probe, job } = fixture();
    controller.abort();
    pending.get(0)!(true);
    pending.get(1)!(false);
    await vi.waitFor(() => expect(events[events.length - 1]).toEqual({ total: 6, started: 4, completed: 2, passed: 1 }));
    expect(probe).toHaveBeenCalledTimes(4);
    pending.get(2)!(true);
    pending.get(3)!(false);
    expect(await job).toEqual({ total: 6, started: 4, completed: 4, passed: 2 });
    expect(probe).toHaveBeenCalledTimes(4);
  });
});
