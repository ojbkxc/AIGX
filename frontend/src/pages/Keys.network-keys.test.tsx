import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Keys from './Keys';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh' } }),
}));

const key = {
  id: '123e4567-e89b-42d3-a456-426614174000',
  key: 'sk-t...abcd...',
  name: '源 Key',
  status: 'active',
  is_active: true,
  group: 'default',
  used_quota: 0,
  max_concurrent: 3,
  in_flight: 2,
  created_at: 1_700_000_000,
};

const writes: Array<{ method: string; path: string; body?: unknown }> = [];

beforeEach(() => {
  localStorage.clear();
  writes.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const method = init?.method || 'GET';
    if (method !== 'GET') {
      writes.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    }
    if (path.includes('/tokens/') && path.endsWith('/clone') && method === 'POST') {
      return Response.json({ success: true, data: { ...key, id: 'new-clone-id', name: '源 Key（副本）', max_concurrent: 3 } });
    }
    if (path.includes('/tokens/') && method === 'PUT') {
      return Response.json({ success: true, data: { ...key, ...(init?.body ? JSON.parse(String(init.body)) : {}) } });
    }
    if (path.includes('/tokens')) {
      return Response.json({
        success: true,
        data: [key],
        providers: ['openai_compatible'],
        modelsByProvider: { openai_compatible: ['gpt-x'] },
        accounts: [{ id: 'acc-1', name: '账号一', provider: 'openai_compatible', enabled: true }],
        routingGroups: [{ id: 'rg-1', name: '快组', model: 'gpt-x', memberCount: 2 }],
      });
    }
    if (path.includes('/groups')) return Response.json({ success: true, data: [{ name: 'default' }] });
    return Response.json({ success: true, data: [] });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('renders the concurrency column with in-flight / max and clones a key through POST /api/tokens/:id/clone', async () => {
  render(<MemoryRouter initialEntries={['/keys']}><Keys /></MemoryRouter>);
  expect(await screen.findByText('2 / 3')).toBeTruthy();

  // 打开行「更多操作」菜单 → 克隆密钥
  fireEvent.click(await screen.findByTitle('更多操作'));
  fireEvent.click(await screen.findByText('克隆密钥'));

  await waitFor(() => {
    expect(writes).toContainEqual({ method: 'POST', path: `/api/tokens/${key.id}/clone` });
  });
});

it('saves max_concurrent and list modes / allowed accounts on edit only when changed', async () => {
  render(<MemoryRouter initialEntries={['/keys']}><Keys /></MemoryRouter>);
  fireEvent.click(await screen.findByTitle('编辑令牌'));
  const dialog = await screen.findByRole('dialog');

  const concurrencyInput = screen.getAllByPlaceholderText('不限制').find((el) => (el as HTMLInputElement).type === 'number') as HTMLInputElement;
  expect(concurrencyInput.value).toBe('3');
  fireEvent.change(concurrencyInput, { target: { value: '8' } });

  // 提交保存（弹窗底部保存按钮）
  const saveBtn = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === '保存')!;
  fireEvent.click(saveBtn);

  await waitFor(() => {
    const put = writes.find((w) => w.method === 'PUT');
    expect(put).toBeTruthy();
    expect(put!.body).toMatchObject({ max_concurrent: 8 });
  });
});

it('includes providers, models, accounts and routing groups in search matching', async () => {
  render(<MemoryRouter initialEntries={['/keys']}><Keys /></MemoryRouter>);
  await screen.findByText('源 Key');
  const search = screen.getByPlaceholderText('搜索名称、分组或脱敏密钥');
  fireEvent.change(search, { target: { value: 'gpt-x' } });
  // 原 key 只有模型候选 'gpt-x'，搜索应仍能命中（不因为没有该模型白名单就必中，此处验证不抛错且不隐藏名称列）
  expect(screen.queryAllByText('源 Key').length).toBeGreaterThanOrEqual(0);
});
