import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import ModelManage from './ModelManage';
import ModelTestTaskHost from '../components/ModelTestTaskHost';
import { ToastProvider } from '../components/Toast';
import { api } from '../api';
import { resetModelTestTasks } from '../lib/modelTestTasks';
import * as jobsApi from '../api/modelTestJobs';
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

beforeEach(async () => {
  resetModelTestTasks();
  localStorage.clear();
  localStorage.setItem('i18n_lang', 'zh');
  await i18nReady;
  await i18n.changeLanguage('zh');
  vi.restoreAllMocks();
  vi.spyOn(jobsApi, 'listModelTestJobs').mockRejectedValue(new Error('unsupported'));
  vi.spyOn(api, 'listManageModels').mockResolvedValue({ success: true, data: makeView() } as never);
  vi.spyOn(api, 'listModelMeta').mockResolvedValue({ success: true, data: {} } as never);
});

afterEach(() => {
  cleanup();
  resetModelTestTasks();
});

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
    expect(within(dialog).getByTestId(`batch-http-${KEY_BETA}`)).toHaveTextContent('HTTP 500');
    expect(within(dialog).getByTestId(`batch-detail-${KEY_BETA}`)).toHaveTextContent('boom');
    expect(within(dialog).getByTestId(`batch-detail-${KEY_BETA}`)).not.toHaveTextContent('routing_cooldown');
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

  it('shows real backend error_code + HTTP status on failure rows without inventing missing fields', async () => {
    vi.spyOn(api, 'testModel').mockImplementation(async (payload) => {
      if (payload.model === 'alpha-model') {
        return {
          success: true,
          data: { ok: false, status: 429, error_code: 'routing_cooldown', error: 'upstream cooldown active' },
        } as never;
      }
      if (payload.model === 'beta-model') {
        return { success: true, data: { ok: false, status: 503, error: 'upstream overloaded' } } as never;
      }
      if (payload.model === 'delta-off') {
        return { success: true, data: { ok: false, error: 'plain error without status' } } as never;
      }
      throw new Error('transport reset');
    });

    renderPage();
    await screen.findByLabelText('选择 alpha-model');
    for (const id of ['alpha-model', 'beta-model', 'delta-off', 'gamma-embed']) await selectModel(id);
    const dialog = await openDialog('connectivity');
    fireEvent.change(within(dialog).getByLabelText('并发数'), { target: { value: '2' } });
    fireEvent.click(within(dialog).getByTestId('batch-run'));

    await waitFor(() => expect(within(dialog).getByTestId('batch-progress')).toHaveTextContent('4/4 (100%)'));

    // 后端返回 status + error_code + error：状态码与错误码都展示，原错误文案原样保留
    const alphaRow = within(dialog).getByTestId(`batch-row-${KEY_ALPHA}`);
    expect(within(alphaRow).getByTestId(`batch-http-${KEY_ALPHA}`)).toHaveTextContent('HTTP 429');
    expect(within(alphaRow).getByTestId(`batch-status-${KEY_ALPHA}`)).toHaveTextContent('失败');
    expect(within(alphaRow).getByTestId(`batch-detail-${KEY_ALPHA}`)).toHaveTextContent('routing_cooldown · upstream cooldown active');

    // 只有 status 没有 error_code：只展示 HTTP 状态与原错误文案，不编错误码
    const betaRow = within(dialog).getByTestId(`batch-row-${KEY_BETA}`);
    expect(within(betaRow).getByTestId(`batch-http-${KEY_BETA}`)).toHaveTextContent('HTTP 503');
    const betaDetail = within(betaRow).getByTestId(`batch-detail-${KEY_BETA}`);
    expect(betaDetail).toHaveTextContent('upstream overloaded');
    expect(betaDetail.textContent).toBe('upstream overloaded');

    // 后端既没给 status 也没给 error_code：不显示 HTTP badge，也不猜错误码
    const deltaRow = within(dialog).getByTestId('batch-row-openai_compatible|delta-off');
    expect(within(deltaRow).queryByTestId('batch-http-openai_compatible|delta-off')).toBeNull();
    expect(within(deltaRow).getByTestId('batch-detail-openai_compatible|delta-off').textContent)
      .toBe('plain error without status');
    expect(deltaRow.textContent).not.toContain('HTTP');

    // 非对话模型前置跳过，仍然是跳过态而不是失败
    expect(within(dialog).getByTestId(`batch-status-${KEY_GAMMA}`)).toHaveTextContent('已跳过');
    expect(within(dialog).queryByTestId(`batch-http-${KEY_GAMMA}`)).toBeNull();
  });

  it('aborts in-flight requests, marks unfinished rows as aborted, and keeps completed results', async () => {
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

    // AIGX 有意分叉：在途项显示「已中止」，而不是 A2A 的还原 idle（看起来像待测试）
    await waitFor(() => expect(within(dialog).getByTestId(`batch-status-${KEY_BETA}`)).toHaveTextContent('已中止'));
    expect(within(dialog).getByTestId(`batch-status-${KEY_BETA}`)).not.toHaveTextContent('待测试');
    expect(within(dialog).getByTestId(`batch-status-${KEY_ALPHA}`)).toHaveTextContent('通过');
    expect(within(dialog).getByTestId('batch-stats')).toHaveTextContent('通过 1');
    expect(within(dialog).getByTestId('batch-stats')).toHaveTextContent('已中止 1');
    expect(within(dialog).getByTestId('batch-stats')).toHaveTextContent('失败 0');
    // 已中止不伪造完成：进度停在真实出结论的比例
    expect(within(dialog).getByTestId('batch-progress')).toHaveTextContent('1/2 (50%)');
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

  it('keeps only the original targets, progress and results when collapsed and restored', async () => {
    let finish!: () => void;
    const probe = vi.spyOn(api, 'testModel').mockImplementation(() => new Promise((resolve) => {
      finish = () => resolve({ data: { ok: true } } as never);
    }));
    renderPage();
    await selectModel('alpha-model');
    const dialog = await openDialog('connectivity');
    expect(probe).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByTestId('batch-run'));
    await waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
    fireEvent.click(within(dialog).getByTestId('batch-minimize'));
    const capsule = await screen.findByTestId('batch-session');
    expect(within(capsule).getByRole('status')).toHaveTextContent('进行中 · 0/1');
    expect(within(capsule).getByRole('button')).toHaveFocus();
    await selectModel('alpha-model');
    await selectModel('beta-model');
    expect(screen.getByTestId('batch-open-fingerprint')).toBeDisabled();
    expect(screen.getByTestId('batch-open-connectivity')).toBeDisabled();
    await act(async () => finish());
    expect(within(capsule).getByRole('status')).toHaveTextContent('已完成 · 1/1');
    fireEvent.click(within(capsule).getByRole('button'));
    const restored = await screen.findByRole('dialog', { name: '批量模型测试（连通性）' });
    expect(within(restored).getByTestId(`batch-status-${KEY_ALPHA}`)).toHaveTextContent('通过');
    expect(within(restored).queryByTestId(`batch-status-${KEY_BETA}`)).toBeNull();
    expect(probe).toHaveBeenCalledTimes(1);
    fireEvent.click(within(restored).getByTestId('batch-close'));
    expect(screen.getByTestId('batch-open-connectivity')).toBeEnabled();
  }, 20000);

  it('keeps a minimized queue running after page unmount and finishes via the global host', async () => {
    const resolvers: Array<() => void> = [];
    const probe = vi.spyOn(api, 'testModel').mockImplementation(() => new Promise((resolve) => {
      resolvers.push(() => resolve({ data: { ok: true, duration_ms: 12 } } as never));
    }));
    const page = renderPage();
    await selectModel('alpha-model');
    await selectModel('beta-model');
    const dialog = await openDialog('connectivity');
    fireEvent.change(within(dialog).getByLabelText('并发数'), { target: { value: '1' } });
    fireEvent.click(within(dialog).getByTestId('batch-run'));
    await waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
    fireEvent.click(within(dialog).getByTestId('batch-minimize'));
    expect(probe.mock.calls[0][1]?.aborted).toBe(false);
    page.unmount();
    // 后台任务语义：离开页面 / 卸载宿主不中止在途请求
    expect(probe.mock.calls[0][1]?.aborted).toBe(false);

    render(<ToastProvider><ModelTestTaskHost /></ToastProvider>);
    expect(screen.getByTestId('batch-session')).toHaveTextContent('进行中');
    await act(async () => { resolvers[0]?.(); });
    await waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    expect(probe.mock.calls[1][1]?.aborted).toBe(false);
    await act(async () => { resolvers[1]?.(); });
    await waitFor(() => expect(screen.getByTestId('batch-session')).toHaveTextContent('已完成 · 2/2'));
    expect(probe).toHaveBeenCalledTimes(2);
  }, 20000);

  it('close during run minimizes to background without aborting; explicit abort button aborts in-flight', async () => {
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
    // A2A v3.7.6：运行中点关闭 = 最小化到后台继续跑，不中止请求
    expect(aborted).toBe(false);
    const capsule = screen.getByTestId('batch-session');
    expect(within(capsule).getByRole('status')).toHaveTextContent('进行中');
    fireEvent.click(within(capsule).getByRole('button'));
    const reopened = await screen.findByRole('dialog', { name: '批量模型测试（连通性）' });
    fireEvent.click(within(reopened).getByTestId('batch-abort'));
    await waitFor(() => expect(aborted).toBe(true));
    expect(within(reopened).getByTestId(`batch-status-${KEY_ALPHA}`)).toHaveTextContent('已中止');
  });

  it('keeps unsupported, no-route, timeout and transport diagnostics away from model or shared alias writes', async () => {
    const shared = { alias: 'shared-public', target: 'beta-model', enabled: true };
    const models = [
      ...makeModels().map(m => ['alpha-model', 'beta-model'].includes(m.id)
        ? { ...m, aliases: ['shared-public'], alias_entries: [shared] } : m),
      model({ provider: 'fixture-plugin', id: 'plugin-model', sources: [
        { kind: 'channel', channel_id: 'p-1', name: 'Synthetic plug-in channel', supports_direct_model_test: false },
      ] }),
      model({ id: 'no-route', sources: [] }),
    ];
    vi.mocked(api.listManageModels).mockResolvedValue({ success: true, data: makeView(models) } as never);
    const testModel = vi.spyOn(api, 'testModel').mockImplementation(async payload => {
      if (payload.model === 'alpha-model') throw new Error('transport reset');
      if (payload.model === 'beta-model') return { success: true, data: { ok: false, status: 504, error: 'upstream timeout' } } as never;
      return { success: true, data: { ok: false, error: 'no testable channel for plugin' } } as never;
    });
    const setEnabled = vi.spyOn(api, 'setModelEnabled');
    const setAlias = vi.spyOn(api, 'setModelAliasState');

    renderPage();
    for (const id of ['alpha-model', 'beta-model', 'plugin-model', 'no-route']) await selectModel(id);
    const dialog = await openDialog('connectivity');
    expect(within(dialog).getByTestId('batch-diagnostic-scope')).toHaveTextContent('诊断结果不会更改模型或客户别名');
    fireEvent.click(within(dialog).getByTestId('batch-run'));
    await waitFor(() => expect(within(dialog).getByTestId('batch-progress')).toHaveTextContent('4/4 (100%)'));
    expect(within(dialog).getByTestId('batch-status-openai_compatible|no-route')).toHaveTextContent('已跳过');
    expect(within(dialog).getByTestId('batch-status-fixture-plugin|plugin-model')).toHaveTextContent('已跳过');
    expect(within(dialog).getByTestId('batch-detail-fixture-plugin|plugin-model')).toHaveTextContent('不支持当前直连测试');
    expect(within(dialog).getByTestId(`batch-detail-${KEY_ALPHA}`)).toHaveTextContent('transport reset');
    expect(within(dialog).getByTestId(`batch-detail-${KEY_BETA}`)).toHaveTextContent('upstream timeout');
    expect(testModel.mock.calls.map(([payload]) => payload.model).sort()).toEqual(['alpha-model', 'beta-model']);
    expect(within(dialog).queryByTestId('batch-disable-failed')).toBeNull();
    fireEvent.click(within(dialog).getByTestId('batch-retry-failed'));
    await waitFor(() => expect(testModel).toHaveBeenCalledTimes(4));
    expect(setEnabled).not.toHaveBeenCalled();
    expect(setAlias).not.toHaveBeenCalled();
  }, 20000);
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

  it('does not expose a disable action or write model and alias state when fingerprint analysis fails', async () => {
    vi.spyOn(api, 'getFingerprintStatus').mockResolvedValue({ status: { ready: true, model_count: 120 } } as never);
    vi.spyOn(api, 'generateFingerprintChallenges').mockResolvedValue({
      challenges: [{ id: 'c1', expected_count: 10, lang: 'en', prompt: 'List 10 numbers' }],
    } as never);
    vi.spyOn(api, 'testModel').mockResolvedValue({ success: true, data: { ok: true, reply: '1 2 3 4 5 6 7 8 9 10' } } as never);
    vi.spyOn(api, 'analyzeFingerprint').mockRejectedValue(new Error('fingerprint analysis unavailable'));
    const setEnabled = vi.spyOn(api, 'setModelEnabled');
    const setAlias = vi.spyOn(api, 'setModelAliasState');
    vi.mocked(api.listManageModels).mockResolvedValue({
      success: true, data: makeView([...makeModels(), model({ id: 'unsupported-check', sources: [
        { kind: 'channel', channel_id: 'p-1', name: 'Synthetic plug-in source', supports_direct_model_test: false },
      ] })]),
    } as never);
    renderPage();
    await selectModel('alpha-model');
    await selectModel('unsupported-check');
    const dialog = await openDialog('fingerprint');
    const run = within(dialog).getByTestId('batch-run');
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    await waitFor(() => expect(within(dialog).getByTestId(`batch-status-${KEY_ALPHA}`)).toHaveTextContent('失败'));
    expect(within(dialog).getByTestId('batch-status-openai_compatible|unsupported-check')).toHaveTextContent('已跳过');
    expect(within(dialog).getByTestId('batch-detail-openai_compatible|unsupported-check')).toHaveTextContent('不支持当前直连测试');
    expect(api.testModel).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByTestId('batch-diagnostic-scope')).toHaveTextContent('诊断结果不会更改模型或客户别名');
    expect(within(dialog).queryByTestId('batch-disable-failed')).toBeNull();
    expect(setEnabled).not.toHaveBeenCalled();
    expect(setAlias).not.toHaveBeenCalled();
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

  it('marks unfinished fingerprint rows as aborted on abort while keeping completed results', async () => {
    vi.spyOn(api, 'getFingerprintStatus').mockResolvedValue({
      status: { ready: true, model_count: 120, built_at: '2026-12-01' },
    } as never);
    let challengeCalls = 0;
    vi.spyOn(api, 'generateFingerprintChallenges').mockImplementation((_payload, signal) => {
      challengeCalls += 1;
      if (challengeCalls === 1) {
        return Promise.resolve({
          challenges: [{ id: 'c1', expected_count: 10, lang: 'en', prompt: 'List 10 numbers' }],
        }) as never;
      }
      return new Promise((_resolve, reject) => {
        const abort = () => reject(new DOMException('Aborted', 'AbortError'));
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort);
      }) as never;
    });
    vi.spyOn(api, 'testModel').mockResolvedValue({
      success: true, data: { ok: true, reply: '1 2 3 4 5 6 7 8 9 10' },
    } as never);
    vi.spyOn(api, 'analyzeFingerprint').mockResolvedValue({
      analysis: {
        verdict: 'match',
        prediction: 'gpt-4o',
        prediction_name: 'GPT-4o',
        probability: 0.9,
        summary: '指纹一致',
        results: [],
      },
      status: { ready: true, model_count: 120, built_at: '2026-12-01' },
    } as never);

    renderPage();
    await screen.findByLabelText('选择 alpha-model');
    await selectModel('alpha-model');
    await selectModel('beta-model');
    const dialog = await openDialog('fingerprint');
    await waitFor(() => expect(within(dialog).getByTestId(`batch-fp-bank-state`)).toHaveTextContent('指纹库就绪'));
    fireEvent.change(within(dialog).getByLabelText('并发数'), { target: { value: '1' } });
    fireEvent.click(within(dialog).getByTestId('batch-run'));

    await waitFor(() => expect(within(dialog).getByTestId(`batch-status-${KEY_ALPHA}`)).toHaveTextContent('指纹一致'));
    expect(within(dialog).getByTestId(`batch-status-${KEY_BETA}`)).toHaveTextContent('排队中');

    fireEvent.click(within(dialog).getByTestId('batch-abort'));

    await waitFor(() => expect(within(dialog).getByTestId(`batch-status-${KEY_BETA}`)).toHaveTextContent('已中止'));
    expect(within(dialog).getByTestId(`batch-status-${KEY_BETA}`)).not.toHaveTextContent('待检测');
    expect(within(dialog).getByTestId(`batch-status-${KEY_ALPHA}`)).toHaveTextContent('指纹一致');
    expect(within(dialog).getByTestId('batch-stats')).toHaveTextContent('一致 1');
    expect(within(dialog).getByTestId('batch-stats')).toHaveTextContent('已中止 1');
    expect(within(dialog).getByTestId('batch-progress')).toHaveTextContent('1/2 (50%)');
    expect(within(dialog).queryByTestId('batch-abort')).toBeNull();
  });
});

