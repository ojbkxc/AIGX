/**
 * 设置页页内搜索回归（对齐 A2A settings-search）。
 *
 * 覆盖：
 *   ① 输入「同步」能定位到「云同步设置」区块（结果项出现）；
 *   ② 无匹配时显示空态；
 *   ③ 点击结果切到对应 Tab 并给目标区块加高亮类（jumpToSettingSection）。
 *
 * 接口全部空信封打桩；jsdom 无 scrollIntoView 实现，用桩验证调用；
 * rAF 用同步替身，确保「切 Tab → 滚动高亮」在同一轮内完成。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import i18n from 'i18next';
import Settings from './Settings';
import { SETTINGS_SEARCH_FLASH_CLASS } from '../lib/settings-search';
import { i18nReady } from '../i18n';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;

function LocationEcho() {
  return <output data-testid="route-search">{useLocation().search}</output>;
}

function renderSettings(path = '/settings?tab=general'): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Settings />
      <LocationEcho />
    </MemoryRouter>,
  );
}

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem('i18n_lang', 'zh');
  localStorage.setItem('role', 'admin');
  await i18nReady;
  await i18n.changeLanguage('zh');
  fetchMock = vi.fn();
  fetchMock.mockImplementation(async () => jsonResponse({ success: true, data: {} }));
  vi.stubGlobal('fetch', fetchMock);
  // jsdom 无 scrollIntoView：桩掉并记录调用
  Element.prototype.scrollIntoView = vi.fn();
  // rAF 同步执行（Settings 的跳转 effect 依赖它）
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 0; });
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Settings 页内搜索', () => {
  it('搜索「同步」定位到云同步区块', async () => {
    renderSettings();
    const input = await waitFor(() => {
      const el = document.querySelector('.settings-search-box input') as HTMLInputElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.change(input, { target: { value: '同步' } });
    await waitFor(() => {
      const results = document.querySelectorAll('.settings-search-item');
      expect(results.length).toBeGreaterThan(0);
    });
    // 结果项里出现「云同步设置」标题
    const titles = Array.from(document.querySelectorAll('.settings-search-item-title')).map(
      (el) => el.textContent,
    );
    expect(titles).toContain('云同步设置');
  });

  it('无匹配时显示空态', async () => {
    renderSettings();
    const input = await waitFor(() => {
      const el = document.querySelector('.settings-search-box input') as HTMLInputElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.change(input, { target: { value: 'zzz-nonexistent-xyz' } });
    await waitFor(() => {
      expect(screen.getByText('无匹配设置项')).toBeTruthy();
    });
    expect(document.querySelectorAll('.settings-search-item').length).toBe(0);
  });

  it('loads the exact section directly, then clears section on category change without losing others', async () => {
    renderSettings('/settings?tab=general&section=settings-sec-fx&from=help');
    await waitFor(() => expect(document.activeElement?.id).toBe('settings-sec-fx'));
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    const nav = document.querySelector('.settings-nav') as HTMLElement;
    const next = [...nav.querySelectorAll('button')].find((item) => item.textContent?.includes('显示'));
    expect(next).toBeTruthy();
    fireEvent.click(next!);
    const query = new URLSearchParams(screen.getByTestId('route-search').textContent ?? '');
    expect(query.get('tab')).toBe('display');
    expect(query.get('section')).toBeNull();
    expect(query.get('from')).toBe('help');
  });

  it('does not focus an anchor belonging to another tab', async () => {
    renderSettings('/settings?tab=general&section=settings-sec-cloudsync');
    await waitFor(() => expect(document.getElementById('settings-sec-legal')).not.toBeNull());
    expect(document.activeElement?.id).not.toBe('settings-sec-cloudsync');
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  });

  it('点击结果切 Tab 并给目标区块加高亮类', async () => {
    renderSettings('/settings?tab=general&from=help');
    const input = await waitFor(() => {
      const el = document.querySelector('.settings-search-box input') as HTMLInputElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.change(input, { target: { value: '云同步' } });
    await waitFor(() => {
      expect(document.querySelectorAll('.settings-search-item').length).toBeGreaterThan(0);
    });
    // 点「云同步设置」结果
    const target = Array.from(document.querySelectorAll('.settings-search-item')).find((el) =>
      el.textContent?.includes('云同步设置'),
    );
    expect(target).toBeTruthy();
    fireEvent.click(target!);

    // 切到 data Tab 后，云同步区块应挂载并被加上高亮类
    await waitFor(() => {
      const anchor = document.getElementById('settings-sec-cloudsync');
      expect(anchor).not.toBeNull();
      expect(anchor!.classList.contains(SETTINGS_SEARCH_FLASH_CLASS)).toBe(true);
      expect(document.activeElement).toBe(anchor);
    });
    const url = new URLSearchParams(screen.getByTestId('route-search').textContent ?? '');
    expect(url.get('tab')).toBe('data');
    expect(url.get('section')).toBe('settings-sec-cloudsync');
    expect(url.get('from')).toBe('help');
    // 搜索框已清空（露出目标区块）
    expect((document.querySelector('.settings-search-box input') as HTMLInputElement).value).toBe('');
  });
});
