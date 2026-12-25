import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProxyPool from './ProxyPool';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh' } }),
}));

const pool = [
  {
    id: 'px-manual', name: '手动香港', enabled: true, source: 'manual', protocol: 'http',
    host: '10.0.0.1', port: 8080, username: '', has_password: false, deletable: true,
    lastTest: null, usedBy: [],
  },
  {
    id: 'px-clash', name: 'Clash 出口', enabled: true, source: 'clash', protocol: 'http',
    host: '127.0.0.1', port: 7890, username: '', has_password: false, deletable: false,
    lastTest: null, usedBy: [],
  },
];

const calls: Array<{ method: string; path: string; body?: unknown }> = [];

beforeEach(() => {
  localStorage.clear();
  calls.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, '');
    const method = init?.method || 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method !== 'GET') calls.push({ method, path, body });
    if (path === '/api/proxy-pool/import' && method === 'POST') {
      return Response.json({
        success: true,
        items: pool,
        report: { added: [{ index: 0, id: 'px-new' }], duplicates: [], errors: [] },
      });
    }
    if (path === '/api/proxies/test' && method === 'POST') {
      return Response.json({ success: true, data: { success: true, ip: '1.2.3.4', duration_ms: 123 } });
    }
    if (path === '/api/proxy-pool/remove' && method === 'POST') {
      return Response.json({ success: true, items: pool.filter((i) => i.id !== body.id) });
    }
    if (path.startsWith('/api/proxy-pool')) {
      return Response.json({ success: true, items: pool });
    }
    return Response.json({ success: true, data: {} });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function renderPool(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><ProxyPool /></QueryClientProvider>);
}

it('batch imports parsed proxies through POST /api/proxy-pool/import (P0-1)', async () => {
  renderPool();
  fireEvent.click(await screen.findByText('新建代理'));
  fireEvent.click(await screen.findByText('批量添加'));

  const textarea = screen.getByPlaceholderText(/http:\/\/127\.0\.0\.1:7890/);
  fireEvent.change(textarea, { target: { value: 'http://user:pass@5.6.7.8:8080 {东京}' } });
  fireEvent.click(screen.getByText('解析'));

  expect(await screen.findByDisplayValue('东京')).toBeTruthy();
  const submit = Array.from(screen.getAllByRole('button')).find((b) => b.textContent?.startsWith('批量添加（'))!;
  fireEvent.click(submit);

  await waitFor(() => {
    const call = calls.find((c) => c.path === '/api/proxy-pool/import');
    expect(call).toBeTruthy();
    const items = (call!.body as { items: Array<Record<string, unknown>> }).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ name: '东京', protocol: 'http', host: '5.6.7.8', port: 8080, username: 'user' });
  });
});

it('tests unsaved draft from the modal footer via POST /api/proxies/test', async () => {
  renderPool();
  fireEvent.click(await screen.findByText('新建代理'));
  const hostInput = screen.getByLabelText('主机');
  fireEvent.change(hostInput, { target: { value: '9.9.9.9' } });
  const portInput = screen.getByLabelText('端口');
  fireEvent.change(portInput, { target: { value: '8080' } });
  fireEvent.click(screen.getByText('测试出口'));

  await waitFor(() => {
    const call = calls.find((c) => c.path === '/api/proxies/test');
    expect(call).toBeTruthy();
    expect((call!.body as { proxy: Record<string, unknown> }).proxy).toMatchObject({ host: '9.9.9.9', port: 8080 });
  });
  expect(await screen.findByText(/出口可用/)).toBeTruthy();
});

it('hides per-row delete for clash-synced items and skips them in batch delete', async () => {
  renderPool();
  await screen.findByText('手动香港');
  expect(screen.queryAllByLabelText('删除代理')).toHaveLength(1);

  // 勾选全部（含 clash 条目）→ 批量删除应只删可删的那条
  fireEvent.click(screen.getByLabelText('全选当前筛选出的出口'));
  fireEvent.click(screen.getByText('批量删除'));
  const confirmBtn = Array.from(await screen.findAllByRole('button')).filter((b) => b.textContent === '删除').pop()!;
  fireEvent.click(confirmBtn);

  await waitFor(() => {
    const removes = calls.filter((c) => c.path === '/api/proxy-pool/remove');
    expect(removes).toHaveLength(1);
    expect((removes[0].body as { id: string }).id).toBe('px-manual');
  });
});
