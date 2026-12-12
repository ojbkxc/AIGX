import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  getThemeMode,
  resolveTheme,
  applyTheme,
  cycleTheme,
  initTheme,
} from './theme';

const setSystemDark = (dark: boolean): void => {
  vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
    matches: query.includes('dark') && dark,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    onchange: null,
    dispatchEvent: vi.fn(),
  })));
};

describe('theme 三态', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.setAttribute('data-theme', 'light');
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('getThemeMode 默认 system', () => {
    expect(getThemeMode()).toBe('system');
  });

  it('getThemeMode 读取持久化值并过滤非法值', () => {
    localStorage.setItem('theme', 'dark');
    expect(getThemeMode()).toBe('dark');
    localStorage.setItem('theme', 'nonsense');
    expect(getThemeMode()).toBe('system');
  });

  it('resolveTheme：system 跟随系统偏好', () => {
    setSystemDark(true);
    expect(resolveTheme('system')).toBe('dark');
    setSystemDark(false);
    expect(resolveTheme('system')).toBe('light');
  });

  it('resolveTheme：显式模式直接返回', () => {
    expect(resolveTheme('light')).toBe('light');
    expect(resolveTheme('dark')).toBe('dark');
  });

  it('applyTheme 写 DOM 属性并持久化偏好', () => {
    applyTheme('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(localStorage.getItem('theme')).toBe('dark');
  });

  it('applyTheme(system) 按系统偏好解析实际明暗', () => {
    setSystemDark(true);
    applyTheme('system');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(localStorage.getItem('theme')).toBe('system');
  });

  it('cycleTheme 在 light → dark → system 循环', () => {
    localStorage.setItem('theme', 'light');
    expect(cycleTheme()).toBe('dark');
    expect(cycleTheme()).toBe('system');
    expect(cycleTheme()).toBe('light');
  });

  it('运行中切回跟随系统会响应明暗变化，显式选择后不再跟随', () => {
    localStorage.setItem('theme', 'light');
    const media = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
    vi.stubGlobal('matchMedia', () => media);
    const cleanup = initTheme();
    const onChange = media.addEventListener.mock.calls[0][1];
    applyTheme('system');
    media.matches = true;
    onChange();
    expect(document.documentElement.dataset.theme).toBe('dark');
    applyTheme('light');
    onChange();
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(getThemeMode()).toBe('light');
    cleanup();
    expect(media.removeEventListener).toHaveBeenCalledWith('change', onChange);
  });

  it('initTheme 返回清理函数且 system 态注册监听', () => {
    localStorage.setItem('theme', 'system');
    setSystemDark(false);
    const cleanup = initTheme();
    expect(typeof cleanup).toBe('function');
    cleanup();
  });
});
