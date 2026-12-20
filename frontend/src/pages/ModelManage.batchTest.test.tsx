import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import ModelManage from './ModelManage';
import { ToastProvider } from '../components/Toast';
import { api } from '../api';
import { i18nReady } from '../i18n';
import type { ManageView, ManagedModel, ModelTestPayload } from '../types';

function model(patch: Partial<ManagedModel>): ManagedModel {
  return {
    provider: 'openai_compatible',
    provider_label: 'OpenAI 兼容',
    id: 'model',
    enabled: true,
    default_enabled: true,
    sources: [{ kind: 'channel', channel_id: 'ch-1', name: 'Channel One' }],
    owned_by: 'aigx',
    capabilities: ['chat'],
    model_ratio: 1,
    aliases: [],
    alias_entries: [],
    ...patch,
  } as ManagedModel;
}

function makeModels(): ManagedModel[] {
  return [
    model({
      id: 'alpha-model',
      reasoning_levels: ['low', 'high'],
      aliases: ['alpha-public'],
      alias_entries: [{ alias: 'alpha-public', target: 'alpha-model', enabled: true }],
    }),
    model({
      id: 'beta-model',
      aliases: ['beta-public', 'beta-off'],
      alias_entries: [
        { alias: 'beta-public', target: 'beta-model', enabled: true, reasoning_effort: 'low' },
        { alias: 'beta-off', target: 'beta-model', enabled: false },
      ],
    }),
    model({
      id: 'gamma-embed',
      capabilities: ['embedding'],
      aliases: [],
    }),
    model({
      id: 'delta-off',
      enabled: false,
      default_enabled: false,
      aliases: [],
    }),
  ];
}

function makeView(models: ManagedModel[] = makeModels()): ManageView {
  return {
    providers: [{
      id: 'openai_compatible',
      label: 'OpenAI 兼容',
      total: models.length,
      enabled: models.filter((m) => m.enabled).length,
      account: false,
    }],
    models,
    mappings: [],
    mappingsFlat: {},
    unpriced: 0,
  } as unknown as ManageView;
}

function renderPage() {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/model-manage']}>
        <ToastProvider>
          <ModelManage />
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function selectModel(id: string): Promise<void> {
  fireEvent.click(await screen.findByLabelText(`选择 ${id}`));
}

async function openDialog(mode: 'connectivity' | 'fingerprint') {
  fireEvent.click(await screen.findByRole('button', { name: mode === 'connectivity' ? '批量测试' : '批量指纹' }));
  const title = mode === 'connectivity' ? '批量模型测试（连通性）' : '批量模型指纹检测';
  return screen.findByRole('dialog', { name: title });
}

const KEY_ALPHA = 'openai_compatible|alpha-model';
const KEY_BETA = 'openai_compatible|beta-model';
const KEY_GAMMA = 'openai_compatible|gamma-embed';
const KEY_DELTA = 'openai_compatible|delta-off';

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem('i18n_lang', 'zh');
  await i18nReady;
  await i18n.changeLanguage('zh');
  vi.restoreAllMocks();
  vi.spyOn(api, 'listManageModels').mockResolvedValue({ success: true, data: makeView() } as never);
  vi.spyOn(api, 'listModelMeta').mockResolvedValue({ success: true, data: {} } as never);
});

afterEach(() => cleanup());

