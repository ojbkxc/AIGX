import { beforeEach, describe, expect, it } from 'vitest';
import type { ManagedModel } from '../types';
import {
  computeModelTestProgress,
  focusModelTestTask,
  getModelTestTask,
  getModelTestTasksSnapshot,
  minimizeModelTestTask,
  registerModelTestAbortHandler,
  removeModelTestTask,
  requestAbortModelTestTask,
  resetModelTestTasks,
  subscribeModelTestTasks,
  addSingleModelTestTask,
  upsertBatchDraftTask,
  type BatchModelTestTask,
  type SingleModelTestTask,
} from './modelTestTasks';

function makeSingle(id: string, modelId: string, provider = 'openai'): SingleModelTestTask {
  return {
    id,
    kind: 'single',
    provider,
    modelId,
    providerLabel: provider,
    params: { prompt: 'hi', systemPrompt: '', reasoning: '', stream: true, protocol: 'chat_completions' },
    slots: [
      { key: 'c:c1', kind: 'channel', name: 'c1', channel_id: 'c1', running: false, result: { ok: true } },
      { key: 'c:c2', kind: 'channel', name: 'c2', channel_id: 'c2', running: true },
    ],
    runSeq: 1,
    status: 'running',
    minimized: false,
    everMinimized: false,
    startedAt: 1000,
  };
}

function makeDraftBatch(id: string): BatchModelTestTask {
  return {
    id,
    kind: 'batch',
    mode: 'connectivity',
    started: false,
    running: false,
    status: 'done',
    models: [{ id: 'm1', provider: 'openai' } as ManagedModel],
    hiddenModels: [],
    concurrency: '3',
    timeoutInput: '180',
    stream: true,
    fpRounds: '3',
    skipNonChat: true,
    connMap: {},
    fpMap: {},
    runSeq: 0,
    minimized: false,
    everMinimized: false,
    startedAt: 1000,
  };
}

describe('modelTestTasks store', () => {
  beforeEach(() => resetModelTestTasks());

  it('focuses one task by minimizing previous focus without aborting it', () => {
    addSingleModelTestTask(makeSingle('t1', 'm1'), true);
    const t2 = makeSingle('t2', 'm2');
    addSingleModelTestTask(t2, true);
    const s1 = getModelTestTask('t1');
    expect(s1?.status).toBe('running');
    expect(s1?.minimized).toBe(true);
    expect(s1?.everMinimized).toBe(true);
    expect(getModelTestTask('t2')?.minimized).toBe(false);

    focusModelTestTask('t1');
    expect(getModelTestTask('t1')?.minimized).toBe(false);
    expect(getModelTestTask('t2')?.minimized).toBe(true);
  });

  it('notify subscribers only on changes and clear focused id on minimize/remove', () => {
    let calls = 0;
    const unsub = subscribeModelTestTasks(() => { calls += 1; });
    addSingleModelTestTask(makeSingle('t1', 'm1'), true);
    minimizeModelTestTask('t1');
    expect(getModelTestTask('t1')?.minimized).toBe(true);
    removeModelTestTask('t1');
    expect(getModelTestTask('t1')).toBeUndefined();
    unsub();
    expect(calls).toBe(3);
  });

  it('replaces old batch drafts so only one batch task exists at a time', () => {
    upsertBatchDraftTask(makeDraftBatch('b1'));
    upsertBatchDraftTask({ ...makeDraftBatch('b2'), mode: 'fingerprint' });
    expect(getModelTestTasksSnapshot().tasks.filter((t) => t.kind === 'batch')).toHaveLength(1);
    const found = getModelTestTask('b2');
    expect(found?.kind).toBe('batch');
    expect(getModelTestTask('b1')).toBeUndefined();
  });

  it('computes progress for single and batch tasks and dispatches abort through registered handler', () => {
    const t = makeSingle('t1', 'm1');
    expect(computeModelTestProgress(t)).toMatchObject({ done: 1, total: 2, pct: 50, unit: 'source' });

    let abortedId = '';
    registerModelTestAbortHandler((id) => { abortedId = id; });
    requestAbortModelTestTask('t1');
    expect(abortedId).toBe('t1');
    registerModelTestAbortHandler(null);
  });
});
