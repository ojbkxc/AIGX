/**
 * 模型测试后台执行器（对照 Agent2API v3.7.6 `model-test-runner.ts` + `models-batch-test-runner.ts`）。
 *
 * 所有在途 Promise / AbortController 挂在模块作用域而不是组件上：
 * 弹窗最小化、关闭（后台运行时关闭=最小化）或页面卸载都不会中止后台任务。
 * 中止时同时做三层清理：runSeq 递增丢弃过期回写、AbortController 中断本地 fetch、
 * 对每个已发出的 `test_id` 调 `POST /api/stats/requests/terminate?id=…` 掐上游连接。
 */
import { api } from '../api';
import { API_BASE, request } from '../api/client';
import type { ManagedModel, ModelTestPayload } from '../types';
import type { FingerprintProbeOutput, FingerprintVerdict } from '../types/model-fingerprint';
import {
  DEFAULT_CONN_CONCURRENCY,
  DEFAULT_FP_CONCURRENCY,
  DEFAULT_FP_ROUNDS,
  DEFAULT_PROMPT,
  DEFAULT_TIMEOUT_SECS,
  batchTestReasoningFor,
  computeConnStats,
  computeFpStats,
  connectivityBlockReason,
  fingerprintBlockReason,
  isNonChatModel,
  modelRowKey,
  parseTimeoutSecs,
  resetAbortedConnMap,
  resetAbortedFpMap,
  type BatchTestMode,
  type BlockReason,
  type ConnItemState,
  type FpItemState,
} from './modelBatchTest';
import {
  MAX_CONCURRENT_BATCH_TASKS,
  MAX_CONCURRENT_SINGLE_TASKS,
  addSingleModelTestTask,
  findRunningBatchTask,
  findRunningSingleTaskForModel,
  focusModelTestTask,
  getModelTestTask,
  getModelTestTasksSnapshot,
  isModelTestRunCurrent,
  minimizeModelTestTask,
  registerModelTestAbortHandler,
  removeModelTestTask,
  runningSingleTaskCount,
  updateModelTestTask,
  upsertBatchDraftTask,
  type BatchModelTestTask,
  type SingleModelTestTask,
  type SingleSlotState,
  type SingleTestParams,
} from './modelTestTasks';

export interface BatchRunnerLabels {
  blockReason: (reason: BlockReason) => string;
  skipNonChat: string;
  noChallenges: string;
  emptyOutputs: string;
  analysisEmpty: string;
  noResponse: string;
}

export interface StartResult {
  ok: boolean;
  taskId?: string;
  existingTaskId?: string;
  reason?: string;
  /** 批量任务全部预跳过时为 true。 */
  allSkipped?: boolean;
}

