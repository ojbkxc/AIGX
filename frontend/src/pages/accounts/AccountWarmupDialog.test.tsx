import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import AccountWarmupDialog from './AccountWarmupDialog';
import BatchActionsDialog from './BatchActionsDialog';
import { acceptedRun, belongsTo, checkedDetail, readWarmup, savedSchedule, validPlan, type WarmupPlan } from './warmup';
import type { Account } from './types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, args?: Record<string, unknown>) =>
    key.replace(/\{\{(\w+)\}\}/g, (_, field) => String(args?.[field])) }),
}));

const id = '00000000-0000-4000-8000-000000000001';
const routeAccountId = '00000000-0000-4000-8000-000000000002';
const account: Account = {
  id, pre_enroll_account_id: routeAccountId, tenant_id: 't', provider: 'CodeArts', channel_id: 'cn',
  revision: 7, generation: 3, label: 'private-alice', status: 'active', login_session: null,
  source_lock: { id: 'codearts', version: '1.0.0', target: 'wasm32-unknown-unknown',
    archive_bytes: 1, archive_sha256: 'a'.repeat(64), catalog_sha256: 'b'.repeat(64) },
  dispatch: { eligible: true, reason: 'eligible', tenant_id: 't', channel_id: 'cn', account_id: id, provider: 'CodeArts', generation: 3 },
  credential: { present: true, version: 1, updated_at_ms: 1, expires_at_ms: null },
  limiterGroups: [], created_at_ms: 0, updated_at_ms: 1,
};
const target = {
  accountId: id, tenantId: 't', revision: 7, generation: 3, routeAccountId, provider: 'CodeArts',
  archiveSha256: 'a'.repeat(64), routeVersion: 2, catalogRevision: 1, modelId: 'test-mini', publicModel: 'small',
};
const other = { ...target, modelId: 'test-pro', publicModel: 'large' };
const schedule = { revision: 1, enabled: false, nextRunAt: null, lastRunAt: null, serverOffset: '+08:00', plan: null };
const config = { taskId: 'accountWarmup', requestId: id, ready: true, running: false, maxSteps: 64, targets: [other, target], schedule };
const plan: WarmupPlan = {
  targets: [target], prompt: '你好', onlyFullWindow: true, windowTarget: 'weekly', scheduleMode: 'on_reset',
  weeklyDays: [1], runTime: '08:00', everyDays: 1, everyHours: 5, cooldownHours: 4,
};
const run = { id: 'run-a', taskId: 'accountWarmup' as const, status: 'running' as const, source: 'manual',
  startedAt: 12345, total: 0, refreshed: 0, skipped: 0, failed: 0 };
const accepted = { requestId: id, accepted: 1, run };
const complete = { ...run, status: 'completed', total: 1, refreshed: 1, results: [
  { accountId: id, provider: 'CodeArts', status: 'refreshed', warmupModel: 'test-mini', message: 'reply' },
] };
const button = (name: string) => screen.getByRole('button', { name });
function respond(...responses: unknown[]) {
  const fetcher = vi.fn(async (_path: string, _init: RequestInit) =>
    new Response(JSON.stringify({ success: true, data: responses.shift() }), { status: 200 }));
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('opens warmup for only selected visible accounts and does not run a generic batch verb', () => {
  const open = vi.fn();
  const generic = vi.fn();
  render(<BatchActionsDialog accounts={[account]} selected={new Set([id])} masked busy={false}
    onClose={vi.fn()} onRun={generic} onWarmup={open} />);
  fireEvent.click(button('预热'));
  expect(open).toHaveBeenCalledWith([account]);
  expect(generic).not.toHaveBeenCalled();
});

it('previews the lightest matching model without revealing a masked account and watches a single accepted run', async () => {
  const fetcher = respond(config, accepted, complete);
  render(<AccountWarmupDialog selection={[account]} masked onClose={vi.fn()} onUpdated={vi.fn()} />);
  await screen.findByText('预热提示词');
  expect(document.body).not.toHaveTextContent('private-alice');
  expect(screen.getByLabelText('small → test-mini')).toBeChecked();
  expect(screen.getByLabelText('large → test-pro')).not.toBeChecked();
  fireEvent.click(button('核对预热设置'));
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/最多发送 1 次真实对话/)).toBeVisible();
  const send = button('确认发送');
  fireEvent.click(send);
  fireEvent.click(send);
  expect(await screen.findByText('收到回复 1 项，跳过 0 项，失败 0 项')).toBeVisible();
  expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
    '/api/maintenance/warmup/config', '/api/maintenance/warmup/manual', '/api/maintenance/records/run-a',
  ]);
  expect(JSON.parse(String(fetcher.mock.calls[1][1].body))).toEqual({
    confirm: true, requestId: id, targets: [target], windowTarget: 'weekly', onlyFullWindow: true, prompt: '你好',
  });
});

