/**
 * 破甲 · 开关区（SwitchRows）：保存语义说明与开关即时落库行为。
 *
 * 钉住：开关点一下立即调用 onToggle（父组件即时 PUT），但文本框要按底部「保存」——
 * 这段说明必须在开关区可见，否则用户改完文本框直接离开就丢了草稿。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { SWITCHES, type BoolKey } from '../lib/purge-logic';
import { SwitchRows } from './purge-settings';

const t = ((key: string) => key) as unknown as TFunction;

function renderRows(over: { disabled?: boolean } = {}) {
  const onToggle = vi.fn();
  const onJump = vi.fn();
  const view = render(
    <SwitchRows
      flags={SWITCHES.map(() => false)}
      disabled={over.disabled ?? false}
      onToggle={onToggle}
      onJump={onJump}
      t={t}
    />,
  );
  return { view, onToggle, onJump };
}

describe('SwitchRows 保存语义', () => {
  it('显示「开关即时生效 / 表单字段需保存」统一说明', () => {
    const { view } = renderRows();
    expect(view.getByTestId('purge-switch-save-hint').textContent).toBe(
      '开关改动即时生效；表单字段需点底部「保存」生效。',
    );
  });

  it('点开关立即回调 onToggle（即时生效，不经过底部保存）', () => {
    const { view, onToggle } = renderRows();
    const switches = view.getAllByRole('switch');
    expect(switches.length).toBeGreaterThan(0);
    fireEvent.click(switches[0]);
    expect(onToggle).toHaveBeenCalledTimes(1);
    const key = SWITCHES.find((item) => item.key !== 'enabled')!.key as BoolKey;
    expect(onToggle).toHaveBeenCalledWith(key, true);
  });

  it('disabled 时开关禁用，点击不回调', () => {
    const { view, onToggle } = renderRows({ disabled: true });
    const switches = view.getAllByRole('switch');
    fireEvent.click(switches[0]);
    expect(onToggle).not.toHaveBeenCalled();
  });
});
