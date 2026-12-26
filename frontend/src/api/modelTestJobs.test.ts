import { afterEach, describe, expect, it, vi } from 'vitest';
import * as client from './client';
import { cancelModelTestJob, listModelTestJobs, startModelTestJob } from './modelTestJobs';

const item = { provider: 'native', model: 'chat-model', status: 'skipped', error_code: 'ambiguous_source' };
const job = { id: 'job-1', phase: 'completed', created_at_ms: 1000, deadline_at_ms: 2000, items: [item] };
const response = (data: unknown) => ({ success: true, data });
afterEach(() => { vi.restoreAllMocks(); });

describe('server-side model test jobs API', () => {
  it('reads server receipts without running or mutating anything; skips remain skipped', async () => {
    const req = vi.spyOn(client, 'request').mockResolvedValue(response({ jobs: [job] }));
    const jobs = await listModelTestJobs();
    expect(jobs[0].items[0]).toMatchObject(item);
    expect(req).toHaveBeenCalledTimes(1);
    expect(req).toHaveBeenCalledWith('GET', '/api/models/test-jobs', null, { signal: undefined, cache: 'no-store' });
  });
  it('rejects malformed list instead of treating it as empty', async () => {
    vi.spyOn(client, 'request').mockResolvedValue(response({ jobs: [job, job] }));
    await expect(listModelTestJobs()).rejects.toThrow('Duplicate model test job ID');
  });
  it('rejects a POST receipt for different targets without resubmitting', async () => {
    const req = vi.spyOn(client, 'request').mockResolvedValue(response(job));
    await expect(startModelTestJob('req1', [{ provider: 'native', model: 'different' }])).rejects.toThrow('target mismatch');
    expect(req).toHaveBeenCalledTimes(1);
  });
  it('cancels only the chosen job, rejecting another job receipt', async () => {
    const req = vi.spyOn(client, 'request').mockResolvedValue(response(job));
    await expect(cancelModelTestJob('other/job')).rejects.toThrow('identity mismatch');
    expect(req).toHaveBeenCalledWith('POST', '/api/models/test-jobs/other%2Fjob/cancel', {});
  });
});
