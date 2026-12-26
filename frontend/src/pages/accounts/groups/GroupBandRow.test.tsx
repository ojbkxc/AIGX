import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      if (!vars) return key;
      return key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? ''));
    },
  }),
}));
vi.mock('../ProviderIcon', () => ({ default: ({ provider }: { provider: string }) => <span data-testid="icon">{provider}</span> }));

import GroupBandRow from './GroupBandRow';
import type { GroupAction } from './GroupBandRow';
import GroupBalanceBadge, { computeGroupBalance, savedGroupBalance, groupBalanceTextOf } from './GroupBalanceBadge';
import FilterSummary from './FilterSummary';

afterEach(cleanup);

const baseProps = {
  provider: 'Alpha',
  label: 'Alpha',
  total: 5,
  enabledCount: 0,
  disabledCount: 5,
  limitedCount: 0,
  collapsed: false,
  onToggleCollapsed: vi.fn(),
  pickedCount: 0,
  onPickAll: vi.fn(),
  onAction: vi.fn(),
};

describe('GroupBandRow', () => {
  it('renders real 0 counts and group balance with partial readings warning', () => {
    render(<table><tbody><GroupBandRow {...baseProps}
      groupBalance={{ totalText: '120 积分', lowRatioText: '45%', partial: true }} /></tbody></table>);
    expect(screen.getByText('总数 5')).toBeInTheDocument();
    expect(screen.getByText('启用 0')).toBeInTheDocument();
    expect(screen.getByText('禁用 5')).toBeInTheDocument();
    expect(screen.getByText('限流 0')).toBeInTheDocument();
    expect(screen.getByTestId('group-balance-text')).toHaveTextContent('120 积分');
    expect(screen.getByTestId('group-balance-text')).toHaveTextContent('45%');
    expect(screen.getByLabelText('部分读数')).toBeInTheDocument();
  });

  it('toggles collapse from group name and keyboard but not from checkbox or buttons', () => {
    const onToggle = vi.fn();
    const onPick = vi.fn();
    const onAction = vi.fn();
    render(<table><tbody><GroupBandRow {...baseProps} collapsed={true}
      onToggleCollapsed={onToggle} onPickAll={onPick} onAction={onAction} /></tbody></table>);
    const nameBtn = screen.getByRole('button', { name: /Alpha/ });
    expect(nameBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(nameBtn);
    expect(onToggle).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(nameBtn, { key: 'Enter' });
    fireEvent.keyDown(nameBtn, { key: ' ' });
    expect(onToggle).toHaveBeenCalledTimes(3);

    fireEvent.click(screen.getByLabelText('全选本组账号'));
    expect(onPick).toHaveBeenCalledWith(true);
    expect(onToggle).toHaveBeenCalledTimes(3);

    fireEvent.click(screen.getByRole('button', { name: '分组设置' }));
    expect(onAction).toHaveBeenCalledWith('group-settings');
    expect(onToggle).toHaveBeenCalledTimes(3);
  });

  it('invokes onAction for every group menu item and closes menu on Esc/outside click', () => {
    const onAction = vi.fn();
    render(<table><tbody><GroupBandRow {...baseProps} onAction={onAction} /></tbody></table>);
    const trigger = screen.getByRole('button', { name: '本组操作' });

    const cases: Array<[string | RegExp, GroupAction]> = [
      [/整组启用/, 'enable'],
      [/整组禁用/, 'disable'],
      ['批量本组', 'batch'],
      ['导出本组', 'export'],
    ];
    for (const [label, action] of cases) {
      fireEvent.click(trigger);
      const menu = screen.getByRole('menu');
      fireEvent.click(within(menu).getByRole('menuitem', { name: label }));
      expect(onAction).toHaveBeenLastCalledWith(action);
      expect(screen.queryByRole('menu')).toBeNull();
    }

    fireEvent.click(trigger);
    const menuItems = within(screen.getByRole('menu')).getAllByRole('menuitem');
    // 菜单内「组内添加账号」「分组设置」「折叠本组」
    fireEvent.click(menuItems.find(el => el.textContent === '组内添加账号')!);
    expect(onAction).toHaveBeenLastCalledWith('add-account');
    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByRole('menu')).getAllByRole('menuitem').find(el => el.textContent === '分组设置')!);
    expect(onAction).toHaveBeenLastCalledWith('group-settings');
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitem', { name: '折叠本组' }));
    expect(onAction).toHaveBeenLastCalledWith('toggle-collapse');

    // Esc 关闭不触发动作
    fireEvent.click(trigger);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onAction).toHaveBeenCalledTimes(7);
  });

  it('supports indeterminate pick state and onPickAll', () => {
    const onPickAll = vi.fn();
    render(<table><tbody><GroupBandRow {...baseProps} pickedCount={2} total={5} onPickAll={onPickAll} /></tbody></table>);
    const checkbox = screen.getByLabelText('全选本组账号') as HTMLInputElement;
    expect(checkbox.indeterminate).toBe(true);
    fireEvent.click(checkbox);
    expect(onPickAll).toHaveBeenCalledWith(true);
  });
});

