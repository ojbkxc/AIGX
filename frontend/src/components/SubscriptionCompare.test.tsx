import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import SubscriptionCompare, { COMPARE_MAX, toCompareCell, type ComparePlan } from './SubscriptionCompare';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
  }),
}));

const plan = (id: string, over: Partial<ComparePlan> = {}): ComparePlan => ({
  id,
  name: id.toUpperCase(),
  price: 10,
  durationText: '30 天',
  quotaText: '1000 额度',
  resetText: '每月重置',
  usageRatioText: null,
  ...over,
});

function mount(plans: ComparePlan[]) {
  return render(createElement(SubscriptionCompare, { plans, priceOf: (p: ComparePlan) => `${p.price}` }));
}

afterEach(() => cleanup());

describe('toCompareCell', () => {
  it('projects real fields and uses an em dash for missing optional values', () => {
    expect(toCompareCell(plan('a'), '10.00')).toEqual({
      id: 'a', name: 'A', priceText: '10.00', duration: '30 天', quota: '1000 额度',
      reset: '每月重置', usageRatio: '—', upgradeGroup: '—',
    });
  });
});

describe('SubscriptionCompare', () => {
  it('renders nothing when fewer than two plans exist', () => {
    const { container } = mount([plan('a')]);
    expect(container.firstChild).toBeNull();
  });

  it('starts collapsed and shows a hint until two plans are picked', () => {
    mount([plan('a'), plan('b'), plan('c')]);
    expect(screen.queryByRole('table')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '对比套餐' }));
    expect(screen.getByRole('group', { name: '选择要对比的套餐' })).toBeTruthy();
    expect(screen.getByText('请至少选择两个套餐进行对比。')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'A' }));
    expect(screen.getByText('请至少选择两个套餐进行对比。')).toBeTruthy();
  });

  it('compares the selected plans row by row using only real values', () => {
    mount([plan('a'), plan('b', { price: 20, usageRatioText: '2', upgradeGroup: 'pro' }), plan('c')]);
    fireEvent.click(screen.getByRole('button', { name: '对比套餐' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'A' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'B' }));
    const table = screen.getByRole('table');
    expect(table.textContent).toContain('10');
    expect(table.textContent).toContain('20');
    expect(table.textContent).toContain('2');
    expect(table.textContent).toContain('pro');
  });

  it('warns instead of silently dropping a plan beyond the limit', () => {
    const plans = Array.from({ length: COMPARE_MAX + 2 }, (_, i) => plan(`p${i}`));
    mount(plans);
    fireEvent.click(screen.getByRole('button', { name: '对比套餐' }));
    plans.slice(0, COMPARE_MAX).forEach((p) => fireEvent.click(screen.getByRole('checkbox', { name: p.name })));
    const extra = plans[COMPARE_MAX];
    fireEvent.click(screen.getByRole('checkbox', { name: extra.name }));
    expect(screen.getByRole('alert').textContent).toContain(`{"n":${COMPARE_MAX}}`);
    expect((screen.getByRole('checkbox', { name: extra.name }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('checkbox', { name: plans[0].name }) as HTMLInputElement).checked).toBe(true);
  });
});
