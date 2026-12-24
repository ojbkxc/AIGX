import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
  listCreateProviders: vi.fn(),
  createProviderAccount: vi.fn(),
  discoverLoginMethods: vi.fn(),
  importCredential: vi.fn(),
  startLogin: vi.fn(),
  updateAccountLabel: vi.fn(),
}));

import * as api from '../api';
import AddAccountDialog from '../AddAccountDialog';
import type { Account, ProviderOption } from '../types';

const sha = 'a'.repeat(64);
const lock = (id: string) => ({
  id, version: '1.0.0', target: 'wasm32-unknown-unknown',
  catalog_sha256: sha, archive_sha256: sha, archive_bytes: 10,
});
const provider = (over: Partial<ProviderOption> & { provider: string }): ProviderOption => ({
  label: over.provider, version: '1.2.0', family: 'agent', sourceLocks: [lock(over.provider)], preEnrollments: [],
  ...over,
});
const account = (providerId: string): Account => ({
  id: '00000000-0000-4000-8000-000000000099', provider: providerId, tenant_id: 'default',
  revision: 1, generation: 1, status: 'pending_login', source_lock: lock(providerId),
  credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null },
  dispatch: { eligible: false, reason: 'pending_login', tenant_id: 'default', account_id: 'x', provider: providerId, generation: 1 },
  login_session: null, created_at_ms: 1, updated_at_ms: 1,
});

const wrap = (ui: JSX.Element) => <MemoryRouter>{ui}</MemoryRouter>;
afterEach(() => { vi.clearAllMocks(); });

describe('AddAccountDialog wizard extensions (segments + built-in form)', () => {
  it('filters by Agent/Web/API template/Existing API segments and searches providers', async () => {
    vi.mocked(api.listCreateProviders).mockResolvedValue([
      provider({ provider: 'codearts', label: 'CodeArts', family: 'agent' }),
      provider({ provider: 'tabbit', label: 'Tabbit', family: 'web' }),
    ]);
    render(wrap(<AddAccountDialog open accounts={[]} onClose={() => {}} onCreated={() => {}} />));
    await screen.findByRole('button', { name: /CodeArts/ });

    fireEvent.click(screen.getByRole('button', { name: /^Web/ }));
    expect(screen.queryByRole('button', { name: /CodeArts/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Tabbit/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /API 模板/ }));
    expect(screen.getByRole('button', { name: /DeepSeek/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /新建自定义提供商/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^全部/ }));
    expect(screen.getByRole('button', { name: /CodeArts/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Tabbit/ })).toBeTruthy();

    fireEvent.change(screen.getByLabelText('搜索提供商'), { target: { value: 'tabb' } });
    expect(screen.queryByRole('button', { name: /CodeArts/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Tabbit/ })).toBeTruthy();
  });

  it('opens CustomProviderPanel when clicking an API template card and submits custom provider', async () => {
    vi.mocked(api.listCreateProviders).mockResolvedValue([provider({ provider: 'codearts', label: 'CodeArts' })]);
    const onCreateCustom = vi.fn();
    const onClose = vi.fn();
    render(wrap(<AddAccountDialog open accounts={[]} onClose={onClose} onCreated={() => {}} onCreateCustom={onCreateCustom} />));
    await screen.findByRole('button', { name: /CodeArts/ });

    fireEvent.click(screen.getByRole('button', { name: /API 模板/ }));
    fireEvent.click(screen.getByRole('button', { name: /DeepSeek/ }));

    // 进入 CustomProviderPanel，预填了 DeepSeek 模板
    expect(screen.getByLabelText('API 地址（Base URL）')).toBeTruthy();
    expect((screen.getByLabelText('API 地址（Base URL）') as HTMLInputElement).value).toBe('https://api.deepseek.com');
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'sk-ds-1' } });
    fireEvent.click(screen.getByRole('button', { name: '开始添加 / 创建供应商' }));
    await waitFor(() => expect(onCreateCustom).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('offers built-in form on step 2 for known providers while keeping source/tenant controls and plugin declared preview', async () => {
    vi.mocked(api.listCreateProviders).mockResolvedValue([provider({ provider: 'codearts', label: 'CodeArts' })]);
    const onCreated = vi.fn();
    const onClose = vi.fn();
    vi.mocked(api.createProviderAccount).mockResolvedValue(account('codearts'));
    vi.mocked(api.updateAccountLabel).mockResolvedValue(account('codearts'));
    vi.mocked(api.discoverLoginMethods).mockResolvedValue([{
      method_index: 0, kind: 'api', label: 'API Key 导入',
      prompts: [{ key: 'access_key_id', label: 'AK', placeholder: '', secret: false, optional: false }],
    }]);
    vi.mocked(api.importCredential).mockResolvedValue({ ...account('codearts'), status: 'active' });

    render(wrap(<AddAccountDialog open accounts={[]} onClose={onClose} onCreated={onCreated} />));
    fireEvent.click(await screen.findByRole('button', { name: /CodeArts/ }));

    // 默认仍是原有流程（声明字段预览 + 创建账号按钮）
    expect(screen.getByText(/原包来源/)).toBeTruthy();
    expect(screen.getByLabelText('租户标识（可选）')).toBeTruthy();
    expect(screen.getByRole('region', { name: '该插件声明的登录字段' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '按内置表单填写' }));
    expect(screen.getByRole('region', { name: '内置添加表单' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '创建账号' })).toBeNull();

    // 在内置表单里选「填写凭证」并提交 CodeArts JSON
    const builtinRegion = screen.getByRole('region', { name: '内置添加表单' });
    fireEvent.click(within(builtinRegion).getByRole('button', { name: '填写凭证' }));
    fireEvent.change(screen.getByLabelText(/凭据 JSON/), {
      target: { value: '{"access_key_id":"AK123","secret_access_key":"SK","security_token":"ST"}' },
    });
    fireEvent.click(within(builtinRegion).getByRole('button', { name: '开始添加 / 登录' }));

    await waitFor(() => expect(api.createProviderAccount).toHaveBeenCalledTimes(1));
    expect(api.createProviderAccount).toHaveBeenCalledWith(expect.any(AbortSignal), expect.objectContaining({
      provider: 'codearts', tenant: '',
    }));
    await waitFor(() => expect(api.importCredential).toHaveBeenCalledTimes(1));
    // 传给插件 import 的 inputs 是插件 prompts 声明的键
    expect(vi.mocked(api.importCredential).mock.calls[0][2]).toMatchObject({
      source: 'manual', methodIndex: 0, inputs: { access_key_id: 'AK123' },
    });
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('凭据已导入并保存到服务端。'));
    expect(onClose).toHaveBeenCalled();

    // 返回未命中内置表的 provider：不显示「按内置表单填写」
  });

  it('keeps unknown providers on the existing plugin-declared flow only', async () => {
    vi.mocked(api.listCreateProviders).mockResolvedValue([
      provider({ provider: 'unknown-custom-plugin', label: 'Unknown Plugin' }),
    ]);
    render(wrap(<AddAccountDialog open accounts={[]} onClose={() => {}} onCreated={() => {}} />));
    fireEvent.click(await screen.findByRole('button', { name: /Unknown Plugin/ }));
    expect(screen.getByRole('region', { name: '该插件声明的登录字段' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '按内置表单填写' })).toBeNull();
    expect(screen.getByRole('button', { name: '创建账号' })).toBeTruthy();
  });
});
