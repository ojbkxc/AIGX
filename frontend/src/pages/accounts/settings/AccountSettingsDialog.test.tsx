import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from 'i18next';
import { i18nReady } from '../../../i18n';
import AccountSettingsDialog from '../AccountSettingsDialog';
import * as api from '../api';
import type { Account } from '../types';

vi.mock('../api', () => ({
  getAccountDetailReadings: vi.fn().mockResolvedValue({ usage: null, bodyPhases: [], usageFields: null }),
  updateAccountConfig: vi.fn(),
  querySingleAccountUsage: vi.fn(),
  accountRpmPolicy: vi.fn(),
  accountUsageSchedule: vi.fn(),
  failureStatus: vi.fn(() => undefined),
  exportAccountFiles: vi.fn(),
  probeRevealCredentials: vi.fn(),
  revealCredentials: vi.fn(),
  importCredential: vi.fn(),
  discoverLoginMethods: vi.fn(),
  readCatalogSummary: vi.fn(),
}));
vi.mock('../AccountRpmPolicy', () => ({ default: () => <div data-testid="rpm-policy-fixture" /> }));
vi.mock('../AccountUsageSchedule', () => ({ default: () => <div data-testid="usage-schedule-fixture" /> }));

const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';

function baseAccount(extra: Partial<Account> = {}): Account {
  return {
    id: ACCOUNT_ID,
    provider: 'demo',
    tenant_id: 'own',
    channel_id: 'ch-demo',
    label: null,
    group: null,
    revision: 5,
    generation: 1,
    status: 'active',
    email: 'legacy@example.com',
    display_profile: { email: 'user@example.com', nickname: 'Known Nick' },
    identity: 'uid-123',
    credential: { present: true, version: 2, updated_at_ms: 1700000000000, expires_at_ms: null },
    source_lock: { id: 'plug', version: '1', target: 'wasm32-unknown-unknown', catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 10 },
    dispatch: { eligible: true, reason: 'eligible', tenant_id: 'own', account_id: ACCOUNT_ID, provider: 'demo', generation: 1 },
    login_session: null,
    created_at_ms: 1,
    updated_at_ms: 2,
    ...extra,
  };
}

function renderDialog(overrides: Partial<Parameters<typeof AccountSettingsDialog>[0]> = {}, accountExtra: Partial<Account> = {}) {
  const account = baseAccount(accountExtra);
  const props: Parameters<typeof AccountSettingsDialog>[0] = {
    account,
    pending: false,
    groups: ['主力', '备用'],
    onClose: vi.fn(),
    onSaveMeta: vi.fn(),
    onLogin: vi.fn(),
    onRenew: vi.fn(),
    onRevoke: vi.fn(),
    onLinkCatalog: vi.fn(),
    ...overrides,
  };
  render(<MemoryRouter><AccountSettingsDialog {...props} /></MemoryRouter>);
  return props;
}

