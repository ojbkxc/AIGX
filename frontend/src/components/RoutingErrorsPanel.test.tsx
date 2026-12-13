import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import RoutingErrorsPanel from './RoutingErrorsPanel';

const apiMock = vi.hoisted(() => ({
  getRoutingErrors: vi.fn(),
  getLimits: vi.fn(async () => ({ data: {} })),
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
const view = {
  settings, defaults: settings, providers: [{ id: 'openai_compatible', label: 'OpenAI' }],
  providerRules: {}, revision: 'test-revision',
};

describe('RoutingErrorsPanel', () => {
  beforeEach(() => { vi.clearAllMocks(); });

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
