import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  querySingleAccountUsage: vi.fn(),
  accountRpmPolicy: vi.fn(),
  getUsageSnapshot: vi.fn().mockResolvedValue({ at: null, results: [] }),
  deleteProviderAccount: vi.fn(),
  refreshProviderAccount: vi.fn(),
  refreshExpiringAccounts: vi.fn(),
  exportAccountFiles: vi.fn(),
  probeRevealCredentials: vi.fn(),
  revealCredentials: vi.fn(),
  reorderAccounts: vi.fn(),
  batchAccounts: vi.fn(),
  listAccountConnections: vi.fn().mockResolvedValue([]),
  listAccountGroups: vi.fn().mockResolvedValue([]),
  getProviderGroups: vi.fn().mockResolvedValue({groups:[],assignments:{}}),
  createAccountGroup: vi.fn(),
  updateAccountGroup: vi.fn(),
  deleteAccountGroup: vi.fn(),
  failureStatus: (error: unknown) => (error as { status?: number } | undefined)?.status,
  failureBlockers: () => [],
}));
vi.mock('../../components/plugins/PluginDetailLink', () => ({ default: () => null }));

import { PLUGIN_ACCOUNTS } from '../../lib/storage-keys';
import * as api from './api';
import * as plugins from '../../api/pluginCenter';
import { api as adminApi } from '../../api';
import { USAGE_SCHEDULE_DEFAULTS } from '../../api/endpoints/usageSchedule';
import PluginAccountsPage from './PluginAccountsPage';
import { ToastProvider } from '../../components/Toast';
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
const renderAt = (search: string, withToast = false) => {
  const page = <PluginAccountsPage />;
  return render(
    <MemoryRouter initialEntries={[`/channels${search}`]}>
      {withToast ? <ToastProvider>{page}</ToastProvider> : page}
    </MemoryRouter>,
  );
};

afterEach(() => { localStorage.removeItem('aigx-accounts-auto-refresh'); localStorage.removeItem(PLUGIN_ACCOUNTS.MASK_LIST_NAMES); vi.clearAllMocks(); vi.unstubAllGlobals(); });

