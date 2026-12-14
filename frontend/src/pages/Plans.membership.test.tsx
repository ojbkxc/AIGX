import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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

async function edit() {
  render(<QueryClientProvider client={new QueryClient()}>
    <MemoryRouter><Plans /></MemoryRouter>
  </QueryClientProvider>);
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
});
