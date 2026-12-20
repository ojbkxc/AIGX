/**
 * BulkActionBar —— 「批量仅在选中后展开」共享原语回归。
 *
 * 断言：未选中不渲染；选中后出现计数/取消选择/操作按钮；计数 aria-live；
 * onClear 回调；自定义文案/aria-label 覆盖。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import i18n from 'i18next';
import BulkActionBar from './BulkActionBar';
import { i18nReady } from '../../i18n';

beforeEach(async () => {
  localStorage.setItem('i18n_lang', 'zh');
  await i18nReady;
  await i18n.changeLanguage('zh');
});

describe('BulkActionBar', () => {
  it('selectedCount <= 0 时不渲染任何节点', () => {
    const { container } = render(
      <BulkActionBar selectedCount={0}>
        <button type="button">删除所选</button>
      </BulkActionBar>,
    );
    expect(container.firstChild).toBeNull();
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('选中后渲染数量、取消选择与操作按钮，取消触发 onClear', () => {
    const onClear = vi.fn();
    render(
      <BulkActionBar selectedCount={3} onClear={onClear}>
        <button type="button">删除所选</button>
      </BulkActionBar>,
    );
    const region = screen.getByRole('region', { name: '批量操作' });
    expect(region.className).toContain('ui-bulk-bar');
    const count = region.querySelector('.ui-bulk-bar-count');
    expect(count?.textContent).toBe('已选择 3 条');
    expect(count?.getAttribute('aria-live')).toBe('polite');
    expect(screen.getByRole('button', { name: '删除所选' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消选择' }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it('支持自定义 ariaLabel 与 clearLabel；不传 onClear 时不渲染取消按钮', () => {
    const { rerender } = render(
      <BulkActionBar selectedCount={2} ariaLabel="已选账号操作">
        <button type="button">启用</button>
      </BulkActionBar>,
    );
    expect(screen.getByRole('region', { name: '已选账号操作' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '取消选择' })).toBeNull();

    rerender(
      <BulkActionBar selectedCount={2} onClear={vi.fn()} clearLabel="清空所选">
        <button type="button">启用</button>
      </BulkActionBar>,
    );
    expect(screen.getByRole('button', { name: '清空所选' })).toBeTruthy();
  });
});
