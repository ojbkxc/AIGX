/**
 * 批量操作「设置 RPM 上限」回归（云端 beta #12：账号级 max_rpm）。
 *
 * 覆盖：
 *   ① 选 set_max_rpm → 输入 50 → 批量端点未上线（404）时降级逐账号 PATCH
 *      `{ max_rpm: 50 }`；
 *   ② 0 = 不限允许提交；
 *   ③ 超过 10000 前端拦截，不发任何请求。
 *
 * 接口按真实路径直桩；语言钉死 zh。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import i18n from 'i18next';
import AccountBatchDialog from './AccountBatchDialog';
import type { AccountSessionItem } from '../types';
import { i18nReady } from '../i18n';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

const ACCOUNTS = [
  { id: 'a1', channel_id: 'c1', name: '账号一', provider: 'qoder', max_concurrency: 3, max_rpm: 0 },
  { id: 'a2', channel_id: 'c1', name: '账号二', provider: 'qoder', max_concurrency: 3, max_rpm: 0 },
] as AccountSessionItem[];

let fetchMock: ReturnType<typeof vi.fn>;

function renderDialog(): ReturnType<typeof render> {
  return render(
    <AccountBatchDialog
      ids={['a1', 'a2']}
      accounts={ACCOUNTS}
      busy={false}
      onClose={vi.fn()}
      onApplied={vi.fn()}
    />,
  );
}

beforeEach(async () => {
  localStorage.setItem('i18n_lang', 'zh');
  // 等模块级 i18nReady（按 navigator= en 初始化）走完再切 zh，
  // 否则并行跑多个测试文件时它的异步 changeLanguage('en') 会在用例中途把语言切回英文。
  await i18nReady;
  await i18n.changeLanguage('zh');
  fetchMock = vi.fn();
  fetchMock.mockImplementation(async (url: string, options: RequestInit = {}) => {
    const method = options.method ?? 'GET';
    // 批量端点未上线：404 → 组件降级逐账号 PATCH
    if (url.includes('/api/account-sessions/batch')) {
      return jsonResponse({ error: 'not found' }, 404);
    }
    if (method === 'PATCH' && url.includes('/api/account-sessions/')) {
      return jsonResponse({ success: true, data: {} });
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** 取降级路径的 PATCH 调用（id + body） */
function patchCalls(): Array<{ id: string; body: Record<string, unknown> }> {
  return fetchMock.mock.calls
    .filter((c) => ((c[1] as RequestInit | undefined)?.method ?? 'GET') === 'PATCH')
    .map((c) => {
      const url = String(c[0]);
      const id = decodeURIComponent(url.slice(url.lastIndexOf('/') + 1));
      return { id, body: JSON.parse(String((c[1] as RequestInit).body ?? '{}')) as Record<string, unknown> };
    });
}

describe('AccountBatchDialog · 设置 RPM 上限', () => {
  it('批量 PATCH 携带 max_rpm（50）', async () => {
    const { container } = renderDialog();
    fireEvent.click(container.querySelector('input[value="set_max_rpm"]') as HTMLInputElement);
    const input = container.querySelector('input[type="number"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    fireEvent.change(input, { target: { value: '50' } });
    fireEvent.click(screen.getByRole('button', { name: /执行/ }));
    await waitFor(() => expect(patchCalls().length).toBe(2));
    const calls = patchCalls();
    expect(calls.map((c) => c.id).sort()).toEqual(['a1', 'a2']);
    for (const call of calls) {
      expect(call.body).toEqual({ max_rpm: 50 });
    }
  });

  it('0 = 不限，允许提交', async () => {
    const { container } = renderDialog();
    fireEvent.click(container.querySelector('input[value="set_max_rpm"]') as HTMLInputElement);
    const input = container.querySelector('input[type="number"]') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: /执行/ }));
    await waitFor(() => expect(patchCalls().length).toBe(2));
    for (const call of patchCalls()) {
      expect(call.body).toEqual({ max_rpm: 0 });
    }
  });

  it('超过 10000 前端拦截，不发请求', async () => {
    const { container } = renderDialog();
    fireEvent.click(container.querySelector('input[value="set_max_rpm"]') as HTMLInputElement);
    const input = container.querySelector('input[type="number"]') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '10001' } });
    fireEvent.click(screen.getByRole('button', { name: /执行/ }));
    await waitFor(() => {
      expect(screen.getByText('RPM 上限必须是 0~10000 的整数（0 = 不限）')).toBeTruthy();
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
