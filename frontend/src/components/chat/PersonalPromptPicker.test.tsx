import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import PersonalPromptPicker from './PersonalPromptPicker';

afterEach(() => { cleanup(); localStorage.clear(); });

it('filters disabled or malformed records and previews literal text before insertion', () => {
  localStorage.setItem('aigx_prompts', JSON.stringify([
    { name: '检查清单', content: '<b>检查具体风险</b>', tags: ['校对'], enabled: true },
    { name: '关闭条目', content: '不展示', enabled: false },
    { name: 1, content: '格式错误' },
    { name: '另一条', content: '分析' },
  ]));
  const insert = vi.fn();
  const { container } = render(<PersonalPromptPicker onInsert={insert} />);
  expect(screen.queryByText('关闭条目')).toBeNull();
  const link = screen.getByRole('link', { name: '管理提示词' });
  expect(link.getAttribute('href')).toBe('/prompts');
  expect(link.getAttribute('target')).toBe('_blank');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '校对' } });
  expect(screen.queryByText('另一条')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /检查清单/ }));
  expect(screen.getByRole('region', { name: '提示词预览' }).textContent).toContain('<b>检查具体风险</b>');
  expect(container.querySelector('pre b')).toBeNull();
  expect(insert).not.toHaveBeenCalled();
  fireEvent.click(within(screen.getByRole('region', { name: '提示词预览' })).getByRole('button', { name: '追加到草稿' }));
  expect(insert).toHaveBeenCalledTimes(1);
  expect(insert).toHaveBeenCalledWith('<b>检查具体风险</b>');
});
