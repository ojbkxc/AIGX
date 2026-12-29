import { StrictMode } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CheckinRetainedHistory from './CheckinRetainedHistory';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, string>) =>
      opts ? Object.entries(opts).reduce((acc, [k, v]) => acc.replace(`{{${k}}}`, String(v)), key) : key,
    i18n: { language: 'zh' },
  }),
}));

afterEach(() => { cleanup(); });

const idA = '00000000-0000-4000-8000-000000000001';

const okEnvelope = (data: unknown) =>
  new Response(JSON.stringify({ success: true, data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

/**
 * 记录页深链筛选（A2A records 跳转「查看失败记录」的对齐）：initialFilters 打开即查询，
 * 服务端 keyword/outcome 过滤生效，匹配总数按后端 matched_count 展示，
 * 结果只投影安全 reason_code，不展示原始 detail。
 */
describe('checkin retained history — deep-link filters', () => {
  it('queries immediately when initialFilters are provided and renders safe reason + matched count', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      okEnvelope({
        matched_count: 3,
        next_cursor: null,
        retained_per_account: 200,
        events: [{
          current_plugin_id: 'alpha',
          account_id: idA,
          reason_code: 'same_day_already_claimed',
          event: {
            seq: 1, at_utc_ms: Date.parse('2026-12-25T09:00:00Z'), trigger: 'manual',
            occurrence_day: '2026-12-25', outcome: 'rejected', detail: 'upstream_timeout',
          },
        }],
      }),
    );

    render(
      <MemoryRouter>
        <CheckinRetainedHistory
          plugins={['alpha']}
          initialFilters={{ outcome: 'rejected', keyword: 'timeout' }}
        />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('list')).toBeTruthy();
    const url = String(fetchSpy.mock.calls[0]![0]);
    expect(url).toContain('outcome=rejected');
    expect(url).toContain('keyword=timeout');
    // 安全 reason_code 展示，原始 detail 不下发展示
    expect(screen.getByText('该日已有签到占用记录')).toBeTruthy();
    expect(screen.queryByText(/upstream_timeout/)).toBeNull();
    // 后端返回的匹配总数如实展示
    expect(screen.getByText(/最近一次查询匹配 3 条保留记录/)).toBeTruthy();
  });

  it('recovers the initial filtered request after StrictMode aborts the first mount', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      okEnvelope({ next_cursor: null, retained_per_account: 200, events: [] }));
    try {
      render(<StrictMode><MemoryRouter>
        <CheckinRetainedHistory plugins={['alpha']} initialFilters={{ outcome: 'rejected' }} />
      </MemoryRouter></StrictMode>);
      expect(await screen.findByText('筛选范围内没有已保留的签到记录。')).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });

  it('does not auto-query when opened without deep-link filters', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      okEnvelope({ next_cursor: null, retained_per_account: 200, events: [] }),
    );
    render(<MemoryRouter><CheckinRetainedHistory plugins={['alpha']} /></MemoryRouter>);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('auto-queries from/to deep-link dates as UTC bounds', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      okEnvelope({ next_cursor: null, retained_per_account: 200, events: [] }),
    );
    render(
      <MemoryRouter>
        <CheckinRetainedHistory
          plugins={['alpha']}
          initialFilters={{ outcome: 'rejected', from: '2026-12-01', to: '2026-12-25' }}
        />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/筛选范围内没有已保留的签到记录/)).toBeTruthy();
    const url = String(fetchSpy.mock.calls[0]![0]);
    expect(url).toContain('outcome=rejected');
    expect(url).toContain(`from_utc_ms=${Date.parse('2026-12-01T00:00:00.000Z')}`);
    expect(url).toContain(`through_utc_ms=${Date.parse('2026-12-25T23:59:59.999Z')}`);
  });
});
