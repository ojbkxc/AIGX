/**
 * Keys 页状态分段筛选回归（对齐 A2A keys 页 SegmentedControl）。
 *
 * 覆盖：
 *   ① 各档计数（全部 / 启用 / 停用 / 设有限制）按全量令牌统计；
 *   ② 切到「停用」只保留停用令牌，列表条数与计数一致；
 *   ③ 分段与关键词搜索叠加过滤（AND）；
 *   ④ 「设有限制」= quota_limit / usageLimit / max_concurrent 任一非空。
 *
 * 接口按真实路径直桩（GET /api/tokens 信封 { success, data }），语言钉死 zh。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import { KeysPanel } from './Keys';
import { i18nReady } from '../i18n';

const TOKENS = [
  {
    id: 1,
    name: 'prod-key',
    group: 'default',
    key: 'sk-prod-aaaa1111',
    status: 'active',
    quota_limit: 1000,
    usageLimit: null,
    max_concurrent: null,
  },
  {
    id: 2,
    name: 'dev-key',
    group: 'default',
    key: 'sk-dev-bbbb2222',
    status: 'active',
    quota_limit: null,
    usageLimit: null,
    max_concurrent: null,
  },
  {
    id: 3,
    name: 'old-key',
    group: 'legacy',
    key: 'sk-old-cccc3333',
    status: 'disabled',
    quota_limit: null,
    usageLimit: { metric: 'tokens', daily: 5000 },
    max_concurrent: null,
  },
  {
    id: 4,
    name: 'concurrent-key',
    group: 'default',
    key: 'sk-cc-dddd4444',
    status: 'active',
    quota_limit: null,
    usageLimit: null,
    max_concurrent: 3,
  },
];

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;

function renderPanel(): ReturnType<typeof render> {
  return render(
    <MemoryRouter>
      <KeysPanel />
    </MemoryRouter>,
  );
}

beforeEach(async () => {
  await i18nReady;
  localStorage.clear();
  localStorage.setItem('i18n_lang', 'zh');
  localStorage.setItem('role', 'admin');
  await i18n.changeLanguage('zh');
  fetchMock = vi.fn();
  fetchMock.mockImplementation(async (url: string) => {
    if (url.includes('/api/tokens') && !url.includes('/tokens/')) {
      return jsonResponse({ success: true, data: TOKENS });
    }
    if (url.includes('/api/groups')) {
      return jsonResponse({ success: true, data: [] });
    }
    if (url.includes('/api/models/available')) {
      return jsonResponse({ success: true, data: [] });
    }
    // 其它请求（如限流/汇率等）返回空信封
    return jsonResponse({ success: true, data: null });
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** 表体数据行（排除表头） */
function dataRows(): HTMLElement[] {
  return Array.from(document.querySelectorAll('.keys-table tbody tr')) as HTMLElement[];
}

/** 读取某档分段按钮 */
function segButton(label: string): HTMLButtonElement {
  const bar = document.querySelector('.keys-segmented');
  expect(bar).not.toBeNull();
  return within(bar as HTMLElement).getByRole('button', { name: label }) as HTMLButtonElement;
}

describe('KeysPanel 状态分段筛选', () => {
  it('各档计数按全量统计正确', async () => {
    renderPanel();
    await waitFor(() => expect(dataRows().length).toBe(4));
    const counts = document.querySelector('.keys-filter-counts');
    expect(counts).not.toBeNull();
    const text = counts!.textContent || '';
    // 全部 4 · 启用 3 · 停用 1 · 设有限制 3（prod 有 quota、old 有 usage、concurrent 有并发）
    expect(text).toContain('4');
    expect(text).toContain('3');
    expect(text).toContain('1');
  });

  it('切到「停用」只保留停用令牌', async () => {
    renderPanel();
    await waitFor(() => expect(dataRows().length).toBe(4));
    fireEvent.click(segButton('停用'));
    await waitFor(() => expect(dataRows().length).toBe(1));
    expect(screen.getByText('old-key')).toBeTruthy();
    expect(screen.queryByText('prod-key')).toBeNull();
  });

  it('切到「设有限制」只保留受限令牌（quota / usage / 并发任一）', async () => {
    renderPanel();
    await waitFor(() => expect(dataRows().length).toBe(4));
    fireEvent.click(segButton('设有限制'));
    await waitFor(() => expect(dataRows().length).toBe(3));
    expect(screen.getByText('prod-key')).toBeTruthy();
    expect(screen.getByText('old-key')).toBeTruthy();
    expect(screen.getByText('concurrent-key')).toBeTruthy();
    // 无任何限制的 dev-key 被排除
    expect(screen.queryByText('dev-key')).toBeNull();
  });

  it('分段与关键词叠加过滤（AND）', async () => {
    renderPanel();
    await waitFor(() => expect(dataRows().length).toBe(4));
    // 关键词 prod + 启用档 → 只剩 prod-key
    fireEvent.change(screen.getByPlaceholderText('搜索名称、分组或脱敏密钥'), { target: { value: 'prod' } });
    fireEvent.click(segButton('启用'));
    await waitFor(() => expect(dataRows().length).toBe(1));
    expect(screen.getByText('prod-key')).toBeTruthy();
    // 同一关键词切到停用档 → 无匹配
    fireEvent.click(segButton('停用'));
    await waitFor(() => expect(dataRows().length).toBe(0));
    expect(screen.getByText('无匹配结果')).toBeTruthy();
  });

  it('counts expired status, past expires_at and is_active=false as not enabled', async () => {
    const expiredTokens = [
      { id: 11, name: 'alive-key', group: 'default', key: 'sk-alive', status: 'active', is_active: true, expires_at: Math.floor(Date.now() / 1000) + 3600 },
      { id: 12, name: 'expired-status-key', group: 'default', key: 'sk-es', status: 'expired' },
      { id: 13, name: 'past-expiry-key', group: 'default', key: 'sk-pe', status: 'active', expires_at: 10 },
      { id: 14, name: 'inactive-key', group: 'default', key: 'sk-in', status: 'active', is_active: false },
    ];
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/api/tokens') && !url.includes('/tokens/')) return jsonResponse({ success: true, data: expiredTokens });
      if (url.includes('/api/groups')) return jsonResponse({ success: true, data: [] });
      if (url.includes('/api/models')) return jsonResponse({ success: true, data: [] });
      return jsonResponse({ success: true, data: null });
    });
    renderPanel();
    await waitFor(() => expect(dataRows().length).toBe(4));

    fireEvent.click(segButton('停用'));
    await waitFor(() => expect(dataRows().length).toBe(3));
    expect(screen.getByText('expired-status-key')).toBeTruthy();
    expect(screen.getByText('past-expiry-key')).toBeTruthy();
    expect(screen.getByText('inactive-key')).toBeTruthy();
    expect(screen.queryByText('alive-key')).toBeNull();

    fireEvent.click(segButton('启用'));
    await waitFor(() => expect(dataRows().length).toBe(1));
    expect(screen.getByText('alive-key')).toBeTruthy();
  });

  it('clears an exact key_id filter when switching admin token scope', async () => {
    const onClear = vi.fn();
    render(
      <MemoryRouter>
        <KeysPanel focusedKeyId="11111111-1111-4111-8111-111111111111" onClearKeyFocus={onClear} />
      </MemoryRouter>,
    );
    const scopeButton = await screen.findByRole('button', { name: '只看自己的' });
    expect(dataRows().length).toBe(0);
    fireEvent.click(scopeButton);
    expect(onClear).toHaveBeenCalled();
  });
});
