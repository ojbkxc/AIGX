import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n, { i18nReady } from '../i18n';
import Notify from './Notify';

const apiMock = vi.hoisted(() => ({
  getNotifyConfig: vi.fn(),
  updateNotifyConfig: vi.fn(),
  getAlertRules: vi.fn(),
  getActiveAlerts: vi.fn(),
  getAlertHistory: vi.fn(),
}));
vi.mock('../api', () => ({ api: apiMock }));
vi.mock('../components/Toast', () => ({ useToast: () => () => {} }));

function renderNotify() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <Notify />
    </QueryClientProvider>,
  );
}

describe('Notify events switches', () => {
  beforeEach(async () => {
    await i18nReady;
    localStorage.clear();
    localStorage.setItem('i18n_lang', 'zh');
    await i18n.changeLanguage('zh');
    Object.values(apiMock).forEach((fn) => fn.mockReset());
    apiMock.getNotifyConfig.mockResolvedValue({
      data: {
        enabled: true,
        events: { loginSuccess: false, loginFailure: false, checkinFailure: false },
      },
    });
    apiMock.updateNotifyConfig.mockResolvedValue({ success: true, data: null });
    apiMock.getAlertRules.mockResolvedValue({ data: [] });
    apiMock.getActiveAlerts.mockResolvedValue({ data: [] });
    apiMock.getAlertHistory.mockResolvedValue({ data: [] });
  });
  afterEach(cleanup);

  it('renders the three event switches from backend config and saves login_success', async () => {
    renderNotify();
    const loginOk = await screen.findByLabelText('登录成功通知') as HTMLInputElement;
    expect(loginOk.checked).toBe(false);
    expect((screen.getByLabelText('登录失败与锁定告警') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText('自动签到失败通知') as HTMLInputElement).checked).toBe(false);

    fireEvent.click(loginOk);
    await waitFor(() => expect((screen.getByLabelText('登录成功通知') as HTMLInputElement).checked).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: '保存通知配置' }));
    await waitFor(() => expect(apiMock.updateNotifyConfig).toHaveBeenCalled());
    expect(apiMock.updateNotifyConfig.mock.calls[0][0]).toMatchObject({ login_success: true });
  });
});
