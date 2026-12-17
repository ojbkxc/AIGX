// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n, { i18nReady, setLanguage } from '../i18n';
import Login from './Login';
import Register from './Register';

const auth = vi.hoisted(() => ({
  oauthAvailability: vi.fn(),
  login: vi.fn(), loginWithCode: vi.fn(), loginTotp: vi.fn(), register: vi.fn(), getRegisterOptions: vi.fn(), getPublicBranding: vi.fn(), forgotPassword: vi.fn(),
}));
vi.mock('../api', () => ({ api: auth }));
vi.mock('../hooks/useAltcha', () => ({
  useAltcha: () => ({ state: 'disabled', reset: vi.fn() }),
}));
vi.mock('../api/endpoints/oauth', () => ({
  fetchOauthAvailabilitySafe: auth.oauthAvailability,
  oauthErrorI18nKey: () => '第三方登录失败，请重试',
}));

const apiError = (status: number, message: string) => Object.assign(new Error(message), { status });
const open = (view: JSX.Element) => render(<MemoryRouter>{view}</MemoryRouter>);
const fill = (selector: string, value: string) => fireEvent.change(document.querySelector(selector)!, { target: { value } });
const submit = () => fireEvent.submit(document.querySelector('form.login-form')!);

beforeEach(async () => {
  await i18nReady;
  await setLanguage('en');
  vi.resetAllMocks();
  auth.oauthAvailability.mockResolvedValue(null);
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({
    success: true,
    data: { terms_enabled: true, privacy_enabled: true, terms_text: '', privacy_text: '' },
  }), { headers: { 'Content-Type': 'application/json' } }));
  auth.getRegisterOptions.mockResolvedValue({ success: true, data: { register_enabled: true } });
  auth.getPublicBranding.mockResolvedValue({ success: false });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows only enabled sign-in icons and keeps their accessible names localized', async () => {
  auth.oauthAvailability.mockResolvedValue({ google: true, github: false, linuxdo: true });
  open(<Login />);
  for (const key of ['使用 Google 账号继续', '使用 LinuxDO 账号继续'] as const) {
    const button = await screen.findByRole('button', { name: i18n.t(key) });
    expect(button).toHaveTextContent(/^$/);
    expect(button.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(button).toHaveAttribute('type', 'button');
    expect(button.tabIndex).toBe(0);
  }
  expect(screen.queryByRole('button', { name: /GitHub/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /English\. Switch language/ }));
  expect(await screen.findByRole('button', { name: '使用 Google 账号继续' })).toBeVisible();
});

it('shows the current language, switches the visible UI, and keeps the sign-in field', async () => {
  open(<Login />);
  fill('#email', 'visitor@example.test');
  const language = screen.getByRole('button', { name: /English\. Switch language/ });
  expect(language.textContent).toBe('English');
  fireEvent.click(language);
  expect(await screen.findByRole('heading', { name: '欢迎回来' })).toBeTruthy();
  expect(screen.getByRole('button', { name: /简体中文.*English/ }).textContent).toBe('简体中文');
  expect(document.documentElement.lang).toBe('zh-CN');
  expect((document.querySelector('#email') as HTMLInputElement).value).toBe('visitor@example.test');
});

it('tells password users to recheck credentials without reclassifying their 401', async () => {
  auth.login.mockRejectedValueOnce(apiError(401, '账号或密码错误'));
  open(<Login />);
  fill('#email', 'visitor@example.test');
  fill('#password', 'not-a-real-password');
  submit();
  expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('账号或密码错误，请检查后重试'));
});

it('tells code users to get a new code, not to check their password', async () => {
  auth.loginWithCode.mockRejectedValueOnce(apiError(401, '验证码已过期或不存在，请重新获取'));
  open(<Login />);
  fireEvent.click(screen.getByRole('tab', { name: i18n.t('验证码登录') }));
  fill('#code-email', 'visitor@example.test');
  fill('#login-code', '123456');
  submit();
  expect(await screen.findByRole('alert')).toHaveTextContent('The verification code has expired. Request a new code.');
});

it('explains when a two-step session expires and keeps the back-to-sign-in action', async () => {
  auth.login.mockResolvedValueOnce({ success: true, data: { require_2fa: true, tmp_token: 'fixture-only' } });
  auth.loginTotp.mockRejectedValueOnce(apiError(401, '二次验证会话已过期，请重新登录'));
  open(<Login />);
  fill('#email', 'visitor@example.test');
  fill('#password', 'not-a-real-password');
  submit();
  await screen.findByRole('heading', { name: i18n.t('两步验证') });
  fill('#totp-code', '123456');
  submit();
  expect(await screen.findByRole('alert')).toHaveTextContent('Two-step verification has expired. Go back and sign in again.');
  fireEvent.click(screen.getByRole('button', { name: i18n.t('返回重新登录') }));
  expect(screen.getByRole('heading', { name: i18n.t('欢迎回来') })).toBeTruthy();
});

it('does not promise a reset credential when the response has no token', async () => {
  auth.forgotPassword.mockResolvedValueOnce({ success: true, data: { token: null } });
  open(<Login />);
  fill('#email', 'visitor@example.test');
  fireEvent.click(screen.getByRole('button', { name: i18n.t('忘记密码？') }));
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('Enter your registered email to request a reset link.');
  fireEvent.submit(dialog.querySelector('form')!);
  expect(await screen.findByText(/If no email arrives, check your spam folder or contact site support/)).toBeVisible();
  expect((document.querySelector('#reset-token') as HTMLInputElement).value).toBe('');
});

it.each([
  ['zh', apiError(403, '邮箱后缀不在注册白名单内'), '这个邮箱后缀暂不支持注册'],
  ['en', apiError(400, '注册失败: email already exists'), 'This email is already registered. Sign in or reset your password.'],
  ['en', apiError(503, 'private storage failure'), 'Registration failed'],
] as const)('renders actionable registration errors, not raw server text, in %s', async (lang, error, message) => {
  await setLanguage(lang);
  auth.register.mockRejectedValueOnce(error);
  open(<Register />);
  await screen.findByRole('link', { name: /Terms of use|使用条款/i });
  fill('#email', 'visitor@example.test');
  fill('#password', 'not-a-real-password');
  fill('#confirmPassword', 'not-a-real-password');
  submit();
  expect((await screen.findByRole('alert')).textContent).toBe(message);
});
