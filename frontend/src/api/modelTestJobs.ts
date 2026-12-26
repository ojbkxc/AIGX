import { API_BASE, request } from './client';

export type ModelTestJobTarget = { provider: string; model: string };
type ItemStatus = 'queued' | 'running' | 'ok' | 'fail' | 'skipped' | 'unknown';
export type ModelTestJobPhase = 'running' | 'stopping' | 'completed' | 'cancelled' | 'interrupted';
export type ModelTestJob = {
  id: string;
  phase: ModelTestJobPhase;
  created_at_ms: number;
  deadline_at_ms: number;
  items: (ModelTestJobTarget & {
    status: ItemStatus;
    channel_id?: string;
    http_status?: number;
    duration_ms?: number;
    ttfb_ms?: number;
    error_code?: string;
  })[];
};
const PATH = API_BASE + '/models/test-jobs';
const phases: readonly string[] = ['running', 'stopping', 'completed', 'cancelled', 'interrupted'];
const statuses: readonly string[] = ['queued', 'running', 'ok', 'fail', 'skipped', 'unknown'];
const object = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid model test job response');
  return v as Record<string, unknown>;
};
const nonempty = (x: unknown): x is string => typeof x === 'string' && x.trim().length > 0;
const count = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;

export const MODEL_TEST_JOB_LIMIT = 12;
export function modelTestJobActive(job: ModelTestJob): boolean {
  return job.phase === 'running' || job.phase === 'stopping';
}
function readJob(raw: unknown): ModelTestJob {
  const r = object(raw);
  if (!nonempty(r.id) || typeof r.phase !== 'string' || !phases.includes(r.phase) ||
    !count(r.created_at_ms) || !count(r.deadline_at_ms) ||
    !Array.isArray(r.items) || r.items.length < 1 || r.items.length > MODEL_TEST_JOB_LIMIT) {
    throw new Error('Invalid model test job response');
  }
  const seen = new Set<string>();
  const items = r.items.map((value: unknown) => {
    const i = object(value);
    if (!nonempty(i.provider) || !nonempty(i.model) || typeof i.status !== 'string' || !statuses.includes(i.status)) {
      throw new Error('Invalid model test job item');
    }
    const key = JSON.stringify([i.provider, i.model]);
    if (seen.has(key)) throw new Error('Duplicate model test job target');
    seen.add(key);
    return {
      provider: i.provider, model: i.model, status: i.status as ItemStatus,
      channel_id: nonempty(i.channel_id) ? i.channel_id : undefined,
      http_status: count(i.http_status) ? i.http_status : undefined,
      duration_ms: count(i.duration_ms) ? i.duration_ms : undefined,
      ttfb_ms: count(i.ttfb_ms) ? i.ttfb_ms : undefined,
      error_code: nonempty(i.error_code) ? i.error_code : undefined,
    };
  });
  return { id: r.id, phase: r.phase as ModelTestJobPhase, created_at_ms: r.created_at_ms, deadline_at_ms: r.deadline_at_ms, items };
}
function dataOf(value: unknown): unknown {
  const envelope = object(value);
  if (envelope.success !== true) throw new Error('Model test job request unsuccessful');
  return envelope.data;
}
export async function listModelTestJobs(signal?: AbortSignal): Promise<ModelTestJob[]> {
  const data = object(dataOf(await request('GET', PATH, null, { signal, cache: 'no-store' })));
  if (!Array.isArray(data.jobs)) throw new Error('Invalid model test job list');
  const jobs = data.jobs.map(readJob);
  if (new Set(jobs.map(j => j.id)).size !== jobs.length) throw new Error('Duplicate model test job ID');
  return jobs;
}
export async function startModelTestJob(request_id: string, items: ModelTestJobTarget[]): Promise<ModelTestJob> {
  const job = readJob(dataOf(await request('POST', PATH, { request_id, items, stream: true, timeout_secs: 30 })));
  if (job.items.length !== items.length ||
    job.items.some((i, n) => i.provider !== items[n].provider || i.model !== items[n].model)) {
    throw new Error('Model test job target mismatch');
  }
  return job;
}
export async function cancelModelTestJob(id: string): Promise<ModelTestJob> {
  const job = readJob(dataOf(await request('POST', PATH + '/' + encodeURIComponent(id) + '/cancel', {})));
  if (job.id !== id) throw new Error('Model test job identity mismatch');
  return job;
}