describe('ModelManage — 批量测试入口与勾选保持', () => {
  it('batch bar exposes batch test / fingerprint entries and rows distinguish upstream model from customer aliases', async () => {
    renderPage();
    await screen.findByLabelText('选择 alpha-model');
    await selectModel('alpha-model');
    await selectModel('beta-model');

    const dialog = await openDialog('connectivity');
    const row = within(dialog).getByTestId(`batch-row-${KEY_ALPHA}`);
    expect(within(row).getByTestId(`batch-upstream-${KEY_ALPHA}`)).toHaveTextContent('上游模型');
    expect(within(row).getByTestId(`batch-upstream-${KEY_ALPHA}`)).toHaveTextContent('alpha-model');
    expect(within(row).getByTestId(`batch-aliases-${KEY_ALPHA}`)).toHaveTextContent('客户别名');
    expect(within(row).getByTestId(`batch-aliases-${KEY_ALPHA}`)).toHaveTextContent('alpha-public');

    const betaRow = within(dialog).getByTestId(`batch-row-${KEY_BETA}`);
    expect(within(betaRow).getByTestId(`batch-upstream-${KEY_BETA}`)).toHaveTextContent('beta-model');
    expect(within(betaRow).getByTestId(`batch-aliases-${KEY_BETA}`)).toHaveTextContent('beta-public');
    expect(within(betaRow).getByTestId(`batch-aliases-${KEY_BETA}`)).toHaveTextContent('beta-off');
    expect(within(dialog).getByTestId('batch-stats')).toHaveTextContent('总计 2');
  });

  it('filter changes keep selection, warn and list hidden selected models, and select-all only affects filtered rows', async () => {
    renderPage();
    await screen.findByLabelText('选择 alpha-model');
    await selectModel('alpha-model');

    // 搜索过滤掉已选的 alpha-model：选择仍在，但被明确警告并列出
    fireEvent.change(screen.getByLabelText('搜索模型'), { target: { value: 'beta' } });
    await waitFor(() => expect(screen.queryByLabelText('选择 alpha-model')).toBeNull());
    expect(document.querySelector('.mm-batch-chip')).toHaveTextContent('已选 1 个');
    const notice = screen.getByTestId('batch-hidden-notice');
    expect(notice).toHaveTextContent('当前筛选隐藏了 1 个已选模型，仍会纳入本次操作：');
    expect(notice).toHaveTextContent('alpha-model');

    // 表头全选只勾当前筛选结果（beta-model），不清掉隐藏的 alpha-model
    const head = screen.getByLabelText('全选') as HTMLInputElement;
    expect(head.checked).toBe(false);
    // 表头全选作用域是当前筛选结果（beta-model 未选 → 非半选）
    expect(head.indeterminate).toBe(false);
    fireEvent.click(head);
    await waitFor(() => expect(screen.getByLabelText('选择 beta-model')).toBeChecked());
    expect(screen.getByTestId('batch-hidden-notice')).toBeInTheDocument();

    // 清空筛选：alpha 与 beta 都仍被勾选
    fireEvent.change(screen.getByLabelText('搜索模型'), { target: { value: '' } });
    await waitFor(() => expect(screen.getByLabelText('选择 alpha-model')).toBeChecked());
    expect(screen.getByLabelText('选择 beta-model')).toBeChecked();
    expect(screen.queryByTestId('batch-hidden-notice')).toBeNull();
    expect((screen.getByLabelText('全选') as HTMLInputElement).indeterminate).toBe(true);

    // 打开批量测试弹窗时同样警告并列出隐藏的已选模型
    fireEvent.change(screen.getByLabelText('搜索模型'), { target: { value: 'beta' } });
    await waitFor(() => expect(screen.queryByLabelText('选择 alpha-model')).toBeNull());
    const dialog = await openDialog('connectivity');
    const warning = within(dialog).getByTestId('batch-hidden-warning');
    expect(warning).toHaveTextContent('当前筛选隐藏了 1 个已选模型，仍会纳入本次操作：');
    expect(warning).toHaveTextContent('alpha-model');
    expect(within(dialog).getByTestId(`batch-row-${KEY_ALPHA}`)).toHaveTextContent('当前筛选隐藏');
  });

  it('cleans selected keys for models that no longer exist after refresh', async () => {
    renderPage();
    await screen.findByLabelText('选择 alpha-model');
    await selectModel('alpha-model');
    await selectModel('beta-model');

    // 刷新后 alpha-model 从视图消失：选择里只保留仍存在的 beta-model
    vi.mocked(api.listManageModels).mockResolvedValue({
      success: true,
      data: makeView(makeModels().filter((m) => m.id !== 'alpha-model')),
    } as never);
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(screen.queryByLabelText('选择 alpha-model')).toBeNull());
    await waitFor(() => expect(screen.getByLabelText('选择 beta-model')).toBeChecked());
    expect(screen.getByRole('button', { name: '批量测试' })).toBeEnabled();
    // 已选数量收敛到 1（不再残留已不存在的 alpha-model）
    expect(document.querySelector('.mm-batch-chip')).toHaveTextContent('已选 1 个');
  });
});

