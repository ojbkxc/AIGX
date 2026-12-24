import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import UsageDetailModal from './UsageDetailModal';
import type { ProviderUsageItem } from '../api';
import type { Account } from '../types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh', resolvedLanguage: 'zh', isInitialized: false, exists: () => false } }),
}));

const account = {
  id: '123e4567-e89b-42d3-a456-426614174000',
  provider: 'workbuddy',
  label: '主账号',
} as Account;

afterEach(() => cleanup());

const baseProps = {
  open: true,
  account,
  onClose: vi.fn(),
  onRefresh: vi.fn(),
};

describe('UsageDetailModal', () => {
  it('renders nothing when closed and calls onRefresh / onClose when open', () => {
    const onRefresh = vi.fn();
    const onClose = vi.fn();
    const { rerender } = render(<UsageDetailModal {...baseProps} open={false} item={null} onRefresh={onRefresh} onClose={onClose} />);
    expect(screen.queryByRole('dialog')).toBeNull();

    rerender(<UsageDetailModal {...baseProps} item={null} onRefresh={onRefresh} onClose={onClose} />);
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('主账号');
    fireEvent.click(screen.getByRole('button', { name: '重查' }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it('renders usage windows with progress bar, used/limit/remaining and reset time', () => {
    const resetMs = new Date('2030-05-01T12:30:00Z').getTime();
    const item: ProviderUsageItem = {
      account_id: account.id,
      supported: true,
      usage: {
        windows: [
          { window: '5h', used: 20, limit: 100, remaining: 80, resetAt: resetMs },
          { window: 'weekly', remainingPercent: 65, reset_at: resetMs },
        ],
      },
    };
    render(<UsageDetailModal {...baseProps} item={item} />);
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('5 小时');
    expect(dialog.textContent).toContain('每周');
    expect(dialog.textContent).toContain('重置时间：');
    const bar = screen.getByRole('progressbar', { name: /5 小时/ });
    expect(bar.getAttribute('aria-valuenow')).toBe('80');
    const expectedReset = new Date(resetMs);
    const stamp = `${expectedReset.getFullYear()}-${String(expectedReset.getMonth() + 1).padStart(2, '0')}-${String(expectedReset.getDate()).padStart(2, '0')} ${String(expectedReset.getHours()).padStart(2, '0')}:${String(expectedReset.getMinutes()).padStart(2, '0')}`;
    expect(dialog.textContent).toContain(stamp);
  });

  it('shows 未返回该项读数 for sections without data', () => {
    render(<UsageDetailModal {...baseProps} item={{ account_id: account.id, supported: true, usage: {} }} />);
    expect(screen.getAllByText('未返回该项读数').length).toBe(3);
  });

  it('renders model quotas including model_quotas alias and rate-limit badge', () => {
    render(<UsageDetailModal {...baseProps} item={{
      account_id: account.id,
      supported: true,
      usage: {
        model_quotas: [
          { model: 'claude-4-6', used: 10, limit: 20, limited: true, reason: '429 upstream' },
          { name: 'gpt-5', remainingPercent: 90 },
        ],
      },
    }} />);
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('claude-4-6');
    expect(dialog.textContent).toContain('gpt-5');
    expect(dialog.textContent).toContain('已限流');
  });

  it('renders credits with amounts and expiry, 每日重置 for daily packs, and sorts expiring first', () => {
    const soonExpire = Date.now() + 2 * 86400_000;
    const lateExpire = Date.now() + 10 * 86400_000;
    const dailyEnd = Date.now() + 5 * 3600_000;
    const item: ProviderUsageItem = {
      account_id: account.id,
      supported: true,
      usage: {
        credits: [
          { name: 'LatePack', total: 200, used: 10, remain: 190, expireAt: lateExpire, unit: '积分' },
          { name: 'SoonPack', total: 100, used: 20, remain: 80, expireAt: soonExpire, grantAt: soonExpire - 20 * 86400_000, unit: '积分' },
          { name: 'DailyPack', daily: true, total: 50, used: 5, remain: 45, expireAt: dailyEnd, unit: '积分' },
        ],
      },
    };
    render(<UsageDetailModal {...baseProps} item={item} />);
    const dialog = screen.getByRole('dialog');

    // 默认「即将过期优先」：SoonPack 排在 LatePack 前
    const soonEl = screen.getByText('SoonPack');
    const lateEl = screen.getByText('LatePack');
    expect(soonEl.compareDocumentPosition(lateEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // 关闭排序开关后恢复原始顺序：LatePack 在前
    const toggle = screen.getByRole('checkbox', { name: '即将过期优先' });
    expect((toggle as HTMLInputElement).checked).toBe(true);
    fireEvent.click(toggle);
    expect(screen.getByText('LatePack').compareDocumentPosition(screen.getByText('SoonPack')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // 面值/已用/剩余读数
    expect(dialog.textContent).toContain('面值 100');
    expect(dialog.textContent).toContain('已用 20');
    expect(dialog.textContent).toContain('剩余 80');

    // daily 包显示每日重置而不是到期时间
    const dailyCard = screen.getByText('DailyPack').closest('.pa-usage-card')!;
    expect(dailyCard.textContent).toContain('每日重置');
    expect(dailyCard.textContent).not.toContain('到期');
  });

  it('collapses used-up / expired packs by default and expands on click; toggles raw JSON', () => {
    const item: ProviderUsageItem = {
      account_id: account.id,
      supported: true,
      usage: {
        balance: 42,
        credits: [
          { name: 'LivePack', total: 10, used: 1, remain: 9, expireAt: Date.now() + 86400_000 },
          { name: 'SpentPack', total: 100, used: 100, remain: 0 },
          { name: 'ExpiredPack', total: 50, remain: 50, expire_at: Date.now() - 60_000 },
        ],
      },
    };
    render(<UsageDetailModal {...baseProps} item={item} />);
    expect(screen.getByText('LivePack')).toBeTruthy();
    expect(screen.queryByText('SpentPack')).toBeNull();
    expect(screen.queryByText('ExpiredPack')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /已用完 \/ 已过期/ }));
    expect(screen.getByText('SpentPack')).toBeTruthy();
    expect(screen.getByText('ExpiredPack')).toBeTruthy();

    expect(document.body.querySelector('pre')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '原始读数' }));
    expect(document.body.querySelector('pre')?.textContent).toContain('"balance": 42');
  });

  it('explains unsupported account usage without fabricating zero readings', () => {
    render(<UsageDetailModal {...baseProps} item={{
      account_id: account.id, supported: false, reason: 'runner_unavailable',
    }} />);
    expect(screen.getByRole('dialog').textContent).toContain('暂不支持');
    expect(screen.getByRole('dialog').textContent).toContain('runner_unavailable');
  });
});
