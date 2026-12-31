import { matchesMaintenanceRun, maintenanceReceipt } from '../../lib/maintenanceReceipt';
import type { MaintenanceDetailView, MaintenanceRunView } from '../../types';
import { object, UUID, type Account } from './types';

export type WindowTarget = 'weekly' | '5h' | 'either';
export type ScheduleMode = 'weekly' | 'daily' | 'hourly' | 'on_reset';
export type WarmupTarget = {
  accountId: string; tenantId: string; provider: string; revision: number; generation: number;
  routeAccountId: string; routeVersion: number; catalogRevision: number;
  publicModel: string; modelId: string; archiveSha256: string;
};
export type ManualPlan = {
  targets: WarmupTarget[]; windowTarget: WindowTarget; onlyFullWindow: boolean; prompt: string;
};
export type WarmupPlan = ManualPlan & {
  scheduleMode: ScheduleMode; weeklyDays: number[]; runTime: string;
  everyDays: number; everyHours: number; cooldownHours: number;
};
export type Schedule = {
  revision: number; enabled: boolean; nextRunAt: number | null; lastRunAt: number | null;
  serverOffset: string; plan: WarmupPlan | null;
};
export type WarmupOptions = {
  taskId: 'accountWarmup'; ready: boolean; running: boolean; maxSteps: number;
  requestId: string; targets: WarmupTarget[]; schedule: Schedule;
};

const natural = (n: unknown, max = Number.MAX_SAFE_INTEGER, min = 0): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max;
const fields = ['accountId', 'tenantId', 'provider', 'routeAccountId', 'publicModel', 'modelId', 'archiveSha256'] as const;
const revisions = ['revision', 'generation', 'routeVersion', 'catalogRevision'] as const;
const validTarget = (entry: unknown): entry is WarmupTarget => {
  const row = object(entry);
  return !!row && Object.keys(row).length === fields.length + revisions.length &&
    fields.every(k => typeof row[k] === 'string' && !!row[k].trim()) && revisions.every(k => natural(row[k])) &&
    /^[a-f0-9]{64}$/.test(String(row.archiveSha256));
};

export const sameTarget = (a: WarmupTarget, b: WarmupTarget) =>
  fields.every(k => a[k] === b[k]) && revisions.every(k => a[k] === b[k]);

export function canWarm(account: Account) {
  return account.status === 'active' && account.credential.present && account.dispatch.eligible &&
    !!account.pre_enroll_account_id;
}

export function belongsTo(target: WarmupTarget, account: Account) {
  return canWarm(account) && target.tenantId === account.tenant_id && target.accountId === account.id &&
    target.provider === account.provider && target.revision === account.revision && target.generation === account.generation &&
    target.archiveSha256 === account.source_lock.archive_sha256 && target.routeAccountId === account.pre_enroll_account_id;
}

export const uniqueTarget = (target: WarmupTarget) => JSON.stringify([target.tenantId, target.accountId, target.modelId]);

export function validPlan(value: unknown): value is WarmupPlan {
  const plan = object(value);
  if (!plan || !Array.isArray(plan.targets) || !plan.targets.length || !plan.targets.every(validTarget)) return false;
  const targets = plan.targets;
  return targets.every(target => target.tenantId === targets[0].tenantId) &&
    new Set(targets.map(uniqueTarget)).size === targets.length &&
    typeof plan.prompt === 'string' && !!plan.prompt.trim() && !plan.prompt.includes('\0') && [...plan.prompt].length <= 200 &&
    typeof plan.onlyFullWindow === 'boolean' && ['weekly','5h','either'].includes(String(plan.windowTarget)) &&
    ['weekly','daily','hourly','on_reset'].includes(String(plan.scheduleMode)) &&
    (plan.scheduleMode !== 'on_reset' || plan.onlyFullWindow) &&
    typeof plan.runTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(plan.runTime) &&
    Array.isArray(plan.weeklyDays) && plan.weeklyDays.every(day => natural(day, 6)) &&
    new Set(plan.weeklyDays).size === plan.weeklyDays.length && (plan.scheduleMode !== 'weekly' || !!plan.weeklyDays.length) &&
    natural(plan.everyDays, 30, 1) && natural(plan.everyHours, 168, 1) && natural(plan.cooldownHours, 168, 1);
}