describe('computeGroupBalance and GroupBalanceBadge', () => {
  it('sums only known balances while counting nulls toward partial', () => {
    const summary = computeGroupBalance([
      { balance: 10.5, unit: 'USD', lowRatio: 80 },
      null,
      { balance: null },
      { balance: 20.25, unit: 'USD', lowRatio: 35 },
    ]);
    expect(summary).toEqual({ total: 30.75, knownCount: 2, totalCount: 4, minRatio: 35, partial: true, unit: 'USD' });
    const text = groupBalanceTextOf(summary);
    expect(text.totalText).toBe('30.75 USD');
    expect(text.lowRatioText).toBe('35%');
    expect(text.partial).toBe(true);

    const empty = computeGroupBalance([null, null]);
    expect(empty.total).toBeNull();
    expect(empty.partial).toBe(true);
  });

  it('only aggregates same-unit, current-generation, same-tenant saved account readings', () => {
    const accounts = ['a','b'].map(id=>({id,provider:'p',tenant_id:'t',generation:1,status:'active',credential:{present:true,updated_at_ms:2,expires_at_ms:null}})) as import('../types').Account[];
    const rows = accounts.map(a=>({account_id:a.id,provider:'p',supported:true,usage:{balance:0,unit:'USD',generation:1,checked_at:123}}));
    expect(savedGroupBalance(accounts,rows,120)?.total).toBe(0);
    expect(savedGroupBalance(accounts,[rows[0],{...rows[1],usage:{...rows[1].usage,unit:'CNY'}}],120)).toBeNull();
    expect(savedGroupBalance(accounts,[{...rows[0],usage:{...rows[0].usage,generation:2}}],120)).toBeNull();
    expect(savedGroupBalance(accounts,[rows[0],rows[0]],120)).toBeNull();
    expect(savedGroupBalance(accounts,[{...rows[0],usage:{windows:[{balance:100}]}}],120)).toBeNull();
    expect(savedGroupBalance([{...accounts[0],tenant_id:'other'},accounts[1]],rows,120)).toBeNull();
    expect(savedGroupBalance(accounts,[rows[0]],120)).toMatchObject({partial:true,knownCount:1,totalCount:2});
    expect(savedGroupBalance(accounts, rows, null)).toBeNull();
    expect(savedGroupBalance(accounts, rows, 130)).toBeNull();
    expect(savedGroupBalance(accounts.map(a=>({...a,status:'disabled'})), rows, 120)).toBeNull();
  });

  it('renders badge with min ratio and partial notice', () => {
    render(<GroupBalanceBadge balance={computeGroupBalance([{ balance: 12, unit: 'USD', lowRatio: 50 }, null])} />);
    expect(screen.getByTestId('group-balance-badge')).toHaveTextContent('12');
    expect(screen.getByTestId('group-balance-badge')).toHaveTextContent('50%');
    expect(screen.getByTestId('group-balance-badge')).toHaveTextContent('部分读数');
  });
});

describe('FilterSummary', () => {
  it('shows N providers · M rows and hidden selected hint', () => {
    const onClear = vi.fn();
    render(<FilterSummary providerCount={2} rowCount={7} selectedCount={3} hiddenSelectedCount={1} onClearFilters={onClear} />);
    expect(screen.getByText('当前显示 2 家 · 7 行')).toBeInTheDocument();
    expect(screen.getByText(/1 个已选账号被筛选隐藏/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(onClear).toHaveBeenCalled();
  });
});
