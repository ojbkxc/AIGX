import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TokenItem } from '../../types';
import CustomerKeyCopy, { ownCopyTargets } from './CustomerKeyCopy';

const mock = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn(), copy: vi.fn(), token: 'test-session' }));
vi.mock('../../api', () => ({ api: { listTokens: mock.list, getTokenKey: mock.get } }));
vi.mock('../../api/auth-session', () => ({ getToken: () => mock.token }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const row = (id: string, overrides: Partial<TokenItem> = {}): TokenItem => ({
  id, name: id, user_id: 'me', is_active: true, status: 'active', key: 'sk-aA123...', ...overrides,
});

function mount(owner = 'me') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter><CustomerKeyCopy owner={owner} /></MemoryRouter></QueryClientProvider>);
}

beforeEach(() => {
  mock.token = 'test-session';
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText: mock.copy } } }));
  mock.copy.mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.unstubAllGlobals(); });

it('filters foreign, expired, disabled and exhausted tokens and sanitizes unexpected unmasked values', () => {
  expect(ownCopyTargets([
    row('mine'),
    row('foreign', { user_id: 'other' }),
    row('closed', { is_active: false }),
    row('disabled', { status: 'disabled' }),
    row('already-expired', { expires_at: 50 }),
    row('spent', { quota_limit: 10, used_quota: 10 }),
    row('bad-data', { name: 'sk-abcdefghijklmnop012345', key: 'sk-abcdefghijklmnop012345' }),
  ], 'me', 50)).toEqual([
    { id: 'mine', name: 'mine', mask: 'sk-aA123...', expires: null },
    { id: 'bad-data', name: '', mask: '', expires: null },
  ]);
});

it('requires explicit choice among own keys and copies only after the click', async () => {
  mock.list.mockResolvedValue({ success: true, data: [row('alpha'), row('beta'), row('foreign', { user_id: 'others' })] });
  mock.get.mockResolvedValue({ success: true, data: { id: 'beta', plain_key: 'fixture-plaintext-1' } });
  mount();
  const select = await screen.findByRole('combobox', { name: '选择要复制的密钥' });
  const button = screen.getByRole<HTMLButtonElement>('button', { name: '复制密钥' });
  expect(button.disabled).toBe(true);
  expect(mock.list).toHaveBeenCalledWith(false);
  expect(mock.get).not.toHaveBeenCalled();
  expect(screen.queryByText(/foreign/)).toBeNull();
  fireEvent.change(select, { target: { value: 'beta' } });
  fireEvent.click(button);
  await screen.findByText('密钥已复制，请妥善保管。');
  expect(mock.get).toHaveBeenCalledTimes(1);
  expect(mock.get).toHaveBeenCalledWith('beta');
  expect(mock.copy).toHaveBeenCalledTimes(1);
  expect(mock.copy).toHaveBeenCalledWith('fixture-plaintext-1');
  expect(document.body.textContent).not.toContain('fixture-plaintext-1');
  expect(document.querySelector('textarea')).toBeNull();
});

it('does not ask the server for plaintext without a secure clipboard', async () => {
  mock.list.mockResolvedValue({ success: true, data: [row('only')] });
  vi.stubGlobal('isSecureContext', false);
  mount();
  fireEvent.click(await screen.findByRole('button', { name: '复制密钥' }));
  expect((await screen.findByRole('alert')).textContent).toContain('没有允许安全复制');
  expect(mock.get).not.toHaveBeenCalled();
  expect(mock.copy).not.toHaveBeenCalled();
});

it('does not copy a late response after a session change', async () => {
  mock.list.mockResolvedValue({ success: true, data: [row('only')] });
  let finish!: (value: unknown) => void;
  const response = new Promise((resolve) => { finish = resolve; });
  mock.get.mockReturnValue(response);
  const view = mount();
  fireEvent.click(await screen.findByRole('button', { name: '复制密钥' }));
  await waitFor(() => expect(mock.get).toHaveBeenCalledOnce());
  mock.token = 'replacement-session';
  view.unmount();
  finish({ success: true, data: { id: 'only', plain_key: 'fixture-late' } });
  await response;
  expect(mock.copy).not.toHaveBeenCalled();
});

it('rejects a response reporting a different key, never disclosing it', async () => {
  mock.list.mockResolvedValue({ success: true, data: [row('own')] });
  mock.get.mockResolvedValue({ success: true, data: { id: 'wrong', plain_key: 'fixture-wrong' } });
  mount();
  fireEvent.click(await screen.findByRole('button', { name: '复制密钥' }));
  expect((await screen.findByRole('alert')).textContent).toContain('无法获取这把密钥');
  expect(document.body.textContent).not.toContain('fixture-wrong');
  expect(mock.copy).not.toHaveBeenCalled();
});
