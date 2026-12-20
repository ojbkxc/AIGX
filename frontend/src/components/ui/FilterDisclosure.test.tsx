/**
 * FilterDisclosure —— 高级筛选收纳（桌面展开 / 手机底部抽屉）回归。
 *
 * 覆盖：
 * 1) 桌面（matchMedia 不匹配）：默认展开，面板可见；
 * 2) 手机（matchMedia 命中）：默认收起，aria-expanded=false；点筛选展开；
 *    出现遮罩节点，点遮罩收起并回调 onOpenChange(false)、焦点归还筛选按钮；
 *    焦点在组件内按 Esc 收起；
 * 3) 已应用计数与「重置高级筛选」：回调触发；
 * 4) matchMedia 缺失（旧环境）不崩溃，按桌面默认展开。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import FilterDisclosure from './FilterDisclosure';

function stubMatchMedia(matches: boolean): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

beforeEach(() => {
  stubMatchMedia(false);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('FilterDisclosure 桌面', () => {
  it('默认展开：面板不 hidden，aria-expanded=true', () => {
    const { container } = render(
      <FilterDisclosure primary={<input aria-label="搜索" />}>
        <div data-testid="panel-content">高级面板</div>
      </FilterDisclosure>,
    );
    const toggle = screen.getByRole('button', { name: '筛选' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('.filter-disclosure-panel')?.hasAttribute('hidden')).toBe(false);
    expect(screen.getByTestId('panel-content')).toBeTruthy();
  });

  it('点击筛选收起面板并回调 onOpenChange(false)', () => {
    const onOpenChange = vi.fn();
    const { container } = render(
      <FilterDisclosure onOpenChange={onOpenChange}>
        <div>高级面板</div>
      </FilterDisclosure>,
    );
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(container.querySelector('.filter-disclosure-panel')?.hasAttribute('hidden')).toBe(true);
  });

  it('matchMedia 缺失时不崩溃（按桌面默认展开）', () => {
    vi.unstubAllGlobals();
    const original = window.matchMedia;
    // @ts-expect-error 模拟旧环境缺失 matchMedia
    window.matchMedia = undefined;
    try {
      const { container } = render(<FilterDisclosure><div>高级面板</div></FilterDisclosure>);
      expect(container.querySelector('.filter-disclosure-panel')?.hasAttribute('hidden')).toBe(false);
    } finally {
      window.matchMedia = original;
    }
  });
});

describe('FilterDisclosure 手机底部抽屉', () => {
  it('默认收起；展开后渲染遮罩；点遮罩收起并归还焦点', () => {
    stubMatchMedia(true);
    const onOpenChange = vi.fn();
    const { container } = render(
      <FilterDisclosure onOpenChange={onOpenChange}>
        <div>高级面板</div>
      </FilterDisclosure>,
    );
    const toggle = screen.getByRole('button', { name: '筛选' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.filter-disclosure-panel')?.hasAttribute('hidden')).toBe(true);
    expect(container.querySelector('.filter-disclosure-backdrop')).toBeNull();

    fireEvent.click(toggle);
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    expect(container.querySelector('.filter-disclosure-panel')?.hasAttribute('hidden')).toBe(false);
    const backdrop = container.querySelector('.filter-disclosure-backdrop');
    expect(backdrop).not.toBeNull();

    (toggle as HTMLElement).focus();
    fireEvent.click(backdrop!);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect(container.querySelector('.filter-disclosure-panel')?.hasAttribute('hidden')).toBe(true);
    expect(document.activeElement).toBe(toggle);
  });

  it('焦点在组件内按 Esc 收起抽屉', () => {
    stubMatchMedia(true);
    const { container } = render(
      <FilterDisclosure>
        <input aria-label="用户名" />
      </FilterDisclosure>,
    );
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    const input = screen.getByLabelText('用户名');
    input.focus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(container.querySelector('.filter-disclosure-panel')?.hasAttribute('hidden')).toBe(true);
  });

  it('已应用计数与重置高级筛选按钮', () => {
    const onResetAdvanced = vi.fn();
    const { container } = render(
      <FilterDisclosure activeCount={2} onResetAdvanced={onResetAdvanced}>
        <div>高级面板</div>
      </FilterDisclosure>,
    );
    expect(container.querySelector('.filter-disclosure-count')?.textContent).toBe('2');
    fireEvent.click(screen.getByRole('button', { name: '重置高级筛选' }));
    expect(onResetAdvanced).toHaveBeenCalledTimes(1);
  });
});
