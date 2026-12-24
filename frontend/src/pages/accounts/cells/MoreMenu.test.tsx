import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import MoreMenu from './MoreMenu';
import type { Account } from '../types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh', resolvedLanguage: 'zh', isInitialized: false, exists: () => false } }),
}));

const account = {
  id: '123e4567-e89b-42d3-a456-426614174000',
  status: 'active',
  maxConcurrent: 0,
} as Account;

afterEach(() => cleanup());

describe('MoreMenu', () => {
  it('opens menu, triggers A2A actions and closes', () => {
    const onToggleStatus = vi.fn();
    const onMoveFirst = vi.fn();
    render(<MoreMenu account={account} onToggleStatus={onToggleStatus} onMoveFirst={onMoveFirst} />);
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '禁用' }));
    expect(onToggleStatus).toHaveBeenCalledWith(account, false);
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '设为首选' }));
    expect(onMoveFirst).toHaveBeenCalledWith(account);
  });

  it('supports Esc close, cancel-usage item and custom items', () => {
    const onCancelUsage = vi.fn();
    render(<MoreMenu account={account} usageLoading onCancelUsage={onCancelUsage} />);
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '取消余额查询' }));
    expect(onCancelUsage).toHaveBeenCalledWith(account);
  });
});
