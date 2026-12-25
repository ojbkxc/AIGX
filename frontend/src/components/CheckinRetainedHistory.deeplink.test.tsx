import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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
 * 服务端 keyword 过滤生效，并显示 result.detail 与后端返回的匹配总数。
 */
describe('checkin retained history — deep-link filters and detail', () => {
  it('queries immediately when initialFilters are provided and renders detail + total', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      okEnvelope({
        total: 3,
        next_cursor: null,
        retained_per_account: 200,
        events: [{
          current_plugin_id: 'alpha',
          account_id: idA,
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
    // 结果格内联展示说明（A2A 「说明」列语义，列宽不变）
    expect(screen.getByText(/upstream_timeout/)).toBeTruthy();
    // 后端返回的匹配总数如实展示
    expect(screen.getByText(/共 3 条匹配记录/)).toBeTruthy();
  });

  it('does not auto-query when opened without deep-link filters', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      okEnvelope({ next_cursor: null, retained_per_account: 200, events: [] }),
    );
    render(<MemoryRouter><CheckinRetainedHistory plugins={['alpha']} /></MemoryRouter>);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keyword narrows loaded rows client-side while keeping server-wide search available', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      okEnvelope({
        next_cursor: null,
        retained_per_account: 200,
        events: [
          { current_plugin_id: 'alpha', account_id: idA, event: { seq: 2, at_utc_ms: Date.parse('2026-12-25T09:00:00Z'), trigger: 'manual', occurrence_day: '2026-12-25', outcome: 'confirmed', detail: 'ok' } },
          { current_plugin_id: 'beta', account_id: '00000000-0000-4000-8000-000000000002', event: { seq: 1, at_utc_ms: Date.parse('2026-12-24T09:00:00Z'), trigger: 'scheduled', occurrence_day: '2026-12-24', outcome: 'rejected', detail: null } },
        ],
      }),
    );

    render(<MemoryRouter><CheckinRetainedHistory plugins={['alpha', 'beta']} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: '查询签到记录' }));
    const list = await screen.findByRole('list');
    expect(within(list).getByText(/已确认签到成功/)).toBeTruthy();

    const kw = screen.getByLabelText('按关键词筛选当前结果');
    fireEvent.change(kw, { target: { value: 'beta' } });
    expect(within(list).queryByText(/已确认签到成功/)).toBeNull();
    expect(within(list).getByText(/上游拒绝/)).toBeTruthy();

    // 提交查询时 keyword 会下推服务端
    fireEvent.click(screen.getByRole('button', { name: '查询签到记录' }));
    expect(String(fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1]![0])).toContain('keyword=beta');
  });
});
