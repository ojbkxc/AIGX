import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
    i18n: { language: 'zh' },
  }),
}));
vi.mock('./api', () => ({
  listProviderAccounts: vi.fn(),
  discoverLoginMethods: vi.fn(),
  startLogin: vi.fn(),
  importCredential: vi.fn(),
  runAccountAction: vi.fn(),
  linkPrivateCatalog: vi.fn(),
  stepSession: vi.fn(),
  cancelSession: vi.fn(),
  listCreateProviders: vi.fn(() => new Promise(() => {})),
  createProviderAccount: vi.fn(),
  updateAccountLabel: vi.fn(),
  updateAccountMeta: vi.fn(),
  getProviderAccount: vi.fn(),
  queryProviderUsage: vi.fn(),
  getUsageSnapshot: vi.fn(() => Promise.resolve({ kind: 'unsupported', reason: 'usage_never_queried' })),
  deleteProviderAccount: vi.fn(),
  refreshProviderAccount: vi.fn(),
  refreshExpiringAccounts: vi.fn(),
  exportAccountFiles: vi.fn(),
  probeRevealCredentials: vi.fn(),
  revealCredentials: vi.fn(),
  reorderAccounts: vi.fn(),
  batchAccounts: vi.fn(),
  failureStatus: (error: unknown) => (error as { status?: number } | undefined)?.status,
  failureBlockers: () => [],
}));
vi.mock('../../components/plugins/PluginDetailLink', () => ({ default: () => null }));

import * as api from './api';
import PluginAccountsPage from './PluginAccountsPage';
import type { Account, AccountStatus } from './types';

const sha = 'a'.repeat(64);
const account = (id: string, provider: string, status: AccountStatus): Account => ({
  id, tenant_id: 'default', channel_id: 'codearts-cn', provider,
  source_lock: { id: 'agent2api-wasm-codearts', version: '0.1.0', target: 'wasm32-unknown-unknown', catalog_sha256: sha, archive_sha256: sha, archive_bytes: 1024 },
  revision: 1, generation: 1, status,
  credential: { present: status === 'active', version: status === 'active' ? 1 : null, updated_at_ms: status === 'active' ? 1 : null, expires_at_ms: null },
  dispatch: { eligible: status === 'active', reason: status === 'active' ? 'eligible' : 'login_pending', tenant_id: 'default', account_id: id, channel_id: 'codearts-cn', provider, generation: 1 },
  login_session: null, created_at_ms: 1, updated_at_ms: 2,
});
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const renderPage = () => render(<MemoryRouter><PluginAccountsPage /></MemoryRouter>);

afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });

