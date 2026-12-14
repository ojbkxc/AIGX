import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AUTH } from '../lib/storage-keys';
import Keys from './Keys';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh' } }),
}));

const key = {
  id: 'fixture-key',
  key: '****',
  name: '测试密钥',
  status: 'active',
  is_active: true,
  group: 'original-group',
  used_quota: 100,
  quota_limit: 200,
  expires_at: 1_900_000_059,
  allowed_models: ['fixture-model'],
  allowed_providers: ['openai_compatible'],
  ip_limit: ['192.0.2.1'],
};

const writes: Array<{ path: string; body: unknown }> = [];

beforeEach(() => {
  localStorage.clear();
  writes.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      writes.push({ path, body: JSON.parse(String(init.body)) });
      return Response.json({ success: true, data: key });
    }
    if (path.includes('/tokens')) return Response.json({ success: true, data: [key] });
    if (path.includes('/groups')) {
      return Response.json({ success: true, data: [{ name: 'original-group' }, { name: 'new-group' }] });
    }
    return Response.json({ success: true, data: [] });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function edit() {
  render(<MemoryRouter initialEntries={['/keys']}><Keys /></MemoryRouter>);
  fireEvent.click(await screen.findByTitle('编辑令牌'));
  return within(await screen.findByRole('dialog', { name: '编辑令牌' }));
}

it('lets ordinary users rename their own key without writing the group or unchanged limits', async () => {
  const form = await edit();
  expect(form.queryByLabelText('分组')).toBeNull();
  fireEvent.change(form.getByLabelText(/名称/), { target: { value: '新名称' } });
  fireEvent.click(form.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(writes).toEqual([
    { path: '/api/tokens/fixture-key', body: { name: '新名称' } },
  ]));
});

it('sends explicit null for both cleared limits, without touching recorded usage', async () => {
  const form = await edit();
  fireEvent.change(form.getByLabelText(/过期时间/), { target: { value: '' } });
  fireEvent.change(form.getByLabelText(/额度上限/), { target: { value: '' } });
  fireEvent.click(form.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(writes).toEqual([
    { path: '/api/tokens/fixture-key', body: { name: key.name, expires_at: null, quota_limit: null } },
  ]));
});

it('still sends a changed group deliberately selected by an admin', async () => {
  localStorage.setItem(AUTH.ROLE, 'admin');
  const form = await edit();
  fireEvent.change(form.getByLabelText('分组'), { target: { value: 'new-group' } });
  fireEvent.click(form.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(writes).toEqual([
    { path: '/api/tokens/fixture-key', body: { name: key.name, group: 'new-group' } },
  ]));
});
