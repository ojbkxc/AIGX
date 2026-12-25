import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

vi.mock('../api', () => ({
  getAccountSorting: vi.fn(),
  saveAccountSorting: vi.fn(),
  applyProviderAccountSorting: vi.fn(),
  failureStatus: (error: unknown) => (error as { status?: number } | undefined)?.status,
}));

import * as api from '../api';
import AutoSortRulesPanel from './AutoSortRulesPanel';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      if (!vars) return key;
      return key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? ''));
    },
  }),
}));

const snapshot = (revision: number, rules: Record<string, unknown>, unsupported: string[] = []) => ({
  provider_order: ['Alpha', 'Beta'],
  account_order: { Alpha: ['a1', 'a2'] },
  rules: {
    revision,
    rules: rules as Record<string, { key: 'manual' | 'priority' | 'expiry'; direction: 'asc' | 'desc'; enabled: boolean }[]>,
    unsupported_keys: unsupported,
  },
});

beforeEach(() => {
  vi.mocked(api.getAccountSorting).mockResolvedValue(snapshot(3, {
    Alpha: [{ key: 'priority', direction: 'asc', enabled: true }, { key: 'expiry', direction: 'asc', enabled: false }],
  }, []));
});

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('AutoSortRulesPanel', () => {
  it('loads per-provider rules and edits enable/direction/move/add/delete/reset', async () => {
    render(<AutoSortRulesPanel provider="Alpha" />);
    await screen.findByLabelText('启用规则 优先级');
    expect(screen.queryByTestId('unsupported-notice-Alpha')).toBeNull();

    // 默认两条规则
    const enabledFirst = screen.getByLabelText('启用规则 优先级') as HTMLInputElement;
    expect(enabledFirst.checked).toBe(true);
    fireEvent.click(enabledFirst);
    expect(enabledFirst.checked).toBe(false);

    // 方向修改
    const dirSelect = screen.getByLabelText('规则方向 优先级') as HTMLSelectElement;
    fireEvent.change(dirSelect, { target: { value: 'desc' } });
    expect(dirSelect.value).toBe('desc');

    // 下移把「优先级」移到第二行
    fireEvent.click(screen.getByLabelText('下移规则 优先级'));
    expect(screen.getByLabelText('规则方向 凭据到期时间')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('上移规则 优先级'));

    // 添加规则 + 切换类型为可用余额 → 显示不支持提示
    fireEvent.click(screen.getByRole('button', { name: '添加规则' }));
    const typeSelects = screen.getAllByLabelText('规则类型') as HTMLSelectElement[];
    fireEvent.change(typeSelects[typeSelects.length - 1], { target: { value: 'balance' } });
    expect(screen.getByTestId('unsupported-notice-Alpha')).toHaveTextContent('可用余额');
    expect(screen.getByText('服务端暂不支持按此规则自动执行')).toBeInTheDocument();

    // 删除刚加的规则
    fireEvent.click(screen.getByLabelText('删除规则 可用余额'));
    expect(screen.queryByTestId('unsupported-notice-Alpha')).toBeNull();

    // 恢复默认
    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
    expect(screen.getByLabelText('启用规则 凭据到期时间')).toBeChecked();
  });

  it('saves rules with CAS revision, strips unsupported keys from payload and warns', async () => {
    vi.mocked(api.saveAccountSorting).mockResolvedValue(snapshot(4, {
      Alpha: [{ key: 'priority', direction: 'asc', enabled: true }, { key: 'expiry', direction: 'asc', enabled: false }],
    }, ['expiry']));
    render(<AutoSortRulesPanel provider="Alpha" />);
    await screen.findByLabelText('启用规则 优先级');

    fireEvent.click(screen.getByRole('button', { name: '添加规则' }));
    const types = screen.getAllByLabelText('规则类型') as HTMLSelectElement[];
    fireEvent.change(types[types.length - 1], { target: { value: 'createdAt' } });
    fireEvent.click(screen.getByRole('button', { name: '保存规则' }));

    await waitFor(() => expect(api.saveAccountSorting).toHaveBeenCalledTimes(1));
    const payload = vi.mocked(api.saveAccountSorting).mock.calls[0][1];
    expect(payload.expected_revision).toBe(3);
    expect(payload.provider).toBe('Alpha');
    expect(payload.rules?.every(rule => rule.key === 'manual' || rule.key === 'priority' || rule.key === 'expiry')).toBe(true);
    // 回执含 expiry 在 unsupported_keys 中 → 明确提示
    expect(await screen.findByRole('status')).toHaveTextContent('expiry');
  });

  it('shows server unsupported_keys for listed rules and does not leak from unlisted capability flags', async () => {
    // 真实后端 sorting.rs 恒返回 unsupported_keys: ["balance", "credit"]
    vi.mocked(api.getAccountSorting).mockResolvedValueOnce(snapshot(3, {
      Alpha: [{ key: 'expiry', direction: 'asc', enabled: true }],
    }, ['balance', 'credit']));
    render(<AutoSortRulesPanel provider="Alpha" />);
    await screen.findByLabelText('启用规则 凭据到期时间');
    // 列表里还没加 balance 规则时不误报
    expect(screen.queryByTestId('unsupported-notice-Alpha')).toBeNull();
  });

  it('shows version conflict and refresh button on 409', async () => {
    vi.mocked(api.saveAccountSorting).mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }));
    render(<AutoSortRulesPanel provider="Alpha" />);
    await screen.findByLabelText('启用规则 优先级');
    fireEvent.click(screen.getByRole('button', { name: '保存规则' }));
    expect(await screen.findByText(/版本冲突/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '刷新最新规则' })).toBeInTheDocument();
  });

  it('does not apply a partial provider or an unsaved draft', async () => {
    const { rerender } = render(<AutoSortRulesPanel provider="Alpha" members={['a1']} />);
    await screen.findByLabelText('启用规则 优先级');
    const apply = screen.getByRole('button', { name: '立即按规则排序' });
    expect(apply).toBeDisabled();
    rerender(<AutoSortRulesPanel provider="Alpha" members={['a1','a2']} />);
    expect(apply).toBeEnabled();
    fireEvent.click(screen.getByLabelText('启用规则 凭据到期时间'));
    expect(apply).toBeDisabled();
    expect(api.applyProviderAccountSorting).not.toHaveBeenCalled();
  });

  it('applies sorting via real API and calls onApplied', async () => {
    vi.mocked(api.applyProviderAccountSorting).mockResolvedValue(['a2', 'a1']);
    const onApplied = vi.fn();
    render(<AutoSortRulesPanel provider="Alpha" onApplied={onApplied} />);
    await screen.findByLabelText('启用规则 优先级');
    fireEvent.click(screen.getByRole('button', { name: '立即按规则排序' }));
    await waitFor(() => expect(api.applyProviderAccountSorting).toHaveBeenCalledTimes(1));
    expect(api.applyProviderAccountSorting).toHaveBeenCalledWith(expect.any(AbortSignal), 'Alpha', 3, ['a1', 'a2']);
    expect(onApplied).toHaveBeenCalledTimes(1);
  });
});