describe('PluginAccountsPage', () => {
  it('loads accounts, groups by provider band and filters via provider select + search', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({
      accounts: [account(id(1), 'WB', 'active'), account(id(2), 'CodeArts', 'disabled')],
    });
    renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    expect(screen.getAllByText('CodeArts').length).toBeGreaterThan(0);
    // 提供商 select 过滤（照 A2A 工具条：全部（n）+ 每家（计数））
    const trigger = screen.getByRole('button', { name: '按提供商筛选' });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('checkbox', { name: 'WB' }));
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索提供商' }), { target: { value: 'Code' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'CodeArts' }));
    expect(document.querySelectorAll('tr[data-account-id]')).toHaveLength(2);
    fireEvent.click(screen.getByRole('checkbox', { name: 'CodeArts' }));
    fireEvent.keyDown(trigger, { key: 'Escape' });
    await waitFor(() => expect(screen.queryAllByText('CodeArts')).toHaveLength(0));
    fireEvent.change(screen.getByLabelText('搜索账号'), { target: { value: 'nothing' } });
    expect(await screen.findByText('当前筛选条件下没有账号')).toBeTruthy();
  });

  it('status segmented filter narrows rows without refetching', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({
      accounts: [account(id(1), 'WB', 'active'), account(id(2), 'CodeArts', 'disabled')],
    });
    renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: /^已停用/ }));
    await waitFor(() => expect(screen.queryAllByText('WB')).toHaveLength(0));
    expect(screen.getByRole('button', { name: /^已授权/ }).textContent).toContain('1');
    fireEvent.click(screen.getByRole('button', { name: /^全部/ }));
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    expect(api.listProviderAccounts).toHaveBeenCalledTimes(1);
  });

  it('batch bar: select rows then 批量停用 posts per-item revisions and reports result', async () => {
    vi.mocked(api.listProviderAccounts)
      .mockResolvedValueOnce({ accounts: [account(id(1), 'WB', 'active')] })
      .mockResolvedValue({ accounts: [account(id(1), 'WB', 'active')] });
    vi.mocked(api.batchAccounts).mockResolvedValue([
      { id: id(1), ok: true, account: account(id(1), 'WB', 'disabled') },
    ]);
    renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('checkbox', { name: /^选择 / }));
    fireEvent.click(screen.getByRole('button', { name: '批量操作' }));
    // 中枢里选「批量停用」再执行；预览确认后才提交
    const hub = await screen.findByRole('dialog');
    fireEvent.click(within(hub).getByRole('button', { name: '批量停用' }));
    fireEvent.click(within(hub).getByRole('button', { name: '确认并执行' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/将停用 \{\{n\}\} 个账号/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '批量停用' }));
    await waitFor(() => expect(api.batchAccounts).toHaveBeenCalledWith(
      expect.anything(), 'disable', [{ id: id(1), expectedRevision: 1 }],
    ));
    expect(await screen.findByText(/^批量操作完成/)).toBeTruthy();
    // 批量后刷新列表
    expect(vi.mocked(api.listProviderAccounts).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('selects all from zero, previews only eligible renewals, stops on an unconfirmed outcome', async () => {
    const a = account(id(1), 'WB', 'active'), b = account(id(2), 'WB', 'active');
    const later = account(id(3), 'WB', 'active'), skip = account(id(4), 'WB', 'disabled');
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [a, b, later, skip] });
    vi.mocked(api.runAccountAction).mockResolvedValueOnce({ ...a, revision: 2, generation: 2, credential: { ...a.credential, version: 2 } })
      .mockResolvedValueOnce(b);
    renderPage();
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择当前显示的账号' }));
    fireEvent.click(screen.getByRole('button', { name: '批量操作' }));
    const hub = await screen.findByRole('dialog');
    fireEvent.click(within(hub).getByRole('button', { name: '逐个续期' }));
    fireEvent.click(within(hub).getByRole('button', { name: '确认并执行' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/仅处理下列/).textContent).toContain('"skip":1');
    expect(api.runAccountAction).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '逐个续期' }));
    await waitFor(() => expect(screen.getByText(/后续.*个未执行/).textContent).toContain('"left":1'));
    expect(vi.mocked(api.runAccountAction).mock.calls.map(([, item, action]) => [item.id, action])).toEqual([[a.id,'renew'], [b.id,'renew']]);
    expect(api.batchAccounts).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name:'签到中心' }).getAttribute('href')).toBe('/channels/checkins');
    expect(screen.getByRole('link', { name:'定时任务与执行记录' }).getAttribute('href')).toBe('/scheduled-tasks');
  });

  it('shows disabled + error states without fabricating data', async () => {
    vi.mocked(api.listProviderAccounts).mockRejectedValue(Object.assign(new Error('x'), { status: 503 }));
    const { unmount } = renderPage();
    expect(await screen.findByText('当前部署未启用本地账号保管。')).toBeTruthy();
    unmount();
    vi.mocked(api.listProviderAccounts).mockRejectedValue(new Error('boom'));
    renderPage();
    expect(await screen.findByText('无法读取账号。')).toBeTruthy();
  });

  it('supports custom group: badge, filter and save through updateAccountMeta', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({
      accounts: [{ ...account(id(1), 'WB', 'active'), group: '主力' }, account(id(2), 'WB', 'disabled')],
    });
    vi.mocked(api.updateAccountMeta).mockResolvedValue({ ...account(id(1), 'WB', 'active'), group: '备用' });
    const { container } = renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    expect(screen.getByText(/分组.*主力/)).toBeTruthy();
    expect(screen.getByText(/共 \{\{total\}\} 个账号/)).toBeTruthy();
    // 分组筛选（仅剩带「主力」分组的账号）
    fireEvent.change(screen.getByLabelText('按分组筛选'), { target: { value: '主力' } });
    await waitFor(() => expect(screen.getByText(/共 \{\{total\}\} 个账号 \{"total":1\}/)).toBeTruthy());
    expect(screen.getAllByText('WB').length).toBeGreaterThan(0);
    fireEvent.change(screen.getByLabelText('按分组筛选'), { target: { value: '' } });
    // 设置弹窗里改分组
    fireEvent.click(screen.getAllByRole('button', { name: '设置' })[0]);
    const dialog = await screen.findByRole('dialog');
    const groupInput = within(dialog).getByPlaceholderText('例如：主力 / 备用');
    fireEvent.change(groupInput, { target: { value: '备用' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存账号信息' }));
    await waitFor(() => expect(api.updateAccountMeta).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ id: id(1) }),
      expect.objectContaining({ group: '备用' }),
    ));
    expect(container).toBeTruthy();
  });

  it('renders real per-account usage when supported by the provider runtime', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({
      accounts: [account(id(1), 'WB', 'active'), account(id(2), 'CodeArts', 'disabled')],
    });
    vi.mocked(api.queryProviderUsage).mockResolvedValue({
      kind: 'supported',
      results: [
        { account_id: id(1), provider: 'WB', supported: true, usage: { balance: 42, unit: 'USD' } },
        { account_id: id(2), provider: 'CodeArts', supported: false, reason: 'account_not_active' },
      ],
    });
    renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: '查询余额' }));
    // 读数既进「查询余额」结果面板，也进账号表的「余额」列（A2A 列语义），两处同源同文案。
    expect((await screen.findAllByText(/余额: 42 · USD/)).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('account_not_active')).toBeTruthy();
  });

  it('explicitly reports unsupported balance/usage instead of a fake 0', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [account(id(1), 'WB', 'active')] });
    vi.mocked(api.queryProviderUsage).mockResolvedValue({ kind: 'unsupported', reason: 'provider_usage_query_unsupported' });
    renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: '查询余额' }));
    expect(await screen.findByText(/当前部署不支持查询账号余额/)).toBeTruthy();
    expect(screen.getByText('provider_usage_query_unsupported')).toBeTruthy();
  });

  it('does not silently batch-execute selected rows hidden by the current filter', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({
      accounts: [account(id(1), 'WB', 'active'), account(id(2), 'WB', 'disabled')],
    });
    renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    // 勾选第一条（id1，active），再用状态筛选把它们隐藏（只显示已停用的 id2）
    fireEvent.click(screen.getAllByRole('checkbox', { name: /^选择 / })[0]);
    fireEvent.click(screen.getByRole('button', { name: /^已停用/ }));
    expect(await screen.findByText(/另有.*个已选账号被当前筛选隐藏/)).toBeTruthy();
    expect(screen.getByText(/已选 \{\{n\}\} \/ 共 \{\{total\}\} 个/).textContent).toContain('"total":1');
    const disable = screen.getByRole('button', { name: '批量操作' }) as HTMLButtonElement;
    expect(disable.disabled).toBe(false);
    // 中枢名单里只列出未隐藏的账号（id2），隐藏的 id1 不会被带进去
    fireEvent.click(disable);
    const hub = await screen.findByRole('dialog');
    expect(within(hub).getByText(/作用 \{\{count\}\} 个账号/)).toBeTruthy();
    fireEvent.click(within(hub).getByRole('button', { name: '取消' }));
    expect(api.batchAccounts).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '清空隐藏选择' }));
    await waitFor(() => expect(screen.queryByText(/已选账号被当前筛选隐藏/)).toBeNull());
  });

  it('re-queries a single account via GET and merges the fresh row', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [account(id(1), 'WB', 'active')] });
    vi.mocked(api.getProviderAccount).mockResolvedValue({ ...account(id(1), 'WB', 'disabled') });
    renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: '重查' }));
    await waitFor(() => expect(api.getProviderAccount).toHaveBeenCalledWith(expect.anything(), id(1)));
    expect(await screen.findByText('已重新读取该账号的服务端状态。')).toBeTruthy();
  });

  it('empty list explains 暂无 and offers 添加账号 (opens dialog which fetches options)', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [] });
    renderPage();
    expect(await screen.findByText('暂无账号，请点击右上角「添加账号」')).toBeTruthy();
    const buttons = screen.getAllByRole('button', { name: '添加账号' });
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(api.listCreateProviders).toHaveBeenCalled());
  });

  it('collapses disabled batch actions on mobile until a row is selected', async () => {
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((q: string) => ({
      matches: q.includes('max-width'), media: q, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
      addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
    vi.mocked(api.listProviderAccounts).mockResolvedValue({
      accounts: [account(id(1), 'WB', 'active'), account(id(2), 'WB', 'disabled')],
    });
    renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    expect(screen.queryByRole('button', { name: '批量操作' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: '选择当前显示的账号' })).toBeTruthy();
    fireEvent.click(screen.getAllByRole('checkbox', { name: /^选择 / })[0]);
    expect(screen.getByRole('button', { name: '批量操作' })).toBeTruthy();
  });

  it('refreshes expiring tokens via refresh-expiring and reports the summary', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [account(id(1), 'WB', 'active')] });
    vi.mocked(api.refreshExpiringAccounts).mockResolvedValue({
      results: [{ id: id(1), ok: true, account: account(id(1), 'WB', 'active') }],
      candidates: 1, refreshed: 1, failed: 0, windowMs: 86_400_000,
    });
    renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: '刷新临期令牌' }));
    await waitFor(() => expect(api.refreshExpiringAccounts).toHaveBeenCalled());
    expect(await screen.findByText(/刷新临期令牌完成/)).toBeTruthy();
  });

  it('deletes an account through the ⋯ menu after confirmation', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [account(id(1), 'WB', 'active')] });
    vi.mocked(api.deleteProviderAccount).mockResolvedValue({ id: id(1), provider: 'WB' });
    renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '删除账号' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/删除这条账号记录/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '删除账号' }));
    await waitFor(() => expect(api.deleteProviderAccount).toHaveBeenCalledWith(expect.anything(), id(1)));
    expect(await screen.findByText('账号已删除。')).toBeTruthy();
  });

  it('reveals credentials only after the confirm dialog and shows masked plaintext', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [account(id(1), 'WB', 'active')] });
    vi.mocked(api.probeRevealCredentials).mockResolvedValue({ requiresPassword: false, requiresConfirm: true });
    vi.mocked(api.revealCredentials).mockResolvedValue({
      id: id(1), provider: 'WB', fields: [{ key: 'credential', label: 'Credential', value: 'sk-1234567890abcdef' }],
    });
    renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '查看凭据' }));
    await waitFor(() => expect(api.probeRevealCredentials).toHaveBeenCalledWith(expect.anything(), id(1)));
    expect(api.revealCredentials).not.toHaveBeenCalled();
    const confirm = await screen.findByRole('dialog');
    fireEvent.click(within(confirm).getByRole('button', { name: '查看凭据' }));
    await waitFor(() => expect(api.revealCredentials).toHaveBeenCalledWith(expect.anything(), id(1)));
    const input = await screen.findByLabelText('Credential') as HTMLInputElement;
    expect(input.value).not.toContain('1234567890');
    expect(screen.getByRole('button', { name: '显示' })).toBeTruthy();
  });
});
