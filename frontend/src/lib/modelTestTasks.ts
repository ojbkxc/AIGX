/**
 * 模型测试后台任务全局 store（对照 Agent2API v3.7.6 `model-test-tasks-store.ts`）。
 *
 * 纯 TypeScript + `useSyncExternalStore`：任务状态不挂在任何弹窗组件生命周期上，
 * 弹窗最小化 / 关闭 / 页面切换 / 组件卸载都不会中止在途测试。
 */
import { useSyncExternalStore } from 'react';
import type { ManagedModel, ModelTestResult } from '../types';
import {
  computeConnStats,
  computeFpStats,
  modelRowKey,
  type BatchTestMode,
  type ConnItemState,
  type FpItemState,
} from './modelBatchTest';
import type { TestProtocol } from './modelNonChatTest';

export const MAX_CONCURRENT_SINGLE_TASKS = 5;
export const MAX_CONCURRENT_BATCH_TASKS = 1;

export type ModelTestOutcome = 'ok' | 'warn' | 'fail' | 'neutral';

export interface SingleSlotState {
  key: string;
  kind: string;
  name: string;
  account_id?: string;
  channel_id: string;
  running: boolean;
  result?: ModelTestResult;
  transport?: string;
}

export interface SingleTestParams {
  prompt: string;
  systemPrompt: string;
  reasoning: string;
  stream: boolean;
  protocol: TestProtocol;
  size?: string;
  images?: string[];
  proxy?: string;
}

interface ModelTestTaskBase {
  id: string;
  /** 自增运行代数：每次重跑 / 中止递增，过期异步回写一律丢弃。 */
  runSeq: number;
  status: 'running' | 'done';
  minimized: boolean;
  everMinimized: boolean;
  startedAt: number;
  finishedAt?: number;
  outcome?: ModelTestOutcome;
  outcomeSummary?: string;
  aborted?: boolean;
}

export interface SingleModelTestTask extends ModelTestTaskBase {
  kind: 'single';
  provider: string;
  modelId: string;
  providerLabel: string;
  params: SingleTestParams;
  slots: SingleSlotState[];
}

export interface BatchModelTestTask extends ModelTestTaskBase {
  kind: 'batch';
  mode: BatchTestMode;
  /** false = 参数层（尚未发起探测）；true = 已至少发起过一轮。 */
  started: boolean;
  running: boolean;
  models: ManagedModel[];
  hiddenModels: ManagedModel[];
  concurrency: string;
  timeoutInput: string;
  stream: boolean;
  fpRounds: string;
  skipNonChat: boolean;
  connMap: Record<string, ConnItemState>;
  fpMap: Record<string, FpItemState>;
}

export type ModelTestTask = SingleModelTestTask | BatchModelTestTask;

export interface ModelTestTasksSnapshot {
  tasks: ModelTestTask[];
  focusedTaskId: string | null;
}

type Listener = () => void;

let state: ModelTestTasksSnapshot = { tasks: [], focusedTaskId: null };
const listeners = new Set<Listener>();

function emit(): void {
  state = { tasks: state.tasks.slice(), focusedTaskId: state.focusedTaskId };
  for (const listener of listeners) listener();
}

