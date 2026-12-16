import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n, { i18nReady } from '../i18n';
import Security, { SECURITY_PAGE_SIZES } from './Security';

const api = vi.hoisted(() => ({
  getSecurityOverview: vi.fn(),
  getSecurityEvents: vi.fn(),
}));
vi.mock('../api', () => ({ api }));
vi.mock('../components/SystemMonitorPanel', () => ({ default: () => <div>monitor</div> }));

function renderSecurity() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <Security />
    </QueryClientProvider>,
  );
}

describe('Security filters', () => {
  beforeEach(async () => {
    await i18nReady;
    localStorage.clear();
    localStorage.setItem('i18n_lang', 'zh');
    await i18n.changeLanguage('zh');
    api.getSecurityOverview.mockReset();
    api.getSecurityEvents.mockReset();
    api.getSecurityOverview.mockResolvedValue({ success: true, data: { total_events: 1, critical_events: 0, recent_24h: 1 } });
    api.getSecurityEvents.mockResolvedValue({ success: true, data: { events: [], total: 0 } });
  });
  afterEach(cleanup);

  it('keeps page sizes within the backend 100-row limit', () => {
    expect(SECURITY_PAGE_SIZES).not.toContain(200);
    expect(Math.max(...SECURITY_PAGE_SIZES)).toBeLessThanOrEqual(100);
  });

  it('sends selected time range and event type query parameters', async () => {
    renderSecurity();
    await waitFor(() => expect(api.getSecurityEvents).toHaveBeenCalledWith({ page: 1, size: 20, range: '24h' }));

    fireEvent.change(screen.getByLabelText('时间范围'), { target: { value: '7d' } });
    fireEvent.change(screen.getByLabelText('事件类型'), { target: { value: 'auth_failure' } });
    await waitFor(() => expect(api.getSecurityEvents).toHaveBeenLastCalledWith({
      page: 1, size: 20, range: '7d', type: 'auth_failure',
    }));

    const sizeSelect = screen.getByLabelText('每页条数') as HTMLSelectElement;
    expect(Array.from(sizeSelect.options).map((option) => option.value)).not.toContain('200');
  });
});
