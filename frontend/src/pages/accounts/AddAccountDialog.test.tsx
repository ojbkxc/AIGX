import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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

afterEach(() => { vi.clearAllMocks(); });

describe('AddAccountDialog (installed plugins picker)', () => {
  it('lists installed provider plugins with counts, supports segment + search, and disables plugins without source evidence', async () => {
    const providers = [
      provider({ provider: 'codearts', label: 'CodeArts', family: 'agent' }),
      provider({ provider: 'wb-web', label: 'WB Web', family: 'web', sourceLocks: [] }),
    ];
    vi.mocked(api.listCreateProviders).mockResolvedValue(providers);
    render(<AddAccountDialog open accounts={[account('codearts')]} onClose={() => {}} onCreated={() => {}} />);
    expect(await screen.findByRole('button', { name: /CodeArts/ })).toBeTruthy();
    expect(screen.getByText(/已有 \{\{n\}\} 个账号/)).toBeTruthy();
    expect(screen.getByText(/暂无账号/)).toBeTruthy();
    const disabled = screen.getByRole('button', { name: /WB Web/ }) as HTMLButtonElement;
    expect(disabled.disabled).toBe(true);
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

  it('never mentions channels; creating posts the installed-plugin provider contract', async () => {
    const lockA = lock('codearts');
    vi.mocked(api.listCreateProviders).mockResolvedValue([provider({ provider: 'codearts', label: 'CodeArts', sourceLocks: [lockA] })]);
    vi.mocked(api.createProviderAccount).mockResolvedValue(account('codearts'));
    const onCreated = vi.fn();
    render(<AddAccountDialog open accounts={[]} onClose={() => {}} onCreated={onCreated} />);
    fireEvent.click(await screen.findByRole('button', { name: /CodeArts/ }));
    expect(screen.queryByText(/渠道/)).toBeNull();
    expect(screen.getByText(/原包来源/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '创建账号' }));
    await waitFor(() => expect(api.createProviderAccount).toHaveBeenCalled());
    const input = vi.mocked(api.createProviderAccount).mock.calls[0][1];
    expect(input).toMatchObject({ provider: 'codearts', lock: lockA, tenant: '' });
    expect(input.preEnrollment).toBeUndefined();
    expect(onCreated).toHaveBeenCalledWith('账号已创建，尚未完成授权登录。');
  });

  it('shows the pre-enrollment select only when the plugin has a matching unlinked pre-enrollment', async () => {
    const lockA = lock('codearts');
    const match = pre(1, lockA);
    vi.mocked(api.listCreateProviders).mockResolvedValue([provider({ provider: 'codearts', sourceLocks: [lockA], preEnrollments: [match] })]);
    vi.mocked(api.createProviderAccount).mockResolvedValue(account('codearts'));
    render(<AddAccountDialog open accounts={[]} onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /codearts/ }));
    fireEvent.change(screen.getByLabelText('模型目录预登记（可选）'), { target: { value: match.id } });
    fireEvent.click(screen.getByRole('button', { name: '创建账号' }));
    await waitFor(() => expect(api.createProviderAccount).toHaveBeenCalled());
    expect(vi.mocked(api.createProviderAccount).mock.calls[0][1].preEnrollment?.id).toBe(match.id);
  });

  it('explains when no provider plugins are installed and when loading fails', async () => {
    vi.mocked(api.listCreateProviders).mockResolvedValue([]);
    const { unmount } = render(<AddAccountDialog open accounts={[]} onClose={() => {}} onCreated={() => {}} />);
    expect(await screen.findByText('暂无已安装的提供商插件。')).toBeTruthy();
    expect(screen.getByRole('link', { name: '前往插件页安装' }).getAttribute('href')).toBe('/plugins');
    unmount();
    vi.mocked(api.listCreateProviders).mockRejectedValue(new Error('boom'));
    render(<AddAccountDialog open accounts={[]} onClose={() => {}} onCreated={() => {}} />);
    expect(await screen.findByText('无法读取已安装的提供商插件。')).toBeTruthy();
  });
});
