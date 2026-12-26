import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key) }),
}));
vi.mock('./api', () => ({
  listCreateProviders: vi.fn(),
  createProviderAccount: vi.fn(),
}));

import * as api from './api';
import AddAccountDialog from './AddAccountDialog';
import type { Account, PreEnrollment, ProviderOption } from './types';

const sha = 'a'.repeat(64);
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const lock = (id: string, version = '0.1.0') => ({
  id, version, target: 'wasm32-unknown-unknown', catalog_sha256: sha, archive_sha256: sha, archive_bytes: 1024,
});
const pre = (n: number, sourceLock: ReturnType<typeof lock>): PreEnrollment => ({
  id: uuid(n), instance_id: uuid(999), revision: 1, status: 'pre_enrolled', source_lock: sourceLock, runtime_authorized: false,
});
const provider = (over: Partial<ProviderOption> & { provider: string }): ProviderOption => ({
  label: over.provider, version: '1.0.0', family: 'agent', sourceLocks: [lock(over.provider)], preEnrollments: [],
  ...over,
});
const account = (providerId: string): Account => ({
  id: uuid(500), tenant_id: 'default', channel_id: 'legacy-channel', provider: providerId,
  source_lock: lock(providerId), revision: 1, generation: 1, status: 'active',
  credential: { present: true, version: 1, updated_at_ms: 1, expires_at_ms: null },
  dispatch: { eligible: true, reason: 'eligible', tenant_id: 'default', account_id: uuid(500), channel_id: 'legacy-channel', provider: providerId, generation: 1 },
  login_session: null, created_at_ms: 1, updated_at_ms: 2,
});

const wrap = (ui: JSX.Element) => <MemoryRouter>{ui}</MemoryRouter>;
afterEach(() => { vi.clearAllMocks(); });

