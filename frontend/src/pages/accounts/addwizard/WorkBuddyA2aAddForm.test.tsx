import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { Account, ProviderOption } from '../types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      if (!vars) return key;
      return key.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k] ?? ''));
    },
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api');
  return {
    ...actual,
    listCreateProviders: vi.fn(),
    createProviderAccount: vi.fn(),
    discoverProviderLoginMethods: vi.fn(),
    importCredential: vi.fn(),
    startLogin: vi.fn(),
    updateAccountConfig: vi.fn(),
    batchImportCredentialBundle: vi.fn(),
  };
});

import * as api from '../api';
import AddAccountDialog from '../AddAccountDialog';

const sha = 'a'.repeat(64);
const lock = {
  id: 'agent2api-wasm-workbuddy',
  version: '1.0.0',
  target: 'wasm32-unknown-unknown',
  catalog_sha256: sha,
  archive_sha256: 'b'.repeat(64),
  archive_bytes: 1024,
};

const wbProvider: ProviderOption = {
  provider: 'workbuddy',
  label: 'WorkBuddy 国内版',
  family: 'agent',
  version: '1.0.0',
  sourceLocks: [lock],
  preEnrollments: [],
};

const createdAccount: Account = {
  id: '11111111-1111-4111-8111-111111111111',
  tenant_id: 'default',
  channel_id: 'plugin:workbuddy',
  provider: 'workbuddy',
  pre_enroll_account_id: null,
  status: 'pending_login',
  revision: 1,
  generation: 1,
  source_lock: lock,
  credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null },
  login_session: null,
  created_at_ms: 1000,
  updated_at_ms: 1000,
  dispatch: {
    eligible: false,
    reason: 'pending_login',
    tenant_id: 'default',
    account_id: '11111111-1111-4111-8111-111111111111',
    provider: 'workbuddy',
    generation: 1,
  },
};

function renderWorkBuddy() {
  const onClose = vi.fn();
  const onCreated = vi.fn();
  const onContinueLogin = vi.fn();
  render(
    <MemoryRouter>
      <AddAccountDialog
        open
        accounts={[]}
        onClose={onClose}
        onCreated={onCreated}
        onContinueLogin={onContinueLogin}
      />
    </MemoryRouter>,
  );
  return { onClose, onCreated, onContinueLogin };
}

