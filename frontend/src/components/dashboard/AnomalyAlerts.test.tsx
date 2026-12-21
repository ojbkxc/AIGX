import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import AnomalyAlerts, {
  EMPTY_REPLY_ALERT_COUNT, ERROR_RATE_ALERT_PERCENT, ERROR_RATE_MIN_SAMPLES, deriveChannelAnomalies,
} from './AnomalyAlerts';
import type { ChannelHealthRow } from '../../hooks/useDashboard';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
  }),
}));

const enabled = (over: Partial<ChannelHealthRow>): ChannelHealthRow => ({
  id: 'c1', name: 'alpha', status: 'enabled', ...over,
});

function mount(props: { rows: ChannelHealthRow[] | null | undefined; pending?: boolean; error?: boolean }) {
  return render(
    <MemoryRouter>
      <AnomalyAlerts rows={props.rows} pending={props.pending ?? false} error={props.error ?? false} onRetry={() => undefined} />
    </MemoryRouter>,
  );
}

afterEach(() => cleanup());

describe('deriveChannelAnomalies', () => {
  it('reports an open breaker and does not double-report the same channel', () => {
    const out = deriveChannelAnomalies([enabled({ circuit_breaker: 'open', error_rate: 80, total_requests: 50 })]);
    expect(out.map((x) => x.code)).toEqual(['breaker_open']);
  });

  it('reports half-open and still checks error rate and empty replies', () => {
    const out = deriveChannelAnomalies([
      enabled({ circuit_breaker: 'halfopen', error_rate: 30, total_requests: 20, consecutive_empty: 4 }),
    ]);
    expect(out.map((x) => x.code)).toEqual(['breaker_halfopen', 'high_error_rate', 'empty_replies']);
    expect(out.find((x) => x.code === 'high_error_rate')?.value).toBe(30);
    expect(out.find((x) => x.code === 'empty_replies')?.value).toBe(4);
  });

  it('ignores disabled channels and low-sample error rates', () => {
    expect(deriveChannelAnomalies([enabled({ status: 'disabled', circuit_breaker: 'open' })])).toEqual([]);
    expect(deriveChannelAnomalies([
      enabled({ error_rate: 90, total_requests: ERROR_RATE_MIN_SAMPLES - 1 }),
    ])).toEqual([]);
    expect(deriveChannelAnomalies([
      enabled({ error_rate: ERROR_RATE_ALERT_PERCENT - 1, total_requests: 100 }),
    ])).toEqual([]);
    expect(deriveChannelAnomalies([
      enabled({ consecutive_empty: EMPTY_REPLY_ALERT_COUNT - 1 }),
    ])).toEqual([]);
  });

  it('derives the error rate from counts when the backend omits it', () => {
    const out = deriveChannelAnomalies([enabled({ total_requests: 20, success_count: 10 })]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ code: 'high_error_rate', value: 50 });
  });
});

describe('AnomalyAlerts', () => {
  it('renders nothing while pending or when there are no anomalies', () => {
    const pending = mount({ rows: undefined, pending: true });
    expect(pending.container.firstChild).toBeNull();
    cleanup();
    const quiet = mount({ rows: [enabled({})] });
    expect(quiet.container.firstChild).toBeNull();
  });

  it('renders each anomaly with its real value and a link to channel health', () => {
    mount({ rows: [enabled({ name: 'alpha', error_rate: 25, total_requests: 20, consecutive_empty: 3 })] });
    expect(screen.getByRole('region', { name: '异常提醒' })).toBeTruthy();
    expect(screen.getAllByText('alpha')).toHaveLength(2);
    expect(screen.getByText('错误率 {{rate}}%:{"rate":25}')).toBeTruthy();
    expect(screen.getByText('连续 {{n}} 次空回复:{"n":3}')).toBeTruthy();
    expect(screen.getByRole('link', { name: '查看渠道健康' }).getAttribute('href')).toBe('/channels?tab=health');
  });

  it('shows an explicit failure with retry instead of pretending there are no anomalies', () => {
    const onRetry = vi.fn();
    render(
      <MemoryRouter>
        <AnomalyAlerts rows={undefined} pending={false} error onRetry={onRetry} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('alert').textContent).toContain('渠道健康数据读取失败');
    screen.getByRole('button', { name: '重试' }).click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