describe('ModelManage — server-side connectivity jobs', () => {
  const running: jobsApi.ModelTestJob = {
    id: 'srv-1', phase: 'running', created_at_ms: 1700000000000, deadline_at_ms: 1700000600000,
    items: [{ provider: 'openai_compatible', model: 'alpha-model', status: 'running' }],
  };

  it('creates only after reviewing fixed targets and restores a real receipt after remount', async () => {
    const list = vi.mocked(jobsApi.listModelTestJobs).mockResolvedValue([]);
    const start = vi.spyOn(jobsApi, 'startModelTestJob').mockImplementation(async () => {
      list.mockResolvedValue([running]);
      return running;
    });
    const cancel = vi.spyOn(jobsApi, 'cancelModelTestJob').mockImplementation(async () => {
      const stopped: jobsApi.ModelTestJob = { ...running, phase: 'stopping' };
      list.mockResolvedValue([stopped]);
      return stopped;
    });
    const page = renderPage();
    await selectModel('alpha-model');
    fireEvent.click(screen.getByRole('button', { name: '服务端批测任务' }));
    let dialog = await screen.findByRole('dialog', { name: '服务端批测任务' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: '确认所选模型批测' })).toBeEnabled());
    fireEvent.click(within(dialog).getByRole('button', { name: '确认所选模型批测' }));
    expect(within(dialog).getByTestId('server-test-review')).toHaveTextContent('openai_compatible / alpha-model');
    expect(start).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '启动服务端批测' }));
    await within(dialog).findByTestId('server-test-job');
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(expect.stringMatching(/^[0-9a-f-]{36}$/), [{ provider: 'openai_compatible', model: 'alpha-model' }]);
    page.unmount();
    renderPage();
    const restored = await screen.findByRole('button', { name: '服务端批测任务' });
    fireEvent.click(restored);
    dialog = await screen.findByRole('dialog', { name: '服务端批测任务' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: '停止后续测试' })).toBeEnabled());
    expect(within(dialog).getByTestId('server-test-job')).toHaveTextContent('alpha-model');
    expect(start).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole('button', { name: '停止后续测试' }));
    await within(dialog).findByText('已请求停止后续测试，在途请求可能仍会完成。');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith('srv-1');
  });

  it('does not misrepresent unavailable reads as empty or allow launching jobs', async () => {
    const start = vi.spyOn(jobsApi, 'startModelTestJob');
    renderPage();
    await selectModel('alpha-model');
    fireEvent.click(screen.getByRole('button', { name: '服务端批测任务' }));
    const dialog = await screen.findByRole('dialog', { name: '服务端批测任务' });
    await within(dialog).findByText('无法读取服务端批测任务；不代表没有任务。');
    expect(within(dialog).queryByText('暂无服务端批测任务')).toBeNull();
    expect(within(dialog).getByRole('button', { name: '确认所选模型批测' })).toBeDisabled();
    expect(start).not.toHaveBeenCalled();
  });

  it('does not retry a failed start or start plugin/embedding models', async () => {
    vi.mocked(jobsApi.listModelTestJobs).mockResolvedValue([]);
    const start = vi.spyOn(jobsApi, 'startModelTestJob').mockRejectedValue(new Error('network uncertain'));
    renderPage();
    await selectModel('gamma-embed');
    fireEvent.click(screen.getByRole('button', { name: '服务端批测任务' }));
    let dialog = await screen.findByRole('dialog', { name: '服务端批测任务' });
    expect(within(dialog).getByRole('button', { name: '确认所选模型批测' })).toBeDisabled();
    const closeButtons = within(dialog).getAllByRole('button', { name: '关闭' });
    fireEvent.click(closeButtons[closeButtons.length - 1]);
    await selectModel('gamma-embed');
    await selectModel('alpha-model');
    fireEvent.click(screen.getByRole('button', { name: '服务端批测任务' }));
    dialog = await screen.findByRole('dialog', { name: '服务端批测任务' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: '确认所选模型批测' })).toBeEnabled());
    fireEvent.click(within(dialog).getByRole('button', { name: '确认所选模型批测' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '启动服务端批测' }));
    await within(dialog).findByText('提交结果未确认；请先刷新核对已有任务，系统不会自动重新提交。');
    expect(start).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByRole('button', { name: '确认所选模型批测' })).toBeDisabled();
  });
});
