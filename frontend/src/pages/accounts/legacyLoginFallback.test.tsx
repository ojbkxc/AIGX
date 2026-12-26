import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { Account, LoginMethodInfo, ProviderOption } from './types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      if (!vars) return key;
      return key.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k] ?? ''));
    },
    i18n: { language: 'zh' },
  }),
}));

vi.mock('./api', async () => {
  const actual = await vi.importActual<typeof import('./api')>('./api');
  return {
    ...actual,
    listCreateProviders: vi.fn(),
    createProviderAccount: vi.fn(),
    discoverProviderLoginMethods: vi.fn(),
    discoverLoginMethods: vi.fn(),
    importCredential: vi.fn(),
    startLogin: vi.fn(),
    updateAccountLabel: vi.fn(),
    updateAccountConfig: vi.fn(),
  };
});

import * as api from './api';
import AddAccountDialog from './AddAccountDialog';
import LoginPanel from './LoginPanel';
import { executeBuiltinSubmission } from './addwizard/builtinSubmit';
import { isLoginMethod } from './types';

const sha = 'a'.repeat(64);
const lock = (id: string) => ({
  id, version: '1.0.0', target: 'wasm32-unknown-unknown',
  catalog_sha256: sha, archive_sha256: 'b'.repeat(64), archive_bytes: 10,
});

function provider(overrides: Partial<ProviderOption> = {}): ProviderOption {
  return {
    provider: 'workbuddy',
    label: 'WorkBuddy 国内版',
    family: 'agent',
    version: '1.0.0',
    sourceLocks: [lock('workbuddy')],
    preEnrollments: [],
    ...overrides,
  };
}

function account(id = '11111111-1111-4111-8111-111111111111'): Account {
  return {
    id,
    tenant_id: 'default',
    channel_id: 'plugin:workbuddy',
    provider: 'workbuddy',
    pre_enroll_account_id: null,
    status: 'pending_login',
    revision: 1,
    generation: 1,
    source_lock: lock('workbuddy'),
    credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null },
    login_session: null,
    created_at_ms: 1000,
    updated_at_ms: 1000,
    dispatch: {
      eligible: false,
      reason: 'pending_login',
      tenant_id: 'default',
      account_id: id,
      provider: 'workbuddy',
      generation: 1,
    },
  };
}

describe('normalizeLoginLocale', () => {
  it('maps short and regional locale tags to backend-accepted values', () => {
    expect(api.normalizeLoginLocale('zh')).toBe('zh-CN');
    expect(api.normalizeLoginLocale('zh_CN')).toBe('zh-CN');
    expect(api.normalizeLoginLocale('zh-Hans')).toBe('zh-CN');
    expect(api.normalizeLoginLocale('zh-TW')).toBe('zh-Hant');
    expect(api.normalizeLoginLocale('zh-HK')).toBe('zh-Hant');
    expect(api.normalizeLoginLocale('en-US')).toBe('en');
    expect(api.normalizeLoginLocale('en_gb')).toBe('en');
    expect(api.normalizeLoginLocale('ja-JP')).toBe('ja');
    expect(api.normalizeLoginLocale('ko-KR')).toBe('ko');
    expect(api.normalizeLoginLocale('pt-br')).toBe('pt-BR');
    expect(api.normalizeLoginLocale('')).toBeUndefined();
    expect(api.normalizeLoginLocale(undefined)).toBeUndefined();
  });
});

