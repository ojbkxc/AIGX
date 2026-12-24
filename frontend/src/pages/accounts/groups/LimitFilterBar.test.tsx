import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import LimitFilterBar, { SelectAllFilteredButton } from './LimitFilterBar';

afterEach(cleanup);

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      if (!vars) return key;
      return key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? ''));
    },
  }),
}));

describe('LimitFilterBar', () => {
  it('renders three segments with counts and switches value on click', () => {
    const onChange = vi.fn();
    render(<LimitFilterBar value="all" counts={{ all: 12, normal: 9, limited: 3 }} onChange={onChange} />);
    expect(screen.getByRole('button', { name: '全部 (12)' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: '正常 (9)' }));
    expect(onChange).toHaveBeenCalledWith('normal');
    fireEvent.click(screen.getByRole('button', { name: '已限流 (3)' }));
    expect(onChange).toHaveBeenCalledWith('limited');
  });

  it('disables all segments when disabled (e.g. status = disabled)', () => {
    const onChange = vi.fn();
    render(<LimitFilterBar value="all" disabled onChange={onChange} />);
    for (const btn of screen.getAllByRole('button')) expect(btn).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '已限流' }));
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('SelectAllFilteredButton', () => {
  it('calls onSelectAll and onClear and shows selected counts', async () => {
    const onSelectAll = vi.fn().mockResolvedValue(undefined);
    const onClear = vi.fn();
    render(<SelectAllFilteredButton total={80} selectedCount={10} onSelectAll={onSelectAll} onClear={onClear} />);
    expect(screen.getByText('已选 10 个')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '选择全部 80 个筛选结果' }));
    await waitFor(() => expect(onSelectAll).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '清空选择' }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it('surfaces onSelectAll errors instead of pretending success', async () => {
    const onSelectAll = vi.fn().mockRejectedValue(new Error('selection failed'));
    render(<SelectAllFilteredButton total={20} selectedCount={0} onSelectAll={onSelectAll} onClear={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '选择全部 20 个筛选结果' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('selection failed');
  });
});