beforeEach(async () => {
  await i18nReady;
  await i18n.changeLanguage('zh');
  vi.mocked(api.getAccountDetailReadings).mockResolvedValue({ usage: null, bodyPhases: [], usageFields: null });
  vi.mocked(api.updateAccountConfig).mockReset();
  vi.mocked(api.exportAccountFiles).mockReset();
  vi.mocked(api.probeRevealCredentials).mockReset();
  vi.mocked(api.revealCredentials).mockReset();
  vi.mocked(api.discoverLoginMethods).mockReset();
  vi.mocked(api.importCredential).mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('AccountSettingsDialog (A2A full parity)', () => {
  it('exposes all 9 tabs in A2A-aligned order with roving keyboard navigation', () => {
    renderDialog();
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map(t => t.getAttribute('data-tab'))).toEqual([
      'basic', 'proxy', 'rpm', 'limiter', 'query', 'credential', 'provider', 'usage', 'export',
    ]);
    expect(tabs.map(t => t.textContent)).toEqual([
      '基本信息', '代理', '限流', '限制器', '查询', '凭据', '提供商', '用量窗口', '导出',
    ]);
    fireEvent.keyDown(tabs[0]!, { key: 'End' });
    expect(screen.getByRole('tab', { name: '导出' })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: '基本信息' })).toHaveFocus();
  });

  it('persists an enabled-only change through onSaveEnabled instead of silently claiming success', async () => {
    const onSaveEnabled = vi.fn().mockResolvedValue(undefined);
    const onSaveMeta = vi.fn();
    const props = renderDialog({ onSaveEnabled, onSaveMeta });
    const toggle = screen.getByRole('switch', { name: '启用账号' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: '保存账号信息' }));
    await waitFor(() => expect(onSaveEnabled).toHaveBeenCalledTimes(1));
    expect(onSaveEnabled.mock.calls[0][1]).toBe(false);
    expect(onSaveMeta).not.toHaveBeenCalled();
    // 没有真正改字段时绝不走「账号元数据已提交保存」的假回执
    expect(screen.queryByText('账号元数据已提交保存。')).toBeNull();
    expect(props.onClose).toHaveBeenCalled();
  });

  it('edits concurrency, UA presets and query settings with unit conversion', () => {
    renderDialog();
    const conc = screen.getByLabelText(/并发上限/) as HTMLInputElement;
    fireEvent.change(conc, { target: { value: '42' } });
    expect(conc.value).toBe('42');
    expect(screen.getByText(/0 = 不限/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('选择预置客户端'), { target: { value: 'claude-code' } });
    expect((screen.getByLabelText('User-Agent') as HTMLInputElement).value).toContain('claude-cli/');
    fireEvent.change(screen.getByLabelText('User-Agent'), { target: { value: 'MyCustomUA/2.0' } });

    fireEvent.click(screen.getByRole('tab', { name: '查询' }));
    fireEvent.click(screen.getByRole('switch', { name: '自动查询余额' }));
    const interval = screen.getByLabelText('查询间隔');
    fireEvent.change(interval, { target: { value: '90' } });
    fireEvent.change(screen.getByLabelText('间隔单位'), { target: { value: 'seconds' } });
    expect(screen.getByText(/换算后 90 秒/)).toBeInTheDocument();
    fireEvent.change(interval, { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('间隔单位'), { target: { value: 'hours' } });
    expect(screen.getByText(/换算后 7200 秒/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('整轮查询时限'), { target: { value: '90' } });
    fireEvent.change(screen.getByLabelText('失败重试次数'), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('查询凭证方案'), { target: { value: 'custom' } });
    fireEvent.change(screen.getByLabelText('自定义凭证'), { target: { value: 'secret-token-123' } });
    expect((screen.getByLabelText('自定义凭证') as HTMLInputElement).value).toBe('secret-token-123');
    expect(screen.queryByText('secret-token-123')).toBeNull();
    fireEvent.change(screen.getByLabelText('低余额告警阈值'), { target: { value: '12.5' } });

    // 基本信息与查询都有脏点
    expect(screen.getByRole('tab', { name: '基本信息' })).toHaveAttribute('data-dirty', 'true');
    expect(screen.getByRole('tab', { name: '查询' })).toHaveAttribute('data-dirty', 'true');
  });

  it('keeps an invalid single-field edit dirty, validates it, and guards dismissal', () => {
    const props = renderDialog();
    fireEvent.change(screen.getByLabelText(/并发上限/), { target: { value: '1000' } });
    expect(screen.getByRole('tab', { name: '基本信息' })).toHaveAttribute('data-dirty', 'true');
    fireEvent.click(screen.getByRole('button', { name: '保存账号信息' }));
    expect(screen.getByRole('alert')).toHaveTextContent('并发上限必须');
    expect(api.updateAccountConfig).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('关闭', { selector: 'button' }));
    expect(screen.getByRole('button', { name: '放弃修改' })).toBeInTheDocument();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('does not send a hidden replacement after switching away from custom query credentials', async () => {
    const props = renderDialog();
    fireEvent.click(screen.getByRole('tab', { name: '查询' }));
    const mode = screen.getByLabelText('查询凭证方案');
    fireEvent.change(mode, { target: { value: 'custom' } });
    fireEvent.change(screen.getByLabelText('自定义凭证'), { target: { value: 'unused-replacement' } });
    fireEvent.change(mode, { target: { value: 'default' } });
    expect(screen.getByRole('button', { name: '保存账号信息' })).toBeDisabled();
    fireEvent.change(mode, { target: { value: 'custom' } });
    expect(screen.getByLabelText('自定义凭证')).toHaveValue('');
    fireEvent.change(mode, { target: { value: 'default' } });
    fireEvent.change(screen.getByLabelText('整轮查询时限'), { target: { value: '90' } });
    vi.mocked(api.updateAccountConfig).mockImplementationOnce(async (_signal, _account, patch) =>
      baseAccount({ revision: 6, usageQuery: { ...patch.usageQuery, credential_configured: false } }));
    fireEvent.click(screen.getByRole('button', { name: '保存账号信息' }));
    await waitFor(() => expect(props.onClose).toHaveBeenCalledOnce());
    expect(vi.mocked(api.updateAccountConfig).mock.calls[0]![2].usageQuery).not.toHaveProperty('credential_value');
  });

  it('edits the account mode without enabling a schedule or overwriting global settings', async () => {
    const props = renderDialog({}, { usageQuery: { schedule_mode: 'global', interval_seconds: 3600 } });
    fireEvent.click(screen.getByRole('tab', { name: '查询' }));
    expect(screen.getByRole('button', { name: '调整全局策略' })).toBeEnabled();
    fireEvent.change(screen.getByLabelText('调度模式'), { target: { value: 'fixed' } });
    expect(screen.queryByRole('button', { name: '调整全局策略' })).toBeNull();
    expect(api.updateAccountConfig).not.toHaveBeenCalled();
    vi.mocked(api.updateAccountConfig).mockImplementationOnce(async (_signal, _account, patch) =>
      baseAccount({ revision: 6, usageQuery: { ...patch.usageQuery, credential_configured: false } }));
    fireEvent.click(screen.getByRole('button', { name: '保存账号信息' }));
    await waitFor(() => expect(props.onClose).toHaveBeenCalledOnce());
    expect(vi.mocked(api.updateAccountConfig).mock.calls[0]![2].usageQuery?.schedule_mode).toBe('fixed');
    expect(api.accountUsageSchedule).not.toHaveBeenCalled();
  });

  it('separates immediate credential clearing from drafts and adopts its confirmed revision', async () => {
    const savedUsage = { credential_mode: 'custom', timeout_seconds: 50, credential_configured: true };
    const cleared = baseAccount({ revision: 6, usageQuery: { ...savedUsage, credential_configured: false } });
    vi.mocked(api.updateAccountConfig).mockResolvedValueOnce(cleared);
    const props = renderDialog({}, { usageQuery: savedUsage });
    fireEvent.click(screen.getByRole('tab', { name: '查询' }));
    const timeout = screen.getByLabelText('整轮查询时限');
    fireEvent.change(timeout, { target: { value: '100' } });
    expect(screen.getByRole('button', { name: '清除查询凭证' })).toBeDisabled();
    fireEvent.change(timeout, { target: { value: '50' } });
    fireEvent.click(screen.getByRole('button', { name: '清除查询凭证' }));
    fireEvent.click(screen.getByRole('button', { name: '确认清除查询凭证' }));
    await screen.findByText('已清除查询凭证');
    expect(vi.mocked(api.updateAccountConfig).mock.calls[0]![2]).toEqual({
      usageQuery: { credential_mode: 'custom', timeout_seconds: 50, credential_value: '' },
    });
    expect(screen.getByRole('button', { name: '保存账号信息' })).toBeDisabled();
    expect(screen.getByLabelText('自定义凭证')).toBeEnabled();
    fireEvent.click(screen.getByRole('tab', { name: '基本信息' }));
    fireEvent.change(screen.getByLabelText(/并发上限/), { target: { value: '7' } });
    vi.mocked(api.updateAccountConfig).mockResolvedValueOnce({ ...cleared, revision: 7, maxConcurrent: 7 });
    fireEvent.click(screen.getByRole('button', { name: '保存账号信息' }));
    await waitFor(() => expect(props.onClose).toHaveBeenCalledOnce());
    expect(vi.mocked(api.updateAccountConfig).mock.calls[1]![1].revision).toBe(6);
  });

  it.each([
    { tenant_id: 'other', revision: 6, usageQuery: { credential_mode: 'custom', credential_configured: false } },
    { revision: 5, usageQuery: { credential_mode: 'custom', credential_configured: false } },
    { revision: 6, usageQuery: { credential_mode: 'custom' } },
    { revision: 6, usageQuery: null },
  ])('does not confirm an unverifiable credential-clear receipt: %j', async (receipt) => {
    vi.mocked(api.updateAccountConfig).mockResolvedValueOnce(baseAccount(receipt));
    renderDialog({}, { usageQuery: { credential_mode: 'custom', credential_configured: true } });
    fireEvent.click(screen.getByRole('tab', { name: '查询' }));
    fireEvent.click(screen.getByRole('button', { name: '清除查询凭证' }));
    fireEvent.click(screen.getByRole('button', { name: '确认清除查询凭证' }));
    await screen.findByText(/清除失败：/);
    expect(screen.queryByText('已清除查询凭证')).not.toBeInTheDocument();
    expect(screen.getByText('已配置')).toBeInTheDocument();
  });

  it('edits proxy via real ProxyForm and limiters via real LimiterSection callbacks', () => {
    renderDialog();
    fireEvent.click(screen.getByRole('tab', { name: '代理' }));
    fireEvent.click(screen.getByRole('radio', { name: '自定义 URL' }));
    fireEvent.change(screen.getByLabelText('代理 URL'), { target: { value: 'socks5://127.0.0.1:1080' } });
    expect(screen.getByRole('tab', { name: '代理' })).toHaveAttribute('data-dirty', 'true');

    fireEvent.click(screen.getByRole('tab', { name: '限制器' }));
    fireEvent.click(screen.getByRole('button', { name: '添加限制器' }));
    const dialog = screen.getAllByRole('dialog').slice(-1)[0]!;
    fireEvent.change(within(dialog).getByLabelText('规则类型'), { target: { value: 'request' } });
    const threshold = within(dialog).getByLabelText(/阈值/) as HTMLInputElement;
    fireEvent.change(threshold, { target: { value: '30' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确定' }));
    expect(screen.getByRole('tab', { name: '限制器' })).toHaveAttribute('data-dirty', 'true');
  });

  it('aggregates dirty fields across tabs into a single save call', async () => {
    vi.mocked(api.updateAccountConfig).mockImplementation(async (_signal, account, patch) => {
      // 模拟真实后端：持久化 patch 后返回最新视图（credential_value 不回显，换成 credential_configured）
      const { credential_value, ...uqRest } = (patch.usageQuery ?? {}) as Record<string, unknown> & { credential_value?: string | null };
      const view: Record<string, unknown> = {
        ...account,
        ...patch,
        revision: account.revision + 1,
        usageQuery: { ...uqRest, credential_configured: Boolean(credential_value) },
      };
      void credential_value;
      return view as unknown as Account;
    });
    const onClose = vi.fn();
    const onSaveMeta = vi.fn();
    renderDialog({ onClose, onSaveMeta });

    fireEvent.change(screen.getByLabelText(/并发上限/), { target: { value: '7' } });
    fireEvent.change(screen.getByLabelText('User-Agent'), { target: { value: 'MyUA/1' } });

    fireEvent.click(screen.getByRole('tab', { name: '代理' }));
    fireEvent.click(screen.getByRole('radio', { name: '自定义 URL' }));
    fireEvent.change(screen.getByLabelText('代理 URL'), { target: { value: 'http://127.0.0.1:7890' } });

    fireEvent.click(screen.getByRole('tab', { name: '查询' }));
    fireEvent.click(screen.getByRole('switch', { name: '自动查询余额' }));
    fireEvent.change(screen.getByLabelText('查询间隔'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('间隔单位'), { target: { value: 'minutes' } });
    fireEvent.change(screen.getByLabelText('整轮查询时限'), { target: { value: '45' } });
    fireEvent.change(screen.getByLabelText('失败重试次数'), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('低余额告警阈值'), { target: { value: '3' } });

    fireEvent.click(screen.getByRole('tab', { name: '限制器' }));
    fireEvent.click(screen.getByRole('button', { name: '添加限制器' }));
    const dialog = screen.getAllByRole('dialog').slice(-1)[0]!;
    fireEvent.change(within(dialog).getByLabelText('规则类型'), { target: { value: 'request' } });
    fireEvent.change(within(dialog).getByLabelText(/阈值/), { target: { value: '10' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确定' }));

    fireEvent.click(screen.getByRole('button', { name: '保存账号信息' }));
    await waitFor(() => expect(api.updateAccountConfig).toHaveBeenCalledTimes(1));
    const [, , patch] = vi.mocked(api.updateAccountConfig).mock.calls[0]!;
    expect(patch).toMatchObject({
      maxConcurrent: 7,
      userAgent: 'MyUA/1',
      proxy: { mode: 'custom', url: 'http://127.0.0.1:7890' },
      usageQuery: { interval_seconds: 120, timeout_seconds: 45, retry_count: 1, low_balance_threshold: 3 },
    });
    expect(patch.limiters).toHaveLength(1);
    expect(patch.limiters![0]).toMatchObject({ kind: 'request', threshold: 10 });
    expect(onSaveMeta).not.toHaveBeenCalled();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('uses onSaveConfig once with expected_revision when provided', async () => {
    const onSaveConfig = vi.fn().mockResolvedValue(baseAccount({ revision: 6, maxConcurrent: 9 }));
    renderDialog({ onSaveConfig });
    fireEvent.change(screen.getByLabelText(/并发上限/), { target: { value: '9' } });
    fireEvent.click(screen.getByRole('button', { name: '保存账号信息' }));
    await waitFor(() => expect(onSaveConfig).toHaveBeenCalledTimes(1));
    expect(onSaveConfig.mock.calls[0]![0]).toMatchObject({ expected_revision: 5, maxConcurrent: 9 });
  });

  it.each([null, baseAccount({ revision: 5, maxConcurrent: 9 }), baseAccount({ tenant_id: 'other', revision: 6, maxConcurrent: 9 })])(
    'keeps edits when matching field values are not a confirmed write to this account', async receipt => {
      const props = renderDialog({ onSaveConfig: vi.fn().mockResolvedValue(receipt) });
      fireEvent.change(screen.getByLabelText(/并发上限/), { target: { value: '9' } });
      fireEvent.click(screen.getByRole('button', { name: '保存账号信息' }));
      expect(await screen.findByText(/保存失败（基本信息）/)).toBeInTheDocument();
      expect(props.onClose).not.toHaveBeenCalled();
    },
  );

  it('retains basic metadata edits until confirmed, and leaves an ordinary failure editable', async () => {
    type Save = NonNullable<Parameters<typeof AccountSettingsDialog>[0]['onSaveSettings']>;
    const onSaveSettings = vi.fn<Parameters<Save>, ReturnType<Save>>();
    let fail!: () => void;
    onSaveSettings.mockImplementationOnce(() => new Promise(resolve => {
      fail = () => resolve({ ok: false, message: '归属未确认' });
    })).mockResolvedValueOnce({ ok: true, account: baseAccount({ group: 'Main', revision: 6 }) });
    const props = renderDialog({ onSaveSettings });
    const input = screen.getByPlaceholderText('例如：主力 / 备用');
    fireEvent.change(input, { target: { value: 'Main' } });
    fireEvent.click(screen.getByRole('button', { name: '保存账号信息' }));
    expect(props.onClose).not.toHaveBeenCalled();
    expect(input).toBeDisabled();
    fail();
    await screen.findByText('归属未确认');
    expect(input).toHaveValue('Main');
    expect(input).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '保存账号信息' }));
    await waitFor(() => expect(props.onClose).toHaveBeenCalledOnce());
  });

  it('keeps a confirmed metadata receipt but never retries an ambiguous status transition', async () => {
    const onSaveSettings = vi.fn().mockResolvedValue({
      ok: false, message: '备注已保存，状态待核对', account: baseAccount({ group: 'Main', revision: 6 }),
    });
    const props = renderDialog({ onSaveSettings });
    fireEvent.change(screen.getByPlaceholderText('例如：主力 / 备用'), { target: { value: 'Main' } });
    fireEvent.click(screen.getByRole('switch', { name: '启用账号' }));
    fireEvent.click(screen.getByRole('button', { name: '保存账号信息' }));
    await screen.findByText('备注已保存，状态待核对');
    expect(screen.getByRole('button', { name: '保存账号信息' })).toBeDisabled();
    expect(onSaveSettings).toHaveBeenCalledOnce();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('does not replay a confirmed config write after the separate enable action is uncertain', async () => {
    vi.mocked(api.updateAccountConfig).mockResolvedValueOnce(baseAccount({ revision: 6, maxConcurrent: 8 }));
    const onSaveEnabled = vi.fn().mockRejectedValue(new Error('timeout'));
    const props = renderDialog({ onSaveEnabled });
    fireEvent.change(screen.getByLabelText(/并发上限/), { target: { value: '8' } });
    fireEvent.click(screen.getByRole('switch', { name: '启用账号' }));
    fireEvent.click(screen.getByRole('button', { name: '保存账号信息' }));
    await screen.findByText(/停用 · 保存结果未确认/);
    expect(onSaveEnabled).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: '保存账号信息' })).toBeDisabled();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('ST39: keeps dialog open on save failure and switches to the failing section tab with dirty dot', async () => {
    vi.mocked(api.updateAccountConfig).mockRejectedValue(new Error('maxConcurrent exceeds plan limit'));
    const onClose = vi.fn();
    renderDialog({ onClose });
    fireEvent.change(screen.getByLabelText(/并发上限/), { target: { value: '50' } });
    // 切到另一个页签后触发保存失败，应切回基本信息页签
    fireEvent.click(screen.getByRole('tab', { name: '凭据' }));
    fireEvent.click(screen.getByRole('button', { name: '保存账号信息' }));
    await waitFor(() => expect(screen.getByRole('tabpanel', { name: '基本信息' })).not.toHaveAttribute('hidden'));
    await waitFor(() => expect(screen.getByText(/保存失败（基本信息）.*maxConcurrent exceeds plan limit/)).toBeInTheDocument());
    expect(screen.getByRole('tab', { name: /基本信息/ })).toHaveAttribute('data-dirty', 'true');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('validates query interval locally and switches to query tab on save failure', () => {
    renderDialog();
    fireEvent.change(screen.getByLabelText(/并发上限/), { target: { value: '11' } });
    fireEvent.click(screen.getByRole('tab', { name: '查询' }));
    fireEvent.click(screen.getByRole('switch', { name: '自动查询余额' }));
    fireEvent.change(screen.getByLabelText('查询间隔'), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('间隔单位'), { target: { value: 'seconds' } });
    fireEvent.click(screen.getByRole('button', { name: '保存账号信息' }));
    expect(api.updateAccountConfig).not.toHaveBeenCalled();
    const panel = screen.getByRole('tabpanel', { name: '查询' });
    expect(panel).not.toHaveAttribute('hidden');
    expect(within(panel).getByRole('alert').textContent).toMatch(/查询间隔必须是/);
  });

  it('does not claim save success when the backend response omits the updated fields', async () => {
    // 后端忽略了 maxConcurrent/userAgent（返回原值）——绝不能提示成功或关窗
    vi.mocked(api.updateAccountConfig).mockResolvedValue(baseAccount({ maxConcurrent: null, userAgent: null }));
    const onClose = vi.fn();
    renderDialog({ onClose });
    fireEvent.change(screen.getByLabelText(/并发上限/), { target: { value: '33' } });
    fireEvent.click(screen.getByRole('button', { name: '保存账号信息' }));
    await waitFor(() => expect(screen.getByText(/保存未生效或结果未确认/)).toBeInTheDocument());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('tab', { name: /基本信息/ })).toHaveAttribute('data-dirty', 'true');
  });

  it('keeps missing profile fields unknown on older servers instead of exposing identity or guessing email', () => {
    renderDialog({}, { display_profile: undefined });
    fireEvent.click(screen.getByRole('tab', { name: '凭据' }));
    expect(screen.getByRole('dialog')).toHaveAccessibleName('账号设置 · '+ACCOUNT_ID);
    expect(screen.queryByText('uid-123')).not.toBeInTheDocument();
    expect(screen.queryByText('legacy@example.com')).not.toBeInTheDocument();
    expect(screen.getByText('邮箱').nextElementSibling).toHaveTextContent('—');
    expect(screen.getByText('过期时间').nextElementSibling).toHaveTextContent('—');
    expect(screen.getByText('账号 ID').nextElementSibling).toHaveTextContent(ACCOUNT_ID);
  });

  it('reveals credentials only after probe + password confirm and reports failure without fabricating secrets', async () => {
    vi.mocked(api.probeRevealCredentials).mockResolvedValue({ requiresPassword: true, requiresConfirm: true });
    vi.mocked(api.revealCredentials).mockRejectedValueOnce(new Error('403 forbidden'));
    renderDialog();
    fireEvent.click(screen.getByRole('tab', { name: '凭据' }));
    expect(screen.getByText('user@example.com')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '查看凭据' }));

    const revealDialog = await screen.findByRole('dialog', { name: '查看凭据' });
    expect(await within(revealDialog).findByLabelText('管理员密码')).toBeInTheDocument();
    fireEvent.click(within(revealDialog).getByRole('button', { name: '确认查看' }));
    expect(await within(revealDialog).findByRole('alert')).toHaveTextContent('请先输入管理员密码。');

    fireEvent.change(within(revealDialog).getByLabelText('管理员密码'), { target: { value: 'admin-pass' } });
    fireEvent.click(within(revealDialog).getByRole('button', { name: '确认查看' }));
    await waitFor(() => expect(api.revealCredentials).toHaveBeenCalledTimes(1));
    expect(await within(revealDialog).findByRole('alert')).toHaveTextContent(/获取凭据失败.*403 forbidden/);
    expect(within(revealDialog).queryByText(/token|password=sk/)).toBeNull();
  });

  it('reports export failure via alert on the export tab', async () => {
    vi.mocked(api.exportAccountFiles).mockRejectedValue(new Error('quota exhausted'));
    renderDialog();
    fireEvent.click(screen.getByRole('tab', { name: '导出' }));
    fireEvent.click(screen.getByRole('button', { name: '导出账号' }));
    const panel = screen.getByRole('tabpanel', { name: '导出' });
    fireEvent.click(within(panel).getByRole('button', { name: '导出' }));
    await waitFor(() => expect(within(panel).getByRole('alert')).toHaveTextContent(/导出失败.*quota exhausted/));
  });

  it.each([
    { account_id: 'other', provider: 'demo' },
    { account_id: ACCOUNT_ID, provider: 'other' },
    { account_id: ACCOUNT_ID },
  ])('never displays another or unattributed usage receipt in account settings: %j', async receipt => {
    vi.mocked(api.querySingleAccountUsage).mockResolvedValueOnce({ ...receipt, supported: true, usage: { balance: 1111 } });
    renderDialog();
    fireEvent.click(screen.getByRole('tab', { name: '查询' }));
    fireEvent.click(screen.getByRole('button', { name: '立即查询' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('余额 / 用量查询失败。');
    expect(screen.queryByText(/1111/)).not.toBeInTheDocument();
  });

  it('supports immediate usage query with cancel and result display, plus ST41 missing account notice', async () => {
    vi.mocked(api.querySingleAccountUsage).mockResolvedValue({
      account_id: ACCOUNT_ID,
      provider: 'demo',
      supported: true,
      usage: { balance: 88.5, unit: 'USD' },
    });
    renderDialog();
    fireEvent.click(screen.getByRole('tab', { name: '查询' }));
    fireEvent.click(screen.getByRole('button', { name: '立即查询' }));
    expect(await screen.findByText(/余额: 88.5/)).toBeInTheDocument();

    cleanup();
    renderDialog({ account: null, missing: true });
    expect(screen.getByText('账号不存在，请刷新后重试。')).toBeInTheDocument();
  });
});
