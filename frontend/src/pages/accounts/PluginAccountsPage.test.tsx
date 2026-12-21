import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh' } }) }));
vi.mock('./api', () => ({
  listProviderAccounts: vi.fn(),
  discoverLoginMethods: vi.fn(),
  startLogin: vi.fn(),
  importCredential: vi.fn(),
  runAccountAction: vi.fn(),
  linkPrivateCatalog: vi.fn(),
  stepSession: vi.fn(),
  cancelSession: vi.fn(),
  loadCreateOptions: vi.fn(() => new Promise(() => {})),
  createProviderAccount: vi.fn(),
  failureStatus: (error: unknown) => (error as { status?: number } | undefined)?.status,
  failureBlockers: () => [],
}));
vi.mock('../../components/plugins/PluginDetailLink', () => ({ default: () => null }));

import * as api from './api';
import PluginAccountsPage from './PluginAccountsPage';

const sha = 'a'.repeat(64);
const account = (id: string, provider: string, status: string) => ({
  id, tenant_id: 'default', channel_id: 'codearts-cn', provider,
  source_lock: { id: 'agent2api-wasm-codearts', version: '0.1.0', target: 'wasm32-unknown-unknown', catalog_sha256: sha, archive_sha256: sha, archive_bytes: 1024 },
  revision: 1, generation: 1, status,
  credential: { present: status === 'active', version: status === 'active' ? 1 : null, updated_at_ms: status === 'active' ? 1 : null, expires_at_ms: null },
  dispatch: { eligible: status === 'active', reason: status === 'active' ? 'eligible' : 'login_pending', tenant_id: 'default', account_id: id, channel_id: 'codearts-cn', provider, generation: 1 },
  login_session: null, created_at_ms: 1, updated_at_ms: 2,
});
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

afterEach(() => { vi.clearAllMocks(); });

describe('PluginAccountsPage', () => {
  it('loads accounts, groups by provider and filters via rail + search', async () => {
    (api.listProviderAccounts as ReturnType<typeof vi.fn>).mockResolvedValue({
      accounts: [account(id(1), 'WB', 'active'), account(id(2), 'CodeArts', 'disabled')],
    });
    render(<PluginAccountsPage />);
    await waitFor(() => expect(screen.getByRole('heading', { name: /CodeArts/ })).toBeTruthy());
    expect(screen.getByRole('heading', { name: /WB/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /WB/ }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: /CodeArts/ })).toBeNull());
    fireEvent.change(screen.getByLabelText('搜索账号'), { target: { value: 'nothing' } });
    expect(await screen.findByText('没有匹配当前筛选的账号。')).toBeTruthy();
  });

  it('shows disabled + error states without fabricating data', async () => {
    (api.listProviderAccounts as ReturnType<typeof vi.fn>).mockRejectedValue(Object.assign(new Error('x'), { status: 503 }));
    const { unmount } = render(<PluginAccountsPage />);
    expect(await screen.findByText('当前部署未启用本地插件账号保管。')).toBeTruthy();
    unmount();
    (api.listProviderAccounts as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('boom'));
    render(<PluginAccountsPage />);
    expect(await screen.findByText('无法读取插件账号。')).toBeTruthy();
  });

  it('empty list explains 暂无 and offers 添加账号 (opens dialog which fetches options)', async () => {
    (api.listProviderAccounts as ReturnType<typeof vi.fn>).mockResolvedValue({ accounts: [] });
    render(<PluginAccountsPage />);
    expect(await screen.findByText('暂无插件上游账号。')).toBeTruthy();
    const buttons = screen.getAllByRole('button', { name: '添加账号' });
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(api.loadCreateOptions).toHaveBeenCalled());
  });
});
