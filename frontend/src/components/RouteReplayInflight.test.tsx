import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import i18n from 'i18next';
import { RouteReplayView } from './RouteReplay';

const apiMock = vi.hoisted(() => ({
  getRouteReplay: vi.fn(),
  getRoutingWorkspace: vi.fn(),
}));
vi.mock('../api', () => ({ api: apiMock }));

const testI18n = i18n.createInstance();
void testI18n.init({
  lng: 'zh',
  resources: {
    zh: {
      translation: {
        '请求仍在途（尚未落账）：当前已运行 {{ms}} ms{{channel}}。每 2.5 秒自动刷新；在途编号与落账编号不同，完整选路回放请在结束后点选左侧最新落账记录。':
          'INFLIGHT: {{ms}}ms {{channel}}',
        '当前渠道': 'channel',
        '该在途请求已结束。因在途内部编号与落账日志编号不同，此处无法按原编号取回完整回放，请点击左侧最新落账记录或「请求日志」查看。':
          'INFLIGHT_ENDED',
        '总耗时': 'TOTAL',
        '最后一条已记录尝试耗时': 'LAST',
        '首帧': 'FIRST',
        '输出': 'OUT',
      },
    },
  },
  interpolation: { escapeValue: false },
});

afterEach(() => { cleanup(); apiMock.getRouteReplay.mockReset(); });

/**
 * 回放「仅在途」行的端点行为：后端对在途内部编号返回真实在途快照（inflight 标记），
 * 前端每 2.5s 轮询；结束后若原编号查不到落账日志（编号不同），如实说明而非误报未找到。
 */
describe('RouteReplayView inflight projection', () => {
  it('shows the inflight banner, total latency and polls while inflight', async () => {
    apiMock.getRouteReplay
      .mockResolvedValueOnce({ success: true, data: { inflight: true, model: 'gpt-4o', latency_ms: 4200, selected_channel: 'c1', channel_name: '通道一', created_at: 1 } })
      .mockResolvedValueOnce({ success: true, data: { inflight: true, model: 'gpt-4o', latency_ms: 8400, selected_channel: 'c1', channel_name: '通道一', created_at: 1 } });

    render(
      <I18nextProvider i18n={testI18n}>
        <RouteReplayView requestId="req-inflight" />
      </I18nextProvider>,
    );

    const banner = await screen.findByText(/INFLIGHT/);
    expect(banner.textContent).toContain('4200ms');
    expect(banner.textContent).toContain('channel');
    // 在途时显示真实总耗时（latency_ms），不伪造完整选路回放
    expect(screen.getByText(/TOTAL\s*4\.2s/)).toBeTruthy();
    expect(apiMock.getRouteReplay).toHaveBeenCalledTimes(1);

    // 2.5s 后按在途轮询再次拉取（A2A routing-page.tsx 同口径）
    await waitFor(() => expect(apiMock.getRouteReplay).toHaveBeenCalledTimes(2), { timeout: 4000 });
    expect(screen.getByText(/INFLIGHT/).textContent).toContain('8400ms');
  });

  it('marks inflight-ended honestly when the old id no longer resolves after finish', async () => {
    apiMock.getRouteReplay
      .mockResolvedValueOnce({ success: true, data: { inflight: true, model: 'gpt-4o', latency_ms: 1000, selected_channel: null, created_at: 1 } })
      .mockRejectedValueOnce(Object.assign(new Error('Log not found'), { status: 404 }));

    render(
      <I18nextProvider i18n={testI18n}>
        <RouteReplayView requestId="req-finished" />
      </I18nextProvider>,
    );

    expect(await screen.findByText(/INFLIGHT/)).toBeTruthy();
    await waitFor(() => expect(screen.getByText('INFLIGHT_ENDED')).toBeTruthy(), { timeout: 4000 });
    expect(apiMock.getRouteReplay).toHaveBeenCalledTimes(2);
  });
});