describe('PluginAccountsPage', () => {
  it('opens the global quota presets on demand from Accounts without invoking the provider', async () => {
    const read = vi.spyOn(adminApi, 'getUsageSchedule').mockResolvedValue({
      ...USAGE_SCHEDULE_DEFAULTS, workerAvailable: true, disabledMode: 'skip',
    });
    const installs = vi.spyOn(plugins, 'listPluginInstalls').mockResolvedValue([]);
    try {
      vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [account(id(1), 'WB', 'active')] });
      renderPage();
      const entry = await screen.findByRole('button', { name: '额度查询调度' });
      await waitFor(() => expect((entry as HTMLButtonElement).disabled).toBe(false));
      expect(read).not.toHaveBeenCalled();
      fireEvent.click(entry);
      const dialog = await screen.findByRole('dialog', { name: '额度查询调度' });
      await within(dialog).findByRole('button', { name: '智能调度' });
      fireEvent.click(within(dialog).getByRole('button', { name: '固定间隔' }));
      expect(read).toHaveBeenCalledTimes(1);
      expect(api.queryProviderUsage).not.toHaveBeenCalled();
      expect(api.querySingleAccountUsage).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
      expect(screen.queryByRole('dialog', { name: '额度查询调度' })).toBeNull();
      fireEvent.click(entry);
      const reopened = await screen.findByRole('dialog', { name: '额度查询调度' });
      const smart = await within(reopened).findByRole('button', { name: '智能调度' });
      expect(smart.getAttribute('aria-pressed')).toBe('true');
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      read.mockRestore();
      installs.mockRestore();
    }
  });

  it('lets a slow account list settle before starting the next automatic refresh', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const installs = vi.spyOn(plugins, 'listPluginInstalls').mockResolvedValue([]);
    try {
      const rows = { accounts: [account(id(1), 'WB', 'active')] };
      let finish!: (value: typeof rows) => void;
      const list = vi.mocked(api.listProviderAccounts)
        .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(rows);
      const { unmount } = renderPage();
      await act(async () => { await vi.advanceTimersByTimeAsync(21_000); });
      expect(list).toHaveBeenCalledTimes(1);
      expect(api.listAccountConnections).toHaveBeenCalledTimes(1);
      await act(async () => { finish(rows); });
      expect(document.querySelector('tr[data-account-id]')?.getAttribute('data-account-id')).toBe(id(1));
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(list).toHaveBeenCalledTimes(2);
      unmount();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      installs.mockRestore();
      vi.useRealTimers();
    }
  });

  it('keeps polling accounts and connections while a slow usage snapshot is in flight', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const installs = vi.spyOn(plugins, 'listPluginInstalls').mockResolvedValue([]);
    try {
      const list = vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [account(id(1), 'WB', 'active')] });
      let finish!: (value: api.UsageSnapshot) => void;
      const usage = vi.mocked(api.getUsageSnapshot).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await act(async () => { renderPage(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(21_000); });
      expect(list).toHaveBeenCalledTimes(3);
      expect(api.listAccountConnections).toHaveBeenCalledTimes(3);
      expect(usage).toHaveBeenCalledTimes(1);
      await act(async () => { finish({ at: 1_700_000_000_000, results: [
        { account_id: id(1), provider: 'WB', supported: true, fields: { generation: 1, balance: 12, unit: 'USD' } },
      ] }); });
      expect(within(screen.getByRole('region', { name: '最近一轮用量快照' })).getByText(/余额: 12 · USD/)).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(usage).toHaveBeenCalledTimes(2);
      expect(api.queryProviderUsage).not.toHaveBeenCalled();
    } finally {
      installs.mockRestore();
      vi.useRealTimers();
    }
  });

  it('cancels superseded list reads without letting a late connection count replace the refreshed value', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [account(id(1), 'WB', 'active')] });
    let finish!: (rows: api.AccountConnections[]) => void;
    const reads = vi.mocked(api.listAccountConnections)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce([{ account_id: id(1), active: 4 }]);
    let balance!: (result: api.ProviderUsageQuery) => void;
    const query = vi.mocked(api.queryProviderUsage).mockImplementationOnce(() => new Promise(resolve => { balance = resolve; }));
    await act(async () => { renderPage(); });
    const first = reads.mock.calls[0][0];
    fireEvent.click(screen.getByRole('button', { name: '查询余额' }));
    await act(async () => {
      fireEvent.click(screen.getByTitle('重新读取账号列表和已保存的状态，不刷新令牌或向提供商查询余额。'));
    });
    expect(first.aborted).toBe(true);
    expect(reads.mock.calls[1][0].aborted).toBe(false);
    await act(async () => { finish([{ account_id: id(1), active: 9 }]); });
    expect(document.querySelector('td.cell-connections')?.textContent).toBe('4');
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0].aborted).toBe(false);
    await act(async () => { balance({ kind: 'supported', results: [
      { account_id: id(1), provider: 'WB', supported: true, usage: { balance: 42, unit: 'USD' } },
    ] }); });
    expect(screen.getAllByText(/余额: 42 · USD/).length).toBeGreaterThanOrEqual(2);
  });

  it('applies the manual install refresh immediately when a hidden account becomes available', async () => {
    const row = account(id(1), 'WB', 'active');
    const direct = { ...row, channel_id: undefined, dispatch: { ...row.dispatch, channel_id: undefined } };
    const installs = vi.spyOn(plugins, 'listPluginInstalls')
      .mockResolvedValue([{ plugin_id: direct.source_lock.id, state: 'disabled' } as plugins.PluginInstall]);
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [direct] });
    try {
      renderPage();
      await waitFor(() => expect(installs).toHaveBeenCalled(), { timeout: 3000 });
      fireEvent.click(await screen.findByRole('button', { name: /未显示账号/ }));
      installs.mockResolvedValue([]);
      const before = installs.mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: '刷新状态' }));
      await waitFor(() => expect(screen.queryByRole('button', { name: /未显示账号/ })).toBeNull());
      expect(document.querySelector('tr[data-account-id]')?.getAttribute('data-account-id')).toBe(direct.id);
      expect(installs).toHaveBeenCalledTimes(before + 1);
    } finally {
      installs.mockRestore();
    }
  });

  it('does not inherit selections or open batch targets after deletion or credential generation change', async () => {
    const [a, b, c] = [1, 2, 3].map(n => account(id(n), 'WB', 'active'));
    localStorage.setItem('aigx-accounts-auto-refresh', '0');
    let finish!: (value: { accounts: Account[] }) => void;
    vi.mocked(api.listProviderAccounts).mockResolvedValueOnce({ accounts: [a,b,c] })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    renderPage();
    fireEvent.click(await screen.findByLabelText('选择全部筛选结果'));
    fireEvent.click(screen.getByTitle('重新读取账号列表和已保存的状态，不刷新令牌或向提供商查询余额。'));
    fireEvent.click(screen.getByTitle('批量操作中枢：选择动作与作用账号（不可用的动作会标原因）'));
    const dialog = await screen.findByRole('dialog');
    const count = () => within(dialog).getByText(/作用 \{\{count\}\} 个账号/).textContent;
    expect(count()).toContain('"count":3');
    // One replacement, one metadata-only revision, one deleted. Only b survives.
    await act(async () => finish({ accounts: [{ ...a, generation: 2, dispatch: { ...a.dispatch, generation: 2 } }, { ...b, revision: 2 }] }));
    expect(count()).toContain('"count":1');
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    const picked = screen.getAllByLabelText(/^选择 /) as HTMLInputElement[];
    expect(picked.map(el => el.checked)).toEqual([false, true]);
    expect(screen.queryByText(/另有.*个已选账号被当前筛选隐藏/)).toBeNull();
    expect(api.batchAccounts).not.toHaveBeenCalled();
    expect(api.deleteProviderAccount).not.toHaveBeenCalled();
  }, 30000);
  it('does not move an open settings dialog to a new login reusing the same account ID', async () => {
    const a = account(id(1), 'WB', 'active');
    localStorage.setItem('aigx-accounts-auto-refresh', '0');
    let finish!: (value: { accounts: Account[] }) => void;
    vi.mocked(api.listProviderAccounts).mockResolvedValueOnce({ accounts: [a] })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    renderPage();
    const row = (await screen.findByLabelText(/^选择 /)).closest('tr')!;
    fireEvent.click(screen.getByTitle('重新读取账号列表和已保存的状态，不刷新令牌或向提供商查询余额。'));
    fireEvent.click(within(row).getByText('设置'));
    await screen.findByRole('dialog');
    await act(async () => finish({ accounts: [{ ...a, generation: 2, dispatch: { ...a.dispatch, generation: 2 } }] }));
    expect(await screen.findByText('账号不存在，请刷新后重试。')).toBeTruthy();
    expect(api.updateAccountMeta).not.toHaveBeenCalled();
  }, 30000);
  it('shows saved supplier presentation groups without conflating account labels, and clears a failed refresh', async () => {
    const items = [
      {...account(id(1),'WB','active'), group:'Personal'},
      {...account(id(2),'Other','active'), group:'Personal'},
    ];
    vi.mocked(api.listProviderAccounts).mockResolvedValue({accounts:items});
    vi.mocked(api.getProviderGroups).mockResolvedValueOnce({
      groups:[{id:'support',name:'Support',color:'emerald'}], assignments:{Other:'support'},
    });
    renderPage();
    const facet = await screen.findByRole('combobox',{name:'供应商展示分组'});
    fireEvent.change(facet,{target:{value:'support'}});
    expect([...document.querySelectorAll('tr[data-account-id]')].map(row => row.getAttribute('data-account-id'))).toEqual([id(2)]);
    expect(document.querySelector('.pa-provider-presentation-dot')?.getAttribute('data-color')).toBe('emerald');
    vi.mocked(api.getProviderGroups).mockRejectedValueOnce(new Error('unavailable'));
    fireEvent.click(screen.getByRole('button',{name:/^刷新$/}));
    await waitFor(() => expect(screen.queryByRole('combobox',{name:'供应商展示分组'})).toBeNull());
    expect(document.querySelectorAll('tr[data-account-id]')).toHaveLength(2);
    expect(api.batchAccounts).not.toHaveBeenCalled();
    expect(api.reorderAccounts).not.toHaveBeenCalled();
  });
  it('filters RPM by explicit local observations, never treating an unreadable or disabled policy as a normal account', async () => {
    const items=[1,2,3].map(n=>({...account(id(n),'WB','active'),pre_enroll_account_id:id(n+10)}));
    vi.mocked(api.listProviderAccounts).mockResolvedValue({accounts:items});
    vi.mocked(api.accountRpmPolicy).mockImplementation(async (_signal, key) => ({
      policy_revision:1, max_rpm:2,storage_supports_enable:true,
      observation:key===id(3) ? undefined : { checkedAt:Date.now(), counted:key===id(2) ? 2 : 1 },
    }));
    renderPage();
    await screen.findByRole('button',{name:'批量操作 · WB'});
    expect(api.accountRpmPolicy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button',{name:'读取筛选范围的 RPM'}));
    await waitFor(()=>expect(api.accountRpmPolicy).toHaveBeenCalledTimes(3));
    const selector=screen.getByRole('combobox',{name:/原生 RPM 读数/});
    for (const [facet,n] of [['reached',2],['below',1],['unknown',3]] as const) {
      fireEvent.change(selector,{target:{value:facet}});
      await waitFor(()=>expect([...document.querySelectorAll('tr[data-account-id]')].map(r=>r.getAttribute('data-account-id'))).toEqual([id(n)]));
    }
    expect(api.queryProviderUsage).not.toHaveBeenCalled();
  }, 30000);
  it('filters and retries only an identified failed balance query, excluding unsupported, foreign and already successful receipts', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({accounts:[1,2,3,4].map(n=>account(id(n),'WB','active'))});
    vi.mocked(api.queryProviderUsage).mockResolvedValue({kind:'supported',results:[
      {account_id:id(1),provider:'WB',supported:false,reason:'timeout'},
      {account_id:id(2),provider:'WB',supported:false,reason:'provider_usage_query_unsupported'},
      {account_id:id(3),provider:'WB',supported:true,usage:{balance:0}},
      {account_id:id(4),provider:'Foreign',supported:false,reason:'timeout'},
    ]});
    vi.mocked(api.querySingleAccountUsage).mockResolvedValue({account_id:id(1),provider:'WB',supported:true,usage:{balance:3}});
    renderPage();
    await screen.findByRole('button',{name:'批量操作 · WB'});
    fireEvent.click(screen.getByRole('button',{name:'查询余额'}));
    fireEvent.click(await screen.findByRole('checkbox',{name:/仅看本轮余额查询失败的账号/}));
    expect([...document.querySelectorAll('tr[data-account-id]')].map(r=>r.getAttribute('data-account-id'))).toEqual([id(1)]);
    expect(api.querySingleAccountUsage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button',{name:/只重查已确认失败的账号/}));
    await waitFor(()=>expect(document.querySelectorAll('tr[data-account-id]')).toHaveLength(0));
    expect(vi.mocked(api.querySingleAccountUsage).mock.calls.map(([,key])=>key)).toEqual([id(1)]);
    expect(api.queryProviderUsage).toHaveBeenCalledTimes(1);
  }, 30000);
  it('links a private catalog for the confirmed row only; cancel does not mutate, success exposes the scoped review link', async () => {
    const a=account(id(1), 'WB', 'active'), b=account(id(2), 'WB', 'pending_login');
    const linked={...b,revision:2,pre_enroll_account_id:id(33)};
    let items = [a,b];
    vi.mocked(api.listProviderAccounts).mockImplementation(async () => ({accounts:items}));
    vi.mocked(api.linkPrivateCatalog).mockImplementationOnce(async () => { items=[a,linked]; return linked; });
    renderPage();
    const commands=await screen.findAllByRole('button',{name:'未关联'},{timeout:10000});
    fireEvent.click(commands[1]);
    let dialog=await screen.findByRole('dialog');
    expect(within(dialog).getByText(b.id)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button',{name:'取消'}));
    expect(api.linkPrivateCatalog).not.toHaveBeenCalled();
    fireEvent.click(commands[1]);
    dialog=await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button',{name:'创建并关联模型目录'}));
    expect(await screen.findByRole('link',{name:'查看审核模型'})).toHaveProperty('pathname','/model-manage');
    expect(screen.getByRole('link',{name:'查看审核模型'}).getAttribute('href')).toBe('/model-manage?tab=review&registry_account='+b.id+'&tenant=default&provider=WB&generation=1&catalog_account='+id(33));
    expect(api.linkPrivateCatalog).toHaveBeenCalledWith(expect.any(AbortSignal),b);
    expect(api.linkPrivateCatalog).toHaveBeenCalledTimes(1);
  });
  it('opens the settings dialog from ?catalogAccount= (pre-enroll) and ?providerAccount= deep links, and reports unknown ids', async () => {
    const preEnroll = 'c1111111-1111-4111-8111-111111111111';
    const a = { ...account(id(1), 'WB', 'active'), label: 'Linked', pre_enroll_account_id: preEnroll };
    const b = { ...account(id(2), 'WB', 'active'), label: 'ByProvider' };
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [a, b] });

    const catalog = renderAt(`?catalogAccount=${preEnroll}`);
    const dialog = await screen.findByRole('dialog', {}, { timeout: 10000 });
    expect(within(dialog).getAllByText(/Linked/).length).toBeGreaterThan(0);
    catalog.unmount();

    renderAt(`?providerAccount=${b.id}`);
    const byProvider = await screen.findByRole('dialog', {}, { timeout: 10000 });
    expect(within(byProvider).getAllByText(/ByProvider/).length).toBeGreaterThan(0);
  });
  it('toasts when a deep-link id matches no account', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [account(id(1), 'WB', 'active')] });
    renderAt('?catalogAccount=cffffffff-ffff-4fff-8fff-ffffffffffff', true);
    expect(await screen.findByText(/未找到目标账号/, {}, { timeout: 10000 })).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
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

  it('exports only checked group search results as non-secret metadata', async () => {
    const a = { ...account(id(1), 'WB', 'active'), label: 'Blue' };
    const b = { ...account(id(2), 'WB', 'active'), label: 'Green' };
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [a, b, account(id(3), 'Other', 'active')] });
    const metadata = await import('./accountMetadataExport');
    const emit = vi.spyOn(metadata, 'downloadAccountMetadata').mockImplementation(() => {});
    try {
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: '批量操作 · WB' }));
      const hub = within(await screen.findByRole('dialog'));
      fireEvent.change(hub.getByLabelText('搜索账号'), { target: { value: 'Green' } });
      fireEvent.click(hub.getByRole('button', { name: '导出已选账号信息（不含凭据）' }));
      expect(emit).not.toHaveBeenCalled();
      fireEvent.click(hub.getByRole('button', { name: '确认并执行' }));
      expect(emit).toHaveBeenCalledWith([b], new Set([b.id]));
      expect(api.batchAccounts).not.toHaveBeenCalled();
    } finally { emit.mockRestore(); }
  });

  it.each([false, true])('group batch opens from its own header and never touches other groups (mobile=%s)', async mobile => {
    vi.stubGlobal('matchMedia', vi.fn((q: string) => ({
      matches: mobile && q.includes('max-width'), media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })));
    const a = { ...account(id(1), 'WB', 'active'), label: 'Blue' };
    const b = { ...account(id(2), 'WB', 'active'), label: 'Green' };
    const c = { ...account(id(3), 'CodeArts', 'active'), label: 'Other' };
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [a, b, c] });
    vi.mocked(api.batchAccounts).mockResolvedValue([{ id: b.id, ok: true }]);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: '批量操作 · WB' }));
    const hub = within(await screen.findByRole('dialog'));
    fireEvent.click(hub.getByRole('button', { name: '展开名单' }));
    expect(hub.queryByText('Other')).toBeNull();
    const row = hub.getByRole('checkbox', { name: /Blue/ });
    expect((row as HTMLInputElement).checked).toBe(true);
    fireEvent.click(row);
    expect((hub.getByRole('checkbox', { name: '全选当前结果' }) as HTMLInputElement).indeterminate).toBe(true);
    fireEvent.click(row);
    fireEvent.change(hub.getByLabelText('搜索账号'), { target: { value: 'missing' } });
    expect(hub.getByText('没有匹配的账号')).toBeTruthy();
    expect((hub.getByRole('button', { name: '确认并执行' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(hub.getByLabelText('搜索账号'), { target: { value: 'Green' } });
    fireEvent.click(hub.getByRole('button', { name: '批量停用' }));
    fireEvent.click(hub.getByRole('button', { name: '确认并执行' }));
    const preview = within(await screen.findByRole('dialog'));
    expect(preview.getByText('Green')).toBeTruthy();
    expect(preview.queryByText('Blue')).toBeNull();
    expect(preview.queryByText(/将影响该租户当前全部/)).toBeNull();
    expect(api.batchAccounts).not.toHaveBeenCalled();
    fireEvent.click(preview.getByRole('button', { name: '批量停用' }));
    await waitFor(() => expect(api.batchAccounts).toHaveBeenCalledWith(
      expect.anything(), 'disable', [{ id: b.id, expectedRevision: 1 }],
    ));
  });

  it.each([false, true])('filters by credential expiry and confirmed last auth failure without writes (mobile=%s)', async mobile => {
    if (mobile) vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('max-width'), media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }));
    const expired = account(id(1), 'WB', 'active');
    expired.credential.expires_at_ms = Date.now() - 1000;
    expired.dispatch = { ...expired.dispatch, eligible: false, reason: 'credential_expired' };
    const failedRenewal = account(id(2), 'WB', 'active');
    failedRenewal.latest_auth_session_failure = 'renewal';
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [
      expired, failedRenewal, account(id(3), 'WB', 'pending_login'),
    ] });
    renderPage();
    const ids = () => Array.from(document.querySelectorAll(mobile ? 'article[data-account-id]' : 'tr[data-account-id]'),
      el => el.getAttribute('data-account-id'));
    await waitFor(() => expect(ids()).toHaveLength(3));
    if (mobile) fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    const filters = within(screen.getByRole('group', { name: '按状态筛选' }));
    expect(filters.getByRole('button', { name: '已过期' }).textContent).toContain('1');
    fireEvent.click(filters.getByRole('button', { name: '已过期' }));
    expect(ids()).toEqual([expired.id]);
    fireEvent.click(filters.getByRole('button', { name: '最近认证会话失败' }));
    expect(ids()).toEqual([failedRenewal.id]);
    // A failed renewal is not proof a previously stored credential is invalid.
    expect(screen.getByText('最近续期会话失败')).toBeTruthy();
    expect(screen.getByText('可参与新派发')).toBeTruthy();
    expect(api.listProviderAccounts).toHaveBeenCalledTimes(1);
    expect(api.runAccountAction).not.toHaveBeenCalled();
    expect(api.queryProviderUsage).not.toHaveBeenCalled();
  });

  it('opens server group management before any provider account exists', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [] });
    vi.mocked(api.listAccountGroups).mockResolvedValue([]);
    renderPage();
    await screen.findByRole('button', { name: '添加账号' });
    const groups = screen.getByRole('button', { name: '分组设置' });
    await waitFor(() => expect((groups as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(groups);
    expect(await within(screen.getByRole('dialog')).findByLabelText('新分组名')).toBeTruthy();
  });

  it('status segmented filter narrows rows without refetching', async () => {
    // Isolate filter-driven reads from the independent 10-second poll.
    localStorage.setItem('aigx-accounts-auto-refresh', '0');
    vi.mocked(api.listProviderAccounts).mockResolvedValue({
      accounts: [account(id(1), 'WB', 'active'), account(id(2), 'CodeArts', 'disabled')],
    });
    renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: /^已停用/ }));
    await waitFor(() => expect(screen.queryAllByText('WB')).toHaveLength(0));
    expect(screen.getByRole('button', { name: /^已授权/ }).textContent).toContain('1');
    fireEvent.click(within(screen.getByRole('group', { name: '按状态筛选' })).getByRole('button', { name: /^全部/ }));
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
    expect(within(dialog).getByText(/将影响该租户当前全部/)).toBeTruthy();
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
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择全部筛选结果' }));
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

  it.each([401, 403, 503, 404])('discards previously loaded rows on a %i refresh response', async status => {
    localStorage.setItem('token', 'authorized-fixture');
    try {
      vi.mocked(api.listProviderAccounts).mockResolvedValueOnce({ accounts: [
        { ...account(id(1), 'WB', 'active'), label: 'previous-list' },
      ] }).mockRejectedValue(Object.assign(new Error('refresh'), { status }));
      renderPage();
      expect(await screen.findByText('previous-list')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '刷新' }));
      expect(await screen.findByText(status === 503 ? '当前部署未启用本地账号保管。' : '无法读取账号。')).toBeTruthy();
      expect(screen.queryByText('previous-list')).toBeNull();
      expect(screen.queryByText(/刷新失败，显示上次数据/)).toBeNull();
    } finally { localStorage.removeItem('token'); }
  });

  it('never retains a stale account across a session change, including during a retry', async () => {
    localStorage.setItem('token', 'first-admin-fixture');
    try {
      let rejectRetry!: (error: Error) => void;
      vi.mocked(api.listProviderAccounts)
        .mockResolvedValueOnce({ accounts: [{ ...account(id(1), 'WB', 'active'), label: 'first-tenant' }] })
        .mockRejectedValueOnce(new TypeError('Network failure'))
        .mockImplementationOnce(() => new Promise((_, reject) => { rejectRetry = reject; }))
        .mockRejectedValue(Object.assign(new Error('service'), {status: 502}));
      renderPage();
      expect(await screen.findByText('first-tenant')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '刷新' }));
      expect((await screen.findByRole('alert')).textContent).toContain('只读');
      expect(screen.getByRole('list', { name: '账号' }).textContent).toContain('first-tenant');
      fireEvent.click(screen.getByRole('button', { name: '重试' }));
      localStorage.setItem('token', 'next-admin-fixture');
      rejectRetry(new TypeError('Network failure'));
      expect(await screen.findByText('无法读取账号。')).toBeTruthy();
      expect(screen.queryByText(/first-tenant/)).toBeNull();
    } finally { localStorage.removeItem('token'); }
  });

  it('keeps empty saved groups searchable and separates an ungrouped account from a similarly named group', async () => {
    vi.mocked(api.listAccountGroups).mockResolvedValueOnce([{ name: '空组', order: 1, account_count: 0 }]);
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [
      { ...account(id(1), 'WB', 'active'), group: '未分组' }, account(id(2), 'OTHER', 'active'),
    ] });
    renderPage();
    const group = await screen.findByLabelText('按分组筛选');
    await waitFor(() => expect(within(group).getByRole('option', { name: '空组 (0)' })).toBeTruthy());
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索账号分组' }), { target: { value: '空' } });
    expect(within(group).queryByRole('option', { name: '未分组 (1)' })).toBeNull();
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索账号分组' }), { target: { value: '' } });
    expect(within(group).getByRole('option', { name: '未分组 (1)' })).toBeTruthy();
    expect(within(group).getByRole('option', { name: /自定义分组.*未分组/ })).toBeTruthy();
    fireEvent.change(group, { target: { value: 'ungrouped' } });
    await waitFor(() => expect(screen.getAllByText('OTHER').length).toBeGreaterThan(0));
    expect(screen.queryByText('WB')).toBeNull();
    fireEvent.change(group, { target: { value: 'named:未分组' } });
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    expect(screen.queryByText('OTHER')).toBeNull();
  });

  it('supports custom group: badge, filter and save through updateAccountMeta', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({
      accounts: [{ ...account(id(1), 'WB', 'active'), group: '主力' }, account(id(2), 'WB', 'disabled')],
    });
    vi.mocked(api.updateAccountMeta).mockResolvedValue({ ...account(id(1), 'WB', 'active'), revision: 2, group: '备用' });
    const { container } = renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    expect(screen.getByText(/分组.*主力/)).toBeTruthy();
    expect(screen.getByText(/共 \{\{total\}\} 个账号/)).toBeTruthy();
    // 分组筛选（仅剩带「主力」分组的账号）
    fireEvent.change(screen.getByLabelText('按分组筛选'), { target: { value: 'named:主力' } });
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

  it.each(['success', 'status-failed', 'stale'] as const)('saves edited metadata and status in CAS order: %s', async outcome => {
    const original = account(id(7), 'WB', 'active');
    const updated = { ...original, revision: outcome === 'stale' ? 1 : 2, group: '新组' };
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [original] });
    let finish!: (value: Account) => void;
    vi.mocked(api.updateAccountMeta).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    if (outcome === 'status-failed') vi.mocked(api.runAccountAction).mockRejectedValueOnce(new Error('status unknown'));
    else vi.mocked(api.runAccountAction).mockResolvedValue({ ...updated, status: 'disabled', revision: 3 });
    renderPage();
    fireEvent.click((await screen.findAllByRole('button', { name: '设置' }))[0]);
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.change(dialog.getByPlaceholderText('例如：主力 / 备用'), { target: { value: '新组' } });
    fireEvent.click(dialog.getAllByRole('switch')[0]);
    fireEvent.click(dialog.getByRole('button', { name: '保存账号信息' }));
    // Submit is not proof of success. Keep the entered group and the dialog
    // until the actual response and, when necessary, the second write return.
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect((dialog.getByPlaceholderText('例如：主力 / 备用') as HTMLInputElement).value).toBe('新组');
    await act(async () => finish(updated));
    const expected = outcome === 'success' ? '账号信息已保存。' : outcome === 'stale'
      ? '无法确认操作结果，请先核对列表再试。' : '备注与分组已保存，启停状态未确认。请核对账号状态后再试。';
    await waitFor(() => expect(screen.getAllByText(expected).length).toBeGreaterThan(0));
    if (outcome === 'success') await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    else {
      expect((within(screen.getByRole('dialog')).getByPlaceholderText('例如：主力 / 备用') as HTMLInputElement).value).toBe('新组');
      expect(screen.queryByText('账号信息已保存。')).toBeNull();
    }
    expect(api.updateAccountMeta).toHaveBeenCalledTimes(1);
    if (outcome === 'stale') expect(api.runAccountAction).not.toHaveBeenCalled();
    else expect(api.runAccountAction).toHaveBeenCalledWith(expect.anything(), updated, 'disable');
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
    expect(screen.getByText(/已选 \{\{n\}\} \/ 共 \{\{total\}\} 个/).textContent).toContain('"n":0');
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
    fireEvent.click(screen.getByRole('button', { name: /更多操作/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: '重查' }));
    await waitFor(() => expect(api.getProviderAccount).toHaveBeenCalledWith(expect.anything(), id(1)));
    expect(await screen.findByText('已重新读取该账号的服务端状态。')).toBeTruthy();
  });

  it('reconciles a stale single-row detail receipt from the full list instead of rolling back the displayed revision', async () => {
    const a = { ...account(id(1), 'WB', 'active'), revision: 4, label: 'Verified' };
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [a] });
    vi.mocked(api.getProviderAccount).mockResolvedValue({ ...a, revision: 3, label: 'Obsolete' });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '重查' }));
    await waitFor(() => expect(api.listProviderAccounts).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Verified')).toBeTruthy();
    expect(screen.queryByText('Obsolete')).toBeNull();
    expect(screen.queryByText('已重新读取该账号的服务端状态。')).toBeNull();
  });

  it('empty list explains 暂无 and offers 添加账号 (opens dialog which fetches options)', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [] });
    renderPage();
    expect(await screen.findByText('暂无账号，请点击右上角「添加账号」')).toBeTruthy();
    const buttons = screen.getAllByRole('button', { name: '添加账号' });
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(api.listCreateProviders).toHaveBeenCalled());
  });

  it('filters mobile cards by known expiry and resets without a provider call', async () => {
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((q: string) => ({
      matches: q.includes('max-width'), media: q,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })));
    const soon = account(id(1), 'WB', 'active');
    soon.credential.expires_at_ms = Date.now() + 60_000;
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [soon, account(id(2), 'WB', 'active')] });
    renderPage();
    const cards = () => Array.from(document.querySelectorAll('article[data-account-id]'), el => el.getAttribute('data-account-id'));
    await waitFor(() => expect(cards()).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    const sheet = within(screen.getByRole('dialog'));
    fireEvent.change(sheet.getByLabelText('凭据有效期'), { target: { value: 'soon' } });
    expect(cards()).toEqual([id(1)]);
    fireEvent.change(sheet.getByLabelText('余额读数'), { target: { value: 'observed' } });
    expect(cards()).toEqual([]);
    fireEvent.click(sheet.getByRole('button', { name: '重置' }));
    expect(cards()).toHaveLength(2);
    expect(api.queryProviderUsage).not.toHaveBeenCalled();
    expect(api.listProviderAccounts).toHaveBeenCalledTimes(1);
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
    expect(screen.getByRole('checkbox', { name: '选择全部筛选结果' })).toBeTruthy();
    fireEvent.click(screen.getAllByRole('checkbox', { name: /^选择 / })[0]);
    expect(screen.getByRole('button', { name: '批量操作' })).toBeTruthy();
  });

  it('previews only renewable accounts and shows progress without accepting a stale refresh response', async () => {
    const first = account(id(1), 'WB', 'active'), second = account(id(2), 'WB', 'active');
    const third = account(id(3), 'WB', 'active'), inactive = account(id(4), 'WB', 'disabled');
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [first, second, third, inactive] });
    let finish!: (value: Account) => void;
    vi.mocked(api.refreshProviderAccount)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(second)
      .mockResolvedValueOnce({ ...third, revision: 2, generation: 2, credential: { ...third.credential, version: 2 } });
    renderPage();
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择全部筛选结果' }));
    fireEvent.click(screen.getByRole('button', { name: '批量操作' }));
    const hub = within(await screen.findByRole('dialog'));
    fireEvent.click(hub.getByRole('button', { name: '刷新 Token' }));
    fireEvent.click(hub.getByRole('button', { name: '确认并执行' }));
    expect(api.refreshProviderAccount).not.toHaveBeenCalled();
    const preview = within(await screen.findByRole('dialog'));
    expect(preview.getByText(/将逐个刷新/).textContent).toContain('"skipped":1');
    fireEvent.click(preview.getByRole('button', { name: '刷新 Token' }));
    expect(await screen.findByText(/正在刷新 Token/)).toBeTruthy();
    await act(async () => { finish({ ...first, revision: 2, generation: 2, credential: { ...first.credential, version: 2 } }); });
    const summary = await screen.findByText(/^Token 刷新结束/);
    expect(summary.textContent).toContain('"ok":2');
    expect(summary.textContent).toContain('"unknown":1');
    expect(summary.textContent).toContain('"skipped":1');
    expect(vi.mocked(api.refreshProviderAccount).mock.calls.map(([, a]) => a.id)).toEqual([first.id, second.id, third.id]);
  });

  it('never labels a token refresh from a different source as confirmed', async () => {
    const original = account(id(1), 'WB', 'active');
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [original] });
    vi.mocked(api.refreshProviderAccount).mockResolvedValueOnce({
      ...original, revision: 2, generation: 2, credential: { ...original.credential, version: 2 },
      dispatch: { ...original.dispatch, generation: 2 }, source_lock: { ...original.source_lock, version: '2.0.0' },
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '刷新 Token' }));
    expect(await screen.findByText('操作结果未确认，请刷新后核对。')).toBeTruthy();
    expect(screen.queryByText('已刷新该账号的 Token，服务端凭据版本已更新。')).toBeNull();
    expect(api.refreshProviderAccount).toHaveBeenCalledTimes(1);
  });

  it('does not continue or leak account names on a rate-limited refresh', async () => {
    localStorage.setItem(PLUGIN_ACCOUNTS.MASK_LIST_NAMES, '1');
    const accounts = [1, 2].map(n => ({ ...account(id(n), 'WB', 'active'), label: 'private-account-' + n }));
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts });
    vi.mocked(api.refreshProviderAccount).mockRejectedValueOnce(Object.assign(new Error('server text'), { status: 429 }));
    renderPage();
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择全部筛选结果' }));
    fireEvent.click(screen.getByRole('button', { name: '批量操作' }));
    const hub = within(await screen.findByRole('dialog'));
    fireEvent.click(hub.getByRole('button', { name: '刷新 Token' }));
    fireEvent.click(hub.getByRole('button', { name: '确认并执行' }));
    const preview = await screen.findByRole('dialog');
    expect(preview.textContent).not.toContain('private-account-');
    fireEvent.click(within(preview).getByRole('button', { name: '刷新 Token' }));
    const summary = await screen.findByText(/^Token 刷新结束/);
    expect(summary.textContent).toContain('"unsent":1');
    expect(summary.textContent).toContain('••••');
    expect(summary.textContent).not.toMatch(/private-account-|server text/);
    expect(api.refreshProviderAccount).toHaveBeenCalledTimes(1);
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
    const target = account(id(1), 'WB', 'active');
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [target] });
    vi.mocked(api.deleteProviderAccount).mockResolvedValue(target);
    renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/账号记录与凭据一并销毁/)).toBeTruthy();
    expect(within(dialog).getByText(/将影响该租户当前全部/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(api.deleteProviderAccount).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: id(1) })));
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

  it('deletes a single account only after confirmation, then refreshes the list and says so', async () => {
    const target = account(id(1), 'WB', 'active');
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [target, account(id(2), 'CodeArts', 'disabled')] });
    vi.mocked(api.deleteProviderAccount).mockResolvedValue(target);
    renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    // 行按提供商分组，第一个「删除」按钮不一定属于 target：按行定位。
    const row = document.querySelector(`tr[data-account-id="${target.id}"]`) as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
    const dialog = await screen.findByRole('dialog');
    // 文案写清：记录与凭据一并销毁、不可恢复、进行中的登录会话会被取消
    expect(within(dialog).getByText(/账号记录与凭据一并销毁，不可恢复；进行中的登录会话会被取消/)).toBeTruthy();
    expect(dialog.textContent).toContain(target.id);
    expect(api.deleteProviderAccount).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(api.deleteProviderAccount).toHaveBeenCalledTimes(1));
    expect(api.deleteProviderAccount).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: target.id, revision: target.revision }));
    expect(await screen.findByText('账号已删除。')).toBeTruthy();
    // mutate 的 finally 会重新拉列表
    await waitFor(() => expect(api.listProviderAccounts).toHaveBeenCalledTimes(2));
  });

  it('does not delete anything when the confirmation is cancelled', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [account(id(1), 'WB', 'active')] });
    renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.deleteProviderAccount).not.toHaveBeenCalled();
    expect(screen.queryByText('账号已删除。')).toBeNull();
  });

  it('reports a 409 conflict on delete and never claims the account was deleted', async () => {
    const target = account(id(1), 'WB', 'active');
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [target] });
    vi.mocked(api.deleteProviderAccount).mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '确认删除' }));
    expect(await screen.findByText('账号已变化或当前状态不允许此操作，请刷新后重试。')).toBeTruthy();
    expect(screen.queryByText('账号已删除。')).toBeNull();
    expect(api.deleteProviderAccount).toHaveBeenCalledTimes(1);
  });

  it('batch delete removes selected accounts one by one and stops at the first failure', async () => {
    const first = account(id(1), 'WB', 'active');
    const second = account(id(2), 'WB', 'disabled');
    const third = account(id(3), 'WB', 'disabled');
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [first, second, third] });
    vi.mocked(api.deleteProviderAccount)
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    const picks = screen.getAllByRole('checkbox', { name: /^选择 / });
    fireEvent.click(picks[0]);
    fireEvent.click(picks[1]);
    fireEvent.click(picks[2]);
    fireEvent.click(screen.getByRole('button', { name: '批量删除' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/将影响该租户当前全部/)).toBeTruthy();
    expect(within(dialog).getByText(/将删除下列 \{\{n\}\} 个账号/).textContent).toContain('"n":3');
    fireEvent.click(within(dialog).getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(api.deleteProviderAccount).toHaveBeenCalledTimes(2));
    // 逐条调用、带各自的 revision；第二条失败即停，第三条没被调用
    expect(vi.mocked(api.deleteProviderAccount).mock.calls.map(call => (call[1] as { id: string }).id))
      .toEqual([first.id, second.id]);
    const stopped = await screen.findByText(/已删除 \{\{n\}\} 个；账号 \{\{id\}\} 删除未确认/);
    expect(stopped.textContent).toContain('"n":1');
    expect(stopped.textContent).toContain(second.id);
    expect(screen.queryByText(/已删除 \{\{n\}\} \/ \{\{total\}\} 个账号/)).toBeNull();
  });

  it('shows the latest usage snapshot next to the manual query, without replacing it', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [
      account(id(1), 'WB', 'active'), account(id(2), 'CodeArts', 'disabled'),
      account(id(3), 'WB', 'active'), account(id(4), 'WB', 'active'),
    ] });
    vi.mocked(api.getUsageSnapshot).mockResolvedValueOnce({
      at: 1_700_000_000_000,
      results: [
        { account_id: id(1), provider: 'WB', supported: true, fields: { generation: 1, balance: 12, unit: 'USD' } },
        { account_id: id(2), provider: 'CodeArts', supported: false, reason: 'account_not_active', fields: { generation: 1 } },
        { account_id: id(3), provider: 'WB', supported: true, fields: { generation: 2, balance: 71 } },
        { account_id: id(4), provider: 'WB', supported: true, fields: { balance: 72 } },
      ],
    });
    renderPage();
    const panel = await screen.findByRole('region', { name: '最近一轮用量快照' });
    expect(within(panel).getByText(/最近一轮：/)).toBeTruthy();
    expect(within(panel).getByText(/余额: 12 · USD/)).toBeTruthy();
    expect(within(panel).getByText(/account_not_active/)).toBeTruthy();
    // Late response from another generation and older unscoped snapshots cannot
    // supply balances to the table, the saved-group total, or the snapshot panel.
    expect(screen.queryByText(/余额: (71|72)/)).toBeNull();
    // 快照读数同时进入账号表的 usage 列（与手动「查询余额」并列，不替换它）
    const row = document.querySelector(`tr[data-account-id="${id(1)}"]`) as HTMLElement;
    expect(within(row).getByText(/余额: 12 · USD/)).toBeTruthy();
    // 手动「查询余额」按钮仍在
    expect(screen.getByRole('button', { name: '查询余额' })).toBeTruthy();
  });

  it('says there is no usage snapshot yet when at is null, and never invents a time', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [account(id(1), 'WB', 'active')] });
    vi.mocked(api.getUsageSnapshot).mockResolvedValueOnce({ at: null, results: [] });
    renderPage();
    const panel = await screen.findByRole('region', { name: '最近一轮用量快照' });
    expect(within(panel).getByText('还没有用量快照')).toBeTruthy();
    expect(within(panel).queryByText(/最近一轮：/)).toBeNull();
  });

  it('reports a failed snapshot read instead of showing it as empty', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [account(id(1), 'WB', 'active')] });
    vi.mocked(api.getUsageSnapshot).mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }));
    renderPage();
    expect(await screen.findByText(/最近一轮用量快照读取失败（HTTP \{\{status\}\}）/)).toBeTruthy();
    expect(screen.queryByRole('region', { name: '最近一轮用量快照' })).toBeNull();
  });

  it('renders the real connection count in the row and a dash for accounts the endpoint did not list', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [account(id(1), 'WB', 'active'), account(id(2), 'WB', 'active')] });
    vi.mocked(api.listAccountConnections).mockResolvedValueOnce([{ account_id: id(1), active: 4 }]);
    renderPage();
    await waitFor(() => expect(screen.getAllByText('WB').length).toBeGreaterThan(0));
    const rows = () => Array.from(document.querySelectorAll('tr[data-account-id]')) as HTMLElement[];
    await waitFor(() => {
      const cell = rows()[0].querySelector('td.cell-connections');
      expect(cell?.textContent).toBe('4');
    });
    const second = rows()[1].querySelector('td.cell-connections');
    expect(second?.textContent).toBe('—');
    expect(second?.firstElementChild?.getAttribute('title')).toBe('暂无活跃连接数读数');
  });
});

it('filters by a real profile in the account table but does not expose hidden identifiers to the search', async () => {
  vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [
    { ...account(id(1), 'WB', 'active'), label: '同名备注', display_profile: { email: 'first@example.com' } },
    { ...account(id(2), 'Other', 'active'), label: '同名备注', display_profile: { email: 'second@example.com' } },
  ] });
  renderPage();
  await screen.findByRole('button', { name: '批量操作 · WB' });
  const resultIds = () => [...document.querySelectorAll('tr[data-account-id]')].map(row => row.getAttribute('data-account-id'));
  const search = screen.getByLabelText('搜索账号');
  fireEvent.change(search, { target: { value: 'SECOND@' } });
  expect(resultIds()).toEqual([id(2)]);
  fireEvent.click(screen.getByRole('button', { name: '隐藏列表账号名' }));
  expect(resultIds()).toEqual([]);
  fireEvent.change(search, { target: { value: 'Other' } });
  expect(resultIds()).toEqual([id(2)]);
  fireEvent.change(search, { target: { value: id(2) } });
  expect(resultIds()).toEqual([]);
  fireEvent.change(search, { target: { value: '#2' } });
  expect(resultIds()).toEqual([id(2)]);
});