describe('WorkBuddy CN 1:1 A2A AddAccountDialog', () => {
  it('renders exact A2A 2-column macOS Settings shell and 3 WorkBuddy login modes', async () => {
    vi.mocked(api.listCreateProviders).mockResolvedValue([wbProvider]);
    vi.mocked(api.discoverProviderLoginMethods).mockResolvedValue({
      provider: 'workbuddy',
      hasInstalledPlugin: true,
      methods: [],
      unavailableReason: 'legacy_login_fallback',
    });

    renderWorkBuddy();
    fireEvent.click(await screen.findByRole('button', { name: /WorkBuddy 国内版/ }));

    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelector('.pa-a2a-settings-dialog')).toBeTruthy();

    // Left A2A 6-pane vertical rail
    expect(within(dialog).getByText('添加设置')).toBeTruthy();
    for (const tabName of ['登录与凭证', '模型列表', '转发行为', '查询设置', '限制器', '网络']) {
      expect(within(dialog).getByRole('tab', { name: tabName })).toBeTruthy();
    }
    expect(within(dialog).getByText('必填项与凭证')).toBeTruthy();

    // WorkBuddy 3-method segmented switcher
    const methods = await within(dialog).findByRole('group', { name: '添加方式' });
    expect(within(methods).getByRole('button', { name: '网页登录' })).toBeTruthy();
    expect(within(methods).getByRole('button', { name: '导入凭证文件' })).toBeTruthy();
    expect(within(methods).getByRole('button', { name: '导入桌面端登录态' })).toBeTruthy();

    // External link box + remark card + security line
    expect(within(dialog).getByLabelText('授权链接')).toBeTruthy();
    expect(within(dialog).getByText('不自动打开浏览器，仅生成链接')).toBeTruthy();
    expect(within(dialog).getByText('账号备注')).toBeTruthy();
    expect(within(dialog).getByText('凭证仅用于当前账号的登录和保存')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: '更换提供商' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: '打开网页登录' })).toBeTruthy();

    // Switch to file import mode and verify A2A path help + JSON validation
    fireEvent.click(within(methods).getByRole('button', { name: '导入凭证文件' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '凭证文件在哪？' }));
    expect(within(dialog).getByRole('note').textContent).toContain('CodeBuddyExtension');

    // Switch to desktop import mode and verify local environment notice
    fireEvent.click(within(methods).getByRole('button', { name: '导入桌面端登录态' }));
    expect(within(dialog).getByText('需要网关本机环境')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: '从本机导入桌面端登录态' })).toBeTruthy();
  });

  it('imports a valid WorkBuddy .info JSON credential and warns when file edition differs', async () => {
    vi.mocked(api.listCreateProviders).mockResolvedValue([wbProvider]);
    vi.mocked(api.discoverProviderLoginMethods).mockResolvedValue({
      provider: 'workbuddy',
      hasInstalledPlugin: true,
      methods: [],
      unavailableReason: 'legacy_login_fallback',
    });
    vi.mocked(api.createProviderAccount).mockResolvedValue(createdAccount);
    vi.mocked(api.importCredential).mockResolvedValue({ ...createdAccount, status: 'active' });

    const { onClose, onCreated } = renderWorkBuddy();
    fireEvent.click(await screen.findByRole('button', { name: /WorkBuddy 国内版/ }));

    const dialog = screen.getByRole('dialog');
    const methods = await within(dialog).findByRole('group', { name: '添加方式' });
    fireEvent.click(within(methods).getByRole('button', { name: '导入凭证文件' }));

    const json = JSON.stringify({
      auth: { accessToken: 'tok-abc', domain: 'workbuddy.ai' },
      account: { uid: 'uid-123' },
    });
    fireEvent.change(within(dialog).getByLabelText('凭证文件或 JSON 内容'), { target: { value: json } });
    expect(await within(dialog).findByText('检测到版本差异')).toBeTruthy();

    fireEvent.change(within(dialog).getByPlaceholderText('可选，留空使用账号昵称'), { target: { value: '主号' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '导入并添加' }));

    await waitFor(() => expect(api.importCredential).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.importCredential).mock.calls[0][2]).toMatchObject({
      source: 'file',
      authFileContent: json,
    });
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('retries discovery instead of creating an account or starting implicit web login on a transient error', async () => {
    vi.clearAllMocks();
    vi.mocked(api.listCreateProviders).mockResolvedValue([wbProvider]);
    vi.mocked(api.discoverProviderLoginMethods).mockRejectedValueOnce(new Error('503')).mockResolvedValue({
      provider: 'workbuddy', hasInstalledPlugin: true, methods: [],
    });
    renderWorkBuddy();
    fireEvent.click(await screen.findByRole('button', { name: /WorkBuddy 国内版/ }));
    fireEvent.click(await screen.findByRole('button', { name: '打开网页登录' }));
    await waitFor(() => expect(api.discoverProviderLoginMethods).toHaveBeenCalledTimes(2));
    fireEvent.click(await screen.findByRole('button', { name: '打开网页登录' }));
    expect(api.startLogin).not.toHaveBeenCalled();
    expect(api.createProviderAccount).not.toHaveBeenCalled();
  });

  it('hands failed desktop import to the existing account without letting a retry create another', async () => {
    vi.clearAllMocks();
    vi.mocked(api.listCreateProviders).mockResolvedValue([wbProvider]);
    vi.mocked(api.discoverProviderLoginMethods).mockResolvedValue({
      provider: 'workbuddy', hasInstalledPlugin: true, methods: [], unavailableReason: 'legacy_login_fallback',
    });
    vi.mocked(api.createProviderAccount).mockResolvedValue(createdAccount);
    vi.mocked(api.importCredential).mockRejectedValue(new Error('import failed'));
    const { onContinueLogin } = renderWorkBuddy();
    fireEvent.click(await screen.findByRole('button', { name: /WorkBuddy 国内版/ }));
    const methods = await screen.findByRole('group', { name: '添加方式' });
    fireEvent.click(within(methods).getByRole('button', { name: '导入桌面端登录态' }));
    const submit = screen.getByRole('button', { name: '从本机导入桌面端登录态' });
    fireEvent.click(submit);
    await waitFor(() => expect(onContinueLogin).toHaveBeenCalledWith(createdAccount));
    fireEvent.click(submit);
    expect(api.createProviderAccount).toHaveBeenCalledTimes(1);
    expect(api.importCredential).toHaveBeenCalledTimes(1);
  });

  it('maps the "不自动打开" preference to backend mode=external (never the rejected manual mode)', async () => {
    vi.mocked(api.listCreateProviders).mockResolvedValue([wbProvider]);
    vi.mocked(api.discoverProviderLoginMethods).mockResolvedValue({
      provider: 'workbuddy',
      hasInstalledPlugin: true,
      methods: [],
      unavailableReason: 'legacy_login_fallback',
    });
    vi.mocked(api.createProviderAccount).mockResolvedValue(createdAccount);
    vi.mocked(api.startLogin).mockResolvedValue({
      outcome: 'challenge',
      account: createdAccount,
      session: {
        id: 's', kind: 'login', phase: 'pending', expected_revision: 1, expected_generation: 1,
        created_at_ms: 1, expires_at_ms: 9_999_999_999_999, failure_code: null,
        challenge: { kind: 'awaiting_authorization', instructions: 'Authorize', auth_url: 'https://wb.test/auth' },
      },
    });

    const { onContinueLogin } = renderWorkBuddy();
    fireEvent.click(await screen.findByRole('button', { name: /WorkBuddy 国内版/ }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: '不自动打开浏览器，仅生成链接' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '打开网页登录' }));

    await waitFor(() => expect(api.startLogin).toHaveBeenCalledTimes(1));
    const options = vi.mocked(api.startLogin).mock.calls[0][2] as { mode?: string };
    expect(options.mode).toBe('external');
    expect(options.mode).not.toBe('manual');
    await waitFor(() => expect(onContinueLogin).toHaveBeenCalled());
  });

  it('imports desktop session via importCredential source=desktop', async () => {
    vi.mocked(api.listCreateProviders).mockResolvedValue([wbProvider]);
    vi.mocked(api.discoverProviderLoginMethods).mockResolvedValue({
      provider: 'workbuddy',
      hasInstalledPlugin: true,
      methods: [],
      unavailableReason: 'legacy_login_fallback',
    });
    vi.mocked(api.createProviderAccount).mockResolvedValue(createdAccount);
    vi.mocked(api.importCredential).mockResolvedValue({ ...createdAccount, status: 'active' });

    const { onClose } = renderWorkBuddy();
    fireEvent.click(await screen.findByRole('button', { name: /WorkBuddy 国内版/ }));

    const dialog = screen.getByRole('dialog');
    const methods = await within(dialog).findByRole('group', { name: '添加方式' });
    fireEvent.click(within(methods).getByRole('button', { name: '导入桌面端登录态' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '从本机导入桌面端登录态' }));

    await waitFor(() => expect(api.importCredential).toHaveBeenCalledWith(
      expect.any(AbortSignal),
      createdAccount,
      { source: 'desktop' },
    ));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});