export function subscribeModelTestTasks(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getModelTestTasksSnapshot(): ModelTestTasksSnapshot {
  return state;
}

export function useModelTestTasks(): ModelTestTasksSnapshot {
  return useSyncExternalStore(subscribeModelTestTasks, getModelTestTasksSnapshot, getModelTestTasksSnapshot);
}

export function getModelTestTask(id: string): ModelTestTask | undefined {
  return state.tasks.find((t) => t.id === id);
}

function sameModel(a: string, b: string, c: string, d: string): boolean {
  return a.toLowerCase() === c.toLowerCase() && b.toLowerCase() === d.toLowerCase();
}

export function findRunningSingleTaskForModel(provider: string, modelId: string): SingleModelTestTask | undefined {
  return state.tasks.find(
    (t): t is SingleModelTestTask =>
      t.kind === 'single' && t.status === 'running' && sameModel(t.provider, t.modelId, provider, modelId),
  );
}

export function findCompletedSingleTaskForModel(provider: string, modelId: string): SingleModelTestTask | undefined {
  return state.tasks.find(
    (t): t is SingleModelTestTask =>
      t.kind === 'single' && t.status === 'done' && t.minimized && sameModel(t.provider, t.modelId, provider, modelId),
  );
}

export function findRunningBatchTask(mode?: BatchTestMode): BatchModelTestTask | undefined {
  return state.tasks.find(
    (t): t is BatchModelTestTask => t.kind === 'batch' && t.started && t.status === 'running' && (!mode || t.mode === mode),
  );
}

export function findBatchTasks(mode?: BatchTestMode): BatchModelTestTask[] {
  return state.tasks.filter((t): t is BatchModelTestTask => t.kind === 'batch' && (!mode || t.mode === mode));
}

export function runningSingleTaskCount(): number {
  return state.tasks.filter((t) => t.kind === 'single' && t.status === 'running').length;
}

function focusInMap(tasks: ModelTestTask[], targetId: string): ModelTestTask[] {
  return tasks.map((t) => {
    if (t.id === targetId) return { ...t, minimized: false };
    // A2A 焦点互斥：聚焦新任务时，原焦点任务转入最小化（**不中止**）。
    if (t.minimized) return t;
    return { ...t, minimized: true, everMinimized: true };
  });
}

/** 新增单任务；同模型旧的已完成任务被替换。不做上限校验（由 runner 校验并返回原因）。 */
export function addSingleModelTestTask(task: SingleModelTestTask, focus = true): void {
  const rest = state.tasks.filter((t) => {
    if (t.kind === 'single' && t.status === 'done' && sameModel(t.provider, t.modelId, task.provider, task.modelId)) {
      return false;
    }
    return true;
  });
  const tasks = focus ? focusInMap([...rest, task], task.id) : [...rest, task];
  state = {
    tasks,
    focusedTaskId: focus ? task.id : state.focusedTaskId,
  };
  emit();
}

/** 新增或替换参数层批量草稿（不影响正在运行的批量任务）。 */
export function upsertBatchDraftTask(draft: BatchModelTestTask): string {
  const running = findRunningBatchTask();
  if (running) {
    focusModelTestTask(running.id);
    return running.id;
  }
  const rest = state.tasks.filter((t) => t.kind !== 'batch');
  const normalized = { ...draft, minimized: false };
  state = {
    tasks: focusInMap([...rest, normalized], normalized.id),
    focusedTaskId: normalized.id,
  };
  emit();
  return normalized.id;
}

export function updateModelTestTask(id: string, updater: (task: ModelTestTask) => ModelTestTask): void {
  let changed = false;
  const tasks = state.tasks.map((t) => {
    if (t.id !== id) return t;
    const next = updater(t);
    if (next !== t) changed = true;
    return next;
  });
  if (!changed) return;
  state = { ...state, tasks };
  emit();
}

export function bumpModelTestRunSeq(id: string): number {
  const current = getModelTestTask(id);
  const next = (current?.runSeq ?? 0) + 1;
  updateModelTestTask(id, (t) => ({ ...t, runSeq: next }));
  return next;
}

export function isModelTestRunCurrent(id: string, runSeq: number): boolean {
  const t = getModelTestTask(id);
  return Boolean(t && t.runSeq === runSeq && t.status === 'running');
}

export function minimizeModelTestTask(id: string): void {
  let changed = false;
  const tasks = state.tasks.map((t) => {
    if (t.id !== id || t.minimized) return t;
    changed = true;
    return { ...t, minimized: true, everMinimized: true };
  });
  const focusedTaskId = state.focusedTaskId === id ? null : state.focusedTaskId;
  if (!changed && focusedTaskId === state.focusedTaskId) return;
  state = { tasks, focusedTaskId };
  emit();
}

export function focusModelTestTask(id: string): void {
  const target = getModelTestTask(id);
  if (!target) return;
  state = { tasks: focusInMap(state.tasks, id), focusedTaskId: id };
  emit();
}

export function removeModelTestTask(id: string): void {
  if (!state.tasks.some((t) => t.id === id)) return;
  state = {
    tasks: state.tasks.filter((t) => t.id !== id),
    focusedTaskId: state.focusedTaskId === id ? null : state.focusedTaskId,
  };
  emit();
}

export function clearCompletedModelTestTasks(): void {
  const removedIds = new Set(
    state.tasks.filter((t) => t.status === 'done' && t.minimized).map((t) => t.id),
  );
  state = {
    tasks: state.tasks.filter((t) => !removedIds.has(t.id)),
    focusedTaskId: state.focusedTaskId && removedIds.has(state.focusedTaskId) ? null : state.focusedTaskId,
  };
  emit();
}

/** 测试专用：清空全部任务状态（不触发网络请求）。 */
export function resetModelTestTasks(): void {
  state = { tasks: [], focusedTaskId: null };
  emit();
}

export interface ModelTestProgress {
  done: number;
  total: number;
  pct: number;
  unit: 'source' | 'model';
  runningCount: number;
}

export function computeModelTestProgress(task: ModelTestTask): ModelTestProgress {
  if (task.kind === 'single') {
    const total = task.slots.length;
    const done = task.slots.filter((s) => !s.running).length;
    return {
      done,
      total,
      pct: total > 0 ? Math.round((done / total) * 100) : 0,
      unit: 'source',
      runningCount: task.slots.filter((s) => s.running).length,
    };
  }
  const stats = task.mode === 'connectivity'
    ? computeConnStats(task.models, task.connMap)
    : computeFpStats(task.models, task.fpMap);
  const runningCount = task.mode === 'connectivity'
    ? computeConnStats(task.models, task.connMap).active
    : Object.values(task.fpMap).filter((item) => item.status === 'running').length;
  return {
    done: stats.finished,
    total: task.models.length,
    pct: stats.pct,
    unit: 'model',
    runningCount,
  };
}

/** 当前 store 里非最小化（即应展开显示）的批量任务。 */
export function openBatchTasks(tasks: readonly ModelTestTask[]): BatchModelTestTask[] {
  return tasks.filter((t): t is BatchModelTestTask => t.kind === 'batch' && !t.minimized);
}

export function focusedSingleTask(tasks: readonly ModelTestTask[], focusedTaskId: string | null): SingleModelTestTask | undefined {
  if (!focusedTaskId) return undefined;
  const t = tasks.find((item) => item.id === focusedTaskId);
  return t && t.kind === 'single' ? t : undefined;
}

export function modelSourceKey(s: { kind: string; channel_id: string; account_id?: string }): string {
  return s.kind === 'account' ? `a:${s.account_id ?? ''}` : `c:${s.channel_id}`;
}

export function modelKeyOfModel(m: Pick<ManagedModel, 'provider' | 'id'>): string {
  return modelRowKey(m);
}

// ── 中止派发（handler 由 runner 注册，避免 store 反向依赖网络层） ─────────────
let abortHandler: ((id: string) => void) | null = null;

export function registerModelTestAbortHandler(handler: ((id: string) => void) | null): void {
  abortHandler = handler;
}

export function requestAbortModelTestTask(id: string): void {
  if (abortHandler) {
    abortHandler(id);
    return;
  }
  // handler 尚未挂载时保底只最小化，不伪装中止成功
  minimizeModelTestTask(id);
}
