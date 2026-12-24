import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { declaredMethodList, declaredMethodOf, declaredMethods, UNSUPPORTED_FIELDS } from './addAccountDeclaredFields';
import DeclaredLoginFields from './AddAccountDeclaredFieldsPane';
import type { LoginMethodInfo } from './types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key) }),
}));

const method = (over: Partial<LoginMethodInfo>): LoginMethodInfo => ({
  method_index: 0, kind: 'api', label: 'API 令牌', prompts: [], ...over,
});

describe('declared login fields (A2A add-account-configs kinds)', () => {
  it('keeps only the field kinds AIGX plugins really declare and drops malformed entries', () => {
    const list = declaredMethods([
      method({}),
      { kind: 'api', label: '缺 method_index' },
      method({ method_index: 1, label: 'OAuth', kind: 'oauth' }),
      null,
      method({ label: 7 as unknown as string }),
    ]);
    expect(list.map(item => item.label)).toEqual(['API 令牌', 'OAuth']);
  });

  it('renders text, secret, select and optional fields from the plugin declaration', () => {
    const [declared] = declaredMethodList([method({ prompts: [
      { key: 'token', label: '访问令牌', placeholder: '粘贴令牌', secret: true, optional: false },
      { key: 'region', label: '区域', placeholder: '', secret: false, optional: true,
        options: [{ value: 'cn', label: '国内' }, { value: 'us', label: '海外' }] },
    ] })]);
    expect(declared.fields.map(field => field.key)).toEqual(['token', 'region']);
    expect(declared.fields[0]).toMatchObject({ secret: true, required: true });
    expect(declared.fields[1]).toMatchObject({ required: false, options: [{ value: 'cn', label: '国内' }, { value: 'us', label: '海外' }] });
    // 必填项未填 → 需要用户输入
    expect(declared.needsInput).toBe(true);
  });

  it('previews every declared conditional branch and names their controlling field', () => {
    const [declared] = declaredMethodList([method({ prompts: [
      { key: 'mode', label: '模式', placeholder: '', secret: false, optional: false,
        options: [{ value: 'jwt', label: 'JWT' }, { value: 'cookie', label: 'Cookie' }] },
      // when: mode === 'jwt'，默认值是 JWT → 空输入时可见
      { key: 'jwt', label: 'JWT 令牌', placeholder: '', secret: true, optional: false, when: { key: 'mode', op: 'eq', value: 'jwt' } },
      // when: mode === 'cookie' → 空输入（默认 JWT）时不可见
      { key: 'cookie', label: 'Cookie', placeholder: '', secret: true, optional: false, when: { key: 'mode', op: 'eq', value: 'cookie' } },
    ] })]);
    expect(declared.fields.map(field => field.key)).toEqual(['mode', 'jwt', 'cookie']);
    expect(declared.fields[1].dependsOn).toBe('模式 = JWT');
    expect(declared.fields[2].dependsOn).toBe('模式 = Cookie');
  });

  it('does not treat a method whose required fields are satisfied by defaults as needing input', () => {
    const [declared] = declaredMethodList([method({ prompts: [
      { key: 'mode', label: '模式', placeholder: '', secret: false, optional: false,
        options: [{ value: 'a', label: 'A' }], default: 'a' },
    ] })]);
    expect(declared.needsInput).toBe(false);
  });

  it('surfaces an unavailable method with its reason instead of dropping it', () => {
    const [declared] = declaredMethodList([method({ unavailable_reason: '登录方式当前不可用' })]);
    expect(declared.availability).toBe('unavailable');
    expect(declared.reason).toBe('登录方式当前不可用');
  });

  it('reports no fields for browser-only methods instead of inventing them', () => {
    const declared = declaredMethodOf(method({ kind: 'oauth', label: '浏览器授权', prompts: [] }));
    expect(declared.fields).toEqual([]);
    expect(declared.needsInput).toBe(false);
  });
});

describe('DeclaredLoginFields preview', () => {
  it('lists declared fields read-only: no inputs, and the unsupported list stays explicit', () => {
    const methods = declaredMethodList([method({ prompts: [
      { key: 'token', label: '访问令牌', placeholder: '粘贴令牌', secret: true, optional: false },
    ] })]);
    render(<DeclaredLoginFields state={{ kind: 'ready', methods }} />);
    const region = screen.getByRole('region', { name: '该插件声明的登录字段' });
    expect(within(region).getByText('访问令牌')).toBeTruthy();
    expect(within(region).getByText('必填')).toBeTruthy();
    expect(within(region).getByText('· 敏感输入')).toBeTruthy();
    // 预览区不放输入框：值只在真正的授权面板里填
    expect(within(region).queryAllByRole('textbox')).toHaveLength(0);
    expect(within(region).queryAllByRole('checkbox')).toHaveLength(0);
    for (const item of UNSUPPORTED_FIELDS) expect(within(region).getByText(item)).toBeTruthy();
  });

  it('says the declaration is unknown while loading rather than claiming there are no fields', () => {
    render(<DeclaredLoginFields state={{ kind: 'loading' }} />);
    expect(screen.queryByText('该插件没有声明登录方式；创建后可按插件文档手动导入凭据。')).toBeNull();
  });

  it('states that a plugin declared no login methods', () => {
    render(<DeclaredLoginFields state={{ kind: 'ready', methods: [] }} />);
    expect(screen.getByText('该插件没有声明登录方式；创建后可按插件文档手动导入凭据。')).toBeTruthy();
  });
});
