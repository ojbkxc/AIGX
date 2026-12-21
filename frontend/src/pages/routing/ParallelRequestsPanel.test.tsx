import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ParallelRequestsPanel from './ParallelRequestsPanel';

const request = vi.hoisted(() => vi.fn());
vi.mock('../../api/client', () => ({request}));
vi.mock('react-i18next', () => ({useTranslation: () => ({t: (k: string) => k})}));
afterEach(() => { cleanup(); request.mockReset(); });

it('edits only the selected target, submits the revision, and keeps the draft on conflict', async () => {
  const settings = {enabled: false, concurrency: 3, refillAttempts: 2, refillIntervalSeconds: 1, spreadMode: 'queue_order',
    triggerMode: 'hedged', hedgeDelaySeconds: 4, bypassWhenStickyHit: true, enabledTargets: ['g1','g2'], overrides: {}};
  request.mockResolvedValueOnce({success:true, data:{settings, revision:'R7', targets:['g1','g2'].map(id => ({
    id, kind:'group', label:id, providerCount:1, accountCount:2,
  }))}}).mockRejectedValueOnce(Object.assign(new Error('revision conflict'), {status:409}));
  render(<ParallelRequestsPanel />);
  const target = within(await screen.findByRole('group', {name:'g1'}));
  expect(screen.getByText(/保存不会改变实际请求行为/)).toBeTruthy();
  fireEvent.click(target.getByRole('checkbox', {name:'自定义'}));
  const input = target.getByRole('spinbutton', {name:'同时发起路数（2–10）'}) as HTMLInputElement;
  expect(input.value).toBe('3');
  fireEvent.change(input, {target:{value:'5'}});
  expect((screen.getByRole('button', {name:'重新读取'}) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', {name:'保存并发配置'}));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('其他窗口'));
  expect(request).toHaveBeenLastCalledWith('PUT','/api/routing/parallel',{
    settings:{...settings, overrides:{g1:{concurrency:5,refillAttempts:2,triggerMode:'hedged',hedgeDelaySeconds:4}}}, revision:'R7',
  });
  expect(input.value).toBe('5');
  fireEvent.click(target.getByRole('checkbox', {name:'自定义'}));
  expect(target.queryByRole('spinbutton')).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
});