describe('AddAccountDialog (installed plugins picker)', () => {
  it('lists installed provider plugins with counts, supports segment + search, and disables plugins without source evidence', async () => {
    const providers = [
      provider({ provider: 'codearts', label: 'CodeArts', family: 'agent' }),
      provider({ provider: 'wb-web', label: 'WB Web', family: 'web', sourceLocks: [] }),
    ];
    vi.mocked(api.listCreateProviders).mockResolvedValue(providers);
    render(wrap(<AddAccountDialog open accounts={[account('codearts')]} onClose={() => {}} onCreated={() => {}} />));
    const codeArts = await screen.findByRole('button', { name: /CodeArts/ });
    // 卡片对齐 A2A：图标 + 友好名 + 账号数（provider id / 版本收进 title，不再单占一行）
    expect(codeArts.querySelector('.pa-card-logo img')?.getAttribute('src')).toBe('/providers/codearts.png');
    expect(codeArts.textContent).not.toContain('codearts · 1.0.0');
    expect(codeArts.getAttribute('title')).toContain('1.0.0');
    expect(codeArts.textContent).toContain('{{n}} 个账号');
    expect(codeArts.textContent).toContain('"n":1');
    expect(codeArts.querySelector('.pa-card-go')?.textContent).toBe('›');
    const disabled = screen.getByRole('button', { name: /WB Web/ }) as HTMLButtonElement;
    expect(disabled.disabled).toBe(true);
    // 未收录图标：首字母徽章；暂无账号 + 无原包来源诚实提示
    expect(disabled.querySelector('.pa-card-logo')?.textContent).toBe('W');
    expect(disabled.textContent).toContain('还没有账号');
    expect(disabled.textContent).toContain('无已记录的原包来源');
    // segment filter: Web shows only the web plugin, Agent only the agent plugin
    fireEvent.click(screen.getByRole('button', { name: /^Web/ }));
    expect(screen.queryByRole('button', { name: /CodeArts/ })).toBeNull();
    expect(screen.getByRole('button', { name: /WB Web/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^全部/ }));
    fireEvent.change(screen.getByLabelText('搜索提供商'), { target: { value: 'code' } });
    expect(screen.getByRole('button', { name: /CodeArts/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /WB Web/ })).toBeNull();
  });

  it('keeps native API navigation distinct, clears search and restores focus when backing out', async () => {
    vi.mocked(api.listCreateProviders).mockResolvedValue([
      provider({ provider: 'codearts', label: 'CodeArts' }), provider({ provider: 'web-p', label: 'Web P', family: 'web' }),
    ]);
    render(wrap(<AddAccountDialog open accounts={[]} onClose={vi.fn()} onCreated={vi.fn()} />));
    const picker = await screen.findByRole('region', { name: '选择提供商' });
    expect(picker.querySelectorAll('.pa-cards:not(.pa-native-cards) li')).toHaveLength(2);
    const native = screen.getByRole('link', { name: '已建 API：管理供应商' });
    expect(native.getAttribute('href')).toBe('/channels?tab=providers');
    expect(picker.contains(native)).toBe(false);
    expect(screen.getByRole('link', {name:'API 模板：新建供应商'}).getAttribute('href')).toBe('/channels?tab=providers&intent=choose-template');
    const search = screen.getByRole('searchbox', { name: '搜索提供商' });
    fireEvent.change(search, { target: { value: 'no-match' } });
    expect(screen.getByText('没有匹配的提供商')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(document.activeElement).toBe(search);
    fireEvent.click(screen.getByRole('button', { name: /CodeArts/ }));
    expect(screen.queryByRole('link', { name: '已建 API：管理供应商' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '更换提供商' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /CodeArts/ }));
    expect(api.createProviderAccount).not.toHaveBeenCalled();
  });

  it('retains a same-provider draft but never transfers its identity or config to another plugin', async () => {
    vi.mocked(api.listCreateProviders).mockResolvedValue([
      provider({ provider: 'one', label: 'Provider One' }),
      provider({ provider: 'two', label: 'Provider Two' }),
    ]);
    vi.mocked(api.createProviderAccount).mockResolvedValueOnce(account('two'));
    render(wrap(<AddAccountDialog open accounts={[]} onClose={vi.fn()} onCreated={vi.fn()} />));
    fireEvent.click(await screen.findByRole('button', { name: /Provider One/ }));
    const tenant = () => screen.getByLabelText('租户标识（可选）') as HTMLInputElement;
    const label = () => screen.getByLabelText(/备注名（可选/) as HTMLInputElement;
    const group = () => screen.getByLabelText(/自定义分组（可选/) as HTMLInputElement;
    fireEvent.change(tenant(), { target: { value: 'tenant-one' } });
    fireEvent.change(label(), { target: { value: 'first account' } });
    fireEvent.change(group(), { target: { value: 'group-one' } });
    fireEvent.click(screen.getByRole('tab', { name: /^转发行为/ }));
    fireEvent.change(screen.getByLabelText('并发上限'), { target: { value: '8' } });
    fireEvent.click(screen.getByRole('button', { name: '更换提供商' }));
    fireEvent.click(screen.getByRole('button', { name: /Provider One/ }));
    expect(tenant().value).toBe('tenant-one');
    fireEvent.click(screen.getByRole('tab', { name: /^转发行为/ }));
    expect((screen.getByLabelText('并发上限') as HTMLInputElement).value).toBe('8');
    fireEvent.click(screen.getByRole('button', { name: '更换提供商' }));
    fireEvent.click(screen.getByRole('button', { name: /Provider Two/ }));
    expect([tenant().value, label().value, group().value]).toEqual(['', '', '']);
    fireEvent.click(screen.getByRole('tab', { name: /^转发行为/ }));
    expect((screen.getByLabelText('并发上限') as HTMLInputElement).value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: '创建账号' }));
    await waitFor(() => expect(api.createProviderAccount).toHaveBeenCalledTimes(1));
    const input = vi.mocked(api.createProviderAccount).mock.calls[0]![1];
    expect(input).toMatchObject({ provider: 'two', tenant: '' });
    expect(input).not.toHaveProperty('label');
    expect(input).not.toHaveProperty('group');
  });

  it('keeps cross-category search and opens the selected native API preset as an unsaved draft', async () => {
    vi.mocked(api.listCreateProviders).mockResolvedValue([provider({provider:'codearts'})]);
    render(wrap(<AddAccountDialog open accounts={[]} onClose={vi.fn()} onCreated={vi.fn()} />));
    fireEvent.click(await screen.findByRole('button',{name:/^Web/}));
    const search = screen.getByRole('searchbox');
    fireEvent.change(search,{target:{value:'Gemini'}});
    fireEvent.click(screen.getByRole('button',{name:'看全部匹配'}));
    expect((search as HTMLInputElement).value).toBe('Gemini');
    expect(screen.getByRole('link',{name:/Google Gemini/}).getAttribute('href')).toBe('/channels?tab=providers&intent=choose-template&preset=google-gemini');
    expect(screen.queryByRole('button',{name:/codearts/})).toBeNull();
    expect(api.createProviderAccount).not.toHaveBeenCalled();
  });

  it('never mentions channels; creating posts the installed-plugin provider contract', async () => {
    const lockA = lock('codearts');
    vi.mocked(api.listCreateProviders).mockResolvedValue([provider({ provider: 'codearts', label: 'CodeArts', sourceLocks: [lockA] })]);
    vi.mocked(api.createProviderAccount).mockResolvedValue(account('codearts'));
    const onCreated = vi.fn();
    render(wrap(<AddAccountDialog open accounts={[]} onClose={() => {}} onCreated={onCreated} />));
    fireEvent.click(await screen.findByRole('button', { name: /CodeArts/ }));
    // 第二步头部：provider mark + 「添加 {name} 账号」标题；返回按钮对齐 A2A「更换提供商」
    const heading = screen.getByRole('heading', { name: /添加 \{\{name\}\} 账号/ });
    expect(heading.textContent).toContain('CodeArts');
    expect(heading.querySelector('.pa-head-mark img')?.getAttribute('src')).toBe('/providers/codearts.png');
    expect(screen.getByRole('button', { name: '更换提供商' })).toBeTruthy();
    expect(screen.queryByText(/渠道/)).toBeNull();
    fireEvent.change(screen.getByLabelText(/备注名（可选/), {target:{value:' Team A '}});
    fireEvent.change(screen.getByLabelText(/自定义分组（可选/), {target:{value:' Alpha '}});
    expect(screen.getByText(/原包来源/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '创建账号' }));
    await waitFor(() => expect(api.createProviderAccount).toHaveBeenCalled());
    const input = vi.mocked(api.createProviderAccount).mock.calls[0][1];
    expect(input).toMatchObject({ provider: 'codearts', lock: lockA, tenant: '', label: 'Team A', group: 'Alpha' });
    expect(input.preEnrollment).toBeUndefined();
    expect(onCreated).toHaveBeenCalledWith('账号已创建，尚未完成授权登录。');
  });

  it('hands the pinned created account to the sign-in step once; rendering that step cannot create another', async () => {
    const item = provider({ provider: 'codearts' });
    const receipt = account('codearts');
    vi.mocked(api.listCreateProviders).mockResolvedValue([item]);
    vi.mocked(api.createProviderAccount).mockResolvedValue(receipt);
    const onContinueLogin = vi.fn();
    const props = { open: true, accounts: [], onClose: vi.fn(), onCreated: vi.fn(), onContinueLogin, onLinkCatalog: vi.fn() };
    const { rerender } = render(wrap(<AddAccountDialog {...props} />));
    fireEvent.click(await screen.findByRole('button', { name: /codearts/ }));
    const create = screen.getByRole('button', { name: '创建账号' });
    fireEvent.click(create);
    fireEvent.click(create);
    await waitFor(() => expect(onContinueLogin).toHaveBeenCalledWith(receipt));
    rerender(wrap(<AddAccountDialog {...props} authorization={{
      accountId: receipt.id, busy: false, notice: '', panel: <p>fixture method picker</p>,
    }} />));
    expect(screen.getByText('fixture method picker')).toBeTruthy();
    expect(screen.queryByRole('link', {name:'查看签到详情'})).toBeNull();
    expect(screen.queryByRole('link', {name:'打开模型管理（新窗口）'})).toBeNull();
    expect(screen.getByText(receipt.id)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '创建账号' })).toBeNull();
    expect(api.createProviderAccount).toHaveBeenCalledTimes(1);
    expect(props.onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('tab', { name:'模型目录' }));
    expect(screen.queryByRole('button',{ name:'创建并关联模型目录' })).toBeNull();
    const latest = { ...receipt, revision:2 };
    const view = (accounts: Account[]) => wrap(<AddAccountDialog {...props} accounts={accounts}
      authorization={{ accountId:receipt.id, busy:false, notice:'', panel:<p>fixture method picker</p> }} />);
    rerender(view([{...latest,tenant_id:'other'}]));
    expect(screen.queryByRole('link', {name:'查看签到详情'})).toBeNull();
    expect(screen.queryByRole('link', {name:'打开模型管理（新窗口）'})).toBeNull();
    rerender(view([{...latest,generation:2}]));
    expect(screen.queryByRole('link', {name:'查看签到详情'})).toBeNull();
    expect(screen.queryByRole('link', {name:'打开模型管理（新窗口）'})).toBeNull();
    rerender(view([latest]));
    const checkin = screen.getByRole('link', {name:'查看签到详情'});
    expect(checkin.getAttribute('href')).toBe('/channels/checkins?registry_account='+receipt.id+'&tenant=default&provider=codearts&generation=1');
    expect(checkin.getAttribute('target')).toBe('_blank');
    const models = screen.getByRole('link', {name:'打开模型管理（新窗口）'});
    expect(models.getAttribute('href')).toBe('/model-manage?tab=review&registry_account='+receipt.id+'&tenant=default&provider=codearts&generation=1');
    expect(models.getAttribute('target')).toBe('_blank');
    fireEvent.click(screen.getByRole('button',{ name:'创建并关联模型目录' }));
    expect(props.onLinkCatalog).toHaveBeenCalledWith(latest);
    rerender(view([{...latest, revision:3, pre_enroll_account_id:uuid(35)}]));
    expect(screen.getByRole('link',{ name:'查看审核模型' }).getAttribute('href')).toBe(
      '/model-manage?tab=review&registry_account='+receipt.id+'&tenant=default&provider=codearts&generation=1&catalog_account='+uuid(35));
    expect(api.createProviderAccount).toHaveBeenCalledTimes(1);
  });

  it('does not offer sign-in for a receipt that differs from the selected package source', async () => {
    vi.mocked(api.listCreateProviders).mockResolvedValue([provider({ provider: 'codearts' })]);
    vi.mocked(api.createProviderAccount).mockResolvedValue({ ...account('codearts'), source_lock: lock('other') });
    const onContinueLogin = vi.fn();
    const onClose = vi.fn();
    render(wrap(<AddAccountDialog open accounts={[]} onCreated={vi.fn()} onContinueLogin={onContinueLogin} onClose={onClose} />));
    fireEvent.click(await screen.findByRole('button', { name: /codearts/ }));
    fireEvent.click(screen.getByRole('button', { name: '创建账号' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onContinueLogin).not.toHaveBeenCalled();
  });

  it('shows the pre-enrollment select only when the plugin has a matching unlinked pre-enrollment', async () => {
    const lockA = lock('codearts');
    const match = pre(1, lockA);
    vi.mocked(api.listCreateProviders).mockResolvedValue([provider({ provider: 'codearts', sourceLocks: [lockA], preEnrollments: [match] })]);
    vi.mocked(api.createProviderAccount).mockResolvedValue(account('codearts'));
    render(wrap(<AddAccountDialog open accounts={[]} onClose={() => {}} onCreated={() => {}} />));
    fireEvent.click(await screen.findByRole('button', { name: /codearts/ }));
    fireEvent.click(screen.getByRole('tab', {name:'模型目录'}));
    fireEvent.change(screen.getByLabelText('模型目录预登记（可选）'), { target: { value: match.id } });
    // 修改租户不清空已选预登记（只在来源确实不匹配时才清）
    fireEvent.click(screen.getByRole('tab', {name:'基本设置'}));
    fireEvent.change(screen.getByLabelText('租户标识（可选）'), { target: { value: 'tenant-x' } });
    expect((screen.getByLabelText('模型目录预登记（可选）') as HTMLSelectElement).value).toBe(match.id);
    fireEvent.click(screen.getByRole('button', { name: '创建账号' }));
    await waitFor(() => expect(api.createProviderAccount).toHaveBeenCalled());
    const input = vi.mocked(api.createProviderAccount).mock.calls[0][1];
    expect(input.tenant).toBe('tenant-x');
    expect(input.preEnrollment?.id).toBe(match.id);
  });

  it('falls back to provider id and initial mark when no icon is known, and clears pre-enrollment only when the source lock changes', async () => {
    const lockA = lock('agent2api-wasm-codearts', '0.1.0');
    const lockB = lock('agent2api-wasm-codearts', '0.2.0');
    const matchA = pre(1, lockA);
    const matchB = pre(2, lockB);
    vi.mocked(api.listCreateProviders).mockResolvedValue([
      provider({
        provider: 'agent2api-wasm-codearts', label: undefined, version: '0.2.0',
        sourceLocks: [lockA, lockB], preEnrollments: [matchA, matchB],
      }),
      provider({ provider: 'agent2api-wasm-unknown', label: 'Unknown' }),
      provider({ provider: 'agent2api-wasm-blank', label: '   ' }),
    ]);
    render(wrap(<AddAccountDialog open accounts={[]} onClose={() => {}} onCreated={() => {}} />));
    const unknown = await screen.findByRole('button', { name: /Unknown/ });
    expect(unknown.querySelector('.pa-card-logo')?.textContent).toBe('U');
    // 空/纯空白 label 回退 provider id：卡片主标题、首字母徽章、搜索与第二步标题都正常
    const blank = screen.getByRole('button', { name: /agent2api-wasm-blank/ });
    expect(blank.querySelector('.pa-card-name')?.textContent).toBe('agent2api-wasm-blank');
    expect(blank.querySelector('.pa-card-logo')?.textContent).toBe('A');
    fireEvent.change(screen.getByLabelText('搜索提供商'), { target: { value: 'blank' } });
    expect(screen.getByRole('button', { name: /agent2api-wasm-blank/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /agent2api-wasm-codearts/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('搜索提供商'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /agent2api-wasm-blank/ }));
    const blankHeading = screen.getByRole('heading', { name: /添加 \{\{name\}\} 账号/ });
    expect(blankHeading.textContent).toContain('agent2api-wasm-blank');
    expect(blankHeading.querySelector('.pa-head-mark')?.textContent).toBe('A');
    fireEvent.click(screen.getByRole('button', { name: '更换提供商' }));
    const card = screen.getByRole('button', { name: /agent2api-wasm-codearts/ });
    // 前缀归一后仍出真实图标；有 label 优先 label，缺省回退 provider id
    expect(card.querySelector('.pa-card-logo img')?.getAttribute('src')).toBe('/providers/codearts.png');
    expect(card.querySelector('.pa-card-name')?.textContent).toBe('agent2api-wasm-codearts');
    fireEvent.click(card);
    expect(screen.getByRole('heading', { name: /添加 \{\{name\}\} 账号/ }).textContent)
      .toContain('agent2api-wasm-codearts');
    fireEvent.change(screen.getByLabelText('已记录的原包来源'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('tab', {name:'模型目录'}));
    fireEvent.change(screen.getByLabelText('模型目录预登记（可选）'), { target: { value: matchA.id } });
    fireEvent.click(screen.getByRole('tab', {name:'基本设置'}));
    fireEvent.change(screen.getByLabelText('租户标识（可选）'), { target: { value: 't1' } });
    expect((screen.getByLabelText('模型目录预登记（可选）') as HTMLSelectElement).value).toBe(matchA.id);
    fireEvent.change(screen.getByLabelText('已记录的原包来源'), { target: { value: '1' } });
    expect((screen.getByLabelText('模型目录预登记（可选）') as HTMLSelectElement).value).toBe('');
  });

  it('explains when no provider plugins are installed and when loading fails', async () => {
    vi.mocked(api.listCreateProviders).mockResolvedValue([]);
    const { unmount } = render(wrap(<AddAccountDialog open accounts={[]} onClose={() => {}} onCreated={() => {}} />));
    expect(await screen.findByText('暂无已安装的提供商插件。')).toBeTruthy();
    expect(screen.getByRole('link', { name: '前往插件页安装' }).getAttribute('href')).toBe('/plugins');
    unmount();
    vi.mocked(api.listCreateProviders).mockRejectedValue(new Error('boom'));
    render(wrap(<AddAccountDialog open accounts={[]} onClose={() => {}} onCreated={() => {}} />));
    expect(await screen.findByText('无法读取已安装的提供商插件。')).toBeTruthy();
    expect(screen.getByRole('link', {name:'已建 API：管理供应商'})).toBeTruthy();
  });

  it('previews the plugin-declared login fields on step two, read-only and only for that provider', async () => {
    vi.mocked(api.listCreateProviders).mockResolvedValue([
      provider({ provider: 'codearts', label: 'CodeArts' }),
      provider({ provider: 'other', label: 'Other' }),
    ]);
    const declaredLogin = {
      provider: 'codearts', sourceLock: lock('codearts'),
      methods: [{
        kind: 'api' as const, label: 'API 令牌', availability: 'available' as const,
        fields: [{
          key: 'token', label: '访问令牌', placeholder: '粘贴令牌', secret: true, required: true,
        }],
        needsInput: true,
      }],
    };
    render(wrap(<AddAccountDialog open accounts={[]} onClose={() => {}} onCreated={() => {}}
      declaredLogin={declaredLogin} />));
    // 第一步不显示预览
    await screen.findByRole('button', { name: /CodeArts/ });
    expect(screen.queryByRole('region', { name: '该插件声明的登录字段' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /CodeArts/ }));
    const region = screen.getByRole('region', { name: '该插件声明的登录字段' });
    expect(region.textContent).toContain('访问令牌');
    // 只读：预览不提供输入框（值只能在真正的授权面板里填）
    expect(region.querySelectorAll('input')).toHaveLength(0);
    // 换一家：声明不属于该 provider → 退回「读不到」，不张冠李戴
    fireEvent.click(screen.getByRole('button', { name: '更换提供商' }));
    fireEvent.click(screen.getByRole('button', { name: /Other/ }));
    const other = screen.getByRole('region', { name: '该插件声明的登录字段' });
    expect(other.textContent).not.toContain('访问令牌');
    expect(other.textContent).toContain('暂时读不到该插件的登录声明');
  });
});
