import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from 'i18next';
import { i18nReady } from '../../i18n';
import { registryWorkbenchHref } from '../../lib/registryCheckinNavigation';
import AccountSettingsDialog from './AccountSettingsDialog';
import AccountProxyCell from './cells/AccountProxyCell';
import PluginAccountsPage from './PluginAccountsPage';
import * as api from './api';
import type { Account } from './types';

vi.mock('./api', () => ({
  getAccountDetailReadings: vi.fn().mockResolvedValue({ usage: null, bodyPhases: [], usageFields: null }),
  updateAccountConfig: vi.fn(),
  querySingleAccountUsage: vi.fn(),
  accountRpmPolicy: vi.fn(),
  accountUsageSchedule: vi.fn(),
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
  refreshLoginPrompts: vi.fn().mockResolvedValue([]),
  readCatalogSummary: vi.fn(),
  failureStatus: (error: unknown) => (error as { status?: number } | undefined)?.status,
  failureBlockers: () => [],
}));
vi.mock('./AccountRpmPolicy', () => ({ default: () => null }));
vi.mock('./AccountUsageSchedule', () => ({ default: () => null }));
vi.mock('../../components/plugins/PluginDetailLink', () => ({ default: () => null }));

const ACCOUNT_ID = '00000000-0000-4000-8000-000000000009';

function baseAccount(extra: Partial<Account> = {}): Account {
  return {
    id: ACCOUNT_ID,
    provider: 'demo',
    tenant_id: 'own',
    channel_id: 'ch-demo',
    label: '主力账号',
    group: null,
    revision: 5,
    generation: 1,
    status: 'active',
    email: 'user@example.com',
    identity: 'uid-9',
    credential: { present: true, version: 2, updated_at_ms: 1700000000000, expires_at_ms: null },
    source_lock: { id: 'plug', version: '1', target: 'wasm32-unknown-unknown', catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 10 },
    dispatch: { eligible: true, reason: 'eligible', tenant_id: 'own', account_id: ACCOUNT_ID, channel_id: 'ch-demo', provider: 'demo', generation: 1 },
    login_session: null,
    created_at_ms: 1,
    updated_at_ms: 2,
    ...extra,
  };
}

function LocationProbe(): JSX.Element {
  const loc = useLocation();
  return <div data-testid="loc">{loc.search}</div>;
}

beforeEach(async () => {
  await i18nReady;
  await i18n.changeLanguage('zh');
  vi.clearAllMocks();
  vi.mocked(api.getAccountDetailReadings).mockResolvedValue({ usage: null, bodyPhases: [], usageFields: null });
  vi.mocked(api.getUsageSnapshot).mockResolvedValue({ at: null, results: [] });
  vi.mocked(api.listAccountConnections).mockResolvedValue([]);
  vi.mocked(api.listAccountGroups).mockResolvedValue([]);
  vi.mocked(api.refreshLoginPrompts).mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
});

