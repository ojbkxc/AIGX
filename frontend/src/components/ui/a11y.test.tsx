/**
 * D 组可访问性原语断言（PLAN §6.2：Combobox/Tabs ARIA 属性存在）。
 *
 * 覆盖：
 * - Combobox：input role=combobox + aria-expanded/aria-controls/aria-activedescendant，
 *   listbox 与高亮 option 通过 id 关联；
 * - MultiSelect：同上（多选形态）；
 * - Tabs：提供 idPrefix 时 tab 有 aria-controls，面板有 role=tabpanel 关联；
 * - Input/Select/Textarea/PasswordInput：hint/error 生成 id 且输入框 aria-describedby 绑定。
 */
import { describe, expect, it } from 'vitest';
import { render, fireEvent, screen } from '@testing-library/react';
import Combobox from './Combobox';
import MultiSelect from './MultiSelect';
import Tabs from './Tabs';
import Input from './Input';
import Select from './Select';
import Textarea from './Textarea';
import PasswordInput from './PasswordInput';

describe('Combobox ARIA', () => {
  it('输入框是 combobox，展开后关联 listbox 与高亮项', () => {
    const { container } = render(
      <Combobox value="" onChange={() => undefined} options={['a', 'b']} placeholder="选择" />,
    );
    const input = container.querySelector('input') as HTMLInputElement;
    expect(input.getAttribute('role')).toBe('combobox');
    expect(input.getAttribute('aria-expanded')).toBe('false');

    fireEvent.focus(input);
    expect(input.getAttribute('aria-expanded')).toBe('true');

    const listId = input.getAttribute('aria-controls');
    expect(listId).toBeTruthy();
    const listbox = container.querySelector(`#${listId}`);
    expect(listbox).not.toBeNull();
    expect(listbox?.getAttribute('role')).toBe('listbox');

    // aria-activedescendant 指向首个高亮项
    const activeId = input.getAttribute('aria-activedescendant');
    expect(activeId).toBeTruthy();
    const active = container.querySelector(`#${activeId}`);
    expect(active?.getAttribute('role')).toBe('option');
  });
});

describe('MultiSelect ARIA', () => {
  it('输入框是 combobox，展开后关联 listbox', () => {
    const { container } = render(
      <MultiSelect value={[]} onChange={() => undefined} options={['a', 'b']} placeholder="选择" />,
    );
    const input = container.querySelector('input') as HTMLInputElement;
    expect(input.getAttribute('role')).toBe('combobox');
    expect(input.getAttribute('aria-expanded')).toBe('false');

    fireEvent.focus(input);
    expect(input.getAttribute('aria-expanded')).toBe('true');
    const listId = input.getAttribute('aria-controls');
    expect(container.querySelector(`#${listId}`)?.getAttribute('role')).toBe('listbox');
  });
});

describe('Tabs ARIA 关联', () => {
  it('提供 idPrefix 时 tab 的 aria-controls 指向对应 tabpanel', () => {
    const { container } = render(
      <>
        <Tabs
          idPrefix="demo"
          ariaLabel="示例"
          items={[{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }]}
          active="a"
          onChange={() => undefined}
        />
        <div role="tabpanel" id="demo-panel-a" aria-labelledby="demo-tab-a" />
        <div role="tabpanel" id="demo-panel-b" aria-labelledby="demo-tab-b" hidden />
      </>,
    );
    const tabA = screen.getByRole('tab', { name: 'A' });
    expect(tabA.id).toBe('demo-tab-a');
    expect(tabA.getAttribute('aria-controls')).toBe('demo-panel-a');
    expect(container.querySelector('#demo-panel-a')?.getAttribute('role')).toBe('tabpanel');
  });
});

describe('表单原语 aria-describedby', () => {
  it('hint 生成 id 且输入框绑定', () => {
    const { container } = render(<Input label="名称" hint="提示文本" />);
    const input = container.querySelector('input') as HTMLInputElement;
    const describedBy = input.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(container.querySelector(`#${describedBy}`)?.textContent).toBe('提示文本');
  });

  it('error 优先于 hint，且标记 aria-invalid', () => {
    const { container } = render(<Input label="名称" hint="提示" error="错误" />);
    const input = container.querySelector('input') as HTMLInputElement;
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const describedBy = input.getAttribute('aria-describedby');
    expect(container.querySelector(`#${describedBy}`)?.textContent).toBe('错误');
  });

  it('Select / Textarea / PasswordInput 同样绑定 hint', () => {
    const { container } = render(
      <div>
        <Select label="分组" hint="选择分组"><option>a</option></Select>
        <Textarea label="备注" hint="多行" />
        <PasswordInput label="密码" hint="至少 8 位" />
      </div>,
    );
    for (const el of Array.from(container.querySelectorAll('select, textarea, input[type="password"]'))) {
      const describedBy = el.getAttribute('aria-describedby');
      expect(describedBy).toBeTruthy();
      expect(container.querySelector(`#${describedBy}`)).not.toBeNull();
    }
  });
});
