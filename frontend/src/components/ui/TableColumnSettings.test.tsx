/**
 * TableColumnSettings —— 公共列设置面板回归（手机底部抽屉改动后的契约）。
 *
 * 覆盖：open=false 不渲染；open=true 渲染面板与手机遮罩；点遮罩调用 onClose；
 * 显隐开关/对齐三档仍触发 onChange；不通过 role=dialog（避免干扰整页 dialog 计数）。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import TableColumnSettings from './TableColumnSettings';
import type { TableColumnDef, TableColumnItem } from '../../lib/tableColumns';

const defs: TableColumnDef[] = [
  { key: 'name', label: '名称', locked: true },
  { key: 'status', label: '状态' },
];

const items: TableColumnItem[] = [
  { key: 'name', visible: true, align: 'left' },
  { key: 'status', visible: true, align: 'left' },
];

describe('TableColumnSettings', () => {
  it('open=false 不渲染面板与遮罩', () => {
    const { container } = render(
      <TableColumnSettings open={false} onClose={vi.fn()} defs={defs} items={items} onChange={vi.fn()} onReset={vi.fn()} />,
    );
    expect(container.querySelector('.tbl-colset')).toBeNull();
    expect(container.querySelector('.tbl-colset-backdrop')).toBeNull();
  });

  it('open=true 渲染面板与手机遮罩；点遮罩调用 onClose', () => {
    const onClose = vi.fn();
    const { container } = render(
      <TableColumnSettings open onClose={onClose} defs={defs} items={items} onChange={vi.fn()} onReset={vi.fn()} />,
    );
    expect(container.querySelector('.tbl-colset')).not.toBeNull();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    const backdrop = container.querySelector('.tbl-colset-backdrop');
    expect(backdrop?.getAttribute('aria-hidden')).toBe('true');
    fireEvent.click(backdrop!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('显隐与对齐操作仍触发 onChange(next, persist=true)', () => {
    const onChange = vi.fn();
    render(
      <TableColumnSettings open onClose={vi.fn()} defs={defs} items={items} onChange={onChange} onReset={vi.fn()} />,
    );
    // 锁定列的开关禁用；状态列可切换
    const statusSwitch = screen.getByLabelText('显示：状态') as HTMLInputElement;
    expect(statusSwitch.disabled).toBe(false);
    const lockedSwitch = screen.getByLabelText('显示：名称') as HTMLInputElement;
    expect(lockedSwitch.disabled).toBe(true);
    fireEvent.click(statusSwitch);
    expect(onChange).toHaveBeenLastCalledWith(
      [
        { key: 'name', visible: true, align: 'left' },
        { key: 'status', visible: false, align: 'left' },
      ],
      true,
    );

    const center = screen.getAllByRole('button', { name: '中' })[1];
    fireEvent.click(center);
    expect(onChange).toHaveBeenLastCalledWith(
      [
        { key: 'name', visible: true, align: 'left' },
        { key: 'status', visible: true, align: 'center' },
      ],
      true,
    );
  });
});