describe('Wave 6 Accounts parity fixes', () => {
  it('awaits onSaveEnabled with the fresh revision from updateAccountConfig and calls onSaved before onClose', async () => {
    const order: string[] = [];
    const updatedAccount = baseAccount({ revision: 6, maxConcurrent: 12 } as Partial<Account>);
    vi.mocked(api.updateAccountConfig).mockResolvedValueOnce(updatedAccount as never);
    const onSaveEnabled = vi.fn(async (acc: Account, enabled: boolean) => {
      order.push(`enabled:${acc.revision}:${enabled}`);
    });
    const onSaved = vi.fn((acc: Account) => {
      order.push(`saved:${acc.revision}`);
    });
    const onClose = vi.fn(() => {
      order.push('close');
    });

    render(
      <MemoryRouter>
        <AccountSettingsDialog
          account={baseAccount({ revision: 5 })}
          pending={false}
          onClose={onClose}
          onSaveMeta={vi.fn()}
          onSaveEnabled={onSaveEnabled}
          onSaved={onSaved}
          onLogin={vi.fn()}
          onRenew={vi.fn()}
          onRevoke={vi.fn()}
          onLinkCatalog={vi.fn()}
        />
      </MemoryRouter>,
    );

    fireEvent.change(screen.getByLabelText(/并发上限/), { target: { value: '12' } });
    fireEvent.click(screen.getByRole('switch', { name: '启用账号' }));
    fireEvent.click(screen.getByRole('button', { name: '保存账号信息' }));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(order).toEqual(['enabled:6:false', 'saved:6', 'close']);
  });

  it('renders missing account notice when account is null and missing=true', () => {
    render(
      <MemoryRouter>
        <AccountSettingsDialog
          account={null}
          missing
          pending={false}
          onClose={vi.fn()}
          onSaveMeta={vi.fn()}
          onLogin={vi.fn()}
          onRenew={vi.fn()}
          onRevoke={vi.fn()}
          onLinkCatalog={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('账号不存在，请刷新后重试。')).toBeTruthy();
  });

  it('opens AccountSettingsDialog from ?account=<id> deep-link and strips the param from URL', async () => {
    vi.mocked(api.listProviderAccounts).mockResolvedValueOnce({
      accounts: [baseAccount()],
      unsupported_plugins: [],
    } as never);

    render(
      <MemoryRouter initialEntries={[`/channels?tab=provider-accounts&account=${ACCOUNT_ID}`]}>
        <LocationProbe />
        <PluginAccountsPage />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('dialog')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('?tab=provider-accounts'));
  });

  it.each([
    ['matching', '', true],
    ['other tenant', '&tenant=other', false],
    ['other provider', '&provider=another', false],
    ['rotated credentials', '&generation=2', false],
    ['incomplete', '&generation=', false],
    ['ambiguous namespace', '&registry_account=' + ACCOUNT_ID, false],
  ])('opens only the matching registry row on return from check-in: %s', async (_name, override, allowed) => {
    const row = baseAccount();
    vi.mocked(api.listProviderAccounts).mockResolvedValueOnce({accounts:[row]});
    const url = new URL(registryWorkbenchHref(row), 'https://local.invalid');
    for (const [k, v] of new URLSearchParams(String(override))) url.searchParams.set(k, v);
    render(<MemoryRouter initialEntries={[url.pathname + url.search]}>
      <LocationProbe /><PluginAccountsPage />
    </MemoryRouter>);
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('?tab=provider-accounts'));
    expect(Boolean(screen.queryByRole('dialog'))).toBe(allowed);
    expect(api.runAccountAction).not.toHaveBeenCalled();
    expect(api.startLogin).not.toHaveBeenCalled();
  });

  it.each([['matched', ACCOUNT_ID, true], ['other row', '00000000-0000-4000-8000-000000000055', false]])(
    'resolves the legacy catalog return by verified enrollment and registry ID: %s', async (_label,id,allowed) => {
      const enrollment = '00000000-0000-4000-8000-0000000000bc';
      vi.mocked(api.listProviderAccounts).mockResolvedValueOnce({accounts:[baseAccount({pre_enroll_account_id:enrollment})]});
      render(<MemoryRouter initialEntries={['/channels?tab=provider-accounts&catalogAccount='+enrollment+'&providerAccount='+id]}>
        <LocationProbe /><PluginAccountsPage />
      </MemoryRouter>);
      await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('?tab=provider-accounts'));
      expect(Boolean(screen.queryByRole('dialog'))).toBe(allowed);
      expect(api.linkPrivateCatalog).not.toHaveBeenCalled();
    });
  it('renders proxy pool nodes (both prop-provided and lazy fetched) and saves selected pool_id', async () => {
    const onChangeProxy = vi.fn().mockResolvedValue(undefined);
    const poolAccount = baseAccount({ proxy: { mode: 'pool', pool_id: 'n-hk' } } as Partial<Account>);
    const { unmount } = render(
      <AccountProxyCell
        account={poolAccount}
        poolNodes={[
          { id: 'n-hk', name: '香港出口', enabled: true },
          { id: 'n-off', name: '已停用节点', enabled: false },
        ]}
        onChangeProxy={onChangeProxy}
      />,
    );

    const trigger = screen.getByRole('button', { name: '出网代理' });
    expect(trigger.textContent).toContain('香港出口');
    fireEvent.click(trigger);
    expect(screen.getByRole('menuitem', { name: /香港出口/ })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /已停用节点/ })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: '自动分配' }));
    await waitFor(() => expect(onChangeProxy).toHaveBeenCalledWith(poolAccount, { mode: 'pool', pool_id: null }));
    unmount();

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ items: [{ id: 'n-jp', name: '东京节点', enabled: true }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    try {
      const directAccount = baseAccount({ proxy: null } as Partial<Account>);
      render(<AccountProxyCell account={directAccount} onChangeProxy={onChangeProxy} />);
      // Must NOT fetch on mount
      expect(fetchSpy).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: '出网代理' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: '东京节点' }));
      await waitFor(() => expect(onChangeProxy).toHaveBeenCalledWith(directAccount, { mode: 'pool', pool_id: 'n-jp' }));
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