function newId(prefix: string): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return `${prefix}-${c.randomUUID()}`;
  const bytes = new Uint8Array(16);
  c?.getRandomValues(bytes);
  return `${prefix}-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException && err.name === 'AbortError')
    || (err instanceof Error && err.name === 'AbortError');
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 单个 test_id 触发服务端取消（在途已结束时后端回 404，属正常竞态忽略）。 */
export function terminateModelTestRequest(testId: string): Promise<unknown> {
  return request('POST', `${API_BASE}/stats/requests/terminate?id=${encodeURIComponent(testId)}`, null).catch(() => undefined);
}

function terminateMany(ids: Iterable<string>): void {
  for (const id of ids) void terminateModelTestRequest(id);
}

// ── 模块级在途句柄 ─────────────────────────────────────────────────────
const singleControllers = new Map<string, AbortController>();
const singleTestIds = new Map<string, Set<string>>();
const batchControllers = new Map<string, AbortController>();
const batchTestIds = new Map<string, Set<string>>();

function patchSingle(id: string, runSeq: number, fn: (task: SingleModelTestTask) => SingleModelTestTask): void {
  if (!isModelTestRunCurrent(id, runSeq)) return;
  updateModelTestTask(id, (t) => (t.kind === 'single' ? fn(t) : t));
}

function patchBatch(id: string, fn: (task: BatchModelTestTask) => BatchModelTestTask, expectedSeq?: number): void {
  updateModelTestTask(id, (t) => {
    if (t.kind !== 'batch') return t;
    if (expectedSeq !== undefined && t.runSeq !== expectedSeq) return t;
    return fn(t);
  });
}

function accountSourceOf(model: ManagedModel): string | undefined {
  const found = (model.sources ?? []).find((s) => s.kind === 'account' && !!s.account_id);
  return found?.account_id;
}

// ── 单模型测试 ─────────────────────────────────────────────────────────

export interface StartSingleModelTestInput {
  model: ManagedModel;
  provider: string;
  providerLabel: string;
  sources: ManagedModel['sources'];
  params: SingleTestParams;
}

export function startSingleModelTest(input: StartSingleModelTestInput): StartResult {
  if (input.sources.length === 0) return { ok: false, reason: '请至少选择一个测试来源' };
  const runningSame = findRunningSingleTaskForModel(input.provider, input.model.id);
  if (runningSame) {
    focusModelTestTask(runningSame.id);
    return { ok: false, existingTaskId: runningSame.id, reason: '该模型已有测试正在后台运行，已为你展开' };
  }
  if (runningSingleTaskCount() >= MAX_CONCURRENT_SINGLE_TASKS) {
    return {
      ok: false,
      reason: `最多同时运行 ${MAX_CONCURRENT_SINGLE_TASKS} 个模型测试任务，请先等待或中止`,
    };
  }
  const task: SingleModelTestTask = {
    id: newId('mts'),
    kind: 'single',
    provider: input.provider,
    modelId: input.model.id,
    providerLabel: input.providerLabel,
    params: input.params,
    slots: input.sources.map((s) => ({
      key: s.kind === 'account' ? `a:${s.account_id ?? ''}` : `c:${s.channel_id}`,
      kind: s.kind,
      name: s.name,
      account_id: s.account_id,
      channel_id: s.channel_id,
      running: true,
    })),
    runSeq: 1,
    status: 'running',
    minimized: false,
    everMinimized: false,
    startedAt: Date.now(),
  };
  addSingleModelTestTask(task, true);
  void runSingleSlots(task.id, task.runSeq, input.sources, input.params);
  return { ok: true, taskId: task.id };
}

async function runSingleSlots(
  taskId: string,
  runSeq: number,
  sources: ManagedModel['sources'],
  params: SingleTestParams,
): Promise<void> {
  const ac = new AbortController();
  const testIds = new Set<string>();
  singleControllers.set(taskId, ac);
  singleTestIds.set(taskId, testIds);
  const task = getModelTestTask(taskId);
  if (!task || task.kind !== 'single') return;
  const provider = task.provider;
  const modelId = task.modelId;

  await Promise.all(
    sources.map(async (s, idx) => {
      const testId = newId('mt');
      testIds.add(testId);
      const nonChat = params.protocol !== 'chat_completions' && params.protocol !== 'responses' && params.protocol !== 'anthropic';
      const payload: ModelTestPayload = {
        provider,
        model: modelId,
        account_id: s.kind === 'account' ? s.account_id : undefined,
        public_model: s.kind === 'account' ? modelId : undefined,
        channel_id: s.kind === 'channel' ? s.channel_id : undefined,
        prompt: params.prompt.trim() || undefined,
        system_prompt: nonChat ? undefined : (params.systemPrompt.trim() || undefined),
        reasoning_effort: nonChat ? undefined : (params.reasoning || undefined),
        stream: nonChat ? false : params.stream,
        protocol: params.protocol as SingleTestParams['protocol'],
        size: params.size,
        images: params.protocol === 'images_edits' ? params.images : undefined,
        proxy: params.proxy || undefined,
        test_id: testId,
      };
      try {
        const res = await api.testModel(payload, ac.signal);
        patchSingle(taskId, runSeq, (t) => ({
          ...t,
          slots: t.slots.map((slot, i) => (i === idx ? { ...slot, running: false, result: res?.data } : slot)),
        }));
      } catch (err) {
        if (isAbortError(err) || !isModelTestRunCurrent(taskId, runSeq)) return;
        patchSingle(taskId, runSeq, (t) => ({
          ...t,
          slots: t.slots.map((slot, i) => (i === idx ? { ...slot, running: false, transport: errorMessage(err) } : slot)),
        }));
      } finally {
        testIds.delete(testId);
      }
    }),
  );

  if (!isModelTestRunCurrent(taskId, runSeq)) return;
  patchSingle(taskId, runSeq, (t) => {
    const doneSlots = t.slots;
    const okCount = doneSlots.filter((s) => s.result?.ok).length;
    const total = doneSlots.length;
    const outcome = total > 0 && okCount === total ? 'ok' : okCount > 0 ? 'warn' : 'fail';
    return {
      ...t,
      status: 'done',
      outcome,
      finishedAt: Date.now(),
      outcomeSummary: okCount === total && total > 0 ? '全部成功' : `${okCount} 成功 · ${total - okCount} 失败`,
    };
  });
  if (singleControllers.get(taskId) === ac) singleControllers.delete(taskId);
  singleTestIds.delete(taskId);
}

/** 再测一次：沿用任务原有来源槽位，清掉旧结果后台重跑。 */
export function retestSingleModelTask(taskId: string): void {
  const task = getModelTestTask(taskId);
  if (!task || task.kind !== 'single') return;
  const oldAc = singleControllers.get(taskId);
  if (oldAc) oldAc.abort();
  const oldIds = singleTestIds.get(taskId);
  if (oldIds) terminateMany([...oldIds]);
  singleControllers.delete(taskId);
  singleTestIds.delete(taskId);

  const nextSeq = task.runSeq + 1;
  const slots: SingleSlotState[] = task.slots.map((s) => ({
    ...s,
    running: true,
    result: undefined,
    transport: undefined,
  }));
  updateModelTestTask(taskId, (t) => (t.kind === 'single'
    ? {
      ...t,
      runSeq: nextSeq,
      status: 'running',
      aborted: false,
      outcome: undefined,
      outcomeSummary: undefined,
      finishedAt: undefined,
      startedAt: Date.now(),
      minimized: false,
      slots,
    }
    : t));
  focusModelTestTask(taskId);
  const sources = task.slots.map((s) => ({
    kind: s.kind,
    name: s.name,
    channel_id: s.channel_id,
    account_id: s.account_id,
    supports_direct_model_test: true,
  } as ManagedModel['sources'][number]));
  void runSingleSlots(taskId, nextSeq, sources, task.params);
}

function abortSingleModelTest(taskId: string): void {
  const task = getModelTestTask(taskId);
  if (!task || task.kind !== 'single' || task.status !== 'running') return;
  const nextSeq = task.runSeq + 1;
  singleControllers.get(taskId)?.abort();
  singleControllers.delete(taskId);
  const ids = singleTestIds.get(taskId);
  singleTestIds.delete(taskId);
  if (ids) terminateMany([...ids]);
  patchSingleAfterAbort(taskId, nextSeq);
}

function patchSingleAfterAbort(taskId: string, seq: number): void {
  updateModelTestTask(taskId, (t) => (t.kind === 'single' && t.runSeq === seq - 1
    ? {
      ...t,
      runSeq: seq,
      status: 'done',
      aborted: true,
      finishedAt: Date.now(),
      outcome: 'neutral',
      outcomeSummary: '已中止',
      slots: t.slots.map((s) => (s.running ? { ...s, running: false, transport: '已中止' } : s)),
    }
    : t));
}

// ── 批量测试（连通性 / 指纹） ──────────────────────────────────────────

export interface StartBatchModelTestInput {
  /** 已存在的草稿任务 id；缺省则新建（或复用正在运行的批量任务）。 */
  taskId?: string;
  mode: BatchTestMode;
  models: ManagedModel[];
  hiddenModels: ManagedModel[];
  concurrency: string;
  timeoutInput: string;
  stream: boolean;
  fpRounds: string;
  skipNonChat: boolean;
  labels: BatchRunnerLabels;
  /** 仅重试这些目标（不传 = 全部 `models` 重新测试）。 */
  targets?: ManagedModel[];
}

export function createBatchModelTestDraft(input: {
  mode: BatchTestMode;
  models: ManagedModel[];
  hiddenModels: ManagedModel[];
}): string {
  const running = findRunningBatchTask();
  if (running) {
    focusModelTestTask(running.id);
    return running.id;
  }
  const now = Date.now();
  const draft: BatchModelTestTask = {
    id: newId('mtb'),
    kind: 'batch',
    mode: input.mode,
    started: false,
    running: false,
    status: 'done',
    models: input.models,
    hiddenModels: input.hiddenModels,
    concurrency: input.mode === 'connectivity' ? DEFAULT_CONN_CONCURRENCY : DEFAULT_FP_CONCURRENCY,
    timeoutInput: String(DEFAULT_TIMEOUT_SECS),
    stream: true,
    fpRounds: String(DEFAULT_FP_ROUNDS),
    skipNonChat: true,
    connMap: {},
    fpMap: {},
    runSeq: 0,
    minimized: false,
    everMinimized: false,
    startedAt: now,
  };
  return upsertBatchDraftTask(draft);
}

export function openOrFocusBatchTest(input: {
  mode: BatchTestMode;
  models: ManagedModel[];
  hiddenModels: ManagedModel[];
}): { kind: 'created' | 'running_focused'; taskId: string; sameMode?: boolean } {
  const running = findRunningBatchTask();
  if (running) {
    focusModelTestTask(running.id);
    return { kind: 'running_focused', taskId: running.id, sameMode: running.mode === input.mode };
  }
  const existing = findUnfinishedBatchDialogTask();
  if (existing && existing.models.map(modelRowKey).join('|') === input.models.map(modelRowKey).join('|') && existing.mode === input.mode) {
    focusModelTestTask(existing.id);
    return { kind: 'created', taskId: existing.id };
  }
  const taskId = createBatchModelTestDraft(input);
  return { kind: 'created', taskId };
}

function findUnfinishedBatchDialogTask(): BatchModelTestTask | undefined {
  return getModelTestTasksSnapshot().tasks.find((t): t is BatchModelTestTask => t.kind === 'batch' && !t.minimized);
}

export function startBatchModelTest(input: StartBatchModelTestInput): StartResult {
  const timeoutSecs = parseTimeoutSecs(input.timeoutInput);
  if (timeoutSecs === null) {
    return { ok: false, reason: 'invalid_timeout' };
  }
  const runningOther = findRunningBatchTask();
  if (runningOther && runningOther.id !== input.taskId) {
    focusModelTestTask(runningOther.id);
    return {
      ok: false,
      existingTaskId: runningOther.id,
      reason: runningOther.mode === input.mode
        ? '已有批量测试正在后台运行，已为你展开'
        : '已有另一模式的批量测试正在运行，请先等待完成或中止',
    };
  }
  const activeCount = runningOther ? 1 : 0;
  if (activeCount >= MAX_CONCURRENT_BATCH_TASKS && !input.taskId) {
    return { ok: false, reason: '批量测试并发上限（1 个）' };
  }

  const draftId = input.taskId && getModelTestTask(input.taskId)
    ? input.taskId
    : createBatchModelTestDraft(input);
  const previous = getModelTestTask(draftId);
  const prevSeq = previous?.runSeq ?? 0;
  const runSeq = prevSeq + 1;

  // 停掉该任务可能残留的上一轮控制器（已完成时为空）。
  batchControllers.get(draftId)?.abort();
  batchControllers.delete(draftId);
  batchTestIds.delete(draftId);

  const isRetrySubset = Array.isArray(input.targets);
  const targets = (isRetrySubset ? input.targets : input.models) ?? [];
  const conc = input.mode === 'connectivity'
    ? Math.max(1, Math.min(5, Number(input.concurrency) || 3))
    : Math.max(1, Math.min(3, Number(input.concurrency) || 2));
  const rounds = Math.max(1, Math.min(3, Number(input.fpRounds) || 3));

  const initialConn: Record<string, ConnItemState> = isRetrySubset ? { ...(previous?.kind === 'batch' ? previous.connMap : {}) } : {};
  const initialFp: Record<string, FpItemState> = isRetrySubset ? { ...(previous?.kind === 'batch' ? previous.fpMap : {}) } : {};
  const runnable: ManagedModel[] = [];
  for (const model of targets) {
    const key = modelRowKey(model);
    if (input.mode === 'connectivity') {
      const reason = connectivityBlockReason(model);
      if (reason) {
        initialConn[key] = { status: 'skipped', detail: input.labels.blockReason(reason) };
      } else {
        initialConn[key] = { status: 'queued' };
        runnable.push(model);
      }
    } else {
      if (input.skipNonChat && isNonChatModel(model)) {
        initialFp[key] = { status: 'skipped', skipReason: input.labels.skipNonChat };
        continue;
      }
      const reason = fingerprintBlockReason(model);
      if (reason) {
        initialFp[key] = { status: 'skipped', skipReason: input.labels.blockReason(reason) };
        continue;
      }
      initialFp[key] = { status: 'queued', round: 0, totalRounds: rounds };
      runnable.push(model);
    }
  }

  patchBatch(draftId, (t) => ({
    ...t,
    mode: input.mode,
    started: true,
    running: runnable.length > 0,
    status: runnable.length > 0 ? 'running' : 'done',
    aborted: false,
    outcome: runnable.length > 0 ? undefined : 'neutral',
    outcomeSummary: undefined,
    finishedAt: runnable.length > 0 ? undefined : Date.now(),
    startedAt: Date.now(),
    minimized: false,
    models: input.models,
    hiddenModels: input.hiddenModels,
    concurrency: input.concurrency,
    timeoutInput: input.timeoutInput,
    stream: input.stream,
    fpRounds: input.fpRounds,
    skipNonChat: input.skipNonChat,
    runSeq,
    connMap: initialConn,
    fpMap: initialFp,
  }), undefined);
  // 确保精确 runSeq（patchBatch 未改 seq，这里显式落一次）
  updateModelTestTask(draftId, (t) => (t.kind === 'batch' && t.startedAt ? { ...t, runSeq } : t));
  focusModelTestTask(draftId);

  if (runnable.length === 0) {
    return { ok: true, taskId: draftId, allSkipped: true };
  }

  const ac = new AbortController();
  const testIds = new Set<string>();
  batchControllers.set(draftId, ac);
  batchTestIds.set(draftId, testIds);
  if (input.mode === 'connectivity') {
    void runBatchConnectivity(draftId, runSeq, runnable, conc, timeoutSecs, input.stream, ac, testIds);
  } else {
    void runBatchFingerprint(draftId, runSeq, runnable, conc, timeoutSecs, input.stream, rounds, ac, testIds, input.labels);
  }
  return { ok: true, taskId: draftId };
}

async function runBatchConnectivity(
  taskId: string,
  runSeq: number,
  runnable: ManagedModel[],
  conc: number,
  timeoutSecs: number,
  stream: boolean,
  ac: AbortController,
  testIds: Set<string>,
): Promise<void> {
  const queue = [...runnable];
  const worker = async (): Promise<void> => {
    while (queue.length && isModelTestRunCurrent(taskId, runSeq)) {
      const model = queue.shift();
      if (!model) break;
      const key = modelRowKey(model);
      patchBatch(taskId, (t) => ({ ...t, connMap: { ...t.connMap, [key]: { status: 'running' } } }), runSeq);
      const testId = newId('mtb');
      testIds.add(testId);
      const nonChat = isNonChatModel(model);
      const accountId = accountSourceOf(model);
      try {
        const res = await api.testModel(
          {
            provider: model.provider,
            model: model.id,
            account_id: accountId,
            public_model: accountId ? model.id : undefined,
            prompt: nonChat ? undefined : DEFAULT_PROMPT,
            reasoning_effort: nonChat ? undefined : (batchTestReasoningFor(model) || undefined),
            stream: nonChat ? false : stream,
            protocol: 'chat_completions',
            timeout_secs: timeoutSecs,
            test_id: testId,
          },
          ac.signal,
        );
        if (!isModelTestRunCurrent(taskId, runSeq)) break;
        const data = res?.data;
        const ok = Boolean(data && data.ok === true && !data.error);
        if (ok) {
          const ttftMs = typeof data?.ttfb_ms === 'number' ? Math.round(data.ttfb_ms) : null;
          const totalMs = typeof data?.duration_ms === 'number' ? Math.round(data.duration_ms) : null;
          const detail = `HTTP 200${ttftMs ? ` · TTFT ${ttftMs}ms` : ''}${totalMs ? ` · ${totalMs}ms` : ''}`;
          patchBatch(taskId, (t) => ({ ...t, connMap: { ...t.connMap, [key]: { status: 'ok', ttftMs, totalMs, httpStatus: 200, detail } } }), runSeq);
        } else {
          const status = Number(data?.status) || 0;
          const errorCode = typeof data?.error_code === 'string' ? data.error_code.trim() : '';
          const rawError = data?.error == null ? '' : String(data.error);
          const detail = [errorCode, rawError].filter((part) => part.trim() !== '').join(' · ') || (status ? '' : '本机网关未返回有效响应');
          patchBatch(taskId, (t) => ({
            ...t,
            connMap: { ...t.connMap, [key]: { status: 'fail', httpStatus: status || null, errorCode: errorCode || null, detail } },
          }), runSeq);
        }
      } catch (err) {
        if (!isModelTestRunCurrent(taskId, runSeq) || isAbortError(err)) break;
        patchBatch(taskId, (t) => ({ ...t, connMap: { ...t.connMap, [key]: { status: 'fail', detail: errorMessage(err) } } }), runSeq);
      } finally {
        testIds.delete(testId);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(conc, runnable.length) }, () => worker()));
  if (batchControllers.get(taskId) === ac) batchControllers.delete(taskId);
  batchTestIds.delete(taskId);
  if (!isModelTestRunCurrent(taskId, runSeq)) return;
  patchBatch(taskId, (t) => {
    const stats = computeConnStats(t.models, t.connMap);
    return {
      ...t,
      running: false,
      status: 'done',
      finishedAt: Date.now(),
      outcome: stats.fail > 0 ? (stats.ok > 0 ? 'warn' : 'fail') : 'ok',
    };
  }, runSeq);
}

async function runBatchFingerprint(
  taskId: string,
  runSeq: number,
  runnable: ManagedModel[],
  conc: number,
  timeoutSecs: number,
  stream: boolean,
  rounds: number,
  ac: AbortController,
  testIds: Set<string>,
  labels: BatchRunnerLabels,
): Promise<void> {
  const queue = [...runnable];
  const worker = async (): Promise<void> => {
    while (queue.length && isModelTestRunCurrent(taskId, runSeq)) {
      const model = queue.shift();
      if (!model) break;
      const key = modelRowKey(model);
      try {
        const chRes = await api.generateFingerprintChallenges({ count: rounds }, ac.signal);
        if (!isModelTestRunCurrent(taskId, runSeq)) break;
        const challenges = chRes?.challenges ?? [];
        if (!challenges.length) throw new Error(labels.noChallenges);
        const outputs: FingerprintProbeOutput[] = [];
        let succeededCount = 0;
        let firstErr = '';
        let shortCircuit = false;

        for (let i = 0; i < challenges.length; i += 1) {
          if (!isModelTestRunCurrent(taskId, runSeq)) break;
          const challenge = challenges[i];
          if (!challenge) continue;
          patchBatch(taskId, (t) => ({
            ...t,
            fpMap: { ...t.fpMap, [key]: { status: 'running', round: i + 1, totalRounds: challenges.length } },
          }), runSeq);
          const testId = newId('mtf');
          testIds.add(testId);
          try {
            const res = await api.testModel(
              {
              provider: model.provider,
              model: model.id,
              account_id: accountSourceOf(model),
              public_model: accountSourceOf(model) ? model.id : undefined,
              prompt: challenge.prompt,
                stream,
                protocol: 'chat_completions',
                timeout_secs: timeoutSecs,
                test_id: testId,
              },
              ac.signal,
            );
            const data = res?.data;
            const status = Number(data?.status) || 0;
            const ok = Boolean(data && data.ok === true && !data.error);
            const text = ok ? String(data?.reply || '') : '';
            if (ok && text.trim().length > 0) succeededCount += 1;
            else if (!firstErr) firstErr = String(data?.error || `HTTP ${status}`);
            outputs.push({ text, expected_count: challenge.expected_count });
            if (!ok && i === 0 && (status === 429 || status === 401 || status === 403 || status === 404)) {
              shortCircuit = true;
              break;
            }
          } catch (err) {
            if (!isModelTestRunCurrent(taskId, runSeq) || isAbortError(err)) break;
            if (!firstErr) firstErr = errorMessage(err);
            outputs.push({ text: '', expected_count: challenge.expected_count });
          } finally {
            testIds.delete(testId);
          }
        }

        if (!isModelTestRunCurrent(taskId, runSeq)) break;
        if (shortCircuit || succeededCount === 0) {
          throw new Error(firstErr || labels.emptyOutputs);
        }
        const analyzeRes = await api.analyzeFingerprint({ outputs, reference_model: null }, ac.signal);
        if (!isModelTestRunCurrent(taskId, runSeq)) break;
        const analysis = analyzeRes?.analysis;
        if (!analysis) throw new Error(labels.analysisEmpty);
        const candidates = (analysis.results ?? []).slice(0, 3).map((c) => ({
          model: c.display_name || c.model,
          share: Math.round((c.relative_share ?? 0) * 100),
        }));
        const topModel = analysis.prediction_name || analysis.prediction || '';
        patchBatch(taskId, (t) => ({
          ...t,
          fpMap: {
            ...t.fpMap,
            [key]: {
              status: 'done',
              round: outputs.length,
              totalRounds: challenges.length,
              verdict: analysis.verdict as FingerprintVerdict,
              topModel,
              probability: analysis.probability ?? null,
              summary: analysis.summary || '',
              candidates,
            },
          },
        }), runSeq);
      } catch (err) {
        if (!isModelTestRunCurrent(taskId, runSeq) || isAbortError(err)) break;
        patchBatch(taskId, (t) => ({
          ...t,
          fpMap: { ...t.fpMap, [key]: { status: 'fail', verdict: 'error', summary: errorMessage(err) } },
        }), runSeq);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(conc, runnable.length) }, () => worker()));
  if (batchControllers.get(taskId) === ac) batchControllers.delete(taskId);
  batchTestIds.delete(taskId);
  if (!isModelTestRunCurrent(taskId, runSeq)) return;
  patchBatch(taskId, (t) => {
    const stats = computeFpStats(t.models, t.fpMap);
    return {
      ...t,
      running: false,
      status: 'done',
      finishedAt: Date.now(),
      outcome: stats.fail > 0 || stats.mismatch > 0 ? (stats.match > 0 ? 'warn' : 'fail') : 'ok',
    };
  }, runSeq);
}

function abortBatchModelTest(taskId: string): void {
  const task = getModelTestTask(taskId);
  if (!task || task.kind !== 'batch' || !task.running) return;
  const nextSeq = task.runSeq + 1;
  batchControllers.get(taskId)?.abort();
  batchControllers.delete(taskId);
  const ids = batchTestIds.get(taskId);
  batchTestIds.delete(taskId);
  if (ids) terminateMany([...ids]);
  patchBatch(taskId, (t) => ({
    ...t,
    runSeq: nextSeq,
    running: false,
    status: 'done',
    aborted: true,
    finishedAt: Date.now(),
    outcome: 'neutral',
    outcomeSummary: '已中止',
    connMap: resetAbortedConnMap(t.connMap),
    fpMap: resetAbortedFpMap(t.fpMap),
  }));
}

/** 统一中止入口（胶囊 / 结果弹窗 / 批测弹窗共用）。 */
export function abortModelTestTask(id: string): void {
  const task = getModelTestTask(id);
  if (!task) return;
  if (task.kind === 'single') abortSingleModelTest(id);
  else abortBatchModelTest(id);
}

/** 关闭任务：运行中只最小化到后台；已完成直接移除。 */
export function closeModelTestTask(id: string): 'minimized' | 'removed' {
  const task = getModelTestTask(id);
  if (!task) return 'removed';
  if (task.kind === 'single' && task.status === 'running') {
    minimizeModelTestTask(id);
    return 'minimized';
  }
  if (task.kind === 'batch' && task.running) {
    minimizeModelTestTask(id);
    return 'minimized';
  }
  removeModelTestTask(id);
  return 'removed';
}

registerModelTestAbortHandler(abortModelTestTask);
