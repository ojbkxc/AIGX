import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedModel } from '../types';
import { api } from '../api';
import {
  abortModelTestTask,
  startBatchModelTest,
  startSingleModelTest,
} from './modelTestRunner';
import {
  getModelTestTask,
  getModelTestTasksSnapshot,
  resetModelTestTasks,
} from './modelTestTasks';
import type { SingleTestParams } from './modelTestTasks';

function model(id: string, capabilities = ['chat']): ManagedModel {
  return {
    provider: 'openai_compatible',
    provider_label: 'OpenAI 兼容',
    id,
    enabled: true,
    default_enabled: true,
    sources: [{ kind: 'channel', channel_id: `ch-${id}`, name: `Ch ${id}` }],
    capabilities,
    aliases: [],
    model_ratio: 1,
  } as unknown as ManagedModel;
}

function singleParams(over: Partial<SingleTestParams> = {}): SingleTestParams {
  return { prompt: '你好', systemPrompt: '', reasoning: '', stream: false, protocol: 'chat_completions', ...over };
}

const batchLabels = {
  blockReason: (reason: string) => `skip:${reason}`,
  skipNonChat: 'skip:non_chat',
  noChallenges: 'no challenges',
  emptyOutputs: 'empty outputs',
  analysisEmpty: 'analysis empty',
  noResponse: 'no response',
};

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetModelTestTasks();
  localStorage.clear();
  fetchSpy = vi.fn(async () => new Response(JSON.stringify({ success: true, data: { terminated: true } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })) as ReturnType<typeof vi.fn>;
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(() => {
  for (const t of getModelTestTasksSnapshot().tasks) abortModelTestTask(t.id);
  resetModelTestTasks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('modelTestRunner — single background tasks', () => {
  it('runs selected sources in background with test_id and finishes task in store', async () => {
    const spy = vi.spyOn(api, 'testModel').mockResolvedValue({
      success: true,
      data: { ok: true, reply: 'pong', duration_ms: 20 },
    } as never);
    const m = model('gpt-1');
    const res = startSingleModelTest({
      model: m,
      provider: m.provider,
      providerLabel: 'OpenAI 兼容',
      sources: m.sources,
      params: singleParams(),
    });
    expect(res.ok).toBe(true);
    const taskId = res.taskId!;
    expect(getModelTestTask(taskId)).toMatchObject({ kind: 'single', status: 'running', minimized: false });
    await vi.waitFor(() => expect(getModelTestTask(taskId)?.status).toBe('done'));
    const task = getModelTestTask(taskId)!;
    expect(task.kind).toBe('single');
    if (task.kind === 'single') {
      expect(task.slots[0].result?.reply).toBe('pong');
    }
    expect(spy).toHaveBeenCalledTimes(1);
    const [payload] = spy.mock.calls[0]!;
    expect(payload.test_id).toEqual(expect.any(String));
    expect(payload.channel_id).toBe('ch-gpt-1');
    expect(payload.test_id?.length ?? 0).toBeGreaterThan(0);
    // 完成后再点停止：任务已完成，不会误发 terminate
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('enforces per-model mutex and max 5 concurrent single tasks with focus on existing', () => {
    const spy = vi.spyOn(api, 'testModel').mockImplementation(() => new Promise(() => {}) as never);
    const tasks = Array.from({ length: 5 }, (_, i) => {
      const m = model(`m-${i}`);
      return startSingleModelTest({
        model: m, provider: m.provider, providerLabel: m.provider_label, sources: m.sources, params: singleParams(),
      });
    });
    expect(tasks.every((r) => r.ok)).toBe(true);
    expect(spy).toHaveBeenCalledTimes(5);

    // 第 6 个不同模型超过 MAX_CONCURRENT_SINGLE_TASKS=5
    const m6 = model('m-6');
    const overflow = startSingleModelTest({
      model: m6, provider: m6.provider, providerLabel: m6.provider_label, sources: m6.sources, params: singleParams(),
    });
    expect(overflow.ok).toBe(false);
    expect(overflow.reason).toBeTruthy();

    // 同模型重复启动命中互斥并展开已有任务
    const dup = startSingleModelTest({
      model: model('m-0'), provider: model('m-0').provider, providerLabel: 'x', sources: m6.sources, params: singleParams(),
    });
    expect(dup.ok).toBe(false);
    expect(dup.existingTaskId).toBe(tasks[0]!.taskId);
    expect(spy).toHaveBeenCalledTimes(5);
  });

  it('abort terminates in-flight test_id via API, keeps completed slots and ignores late stale response', async () => {
    let resolveLate!: (value: unknown) => void;
    let callIndex = 0;
    const spy = vi.spyOn(api, 'testModel').mockImplementation((_payload, signal) => {
      const idx = callIndex++;
      if (idx === 0) {
        return Promise.resolve({ success: true, data: { ok: true, reply: 'first-ok' } }) as never;
      }
      return new Promise((resolve, reject) => {
        resolveLate = resolve;
        signal?.addEventListener('abort', () => {
          // 模拟上游慢半拍：abort 触发本地拒绝，稍后又迟到一条 resolve（测试纯 runSeq 防过期）
          setTimeout(() => resolve({ success: true, data: { ok: true, reply: 'too-late' } }), 5);
          reject(new DOMException('Aborted', 'AbortError'));
        });
      }) as never;
    });

    const m = model('multi-src');
    const sources = [
      m.sources[0]!,
      { kind: 'channel', channel_id: 'ch-second', name: 'Second' } as ManagedModel['sources'][number],
    ];
    const res = startSingleModelTest({
      model: m, provider: m.provider, providerLabel: m.provider_label, sources, params: singleParams(),
    });
    const taskId = res.taskId!;
    await vi.waitFor(() => {
      const t = getModelTestTask(taskId);
      expect(t && t.kind === 'single' && t.slots[0]?.running === false).toBe(true);
    });
    const secondTestId = spy.mock.calls[1]![0].test_id!;
    abortModelTestTask(taskId);
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalled());

    const terminateUrls = fetchSpy.mock.calls.map((c) => String(c[0]));
    expect(terminateUrls.some((u) => u.includes('/api/stats/requests/terminate?id=' + encodeURIComponent(secondTestId)))).toBe(true);
    const firstTestId = spy.mock.calls[0]![0].test_id!;
    expect(terminateUrls.some((u) => u.includes(encodeURIComponent(firstTestId)))).toBe(false);

    let task = getModelTestTask(taskId)!;
    expect(task.status).toBe('done');
    expect(task.aborted).toBe(true);
    if (task.kind === 'single') {
      expect(task.slots[0]?.result?.reply).toBe('first-ok');
      expect(task.slots[1]?.transport).toBe('已中止');
    }

    // 迟到响应回写必须被 runSeq 丢弃
    resolveLate({ success: true, data: { ok: true, reply: 'too-late-2' } });
    await new Promise((r) => setTimeout(r, 20));
    task = getModelTestTask(taskId)!;
    if (task.kind === 'single') {
      expect(task.slots[1]?.result).toBeUndefined();
      expect(task.slots[1]?.transport).toBe('已中止');
    }
  });
});

describe('modelTestRunner — batch background tasks', () => {
  it('routes plugin-account source rows to pinned account_id test with public_model, and skips non-chat', async () => {
    const spy = vi.spyOn(api, 'testModel').mockResolvedValue({
      success: true,
      data: { ok: true, reply: 'hi', duration_ms: 30 },
    } as never);
    const pluginModel = {
      ...model('pub-alias-x'),
      sources: [{
        kind: 'account', account_id: 'acc-uuid-1', channel_id: 'plugin-route:1:acc-uuid-1',
        name: 'Plugin Account 1', supports_direct_model_test: true,
      }],
    } as ManagedModel;
    const embed = model('embed-x', ['embedding']);
    const res = startBatchModelTest({
      mode: 'connectivity',
      models: [pluginModel, embed],
      hiddenModels: [],
      concurrency: '1',
      timeoutInput: '60',
      stream: true,
      fpRounds: '3',
      skipNonChat: true,
      labels: batchLabels,
    });
    expect(res.ok).toBe(true);
    expect(res.allSkipped).toBeFalsy();
    await vi.waitFor(() => {
      const t = getModelTestTask(res.taskId!);
      expect(t && t.kind === 'batch' && t.running === false).toBe(true);
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![0]).toMatchObject({
      provider: pluginModel.provider,
      model: 'pub-alias-x',
      account_id: 'acc-uuid-1',
      public_model: 'pub-alias-x',
    });
    const task = getModelTestTask(res.taskId!);
    if (task?.kind === 'batch') {
      expect(task.connMap['openai_compatible|embed-x']?.status).toBe('skipped');
      expect(task.connMap['openai_compatible|pub-alias-x']?.status).toBe('ok');
    }
  });

  it('batch abort preserves finished results, marks remaining aborted and calls terminate for in-flight test_id', async () => {
    let slowTestId = '';
    const spy = vi.spyOn(api, 'testModel').mockImplementation((payload, signal) => {
      if (payload.model === 'fast-model') {
        return Promise.resolve({ success: true, data: { ok: true, duration_ms: 10 } }) as never;
      }
      slowTestId = payload.test_id!;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      }) as never;
    });
    const res = startBatchModelTest({
      mode: 'connectivity',
      models: [model('fast-model'), model('slow-model')],
      hiddenModels: [],
      concurrency: '1',
      timeoutInput: '60',
      stream: false,
      fpRounds: '3',
      skipNonChat: true,
      labels: batchLabels,
    });
    expect(res.ok).toBe(true);
    await vi.waitFor(() => {
      const t = getModelTestTask(res.taskId!);
      expect(t && t.kind === 'batch' && t.connMap['openai_compatible|fast-model']?.status === 'ok' && t.connMap['openai_compatible|slow-model']?.status === 'running').toBe(true);
    });
    abortModelTestTask(res.taskId!);
    expect(spy).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => {
      const urls = fetchSpy.mock.calls.map((c) => String(c[0]));
      expect(urls.some((u) => u.includes('/api/stats/requests/terminate?id=' + encodeURIComponent(slowTestId)))).toBe(true);
    });
    const task = getModelTestTask(res.taskId!);
    expect(task).toMatchObject({ status: 'done', running: false, aborted: true, outcome: 'neutral' });
    if (task?.kind === 'batch') {
      expect(task.connMap['openai_compatible|fast-model']?.status).toBe('ok');
      expect(task.connMap['openai_compatible|slow-model']?.status).toBe('aborted');
    }
  });
});
