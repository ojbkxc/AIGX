import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { useState } from 'react';
import LiveCards from './LiveCards';
import TopSources from './TopSources';
import type { TopSource } from '../../hooks/useDashboard';

/** 每次面板函数体执行（即真实重渲染）都会调用 useTranslation，用它计数。 */
const counts = vi.hoisted(() => ({ n: 0 }));
vi.mock('react-i18next', () => ({
  useTranslation: () => {
    counts.n += 1;
    return { t: (key: string) => key, i18n: { language: 'zh' } };
  },
}));

const rt = {
  qps: 1.2,
  avg_latency_ms: 100,
  error_rate: 2.5,
  errors: 3,
  total_requests: 120,
  active_users: 2,
  active_channels: 1,
};
const sources: TopSource[] = [
  { name: 'alpha', count: 10, cost: 1, success_rate: 99, avg_latency_ms: 100 },
];

/**
 * 父组件每次渲染都重新创建面板元素（与 AdminDashboard 的写法一致），
 * 只改自己的计数、不动传给面板的 props 引用。
 */
function Parent({ renderPanel }: { renderPanel: () => React.ReactNode }) {
  const [n, setN] = useState(0);
  return (
    <>
      <button type="button" onClick={() => setN((v) => v + 1)}>bump {n}</button>
      {renderPanel()}
    </>
  );
}

beforeEach(() => {
  counts.n = 0;
});

describe('dashboard panels bail out of unrelated parent renders', () => {
  it('LiveCards does not re-render when the parent bumps its own state', () => {
    render(
      <Parent renderPanel={() => (
        <LiveCards realtime={rt} realtimePending={false} monthlyUsed={0} monthlyLimit={null} />
      )} />,
    );
    const before = counts.n;
    expect(before).toBeGreaterThan(0);
    fireEvent.click(document.querySelector('button')!);
    expect(counts.n).toBe(before);
  });

  it('TopSources does not re-render when the parent bumps its own state', () => {
    render(
      <Parent renderPanel={() => (
        <TopSources data={sources} lang="zh" totalRequests={10} />
      )} />,
    );
    const before = counts.n;
    expect(before).toBeGreaterThan(0);
    fireEvent.click(document.querySelector('button')!);
    expect(counts.n).toBe(before);
  });
});