describe('ModelManage — 批量连通性测试', () => {
  it('shows queued/running/ok/fail states, wires timeout/stream/reasoning, and retries failed models only', async () => {
    const calls: ModelTestPayload[] = [];
    let resolveAlpha!: (value: unknown) => void;
    let betaShouldFail = true;
    vi.spyOn(api, 'testModel').mockImplementation((payload, signal) => {
      calls.push(payload);
      if (payload.model === 'alpha-model') {
        return new Promise((resolve) => { resolveAlpha = resolve; }) as never;
      }
      if (payload.model === 'beta-model') {
        if (betaShouldFail) {
          return Promise.resolve({ success: true, data: { ok: false, status: 500, error: 'boom' } }) as never;
        }
        return Promise.resolve({ success: true, data: { ok: true, ttfb_ms: 50, duration_ms: 300 } }) as never;
      }
      void signal;
      return Promise.resolve({ success: true, data: { ok: true } }) as never;
    });

    renderPage();
    await screen.findByLabelText('选择 alpha-model');
    await selectModel('alpha-model');
    await selectModel('beta-model');
    const dialog = await openDialog('connectivity');

    fireEvent.change(within(dialog).getByLabelText('并发数'), { target: { value: '2' } });
    fireEvent.change(within(dialog).getByLabelText('单模型超时（秒）'), { target: { value: '45' } });
    fireEvent.click(within(dialog).getByRole('switch', { name: '流式响应' }));
    fireEvent.click(within(dialog).getByTestId('batch-run'));

    // beta 先失败，alpha 仍在途
    await waitFor(() => expect(within(dialog).getByTestId(`batch-status-${KEY_BETA}`)).toHaveTextContent('失败'));
    expect(within(dialog).getByTestId(`batch-status-${KEY_ALPHA}`)).toHaveTextContent('测试中…');
    expect(within(dialog).getByTestId(`batch-detail-${KEY_BETA}`)).toHaveTextContent('boom');
    expect(within(dialog).getByTestId('batch-stats')).toHaveTextContent('失败 1');
    expect(within(dialog).getByTestId('batch-stats')).toHaveTextContent('测试中 1');

    await act(async () => {
      resolveAlpha({ success: true, data: { ok: true, ttfb_ms: 120, duration_ms: 800 } });
    });
    await waitFor(() => expect(within(dialog).getByTestId(`batch-status-${KEY_ALPHA}`)).toHaveTextContent('通过'));
    expect(within(dialog).getByTestId(`batch-detail-${KEY_ALPHA}`)).toHaveTextContent('HTTP 200 · TTFT 120ms · 800ms');
    expect(within(dialog).getByTestId('batch-stats')).toHaveTextContent('通过 1');
    expect(within(dialog).getByTestId('batch-stats')).toHaveTextContent('失败 1');
    expect(within(dialog).getByTestId('batch-progress')).toHaveTextContent('2/2 (100%)');

    const alphaCall = calls.find((c) => c.model === 'alpha-model');
    expect(alphaCall).toMatchObject({
      provider: 'openai_compatible',
      model: 'alpha-model',
      prompt: '你好',
      reasoning_effort: 'high',
      stream: false,
      protocol: 'chat_completions',
      timeout_secs: 45,
    });
    const betaCall = calls.find((c) => c.model === 'beta-model');
    expect(betaCall?.timeout_secs).toBe(45);
    expect(betaCall?.stream).toBe(false);
    // beta 的启用别名已绑定思考等级 → 跟随映射不传
    expect(betaCall?.reasoning_effort).toBeUndefined();

    // 仅重试失败（1）：只重新请求 beta-model
    betaShouldFail = false;
    const alphaCallsBefore = calls.filter((c) => c.model === 'alpha-model').length;
    fireEvent.click(within(dialog).getByTestId('batch-retry-failed'));
    await waitFor(() => expect(within(dialog).getByTestId(`batch-status-${KEY_BETA}`)).toHaveTextContent('通过'));
    expect(calls.filter((c) => c.model === 'alpha-model').length).toBe(alphaCallsBefore);
    expect(calls.filter((c) => c.model === 'beta-model').length).toBe(2);
    expect(within(dialog).getByTestId('batch-stats')).toHaveTextContent('通过 2');
    expect(within(dialog).getByTestId('batch-stats')).toHaveTextContent('失败 0');
    expect(within(dialog).getByTestId('batch-run')).toHaveTextContent('重新全部测试');
  });

  it('aborts in-flight requests, resets running/queued to idle, and keeps completed results', async () => {
    vi.spyOn(api, 'testModel').mockImplementation((payload, signal) => {
      if (payload.model === 'alpha-model') {
        return Promise.resolve({ success: true, data: { ok: true, ttfb_ms: 10, duration_ms: 20 } }) as never;
      }
      return new Promise((_resolve, reject) => {
        const abort = () => reject(new DOMException('Aborted', 'AbortError'));
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort);
      }) as never;
    });

    renderPage();
    await screen.findByLabelText('选择 alpha-model');
    await selectModel('alpha-model');
    await selectModel('beta-model');
    const dialog = await openDialog('connectivity');
    fireEvent.click(within(dialog).getByTestId('batch-run'));

    await waitFor(() => expect(within(dialog).getByTestId(`batch-status-${KEY_ALPHA}`)).toHaveTextContent('通过'));
    expect(within(dialog).getByTestId(`batch-status-${KEY_BETA}`)).toHaveTextContent('测试中…');

    fireEvent.click(within(dialog).getByTestId('batch-abort'));

    await waitFor(() => expect(within(dialog).getByTestId(`batch-status-${KEY_BETA}`)).toHaveTextContent('待测试'));
    expect(within(dialog).getByTestId(`batch-status-${KEY_ALPHA}`)).toHaveTextContent('通过');
    expect(within(dialog).getByTestId('batch-stats')).toHaveTextContent('通过 1');
    expect(within(dialog).getByTestId('batch-stats')).toHaveTextContent('失败 0');
    // 中止后不再处于运行态：显示重新测试入口而非中止按钮
    expect(within(dialog).queryByTestId('batch-abort')).toBeNull();
    expect(within(dialog).getByTestId('batch-run')).toHaveTextContent('重新全部测试');
    // 弹窗保持打开，已完成结果仍在
    expect(screen.getByRole('dialog', { name: '批量模型测试（连通性）' })).toBeInTheDocument();
  });

  it('rejects invalid timeout values without sending requests', async () => {
    const testSpy = vi.spyOn(api, 'testModel');
    renderPage();
    await screen.findByLabelText('选择 alpha-model');
    await selectModel('alpha-model');
    const dialog = await openDialog('connectivity');
    fireEvent.change(within(dialog).getByLabelText('单模型超时（秒）'), { target: { value: '5' } });
    fireEvent.click(within(dialog).getByTestId('batch-run'));
    expect(await screen.findByText('超时时间需填写 10～600 之间的整数（秒）')).toBeInTheDocument();
    expect(testSpy).not.toHaveBeenCalled();
  });

  it('closes and aborts in-flight requests', async () => {
    let aborted = false;
    vi.spyOn(api, 'testModel').mockImplementation((_payload, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        aborted = true;
        reject(new DOMException('Aborted', 'AbortError'));
      });
    }) as never);
    renderPage();
    await screen.findByLabelText('选择 alpha-model');
    await selectModel('alpha-model');
    const dialog = await openDialog('connectivity');
    fireEvent.click(within(dialog).getByTestId('batch-run'));
    await waitFor(() => expect(within(dialog).getByTestId(`batch-status-${KEY_ALPHA}`)).toHaveTextContent('测试中…'));
    fireEvent.click(within(dialog).getByTestId('batch-close'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '批量模型测试（连通性）' })).toBeNull());
    expect(aborted).toBe(true);
  });

  it('disables only failed enabled models after confirming upstream model and enabled customer aliases', async () => {
    let disabled = false;
    vi.spyOn(api, 'testModel').mockImplementation((payload) => {
      if (payload.model === 'beta-model' || payload.model === 'delta-off') {
        return Promise.resolve({ success: true, data: { ok: false, status: 500, error: 'boom' } }) as never;
      }
      return Promise.resolve({ success: true, data: { ok: true } }) as never;
    });
    vi.mocked(api.listManageModels).mockImplementation(async () => ({
      success: true,
      data: makeView(makeModels().map((m) => (m.id === 'beta-model' && disabled ? { ...m, enabled: false, default_enabled: false } : m))),
    }) as never);
    const setEnabled = vi.spyOn(api, 'setModelEnabled').mockImplementation(async () => {
      disabled = true;
      return { success: true, data: makeView() } as never;
    });
    const setAlias = vi.spyOn(api, 'setModelAliasState').mockResolvedValue({ success: true, data: makeView() } as never);

    renderPage();
    await screen.findByLabelText('选择 beta-model');
    await selectModel('beta-model');
    await selectModel('delta-off');
    const dialog = await openDialog('connectivity');
    fireEvent.click(within(dialog).getByTestId('batch-run'));

    await waitFor(() => expect(within(dialog).getByTestId(`batch-status-${KEY_BETA}`)).toHaveTextContent('失败'));
    await waitFor(() => expect(within(dialog).getByTestId(`batch-status-${KEY_DELTA}`)).toHaveTextContent('失败'));
    // delta-off 当前已禁用 → 不在禁用目标里；仅 beta-model 可禁用
    const disableBtn = within(dialog).getByTestId('batch-disable-failed');
    expect(disableBtn).toHaveTextContent('禁用失败模型（1）');
    fireEvent.click(disableBtn);

    const confirm = await screen.findByRole('dialog', { name: '禁用失败模型' });
    const target = within(confirm).getByTestId(`batch-disable-target-${KEY_BETA}`);
    expect(target).toHaveTextContent('上游模型');
    expect(target).toHaveTextContent('beta-model');
    expect(target).toHaveTextContent('客户别名');
    expect(target).toHaveTextContent('beta-public');
    // 已关闭的别名不列为关闭目标
    expect(target).not.toHaveTextContent('beta-off');
    expect(within(confirm).queryByTestId(`batch-disable-target-${KEY_DELTA}`)).toBeNull();

    fireEvent.click(within(confirm).getByRole('button', { name: '确认禁用' }));
    await waitFor(() => expect(setEnabled).toHaveBeenCalledWith('openai_compatible', 'beta-model', false));
    expect(setEnabled).toHaveBeenCalledTimes(1);
    expect(setAlias).toHaveBeenCalledWith('beta-public', false);
    expect(setAlias).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(within(dialog).getByTestId('batch-disable-report')).toHaveTextContent('已禁用 1 个失败模型'));
    // 刷新后 beta-model 已禁用，禁用按钮消失
    await waitFor(() => expect(within(dialog).queryByTestId('batch-disable-failed')).toBeNull());
  });
});