function validSchedule(value: unknown): value is Schedule {
  const s = object(value);
  return !!s && natural(s.revision) && typeof s.enabled === 'boolean' && typeof s.serverOffset === 'string' &&
    (s.lastRunAt === null || natural(s.lastRunAt)) && (s.enabled ? natural(s.nextRunAt) : s.nextRunAt === null) &&
    (s.plan === null ? !s.enabled : validPlan(s.plan));
}

export function readWarmup(value: unknown): WarmupOptions {
  const row = object(value);
  if (!row || row.taskId !== 'accountWarmup' || typeof row.ready !== 'boolean' || typeof row.running !== 'boolean' ||
      typeof row.requestId !== 'string' || !UUID.test(row.requestId) || !Array.isArray(row.targets) ||
      !row.targets.every(validTarget) || !natural(row.maxSteps, 64, 1) || !validSchedule(row.schedule)) {
    throw new Error('Invalid warmup options');
  }
  return row as WarmupOptions;
}

export function savedSchedule(row: Record<string, unknown>, revision: number, plan: WarmupPlan | null): Schedule {
  const saved = row.schedule;
  if (row.taskId !== 'accountWarmup' || !validSchedule(saved) || saved.revision !== revision + 1 ||
    saved.enabled !== !!plan || (plan && (!saved.plan || !samePlan(plan, saved.plan)))) {
    throw new Error('Unconfirmed warmup update');
  }
  return saved;
}

function samePlan(a: WarmupPlan, b: WarmupPlan) {
  return a.targets.length === b.targets.length && a.targets.every((target, i) => sameTarget(target, b.targets[i])) &&
    a.weeklyDays.join() === b.weeklyDays.join() && a.everyDays === b.everyDays && a.everyHours === b.everyHours &&
    a.runTime === b.runTime && a.scheduleMode === b.scheduleMode && a.cooldownHours === b.cooldownHours &&
    a.windowTarget === b.windowTarget && a.onlyFullWindow === b.onlyFullWindow && a.prompt === b.prompt;
}

export function acceptedRun(data: Record<string, unknown>, requestId: string, count: number) {
  const run = data.run as MaintenanceRunView;
  if (data.requestId !== requestId || data.accepted !== count || !matchesMaintenanceRun(run, 'accountWarmup') ||
      run.status !== 'running' || run.source !== 'manual' || run.retryOf != null) throw new Error('Unconfirmed warmup');
  return run;
}

export function checkedDetail(data: Record<string, unknown>, run: MaintenanceRunView, targets: WarmupTarget[]) {
  const detail = maintenanceReceipt({ success: true, data: data as unknown as MaintenanceDetailView },
    { taskId: 'accountWarmup', recordId: run.id });
  if (!detail || detail.startedAt !== run.startedAt || detail.source !== 'manual') throw new Error('Invalid warmup detail');
  if (detail.status === 'running' || detail.status === 'interrupted') return detail;
  const counters = { refreshed: 0, skipped: 0, failed: 0 };
  if (detail.total !== targets.length || detail.results.length !== targets.length || !detail.results.every((item, i) => {
    const target = targets[i];
    if (!item || item.accountId !== target.accountId || item.provider !== target.provider ||
        item.warmupModel !== target.modelId || (item.message != null && typeof item.message !== 'string') ||
        !['refreshed', 'failed', 'skipped'].includes(item.status)) return false;
    counters[item.status as keyof typeof counters]++;
    return true;
  }) || counters.refreshed !== detail.refreshed || counters.failed !== detail.failed || counters.skipped !== detail.skipped) {
    throw new Error('Warmup receipt mismatch');
  }
  return detail;
}

// A2A light_model_rank; never select a different account or substitute a route.
export function rank(model: string) {
  if (/flash-lite|nano/i.test(model)) return 0;
  if (/haiku|flash|mini/i.test(model)) return 1;
  if (/lite|small|fast/i.test(model)) return 2;
  if (/sonnet/i.test(model)) return 3;
  if (/opus|ultra|pro-max/i.test(model)) return 8;
  return 5;
}
