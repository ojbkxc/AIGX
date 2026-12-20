/**
 * Keys 移动端卡片契约：手机断点（≤767px）下表格用 CSS 重排成「一把密钥一张卡片」，
 * DOM 仍是同一张表。这里锁定卡片依赖的结构钩子：状态/额度/复制前置在同一行内，
 * 额度/用量单元格带 data-col 标签，列设置在桌面保留、移动端隐藏。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor, cleanup, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import { KeysPanel } from './Keys';
import { i18nReady } from '../i18n';

const TOKEN = {
  id: 1,
  name: 'mobile-key',
  user_email: 'ops@example.com',
  group: 'ops',
  key: 'sk-mobile-1234567890',
  status: 'active',
  is_active: true,
  used_quota: 250,
  quota_limit: 1000,
  usageLimit: { metric: 'tokens', daily: 5000 },
  usage: {
    daily: { tokens: 120, requests: 3 },
    weekly: { tokens: 0, requests: 0 },
    monthly: { tokens: 0, requests: 0 },
    total: { tokens: 0, requests: 0 },
    exceeded: false,
    exceededPeriod: null,
  },
  expires_at: null,
  created_at: 1_790_000_000,
};

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

beforeEach(async () => {
  await i18nReady;
  localStorage.clear();
  localStorage.setItem('i18n_lang', 'zh');
  localStorage.setItem('role', 'admin');
  await i18n.changeLanguage('zh');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/api/tokens') && !url.includes('/tokens/')) {
      return jsonResponse({ success: true, data: [TOKEN] });
    }
    if (url.includes('/api/groups')) return jsonResponse({ success: true, data: [] });
    if (url.includes('/api/models/available')) return jsonResponse({ success: true, data: [] });
    return jsonResponse({ success: true, data: null });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function renderRow(): Promise<HTMLElement> {
  render(<MemoryRouter><KeysPanel /></MemoryRouter>);
  await waitFor(() => expect(document.querySelectorAll('.keys-table tbody tr').length).toBe(1));
  return document.querySelector('.keys-table tbody tr') as HTMLElement;
}

describe('KeysPanel 移动端密钥卡片结构', () => {
  it('同一行内包含状态徽章、额度进度、复制/查看密钥与编辑/更多操作', async () => {
    const row = await renderRow();
    const status = row.querySelector('.tk-status-badge');
    expect(status?.textContent).toBe('启用');
    expect(row.querySelector('td.col-quota .tk-quota-bar')).not.toBeNull();
    expect(within(row).getByTitle('复制密钥').className).toContain('tk-copy-btn');
    expect(within(row).getByTitle('查看密钥').className).toContain('tk-eye-btn');
    expect(within(row).getByTitle('编辑令牌')).toBeTruthy();
    expect(within(row).getByTitle('禁用')).toBeTruthy();
    expect(within(row).getByTitle('更多操作')).toBeTruthy();
    expect(row.querySelector('.tk-key-code')?.textContent).toBe(TOKEN.key);
  });

  it('额度 / 用量限额单元格带 data-col 标签，供移动端卡片显示列名', async () => {
    const row = await renderRow();
    expect(row.querySelector('td.col-quota')?.getAttribute('data-col')).toBe('额度');
    expect(row.querySelector('td.col-usage')?.getAttribute('data-col')).toBe('用量限额');
    expect(row.querySelector('td.col-usage .tk-usage')).not.toBeNull();
  });

  it('桌面工具栏的列设置保留，并带 keys-colset 钩子供窄屏隐藏', async () => {
    await renderRow();
    const colset = document.querySelector('.keys-colset');
    expect(colset).not.toBeNull();
    expect(within(colset as HTMLElement).getByRole('button', { name: '列设置' })).toBeTruthy();
  });
});