describe('AddAccountDialog discovery unwrapping & legacy fallback', () => {
  it('unwraps ProviderLoginDiscoveryResult object and renders one-click login buttons', async () => {
    vi.mocked(api.listCreateProviders).mockResolvedValue([provider()]);
    vi.mocked(api.discoverProviderLoginMethods).mockResolvedValue({
      provider: 'workbuddy',
      hasInstalledPlugin: true,
      methods: [{ method_index: 0, kind: 'oauth', label: '网页授权登录' }],
    });
    render(
      <MemoryRouter>
        <AddAccountDialog open accounts={[]} onClose={vi.fn()} onCreated={vi.fn()} />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /WorkBuddy 国内版/ }));
    expect(await screen.findByRole('button', { name: '网页授权登录' })).toBeTruthy();
    expect(api.discoverProviderLoginMethods).toHaveBeenCalledWith(
      expect.any(AbortSignal),
      'workbuddy',
      'zh-CN',
    );
  });

  it('retries failed preflight in place without creating a pending account', async () => {
    vi.clearAllMocks();
    vi.mocked(api.listCreateProviders).mockResolvedValue([provider({provider:'codearts',label:'Discovery retry fixture',sourceLocks:[lock('codearts')]})]);
    vi.mocked(api.discoverProviderLoginMethods).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
      provider:'codearts',hasInstalledPlugin:true,methods:[
        {method_index:5,kind:'oauth',label:'Workspace'}, {method_index:6,kind:'oauth',label:'Personal'}],
    });
    render(<MemoryRouter><AddAccountDialog open accounts={[]} onClose={vi.fn()} onCreated={vi.fn()}/></MemoryRouter>);
    fireEvent.click(await screen.findByText('Discovery retry fixture'));
    fireEvent.click(screen.getByText('按内置表单填写'));
    const retry = await screen.findByText('重试');
    await waitFor(() => expect((retry.closest('button') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(retry);
    await screen.findByText('Personal (#6)', {selector:'option'});
    expect((screen.getByRole('button',{name:'打开 CodeArts 授权页'}) as HTMLButtonElement).disabled).toBe(true);
    expect(api.createProviderAccount).not.toHaveBeenCalled();
    expect(api.startLogin).not.toHaveBeenCalled();
  });

  it('offers direct legacy web login when plugin returns legacy_login_fallback and calls startLogin without methodIndex', async () => {
    const created = account();
    vi.mocked(api.listCreateProviders).mockResolvedValue([provider()]);
    vi.mocked(api.discoverProviderLoginMethods).mockResolvedValue({
      provider: 'workbuddy',
      hasInstalledPlugin: true,
      methods: [],
      unavailableReason: 'legacy_login_fallback',
    });
    vi.mocked(api.createProviderAccount).mockResolvedValue(created);
    vi.mocked(api.startLogin).mockResolvedValue({ outcome: 'authorized', account: { ...created, status: 'active' } });
    const onCreated = vi.fn();
    const onClose = vi.fn();
    render(
      <MemoryRouter>
        <AddAccountDialog open accounts={[]} onClose={onClose} onCreated={onCreated} />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /WorkBuddy 国内版/ }));
    const directBtn = await screen.findByRole('button', { name: '打开网页登录' });
    fireEvent.click(directBtn);
    await waitFor(() => expect(api.startLogin).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.startLogin).mock.calls[0][2]).toEqual({ locale: 'zh-CN' });
    expect(vi.mocked(api.startLogin).mock.calls[0][2]).not.toHaveProperty('methodIndex');
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});

describe('LoginPanel legacy mode', () => {
  it('triggers onStartLegacy and onImportLegacyFile in legacy state', async () => {
    const onStartLegacy = vi.fn();
    const onImportLegacyFile = vi.fn();
    const { container } = render(
      <LoginPanel
        accountId="acct-1"
        state={{ kind: 'legacy', accountId: 'acct-1', revision: 1, generation: 1 }}
        session={null}
        disabled={false}
        onStart={vi.fn()}
        onImport={vi.fn()}
        onStartLegacy={onStartLegacy}
        onImportLegacyFile={onImportLegacyFile}
        onStep={vi.fn()}
        onCancel={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '打开网页登录' }));
    expect(onStartLegacy).toHaveBeenCalledWith('acct-1');

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const infoFile = new File(['{"auth":{"accessToken":"tok"}}'], 'workbuddy-desktop.info', { type: 'application/json' });
    fireEvent.change(fileInput, { target: { files: [infoFile] } });
    await screen.findByText('workbuddy-desktop.info');
    fireEvent.click(screen.getByRole('button', { name: '导入凭证文件' }));
    expect(onImportLegacyFile).toHaveBeenCalledWith('acct-1', {
      content: '{"auth":{"accessToken":"tok"}}',
      fileName: 'workbuddy-desktop.info',
    });
  });
});