describe('ModelManage — 批量指纹检测', () => {
  it('runs fingerprint detection against real endpoints, skips non-chat models, and renders verdict/candidates', async () => {
    const status = { ready: false, model_count: 120, built_at: '2026-12-01' };
    const readyStatus = { ready: true, model_count: 120, built_at: '2026-12-01' };
    const getStatus = vi.spyOn(api, 'getFingerprintStatus').mockResolvedValue({ status } as never);
    const refresh = vi.spyOn(api, 'refreshFingerprintBank').mockResolvedValue({
      updated: true, message: 'ok', status: readyStatus,
    } as never);
    const challenges = vi.spyOn(api, 'generateFingerprintChallenges').mockResolvedValue({
      challenges: [{ id: 'c1', expected_count: 10, lang: 'en', prompt: 'List 10 numbers' }],
    } as never);
    const testCalls: ModelTestPayload[] = [];
    vi.spyOn(api, 'testModel').mockImplementation((payload) => {
      testCalls.push(payload);
      return Promise.resolve({ success: true, data: { ok: true, reply: '1 2 3 4 5 6 7 8 9 10' } }) as never;
    });
    const analyze = vi.spyOn(api, 'analyzeFingerprint').mockResolvedValue({
      analysis: {
        verdict: 'match',
        prediction: 'gpt-4o',
        prediction_name: 'GPT-4o',
        probability: 0.93,
        summary: '指纹一致',
        results: [
          { model: 'gpt-4o', display_name: 'GPT-4o', relative_share: 0.8 },
          { model: 'claude', display_name: 'Claude', relative_share: 0.2 },
        ],
      },
      status: readyStatus,
    } as never);

    renderPage();
    await screen.findByLabelText('选择 alpha-model');
    await selectModel('alpha-model');
    await selectModel('gamma-embed');
    const dialog = await openDialog('fingerprint');

    // 未就绪自动刷新一次 → 指纹库就绪
    await waitFor(() => expect(within(dialog).getByTestId('batch-fp-bank-state')).toHaveTextContent('指纹库就绪'));
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByTestId('batch-fp-bank')).toHaveTextContent('已加载 120 个参考模型指纹');

    fireEvent.click(within(dialog).getByTestId('batch-run'));

    await waitFor(() => expect(within(dialog).getByTestId(`batch-status-${KEY_ALPHA}`)).toHaveTextContent('指纹一致'));
    expect(within(dialog).getByTestId(`batch-status-${KEY_GAMMA}`)).toHaveTextContent('已跳过');
    expect(within(dialog).getByTestId(`batch-detail-${KEY_GAMMA}`)).toHaveTextContent('非对话模型不支持指纹检测，已自动跳过');
    expect(within(dialog).getByTestId('batch-stats')).toHaveTextContent('一致 1');
    expect(within(dialog).getByTestId('batch-stats')).toHaveTextContent('已跳过 1');
    expect(within(dialog).getByTestId('batch-progress')).toHaveTextContent('2/2 (100%)');
    expect(within(dialog).getByTestId(`batch-status-${KEY_ALPHA}`).parentElement).toHaveTextContent('93%');

    expect(challenges).toHaveBeenCalledWith({ count: 3 }, expect.any(AbortSignal));
    expect(analyze).toHaveBeenCalledWith(
      { outputs: [{ text: '1 2 3 4 5 6 7 8 9 10', expected_count: 10 }], reference_model: null },
      expect.any(AbortSignal),
    );
    expect(testCalls).toHaveLength(1);
    expect(testCalls[0]).toMatchObject({
      provider: 'openai_compatible',
      model: 'alpha-model',
      prompt: 'List 10 numbers',
      stream: true,
      protocol: 'chat_completions',
      timeout_secs: 180,
    });

    // 展开候选分布
    fireEvent.click(within(dialog).getByTestId(`batch-row-${KEY_ALPHA}`));
    const candidates = within(dialog).getByTestId(`batch-candidates-${KEY_ALPHA}`);
    expect(candidates).toHaveTextContent('GPT-4o');
    expect(candidates).toHaveTextContent('80%');
    expect(candidates).toHaveTextContent('Claude');
    expect(candidates).toHaveTextContent('20%');
  });

  it('shows explicit unavailable state when fingerprint endpoints are not integrated (404/503) and never fakes results', async () => {
    const getStatus = vi.spyOn(api, 'getFingerprintStatus')
      .mockRejectedValueOnce(Object.assign(new Error('not integrated'), { status: 404 }))
      .mockRejectedValueOnce(Object.assign(new Error('disabled'), { status: 503 }));
    const challenges = vi.spyOn(api, 'generateFingerprintChallenges');
    const analyze = vi.spyOn(api, 'analyzeFingerprint');
    const testModel = vi.spyOn(api, 'testModel');

    renderPage();
    await screen.findByLabelText('选择 alpha-model');
    await selectModel('alpha-model');
    let dialog = await openDialog('fingerprint');
    await waitFor(() => expect(within(dialog).getByTestId('batch-fp-unavailable')).toHaveTextContent('后端尚未接入指纹检测接口（404）'));
    expect(within(dialog).getByTestId('batch-run')).toBeDisabled();
    expect(challenges).not.toHaveBeenCalled();
    expect(analyze).not.toHaveBeenCalled();
    expect(testModel).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByTestId('batch-close'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '批量模型指纹检测' })).toBeNull());

    dialog = await openDialog('fingerprint');
    await waitFor(() => expect(within(dialog).getByTestId('batch-fp-unavailable')).toHaveTextContent('指纹检测服务当前不可用（503）'));
    expect(within(dialog).getByTestId('batch-run')).toBeDisabled();
    expect(getStatus).toHaveBeenCalledTimes(2);
    expect(challenges).not.toHaveBeenCalled();
    expect(analyze).not.toHaveBeenCalled();
    expect(testModel).not.toHaveBeenCalled();
  });
});
