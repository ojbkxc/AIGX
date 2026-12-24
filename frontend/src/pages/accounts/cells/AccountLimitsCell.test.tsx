import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AccountLimitsCell from './AccountLimitsCell';
import { accountRpmPolicy } from '../api';
import type { Account } from '../types';
import type { AccountLimiterRule } from '../configTypes';

vi.mock('../api', () => ({
  accountRpmPolicy: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh', resolvedLanguage: 'zh', isInitialized: false, exists: () => false } }),
}));

const accountId = '123e4567-e89b-42d3-a456-426614174000';
const rules: AccountLimiterRule[] = [
  { id: 'r1', kind: 'token', threshold: 50000, window_seconds: 3600, condition: 'model == "claude"', enabled: true },
  { id: 'r2', kind: 'low_balance', threshold: 2, window_seconds: 0, enabled: false },
];

const account = {
  id: accountId,
  provider: 'demo',
  limiters: rules,
  maxRpm: 120,
  rpmWaitSeconds: 5,
} as unknown as Account;

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('AccountLimitsCell', () => {
  it('shows rule count and RPM badge and loads rules + live RPM policy in modal', async () => {
    vi.mocked(accountRpmPolicy).mockResolvedValue({ policy_revision: 3, max_rpm: 60, storage_supports_enable: true });
    render(<AccountLimitsCell account={account} rpmPolicyText="原生策略：60 RPM" />);

    fireEvent.click(screen.getByRole('button', { name: /2 条规则/ }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Token 窗口');
    expect(dialog.textContent).toContain('50000');
    expect(dialog.textContent).toContain('1 小时');
    expect(dialog.textContent).toContain('model == "claude"');
    expect(dialog.textContent).toContain('已启用');
    expect(dialog.textContent).toContain('已停用');
    expect(dialog.textContent).toContain('原生策略：60 RPM');

    await waitFor(() => expect(accountRpmPolicy).toHaveBeenCalledWith(expect.any(AbortSignal), accountId));
    await screen.findByText(/每分钟出站尝试上限：60 RPM/);
  });

  it('invokes onClearLimits with remaining rules for single clear and [] for clear all', async () => {
    vi.mocked(accountRpmPolicy).mockResolvedValue({ policy_revision: 1, max_rpm: 0, storage_supports_enable: false });
    const onClearLimits = vi.fn().mockResolvedValue(undefined);
    render(<AccountLimitsCell account={account} onClearLimits={onClearLimits} />);

    fireEvent.click(screen.getByRole('button', { name: /2 条规则/ }));
    await screen.findByRole('dialog');

    fireEvent.click(screen.getAllByRole('button', { name: '清除' })[0]!);
    await waitFor(() => expect(onClearLimits).toHaveBeenCalledWith([rules[1]]));
    expect(screen.queryByText('50000')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '清除全部限制器' }));
    await waitFor(() => expect(onClearLimits).toHaveBeenLastCalledWith([]));
  });

  it('disables clear actions with explanation when onClearLimits is missing, and reports clear failure', async () => {
    vi.mocked(accountRpmPolicy).mockRejectedValue(new Error('no rpm'));
    render(<AccountLimitsCell account={account} />);
    fireEvent.click(screen.getByRole('button', { name: /2 条规则/ }));
    const allBtn = await screen.findByRole('button', { name: '清除全部限制器' }) as HTMLButtonElement;
    expect(allBtn.disabled).toBe(true);
    expect(screen.getAllByText('父组件未提供持久化回调，无法清除').length).toBeGreaterThan(0);
    await screen.findByText(/RPM 策略读取失败/);

    cleanup();
    vi.mocked(accountRpmPolicy).mockResolvedValue({ policy_revision: 1, max_rpm: 10, storage_supports_enable: true });
    const failing = vi.fn().mockRejectedValue(new Error('conflict 409'));
    render(<AccountLimitsCell account={account} onClearLimits={failing} />);
    fireEvent.click(screen.getByRole('button', { name: /2 条规则/ }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: '清除全部限制器' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('conflict 409');
    expect(screen.getByText(/50000/)).toBeTruthy();
  });
});
