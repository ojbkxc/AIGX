/**
 * 请求耗时阶段拆解瀑布（A2A request-timing-waterfall 对齐）：
 * 首字等待/吐字生成分段、失败/缓存/无拆分三种形态。纯前端现算，
 * 断言只依赖 latency_ms / first_response_ms / 状态，不触网。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import i18n from 'i18next';
import { RequestTimingWaterfall } from './LogDetailDialogs';
import { i18nReady } from '../i18n';

beforeEach(async () => {
  await i18nReady;
  await i18n.changeLanguage('zh');
});
afterEach(cleanup);

describe('RequestTimingWaterfall', () => {
  it('有首字拆分时渲染两段（首字等待 + 吐字生成）', () => {
    const { container } = render(
      <RequestTimingWaterfall latencyMs={1000} firstResponseMs={250} failed={false} cacheHit={false} />,
    );
    const segs = container.querySelectorAll('.log-wf-seg');
    expect(segs.length).toBe(2);
    expect(container.querySelector('.log-wf-seg.is-ttft')).toBeTruthy();
    expect(container.querySelector('.log-wf-seg.is-gen')).toBeTruthy();
    expect(screen.getByText(/总计/)).toBeTruthy();
  });

  it('首字占比 25% 时 ttft 段宽度为 25%', () => {
    const { container } = render(
      <RequestTimingWaterfall latencyMs={1000} firstResponseMs={250} failed={false} />,
    );
    const ttft = container.querySelector('.log-wf-seg.is-ttft') as HTMLElement;
    expect(ttft.style.width).toBe('25%');
  });

  it('失败请求渲染失败段', () => {
    const { container } = render(
      <RequestTimingWaterfall latencyMs={500} firstResponseMs={undefined} failed={true} />,
    );
    expect(container.querySelector('.log-wf-seg.is-fail')).toBeTruthy();
    expect(container.querySelector('.log-wf-seg.is-ttft')).toBeNull();
  });

  it('缓存命中给整包一次返回形态', () => {
    const { container } = render(
      <RequestTimingWaterfall latencyMs={100} firstResponseMs={undefined} failed={false} cacheHit={true} />,
    );
    expect(container.querySelector('.log-wf-seg.is-sync')).toBeTruthy();
  });

  it('无首字拆分给整包等待形态', () => {
    const { container } = render(
      <RequestTimingWaterfall latencyMs={100} firstResponseMs={undefined} failed={false} cacheHit={false} />,
    );
    expect(container.querySelector('.log-wf-seg.is-sync')).toBeTruthy();
  });

  it('无耗时数据只显示未记录耗时', () => {
    render(<RequestTimingWaterfall latencyMs={undefined} firstResponseMs={undefined} failed={false} />);
    expect(screen.getByText(/未记录耗时/)).toBeTruthy();
  });
});