it('never substitutes another tenant, credential generation, revision or package', async () => {
  for (const changed of [{ tenantId: 'u' }, { generation: 2 }, { revision: 5 }, { archiveSha256: 'b'.repeat(64) }, { routeAccountId: id }]) {
    expect(belongsTo({ ...target, ...changed }, account)).toBe(false);
  }
  const fetcher = respond({ ...config, targets: [{ ...target, revision: 6 }] });
  render(<AccountWarmupDialog selection={[account]} onClose={vi.fn()} onUpdated={vi.fn()} />);
  await screen.findByText('没有可预热的启用账号');
  expect(button('核对预热设置')).toBeDisabled();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('rejects wrong request, record, count, model, account and stale schedule acknowledgements', () => {
  expect(() => readWarmup({ ...config, targets: [{ ...target, token: 'unknown' }] })).toThrow();
  expect(() => acceptedRun(accepted, routeAccountId, 1)).toThrow();
  expect(() => acceptedRun(accepted, id, 2)).toThrow();
  for (const bad of [{ id: 'other' }, { startedAt: 12346 }, { refreshed: 0 }, { results: [] },
    { results: [{ ...complete.results[0], accountId: 'other' }] },
    { results: [{ ...complete.results[0], warmupModel: 'other' }] }]) {
    expect(() => checkedDetail({ ...complete, ...bad }, run, [target])).toThrow();
  }
  expect(() => savedSchedule(config, 1, null)).toThrow();
  expect(validPlan({ ...plan, onlyFullWindow: false })).toBe(false);
  expect(validPlan({ ...plan, targets: [target, { ...target, publicModel: 'other' }] })).toBe(false);
  expect(validPlan({ ...plan, targets: [target, { ...other, tenantId: 'other' }] })).toBe(false);
});

it('requires explicit opt-in and stores a versioned reset plan with full-window checks forced on', async () => {
  const fetcher = respond(config, { taskId: config.taskId, schedule: { ...schedule, enabled: true, revision: 2, nextRunAt: 123, plan } });
  render(<AccountWarmupDialog selection={[account]} automatic onClose={vi.fn()} onUpdated={vi.fn()} />);
  const toggle = await screen.findByLabelText('开启自动预热');
  expect(toggle).not.toBeChecked();
  expect(button('核对预热设置')).toBeDisabled();
  fireEvent.click(toggle);
  fireEvent.change(screen.getByLabelText('执行周期'), { target: { value: 'on_reset' } });
  expect(screen.getByLabelText('仅预热满额未计时窗口')).toBeDisabled();
  fireEvent.click(button('核对预热设置'));
  expect(fetcher).toHaveBeenCalledTimes(1);
  fireEvent.click(button('保存并开启自动预热'));
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('自动预热已开启'));
  expect(fetcher.mock.calls[1][1].method).toBe('PUT');
  expect(JSON.parse(String(fetcher.mock.calls[1][1].body))).toEqual({ confirm: true, enabled: true, expectedRevision: 1, plan });
});

it('allows disabling a stale plan even after its provider disappears', async () => {
  const fetcher = respond({ ...config, ready: false, targets: [], schedule: { ...schedule, plan, enabled: true, nextRunAt: 50 } },
    { taskId: config.taskId, schedule: { ...schedule, revision: 2, plan } });
  render(<AccountWarmupDialog selection={[]} automatic onClose={vi.fn()} onUpdated={vi.fn()} />);
  fireEvent.click(await screen.findByLabelText('开启自动预热'));
  fireEvent.click(button('核对预热设置'));
  fireEvent.click(button('关闭自动预热'));
  expect(await screen.findByText('自动预热已关闭')).toBeVisible();
  expect(JSON.parse(String(fetcher.mock.calls[1][1].body))).toEqual({ confirm: true, enabled: false, expectedRevision: 1, plan: null });
});