describe('executeBuiltinSubmission legacy fallbacks', () => {
  it.each([
    ['transient error', null],
    ['empty declaration', []],
    ['different method', [{ method_index: 1, kind: 'sms', label: 'SMS' }]],
    ['unavailable method', [{ method_index: 0, kind: 'oauth', label: 'OAuth', unavailable_reason: 'disabled' }]],
  ] as const)('never starts unindexed login for %s', async (_reason, methods) => {
    const startLogin = vi.fn();
    const importCredential = vi.fn();
    const outcome = await executeBuiltinSubmission({
      createAccount: vi.fn().mockResolvedValue(account()), updateLabel: vi.fn(),
      discoverMethods: methods === null ? vi.fn().mockRejectedValue(new Error('503')) : vi.fn().mockResolvedValue(methods),
      importCredential, startLogin, isLoginMethod,
    }, {
      kind: 'builtin', configProvider: 'workbuddy', provider: 'workbuddy', methodId: 'web', fields: {},
      name: '', userAgent: '', proxy: { mode: 'direct' }, browserMode: 'external', lock: lock('workbuddy'),
    }, { id: 'web', label: '网页登录', loginKind: 'web' });
    expect(outcome.status).toBe('created_needs_login');
    expect(startLogin).not.toHaveBeenCalled();
    expect(importCredential).not.toHaveBeenCalled();
  });

  it.each([undefined, {method_index:1,kind:'oauth' as const,label:'Former label'}])(
    'retains the pending account without guessing a matching method', async declaredMethod => {
      const acct = account();
      const startLogin = vi.fn();
      const outcome = await executeBuiltinSubmission({
        createAccount: vi.fn().mockResolvedValue(acct), updateLabel: vi.fn(), isLoginMethod,
        discoverMethods: vi.fn().mockResolvedValue([
          {method_index:1, kind:'oauth',label:'Team'}, {method_index:2,kind:'oauth',label:'Personal'}]),
        startLogin, importCredential: vi.fn(),
      }, { kind:'builtin',configProvider:'example',provider:'example',methodId:'web',fields:{},
        name:'',userAgent:'',proxy:{mode:'direct'},browserMode:'external',lock:lock('example'), declaredMethod,
      }, {id:'web',label:'Web',loginKind:'web'});
      expect(outcome).toMatchObject({status:'created_needs_login',account:acct});
      expect(startLogin).not.toHaveBeenCalled();
    });
  it('falls back to startLogin without methodIndex when discoverMethods fails with unsupported', async () => {
    const acct = account();
    const startLogin = vi.fn().mockResolvedValue({ outcome: 'authorized', account: { ...acct, status: 'active' } });
    const outcome = await executeBuiltinSubmission(
      {
        createAccount: vi.fn().mockResolvedValue(acct),
        updateLabel: vi.fn().mockResolvedValue(acct),
        discoverMethods: vi.fn().mockRejectedValue(Object.assign(new Error('unsupported'), { code: 'unsupported' })),
        importCredential: vi.fn(),
        startLogin,
        isLoginMethod: (v): v is LoginMethodInfo => isLoginMethod(v),
        locale: 'zh-CN',
      },
      {
        kind: 'builtin',
        configProvider: 'workbuddy',
        provider: 'workbuddy',
        methodId: 'web',
        fields: {},
        edition: 'cn',
        name: 'CN',
        userAgent: '',
        proxy: { mode: 'direct' },
        browserMode: 'external',
        lock: lock('workbuddy'),
      },
      { id: 'web', label: '网页登录', loginKind: 'web' },
    );
    expect(outcome.status).toBe('authorized');
    expect(startLogin).toHaveBeenCalledWith(acct, {
      inputs: { name: 'CN', edition: 'cn' },
      mode: 'external',
      locale: 'zh-CN',
    });
  });

  it('falls back to importCredential source:file without methodIndex when discoverMethods fails for .info file', async () => {
    const acct = account();
    const importCredential = vi.fn().mockResolvedValue({ ...acct, status: 'active' });
    const outcome = await executeBuiltinSubmission(
      {
        createAccount: vi.fn().mockResolvedValue(acct),
        updateLabel: vi.fn().mockResolvedValue(acct),
        discoverMethods: vi.fn().mockRejectedValue(Object.assign(new Error('unsupported'), { code: 'unsupported' })),
        importCredential,
        startLogin: vi.fn(),
        isLoginMethod: (v): v is LoginMethodInfo => isLoginMethod(v),
        locale: 'zh-CN',
      },
      {
        kind: 'builtin',
        configProvider: 'workbuddy',
        provider: 'workbuddy',
        methodId: 'file',
        fields: { token: 'tok' },
        authFileContent: '{"auth":{"accessToken":"tok"}}',
        fileName: 'workbuddy-desktop.info',
        name: '',
        userAgent: '',
        proxy: { mode: 'direct' },
        browserMode: 'external',
        lock: lock('workbuddy'),
      },
      { id: 'file', label: '导入凭证文件', loginKind: 'file-import' },
    );
    expect(outcome.status).toBe('imported');
    expect(importCredential).toHaveBeenCalledWith(acct, {
      source: 'file',
      authFileContent: '{"auth":{"accessToken":"tok"}}',
      authFileName: 'workbuddy-desktop.info',
      inputs: { token: 'tok' },
    });
  });
});
