import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import RoutingErrorsPanel from './RoutingErrorsPanel';
import { ERROR_POLICY_CHANGED, errorPolicyValidation, simulateError } from './RoutingErrorsFeatures';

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

describe('错误处理面板细节对齐 A2A v3.7.4', () => {
  it('提供商规则：预设新建、附加类型与规则级重发、开关停用与保存', async () => {
    apiMock.saveRoutingErrors.mockImplementation(({ settings: next }: { settings: typeof settings }) =>
      Promise.resolve({ data: { ...view, settings: next, revision: 'rev-2' } }));
    render(<RoutingErrorsPanel />);
    fireEvent.click(await screen.findByRole('tab', { name: '提供商处理规则（0）' }));
    fireEvent.click(screen.getByRole('button', { name: /添加规则/ }));

    const dialog = await screen.findByRole('dialog', { name: '提供商处理规则' });
    expect(within(dialog).getByText('添加提供商处理规则')).toBeTruthy();
    expect(within(dialog).getByText('常用预设')).toBeTruthy();
    expect(within(dialog).getByText('触发条件')).toBeTruthy();
    // 预设 429 持续重试：附加 quota、规则级重发 10 次 / 1 秒、不冷却
    expect(dialog.textContent).toContain('原账号最多重发 10 次（间隔 1 秒），仍失败再换号');
    expect(dialog.textContent).toContain('不冷却账号，后续请求随时继续可用');
    fireEvent.click(within(dialog).getByRole('button', { name: '添加规则' }));

    await waitFor(() => expect(screen.getByText('OpenAI · 429 持续重试')).toBeTruthy());
    // 停用开关直接写覆盖规则（不要求先编辑）
    fireEvent.click(screen.getByRole('switch', { name: '启用规则' }));
    await waitFor(() => expect(screen.getByText('已关闭')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(apiMock.saveRoutingErrors).toHaveBeenCalled());
    const payload = apiMock.saveRoutingErrors.mock.calls[0][0] as { settings: typeof settings; revision: string };
    expect(payload.revision).toBe('test-revision');
    expect(payload.settings.overrides[0]).toMatchObject({
      provider: 'openai_compatible',
      kind: 'rate_limit',
      extraKinds: ['quota'],
      action: 'retry_then_switch',
      resends: 10,
      intervalSeconds: 1,
      cooldown: 'none',
      enabled: false,
    });
    expect(screen.getByRole('status').textContent).toBe('错误处理设置已保存，下一个请求生效');
  });

  it('自定义规则优先级只在自定义规则之间上移，并保留其余顺序', async () => {
    const overrides = [
      { ...rule, id: 'rule-a', name: '规则 A', provider: 'openai_compatible' },
      { ...rule, id: 'rule-b', name: '规则 B', provider: 'openai_compatible' },
    ];
    apiMock.getRoutingErrors.mockResolvedValue({ data: { ...view, settings: { ...settings, overrides } } });
    apiMock.saveRoutingErrors.mockImplementation(({ settings: next }: { settings: typeof settings }) =>
      Promise.resolve({ data: { ...view, settings: next, revision: 'rev-2' } }));
    render(<RoutingErrorsPanel />);
    fireEvent.click(await screen.findByRole('tab', { name: '提供商处理规则（2）' }));
    fireEvent.click(screen.getByRole('button', { name: /OpenAI/ }));
    const ups = await screen.findAllByRole('button', { name: '提高规则优先级' });
    expect(ups).toHaveLength(2);
    expect((ups[0] as HTMLButtonElement).disabled).toBe(true);
    expect((ups[1] as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(ups[1]);
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(apiMock.saveRoutingErrors).toHaveBeenCalled());
    const payload = apiMock.saveRoutingErrors.mock.calls[0][0] as { settings: typeof settings };
    expect((payload.settings.overrides as Array<{ id: string }>).map((item) => item.id)).toEqual(['rule-b', 'rule-a']);
  });

  it('全局规则编辑：冷却分段、高级选项与保存', async () => {
    apiMock.saveRoutingErrors.mockImplementation(({ settings: next }: { settings: typeof settings }) =>
      Promise.resolve({ data: { ...view, settings: next, revision: 'rev-2' } }));
    render(<RoutingErrorsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: '编辑请求限流' }));
    const dialog = await screen.findByRole('dialog', { name: '编辑处理规则' });
    expect(within(dialog).getByText('编辑全局规则 · 请求限流')).toBeTruthy();
    expect(within(dialog).getByText('默认处理策略')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('错误处置方式'), { target: { value: 'retry_then_switch' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '固定时长' }));
    fireEvent.change(within(dialog).getByLabelText('休息'), { target: { value: '120' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /高级选项（影响范围、连续失败延长）/ }));
    fireEvent.change(within(dialog).getByLabelText('冷却影响范围'), { target: { value: 'account' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '应用' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '保存修改' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(apiMock.saveRoutingErrors).toHaveBeenCalled());
    const payload = apiMock.saveRoutingErrors.mock.calls[0][0] as { settings: typeof settings };
    expect(payload.settings.rules[0]).toMatchObject({
      action: 'retry_then_switch',
      cooldown: 'fixed',
      fallbackSeconds: 120,
      scope: 'account',
    });
  });

  it('校验覆盖全部保护字段：越界值明确报错且不保存', async () => {
    render(<RoutingErrorsPanel />);
    const resends = await screen.findByLabelText('原账号重发（次）');
    fireEvent.change(resends, { target: { value: '11' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    expect(screen.getByRole('alert').textContent).toBe('原账号重发必须是 0–10 的整数');
    expect(apiMock.saveRoutingErrors).not.toHaveBeenCalled();
  });

  it('恢复建议值先确认、安全边界按钮展开、保存广播变更事件', async () => {
    const defaults = { ...settings, resends: 5, backoff: true, backoffSeconds: 5, backoffCapSeconds: 10 };
    apiMock.getRoutingErrors.mockResolvedValue({ data: { ...view, settings: { ...settings, resends: 1 }, defaults } });
    apiMock.saveRoutingErrors.mockImplementation(({ settings: next }: { settings: typeof settings }) =>
      Promise.resolve({ data: { ...view, settings: next, revision: 'rev-2' } }));
    const events: string[] = [];
    const listener = (event: Event) => events.push(event.type);
    window.addEventListener(ERROR_POLICY_CHANGED, listener);
    try {
      render(<RoutingErrorsPanel />);
      fireEvent.click(await screen.findByRole('button', { name: '安全边界' }));
      expect(screen.getByText('始终保留的保护')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '恢复建议值' }));
      expect(screen.getByText('将填入建议值，保存后才生效；已有账号、冷却记录和其他路由保持不变。')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '恢复' }));
      await waitFor(() => expect((screen.getByLabelText('原账号重发（次）') as HTMLInputElement).value).toBe('5'));
      fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
      await waitFor(() => expect(apiMock.saveRoutingErrors).toHaveBeenCalled());
      expect(events).toContain(ERROR_POLICY_CHANGED);
    } finally {
      window.removeEventListener(ERROR_POLICY_CHANGED, listener);
    }
  });
});

describe('错误处理仿真与校验（A2A v3.7.4）', () => {
  const t = (key: string, vars?: Record<string, unknown>) =>
    key.replace(/{{([^}]+)}}/g, (part, name) => String(vars?.[name] ?? part));
  const baseInput = {
    scenario: 'quota', provider: 'openai_compatible', model: 'gpt-4o',
    started: false, uncertain: false, pinned: false, switchesUsed: 0, resendsUsed: 0, strikes: 1,
  };

  it('附加错误类型与规则级重发：429 规则同时命中额度耗尽，不冷却时持续重试', () => {
    const withOverride = {
      ...settings, switches: 3,
      overrides: [{
        ...rule, id: 'rule-429', name: 'OpenAI · 429 持续重试', kind: 'rate_limit' as const,
        extraKinds: ['quota' as const], provider: 'openai_compatible',
        action: 'retry_then_switch' as const, resends: 10, intervalSeconds: 1, cooldown: 'none' as const,
      }],
    };
    const result = simulateError(withOverride as never, baseInput, t as never);
    expect(result.noCooldown).toBe(true);
    expect(result.title).toBe('原账号持续重试，失败再换号');
    expect(result.resendsLeft).toBe(10);
    const titles = result.steps.map((step) => step.title);
    expect(titles).toContain('不冷却账号');
    expect(titles).toContain('原账号最多再发 10 次');
    expect(result.steps.find((step) => step.title === '原账号最多再发 10 次')?.detail)
      .toContain('重发间隔 1 秒，累计等待不超过 10 秒');
  });

  it('未声明附加类型时不命中额度耗尽，回落全局额度规则', () => {
    const quotaRule = {
      ...rule, id: 'quota', name: '额度耗尽', kind: 'quota' as const,
      action: 'switch_account' as const, cooldown: 'upstream' as const, fallbackSeconds: 600,
    };
    const withOverride = {
      ...settings, switches: 3,
      rules: [rule, quotaRule],
      overrides: [{ ...rule, id: 'rule-429', name: '仅限流', provider: 'openai_compatible' }],
    };
    const result = simulateError(withOverride as never, baseInput, t as never);
    expect(result.rule.id).toBe('quota');
    expect(result.title).toBe('换账号，继续请求');
  });

  it('errorPolicyValidation 覆盖全部保护字段与规则级重发边界', () => {
    expect(errorPolicyValidation({ ...settings, sinkSeconds: 10 } as never, t as never)).toBe('最长保留时间必须是 30–3600 的整数');
    expect(errorPolicyValidation({ ...settings, rules: [{ ...rule, resends: 11 }] } as never, t as never)).toBe('规则单独重发次数必须是 0–10 的整数');
    expect(errorPolicyValidation({ ...settings, overrides: [{ ...rule, id: 'x', intervalSeconds: 301 }] } as never, t as never)).toBe('规则单独重发间隔必须是 0–300 的整数');
    expect(errorPolicyValidation(settings as never, t as never)).toBeNull();
  });
});
