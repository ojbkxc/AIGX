/**
 * 设置页移动端体验回归（UI batch2b）：
 *   ① 分类导航完整渲染 7 个分区，点击可切换；
 *   ② 底部固定保存栏只在存在未保存改动时出现，并且走页面原有保存接口；
 *   ③ 汇率未触碰（默认兜底值）时不出现保存栏，触碰后出现且可保存；
 *   ④ 超时 / 请求体上限的保存栏动作分别只提交各自范围的字段。
 *
 * 接口全部用带状态的内存桩；jsdom 不应用 CSS，「移动端」只通过 DOM 结构断言。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within, act } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import i18n from 'i18next';

// 网关/安全 Tab 内嵌的独立面板各用 TanStack Query 取数，与本次「设置页移动端布局」
// 无关；用极简桩替换，避免把它们的查询生命周期搅进本文件的栅格断言。
vi.mock('./LimitPage', () => ({ default: () => <div data-testid="stub-limit-page" /> }));
vi.mock('./Security', () => ({ default: () => <div data-testid="stub-security" /> }));
vi.mock('./IpManagement', () => ({ default: () => <div data-testid="stub-ip-management" /> }));
import Settings from './Settings';
import { ToastProvider } from '../components/Toast';
import { i18nReady } from '../i18n';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

let limitsState: Record<string, unknown>;
let rateCny: number;
let rateConfigured: boolean;
let putLimits: Array<Record<string, unknown>>;
let putRates: Array<Record<string, unknown>>;

function LocationEcho() {
  return <output data-testid="route-search">{useLocation().search}</output>;
}

function renderSettings(path = '/settings?tab=general'): ReturnType<typeof render> {
  // ToastProvider 与产品壳一致：未包时 useToast 每次渲染返回新函数，
  // 会让 NetworkLayer 等 useEffect([addToast]) 陷入循环取数（与本次改动无关）。
  return render(
    <ToastProvider>
      <MemoryRouter initialEntries={[path]}>
        <Settings />
        <LocationEcho />
      </MemoryRouter>
    </ToastProvider>,
  );
}

function saveBar(): HTMLElement | null {
  return screen.queryByRole('region', { name: '移动端保存栏' });
}

/** 在 act 内等待异步保存链路（fetch 桩 + 状态回填）落定，避免保存后残留微任务。 */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem('i18n_lang', 'zh');
  localStorage.setItem('role', 'admin');
  await i18nReady;
  await i18n.changeLanguage('zh');
  limitsState = {
    daily_limit: 100,
    monthly_limit: 1000,
    threshold: 0.5,
    max_request_body_mb: 25,
    connect_timeout_secs: 10,
    headers_timeout_secs: 60,
    stream_idle_secs: 60,
    body_timeout_secs: 120,
    email_whitelist_enable: false,
    email_whitelist_suffix: [],
  };
  rateCny = 7.2;
  rateConfigured = true;
  putLimits = [];
  putRates = [];
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === '/api/limits') {
      if (method === 'PUT') {
        const patch = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        putLimits.push(patch);
        limitsState = { ...limitsState, ...patch };
        return jsonResponse({ success: true, data: limitsState });
      }
      return jsonResponse({ success: true, data: limitsState });
    }
    if (url.startsWith('/api/pricing/exchange-rates')) {
      if (method === 'PUT') {
        const patch = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        putRates.push(patch);
        if (typeof patch.CNY === 'number') {
          rateCny = patch.CNY;
          rateConfigured = true;
        }
        return jsonResponse({ success: true, data: null });
      }
      return jsonResponse({ success: true, data: { USD: 1, CNY: rateCny }, configured: { CNY: rateConfigured } });
    }
    return jsonResponse({ success: true, data: {} });
  });
  vi.stubGlobal('fetch', fetchMock);
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 0; });
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Settings 移动端', () => {
  it('分类导航完整呈现全部 7 个分区，点击可切换 Tab', async () => {
    renderSettings();
    await waitFor(() => expect(document.getElementById('settings-daily_limit')).not.toBeNull());
    const nav = document.querySelector('.settings-nav') as HTMLElement;
    const items = Array.from(nav.querySelectorAll<HTMLButtonElement>('.settings-nav-item'));
    expect(items).toHaveLength(7);
    expect(items.map((item) => item.textContent?.trim())).toEqual([
      '通用', '显示', '网关', '安全', '易支付', '数据', '关于与更新',
    ]);
    expect(saveBar()).toBeNull();

    fireEvent.click(items[1]);
    await waitFor(() => {
      const query = new URLSearchParams(screen.getByTestId('route-search').textContent ?? '');
      expect(query.get('tab')).toBe('display');
    });
    expect(items[1].classList.contains('active')).toBe(true);
  });

  it('保存栏只在有未保存改动时出现，并调用原有保存接口且成功后消失', async () => {
    renderSettings();
    const daily = await waitFor(() => {
      const el = document.getElementById('settings-daily_limit') as HTMLInputElement | null;
      expect(el).not.toBeNull();
      expect(el!.disabled).toBe(false);
      return el!;
    });
    expect(saveBar()).toBeNull();
    expect(document.querySelector('.settings-page')?.classList.contains('settings-page--dirty')).toBe(false);

    fireEvent.change(daily, { target: { value: '200' } });
    const bar = saveBar();
    expect(bar).not.toBeNull();
    expect(bar!.textContent).toContain('有未保存的改动');
    expect(bar!.textContent).toContain('保存使用限额');
    expect(document.querySelector('.settings-page')?.classList.contains('settings-page--dirty')).toBe(true);

    fireEvent.click(within(bar!).getByRole('button', { name: '保存使用限额' }));
    await settle();
    expect(putLimits).toEqual([{ daily_limit: 200 }]);
    expect(saveBar()).toBeNull();
    expect(document.querySelector('.settings-page')?.classList.contains('settings-page--dirty')).toBe(false);
  });

  it('超时与请求体上限分别只提交各自字段的保存栏动作', async () => {
    renderSettings('/settings?tab=gateway&section=settings-sec-timeout');
    const connect = await waitFor(() => {
      const el = document.getElementById('timeout-connect_timeout_secs') as HTMLInputElement | null;
      expect(el).not.toBeNull();
      expect(el!.disabled).toBe(false);
      return el!;
    });
    expect(saveBar()).toBeNull();

    fireEvent.change(connect, { target: { value: '15' } });
    const bar = saveBar();
    expect(bar).not.toBeNull();
    expect(within(bar!).queryByRole('button', { name: '保存使用限额' })).toBeNull();
    fireEvent.click(within(bar!).getByRole('button', { name: '保存超时' }));
    await settle();
    expect(putLimits).toEqual([{ connect_timeout_secs: 15 }]);
    expect(saveBar()).toBeNull();

    const bodyLimit = document.getElementById('settings-body-limit') as HTMLInputElement;
    fireEvent.change(bodyLimit, { target: { value: '30' } });
    const bodyBar = saveBar();
    expect(bodyBar).not.toBeNull();
    expect(within(bodyBar!).getByRole('button', { name: '保存请求体上限' })).toBeTruthy();
    fireEvent.click(within(bodyBar!).getByRole('button', { name: '保存请求体上限' }));
    await settle();
    expect(putLimits).toHaveLength(2);
    expect(putLimits[1]).toEqual({ max_request_body_mb: 30 });
    expect(saveBar()).toBeNull();
  });

  it('汇率未触碰时不出现保存栏，触碰后出现并可保存（1:1 仍走二次确认）', async () => {
    renderSettings('/settings?tab=general&section=settings-sec-fx');
    const fx = await waitFor(() => {
      const el = document.getElementById('fxCnyRate') as HTMLInputElement | null;
      expect(el).not.toBeNull();
      expect(el!.value).toBe('7.2');
      return el!;
    });
    expect(saveBar()).toBeNull();

    fireEvent.change(fx, { target: { value: '7.4' } });
    const bar = saveBar();
    expect(bar).not.toBeNull();
    fireEvent.click(within(bar!).getByRole('button', { name: '保存汇率' }));
    await settle();
    expect(putRates).toEqual([{ CNY: 7.4 }]);
    expect(saveBar()).toBeNull();
    expect(fx.value).toBe('7.4');

    // 改成 1:1：保存栏按钮仍走既有 ConfirmDialog，不直接写入
    fireEvent.change(fx, { target: { value: '1' } });
    const bar2 = saveBar();
    expect(bar2).not.toBeNull();
    fireEvent.click(within(bar2!).getByRole('button', { name: '保存汇率' }));
    await screen.findByRole('dialog', { name: '确认保存 1:1 汇率？' });
    expect(putRates).toHaveLength(1);
  });

  it('邮箱白名单改动后出现保存栏，保存后回填并消失', async () => {
    renderSettings('/settings?tab=security&section=settings-sec-email-wl');
    const input = await waitFor(() => {
      const el = document.getElementById('emailWhitelistDomains') as HTMLInputElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(saveBar()).toBeNull();

    fireEvent.change(input, { target: { value: 'QQ.com, @163.com' } });
    const bar = saveBar();
    expect(bar).not.toBeNull();
    fireEvent.click(within(bar!).getByRole('button', { name: '保存邮箱白名单' }));
    await settle();
    expect(putLimits).toEqual([{
      email_whitelist_enable: false,
      email_whitelist_suffix: ['qq.com', '163.com'],
    }]);
    expect(saveBar()).toBeNull();
    expect(input.value).toBe('qq.com,163.com');
  });
});
