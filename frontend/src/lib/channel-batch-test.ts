/** Cancel only undispatched probes: the server owns in-flight requests. */
export interface ChannelBatchProgress {
  total: number;
  started: number;
  completed: number;
  passed: number;
}

export async function runChannelBatch<T>(
  channels: readonly T[],
  test: (channel: T) => Promise<boolean>,
  signal: AbortSignal,
  onProgress: (progress: ChannelBatchProgress) => void,
): Promise<ChannelBatchProgress> {
  const progress = { total: channels.length, started: 0, completed: 0, passed: 0 };
  const report = () => onProgress({ ...progress });
  const worker = async (): Promise<void> => {
    while (!signal.aborted && progress.started < progress.total) {
      const channel = channels[progress.started++];
      report();
      try {
        if (await test(channel)) progress.passed++;
      } catch {
        // Failed probes count as unsuccessful and do not stall the queue.
      } finally {
        progress.completed++;
        report();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, progress.total) }, () => worker()));
  return { ...progress };
}
