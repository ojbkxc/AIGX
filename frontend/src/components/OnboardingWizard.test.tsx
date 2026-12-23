import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import OnboardingWizard from './OnboardingWizard';
import { readOnboardingState, writeOnboardingState } from '../lib/onboarding';
import { STORAGE_KEYS } from '../lib/storage-keys';

const mocks = vi.hoisted(() => ({
  getPublicPricing: vi.fn(),
  listTokens: vi.fn(),
  getReportOverview: vi.fn(),
  addToken: vi.fn(),
}));

vi.mock('../api', () => ({ api: {
  getPublicPricing: mocks.getPublicPricing,
  listTokens: mocks.listTokens,
  getReportOverview: mocks.getReportOverview,
  addToken: mocks.addToken,
} }));
vi.mock('../api/auth-session', () => ({ getToken: () => 'fixture-session-token' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh' } }) }));

const pricing = (models: Array<Record<string, unknown>>) => ({
  success: true,
  data: { models, currencies: { CNY: 7.3 }, user_group_ratio: 1, user_billing_mode: 'token' },
});

beforeEach(() => {
  localStorage.clear();
  mocks.getPublicPricing.mockResolvedValue(pricing([
    { model_name: 'gpt-x', input_price: 2, output_price: 4, price_type: 'token', listed: true, priced: true },
  ]));
  mocks.listTokens.mockResolvedValue({ success: true, data: [] });
  mocks.getReportOverview.mockResolvedValue({ success: true, data: { total_requests: 0 } });
  mocks.addToken.mockResolvedValue({ success: true, data: { id: 'k1', plain_key: 'sk-once-only' } });
});

afterEach(() => { cleanup(); vi.resetAllMocks(); localStorage.clear(); });

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter><OnboardingWizard /></MemoryRouter></QueryClientProvider>);
}

describe('OnboardingWizard', () => {
  it('auto-opens for a brand-new user and persists the chosen scenario', async () => {
    mount();
    expect(await screen.findByText('欢迎使用 AIGX')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: '代码开发' }));
    await waitFor(() => expect(readOnboardingState().scene).toBe('coding'));
    expect(readOnboardingState().status).toBe('active');
  });

  it('stays closed for a skipped user and fires no probe requests', async () => {
    writeOnboardingState({ status: 'skipped' });
    mount();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText('欢迎使用 AIGX')).toBeNull();
    expect(mocks.getPublicPricing).not.toHaveBeenCalled();
    expect(mocks.listTokens).not.toHaveBeenCalled();
    expect(mocks.getReportOverview).not.toHaveBeenCalled();
  });

  it('marks an existing user with a key and real usage as done without opening', async () => {
    mocks.listTokens.mockResolvedValue({ success: true, data: [{ id: 'k1', name: 'k', status: 'active' }] });
    mocks.getReportOverview.mockResolvedValue({ success: true, data: { total_requests: 3 } });
    mount();
    await waitFor(() => expect(readOnboardingState().status).toBe('done'));
    expect(screen.queryByText('欢迎使用 AIGX')).toBeNull();
  });

  it('shows real group pricing and creates a key once', async () => {
    mount();
    await screen.findByText('欢迎使用 AIGX');
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(await screen.findByText('gpt-x')).toBeTruthy();
    expect(screen.getByText('¥2 / ¥4 · 每百万 token')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    fireEvent.change(await screen.findByLabelText('密钥名称'), { target: { value: 'first' } });
    fireEvent.click(screen.getByRole('button', { name: '创建密钥' }));
    expect(await screen.findByText('sk-once-only')).toBeTruthy();
    expect(mocks.addToken).toHaveBeenCalledWith({ name: 'first', status: 'active' });
    expect(localStorage.getItem(STORAGE_KEYS.ONBOARDING.STATE) ?? '').not.toContain('sk-once-only');
  });

  it('reopens from the custom event after skipping', async () => {
    writeOnboardingState({ status: 'skipped' });
    mount();
    await new Promise((resolve) => setTimeout(resolve, 10));
    act(() => { window.dispatchEvent(new Event('aigx:onboarding:open')); });
    expect(await screen.findByText('欢迎使用 AIGX')).toBeTruthy();
  });

  it('supports direct step jump, model search, key presets and SDK language tabs', async () => {
    mount();
    await screen.findByText('欢迎使用 AIGX');
    fireEvent.click(screen.getByRole('button', { name: /生成密钥/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Cursor / IDE' }));
    expect((screen.getByLabelText('密钥名称') as HTMLInputElement).value).toBe('Cursor / IDE');
    fireEvent.click(screen.getByRole('button', { name: /发起首调/ }));
    expect(screen.getByRole('tab', { name: 'cURL' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: 'Python' }));
    expect(screen.getByRole('tab', { name: 'Python' }).getAttribute('aria-selected')).toBe('true');
    expect(document.querySelector('.onboarding-code')?.textContent).toContain('from openai import OpenAI');
  });
});
