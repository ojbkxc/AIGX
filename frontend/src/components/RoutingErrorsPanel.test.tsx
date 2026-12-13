import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import RoutingErrorsPanel from './RoutingErrorsPanel';

const apiMock = vi.hoisted(() => ({
  getRoutingErrors: vi.fn(),
  getLimits: vi.fn(),
  updateLimits: vi.fn(),
  saveRoutingErrors: vi.fn(),
}));
vi.mock('../api', () => ({ api: apiMock }));
vi.mock('./Toast', () => ({ useToast: () => vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => key.replace(/{{([^}]+)}}/g, (part, name) => String(vars?.[name] ?? part)),
  }),
}));

const rule = {
  id: 'rate_limit', name: '请求限流', kind: 'rate_limit', code: '', provider: '*', model: '',
  action: 'return_error', cooldown: 'none', scope: 'auto', statuses: [429],
  enabled: true, exponential: false, fallbackSeconds: 1, fallbackCapSeconds: 1,
};
const settings = {
  rules: [rule], overrides: [], resends: 0, switches: 0, intervalSeconds: 0, waitBudgetSeconds: 0,
  cooldownFloorSeconds: 1, backoff: false, backoffSeconds: 1, backoffCapSeconds: 1,
  sink: false, sinkSeconds: 30, breaker: false, breakerFailures: 1, breakerSeconds: 10, breakerSuccesses: 1,
};
const limits = {
  max_retries: 2, retry_self_count: 1, retry_interval_ms: 0, retry_on_status: [402],
  api_timeout_secs: 300, connect_timeout_secs: 10, headers_timeout_secs: 60,
  stream_idle_secs: 30, body_timeout_secs: 300,
};

const view = {
  settings, defaults: settings, providers: [{ id: 'openai_compatible', label: 'OpenAI' }],
  providerRules: {}, revision: 'test-revision',
};

beforeEach(() => {
  vi.resetAllMocks();
  apiMock.getLimits.mockResolvedValue({ data: limits });
  apiMock.updateLimits.mockResolvedValue({ success: true });
  apiMock.getRoutingErrors.mockResolvedValue({ data: view });
});

describe('RoutingErrorsPanel', () => {
  it('加载生产接口的空对象插件规则，并可切到提供商页', async () => {
    apiMock.getRoutingErrors.mockResolvedValueOnce({ data: view });
    render(<RoutingErrorsPanel />);
    const providers = await screen.findByRole('tab', { name: '提供商处理规则（0）' });
    fireEvent.click(providers);
    expect(screen.getByText('暂无提供商处理规则，全部跟随全局规则')).toBeTruthy();
    expect(screen.getByText('处理预览')).toBeTruthy();
    expect(apiMock.saveRoutingErrors).not.toHaveBeenCalled();
  });

  it.each([
    { ...view, settings: { ...settings, rules: [] } },
    { ...view, providerRules: { unexpected: true } },
  ])('无效响应只影响当前区块，可重读恢复且不会保存', async (invalid) => {
    apiMock.getRoutingErrors.mockResolvedValueOnce({ data: invalid }).mockResolvedValueOnce({ data: view });
    render(<RoutingErrorsPanel />);
    expect(await screen.findByText('错误处理设置读取失败')).toBeTruthy();
    expect(screen.getByText('最大重试次数（供应商切换）')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '保存修改' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^重新读取$/ }));
    await waitFor(() => expect(screen.getByRole('tab', { name: '提供商处理规则（0）' })).toBeTruthy());
    expect(apiMock.saveRoutingErrors).not.toHaveBeenCalled();
  });
});



describe('路由重试与超时表单', () => {
  const save = () => screen.getByRole('button', { name: '保存更改' });

  it.each([new Error('offline'), { data: { max_retries: 2 } }])('读取失败或残缺时没有可提交的表单，恢复后只保存改动', async (failure) => {
    if (failure instanceof Error) apiMock.getLimits.mockRejectedValueOnce(failure);
    else apiMock.getLimits.mockResolvedValueOnce(failure);
    render(<RoutingErrorsPanel />);
    expect(await screen.findByText('读取重试与超时设置失败，请重试。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '保存更改' })).toBeNull();
    expect(apiMock.updateLimits).not.toHaveBeenCalled();

    // Only the retry/timeout card's reload button is relevant; the rules card also has one.
    const warning = screen.getByText('读取重试与超时设置失败，请重试。');
    fireEvent.click(warning.parentElement!.querySelector('button')!);
    const field = await screen.findByRole('spinbutton', { name: '连接超时 (秒)' });
    expect((save() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(field, { target: { value: '15' } });
    fireEvent.click(save());
    await waitFor(() => expect(apiMock.updateLimits).toHaveBeenCalledWith({ connect_timeout_secs: 15 }));
    await waitFor(() => expect((save() as HTMLButtonElement).disabled).toBe(true));
  });

  it('小数和错误状态码不会被悄悄忽略，明确清空可只提交空列表', async () => {
    render(<RoutingErrorsPanel />);
    const retry = await screen.findByRole('spinbutton', { name: '最大重试次数（供应商切换）' });
    const status = screen.getByRole('textbox', { name: '直接换号/换供应商状态码（逗号分隔）' });
    fireEvent.change(retry, { target: { value: '1.5' } });
    fireEvent.click(save());
    expect(apiMock.updateLimits).not.toHaveBeenCalled();
    fireEvent.change(retry, { target: { value: '2' } });
    fireEvent.change(status, { target: { value: '402, abc' } });
    fireEvent.click(save());
    expect(screen.getByText('状态码应为 100–599 的整数，最多 50 个。')).toBeTruthy();
    expect(apiMock.updateLimits).not.toHaveBeenCalled();
    fireEvent.change(status, { target: { value: '' } });
    fireEvent.click(save());
    await waitFor(() => expect(apiMock.updateLimits).toHaveBeenCalledWith({ retry_on_status: [] }));
  });
});
