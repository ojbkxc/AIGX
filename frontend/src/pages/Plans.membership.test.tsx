import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import { i18nReady } from '../i18n';
import Plans from './Plans';

const api = vi.hoisted(() => ({ listPlans: vi.fn(), listGroups: vi.fn(), upsertPlan: vi.fn() }));
vi.mock('../api', () => ({ api }));
vi.mock('../components/Toast', () => ({ useToast: () => vi.fn() }));

beforeEach(async () => {
  await i18nReady;
  await i18n.changeLanguage('zh');
  vi.resetAllMocks();
  api.listPlans.mockResolvedValue({ success: true, data: [{ id: 'p1', name: '月包', plan_type: 'subscription', membership_tier: 'pro', price: 12 }] });
  api.listGroups.mockResolvedValue({ success: true, data: [] });
  api.upsertPlan.mockResolvedValue({ success: true });
});

function renderPlans() {
  render(<QueryClientProvider client={new QueryClient()}>
    <MemoryRouter><Plans /></MemoryRouter>
  </QueryClientProvider>);
}

async function edit() {
  renderPlans();
  fireEvent.click(await screen.findByRole('button', { name: '编辑套餐' }));
  return screen.getByRole('combobox', { name: '会员档位' }) as HTMLSelectElement;
}

describe('Plan membership edit form', () => {
  it('does not include the tier in unrelated edits', async () => {
    const tier = await edit();
    expect(tier.value).toBe('pro');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(api.upsertPlan).toHaveBeenCalled());
    expect(api.upsertPlan.mock.calls[0][0]).not.toHaveProperty('membership_tier');
  });

  it.each([['', null], ['plus', 'plus']])('serializes an explicit tier change (%s)', async (choice, expected) => {
    const tier = await edit();
    fireEvent.change(tier, { target: { value: choice } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(api.upsertPlan).toHaveBeenCalledWith(expect.objectContaining({ membership_tier: expected, price: 12 })));
  });

  it('explicitly clears a tagged plan when converting it to a non-subscription plan', async () => {
    await edit();
    fireEvent.change(screen.getByRole('combobox', { name: '套餐类型' }), { target: { value: 'once' } });
    expect(screen.queryByRole('combobox', { name: '会员档位' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(api.upsertPlan).toHaveBeenCalledWith(expect.objectContaining({ membership_tier: null, plan_type: 'once' })));
  });

  it('explains display-only membership labels and server-matched usage multipliers', async () => {
    renderPlans();
    fireEvent.click(await screen.findByRole('button', { name: '创建套餐' }));
    fireEvent.change(screen.getByRole('combobox', { name: '套餐类型' }), { target: { value: 'subscription' } });
    expect(screen.getByText(/固定用量包（如 Plus\/Pro）需由后端按精确套餐 ID 匹配/)).toBeTruthy();
    expect(screen.getByText(/仅用于个人中心展示，不决定用量倍率或模型权限/)).toBeTruthy();
    expect(screen.getByText(/用户钱包购买页与购买确认会显示价格、倍率/)).toBeTruthy();
  });
});

describe('Plan repeat purchase setting', () => {
  function mockPlan(overrides = {}) {
    api.listPlans.mockResolvedValue({ success: true, data: [{
      id: 'p1', name: '月包', plan_type: 'subscription', price: 12,
      total_amount: 6000, quota_reset_period: 'never', billing_mode: 'token', ...overrides,
    }] });
  }

  function setting() {
    return screen.getByRole<HTMLSelectElement>('combobox', { name: '同套餐续购限制' });
  }

  it('can opt into the rule when creating a compatible subscription', async () => {
    renderPlans();
    fireEvent.click(await screen.findByRole('button', { name: '创建套餐' }));
    fireEvent.change(screen.getByRole('combobox', { name: '套餐类型' }), { target: { value: 'subscription' } });
    expect(setting().disabled).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: /名称/ }), { target: { value: 'Plus' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: /售价/ }), { target: { value: '29.90' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: /订阅总配额/ }), { target: { value: '6000' } });
    expect(setting().disabled).toBe(false);
    fireEvent.change(setting(), { target: { value: 'on' } });
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(api.upsertPlan).toHaveBeenCalledWith(expect.objectContaining({ block_same_plan_overlap: true })));
  });

  it('defaults an older plan to off and does not set the policy on an unrelated save', async () => {
    mockPlan();
    await edit();
    expect(setting().value).toBe('off');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(api.upsertPlan).toHaveBeenCalledOnce());
    expect(api.upsertPlan.mock.calls[0][0]).not.toHaveProperty('block_same_plan_overlap');
  });

  it('only clears the configured rule when the administrator converts the plan', async () => {
    mockPlan({ block_same_plan_overlap: true });
    await edit();
    expect(setting().value).toBe('on');
    fireEvent.change(screen.getByRole('combobox', { name: '套餐类型' }), { target: { value: 'once' } });
    expect(screen.queryByRole('combobox', { name: '同套餐续购限制' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(api.upsertPlan).toHaveBeenCalledWith(expect.objectContaining({
      block_same_plan_overlap: false, plan_type: 'once',
    })));
  });

  it.each([
    { price: 0 }, { total_amount: 0 }, { quota_reset_period: 'monthly' },
    { max_purchase_per_user: 1 }, { billing_mode: 'count' },
  ])('disables opting in to an incompatible existing plan (%j)', async (config) => {
    mockPlan(config);
    await edit();
    expect(setting().value).toBe('off');
    expect(setting().disabled).toBe(true);
  });

  it('does not turn off an active policy behind the administrator when conditions become incompatible', async () => {
    mockPlan({ block_same_plan_overlap: true });
    await edit();
    expect(setting().value).toBe('on');
    fireEvent.change(screen.getByRole('combobox', { name: '配额周期重置' }), { target: { value: 'daily' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(api.upsertPlan).not.toHaveBeenCalled();
    fireEvent.change(setting(), { target: { value: 'off' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(api.upsertPlan).toHaveBeenCalledWith(expect.objectContaining({
      block_same_plan_overlap: false, quota_reset_period: 'daily',
    })));
  });
});

describe('Plan card hierarchy', () => {
  it('shows an explicit on-sale/off-sale badge and highlights the quota metric', async () => {
    api.listPlans.mockResolvedValue({ success: true, data: [
      { id: 'p1', name: '月包', plan_type: 'subscription', price: 12, total_amount: 6000, enabled: true },
      { id: 'p2', name: '旧包', plan_type: 'once', price: 5, quota: 1000, enabled: false },
    ] });
    renderPlans();
    const active = (await screen.findByText('月包')).closest('.plan-card') as HTMLElement;
    expect(within(active).getByText('在售')).toBeTruthy();
    expect(active.querySelector('.plan-meta-primary')?.textContent).toContain('订阅配额');
    const disabled = screen.getByText('旧包').closest('.plan-card') as HTMLElement;
    expect(within(disabled).getByText('已停售')).toBeTruthy();
    expect(within(disabled).getByRole('button', { name: '发放密钥' })).toBeTruthy();
    expect(disabled.classList.contains('plan-disabled')).toBe(true);
  });
});
