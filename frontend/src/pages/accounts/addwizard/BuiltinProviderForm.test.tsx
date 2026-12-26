import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      if (!vars) return key;
      return key.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k] ?? ''));
    },
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('../api', () => ({
  createProviderAccount: vi.fn(),
  updateAccountLabel: vi.fn(),
  discoverLoginMethods: vi.fn(),
  importCredential: vi.fn(),
  startLogin: vi.fn(),
}));

import * as api from '../api';
import BuiltinProviderForm from './BuiltinProviderForm';
import { buildExpandedFields } from './builtinSubmit';
import type { Account, LoginMethodInfo } from '../types';

const lock = {
  id: 'catpaw', version: '1.0.0', target: 'wasm32-unknown-unknown',
  catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 10,
};

const account = (provider = 'catpaw'): Account => ({
  id: '00000000-0000-4000-8000-000000000001', provider, tenant_id: 'default',
  revision: 1, generation: 1, status: 'pending_login', source_lock: lock,
  credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null },
  dispatch: { eligible: false, reason: 'pending_login', tenant_id: 'default', account_id: 'x', provider, generation: 1 },
  login_session: null, created_at_ms: 1, updated_at_ms: 1,
});

beforeEach(() => { vi.clearAllMocks(); });

describe('BuiltinProviderForm', () => {
  it('requires an explicit choice before creating an account for two compatible methods', async () => {
    const methods: LoginMethodInfo[] = [
      {method_index: 1, kind: 'oauth', label: 'Personal'},
      {method_index: 3, kind: 'oauth', label: 'Team'},
    ];
    const receipt = account('codearts');
    vi.mocked(api.createProviderAccount).mockResolvedValue(receipt);
    vi.mocked(api.discoverLoginMethods).mockResolvedValue([...methods].reverse());
    vi.mocked(api.startLogin).mockResolvedValue({outcome:'authorized', account:receipt});
    render(<BuiltinProviderForm providerId="codearts" lock={lock} declaredMethods={methods} />);
    const select = screen.getByRole('combobox', {name:/登录方式/});
    const submit = screen.getByRole('button', {name:'打开 CodeArts 授权页'});
    fireEvent.click(submit);
    expect(api.createProviderAccount).not.toHaveBeenCalled();
    const option = screen.getByRole('option',{name:'Team (#3)'}) as HTMLOptionElement;
    fireEvent.change(select, {target: {value:option.value}});
    fireEvent.click(submit);
    await waitFor(() => expect(api.startLogin).toHaveBeenCalledWith(expect.any(AbortSignal), receipt,
      expect.objectContaining({methodIndex:3})));
    expect(api.createProviderAccount).toHaveBeenCalledTimes(1);
  });

  it('switches method tabs and renders different field sets (with secret show/hide and required star)', () => {
    render(<BuiltinProviderForm providerId="codearts" lock={lock} onSubmit={vi.fn()} />);
    // codearts 默认第一个是 web 登录（无手填字段框）
    expect(screen.getByRole('button', { name: '网页登录' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByLabelText(/凭据 JSON/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '填写凭证' }));
    expect(screen.getByRole('button', { name: '填写凭证' }).getAttribute('aria-pressed')).toBe('true');
    const credInput = screen.getByLabelText(/凭据 JSON/) as HTMLTextAreaElement;
    expect(credInput.tagName).toBe('TEXTAREA');
    // 备注名只在底部通用选项里出现一次
    expect(screen.getAllByLabelText(/备注名（可选）/)).toHaveLength(1);
  });

  it('validates required fields and blocks submit when missing', async () => {
    const onSubmit = vi.fn();
    render(<BuiltinProviderForm providerId="catpaw" lock={lock} onSubmit={onSubmit} />);
    fireEvent.click(screen.getByRole('button', { name: '填写凭证' }));
    fireEvent.click(screen.getByRole('button', { name: '开始添加 / 登录' }));

    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText('请填写 token')).toBeTruthy();
    expect(screen.getByText('请填写 uid')).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/token/), { target: { value: 'my-catpaw-token' } });
    fireEvent.change(screen.getByLabelText(/^uid/), { target: { value: 'user-42' } });
    // 密码显隐切换：token textarea 有眼睛按钮
    const toggle = screen.getByRole('button', { name: '显示凭证' });
    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: '隐藏凭证' })).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/备注名（可选）/), { target: { value: '小号1' } });
    fireEvent.change(screen.getByLabelText(/User-Agent（可选）/), { target: { value: 'MyUA/1.0' } });
    fireEvent.click(screen.getByRole('button', { name: '开始添加 / 登录' }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const payload = onSubmit.mock.calls[0][0];
    expect(payload.methodId).toBe('manual');
    expect(payload.fields.token).toBe('my-catpaw-token');
    expect(payload.fields.uid).toBe('user-42');
    expect(payload.fields.name).toBe('小号1');
    expect(payload.name).toBe('小号1');
    expect(payload.userAgent).toBe('MyUA/1.0');
  });

  it('rejects malformed jsonExpand credentials and expands valid JSON objects', async () => {
    const onSubmit = vi.fn();
    render(<BuiltinProviderForm providerId="codearts" lock={lock} onSubmit={onSubmit} />);
    fireEvent.click(screen.getByRole('button', { name: '填写凭证' }));
    const box = screen.getByLabelText(/凭据 JSON/);
    fireEvent.change(box, { target: { value: '{broken' } });
    fireEvent.click(screen.getByRole('button', { name: '开始添加 / 登录' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText(/不是有效的 JSON/)).toBeTruthy();

    const valid = '{"codearts_provider_credential":{"access_key_id":"AK","secret_access_key":"SK","security_token":"ST","oauth_context":{"client_id":"c"}}}';
    fireEvent.change(box, { target: { value: valid } });
    fireEvent.click(screen.getByRole('button', { name: '开始添加 / 登录' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));

    const expanded = buildExpandedFields(
      [{ name: 'credentialJson', key: 'credentialJson', label: '凭据 JSON', required: true, type: 'textarea', jsonExpand: true }],
      { credentialJson: valid },
    );
    expect(expanded).toMatchObject({ access_key_id: 'AK', secret_access_key: 'SK', security_token: 'ST' });
    expect(expanded.oauth_context).toBe('{"client_id":"c"}');
  });

  it('reads and parses a local credential JSON file, and reports parse errors clearly', async () => {
    const onSubmit = vi.fn();
    render(<BuiltinProviderForm providerId="raccoon" lock={lock} onSubmit={onSubmit} />);
    fireEvent.click(screen.getByRole('button', { name: '导入凭证文件' }));
    const input = screen.getByLabelText('选择凭证文件') as HTMLInputElement;

    // 失败：非法 JSON
    const badFile = new File(['{ bad json'], 'broken.json', { type: 'application/json' });
    fireEvent.change(input, { target: { files: [badFile] } });
    await waitFor(() => expect(screen.getByText(/文件不是有效的 JSON/)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '导入凭证并添加' }));
    expect(onSubmit).not.toHaveBeenCalled();

    // 成功：合法凭证文件（重新获取 input，value 已被重置）
    const input2 = screen.getByLabelText('选择凭证文件') as HTMLInputElement;
    const goodFile = new File([
      JSON.stringify({ access_token: 'raccoon-jwt-1234567890', refresh_token: 'r-ref-1' }),
    ], 'auth.json', { type: 'application/json' });
    fireEvent.change(input2, { target: { files: [goodFile] } });
    await waitFor(() => expect(screen.getByTestId('parsed-file-summary').textContent).toContain('auth.json'));

    fireEvent.click(screen.getByRole('button', { name: '导入凭证并添加' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const payload = onSubmit.mock.calls[0][0];
    expect(payload.methodId).toBe('file');
    expect(payload.fileName).toBe('auth.json');
    expect(payload.fileFields?.token).toBe('raccoon-jwt-1234567890');
  });

  it('runs the default submission path against api.ts (create -> discover -> import -> label)', async () => {
    const acct = account('catpaw');
    vi.mocked(api.createProviderAccount).mockResolvedValue(acct);
    vi.mocked(api.updateAccountLabel).mockResolvedValue({ ...acct, label: '命名' });
    const method: LoginMethodInfo = {
      method_index: 2, kind: 'api', label: '令牌导入',
      prompts: [
        { key: 'token', label: 'token', placeholder: '', secret: true, optional: false },
        { key: 'uid', label: 'uid', placeholder: '', secret: false, optional: false },
      ],
    };
    vi.mocked(api.discoverLoginMethods).mockResolvedValue([method]);
    vi.mocked(api.importCredential).mockResolvedValue({ ...acct, status: 'active' });

    render(<BuiltinProviderForm providerId="catpaw" pluginProviderId="catpaw" lock={lock} />);
    fireEvent.click(screen.getByRole('button', { name: '填写凭证' }));
    fireEvent.change(screen.getByLabelText(/^token/), { target: { value: 'tok-1' } });
    fireEvent.change(screen.getByLabelText(/^uid/), { target: { value: 'uid-1' } });
    fireEvent.change(screen.getByLabelText(/备注名（可选）/), { target: { value: '命名' } });

    const submitBtn = screen.getByRole('button', { name: '开始添加 / 登录' });
    fireEvent.click(submitBtn);
    await waitFor(() => expect(api.importCredential).toHaveBeenCalledTimes(1));

    expect(api.createProviderAccount).toHaveBeenCalledTimes(1);
    expect(api.updateAccountLabel).toHaveBeenCalledWith(expect.any(AbortSignal), expect.anything(), '命名');
    expect(api.importCredential).toHaveBeenCalledWith(
      expect.any(AbortSignal), expect.objectContaining({ id: acct.id }),
      { source: 'manual', methodIndex: 2, inputs: { token: 'tok-1', uid: 'uid-1' } },
    );
  });
});
