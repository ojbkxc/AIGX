import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PluginsRoutingView from './PluginsRoutingView';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (value: string) => value }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const accountId = '00000000-0000-4000-8000-000000000001';
const candidate = (overrides: Record<string, unknown> = {}) => ({
  public_model: 'public-alias', model_id: 'upstream/model', account_id: accountId,
  plugin_id: 'fixture-plugin', plugin_version: '1.0.0', target: 'wasm32-unknown-unknown',
  catalog_revision: 1, route_version: 1, channel_id: 'channel-a', channel_name: 'Channel A',
  mode: 'ordinary', role: 'primary', priority: 0, weight: 1, eligible: true, reason: 'eligible',
  ...overrides,
});

function ok(data: unknown) {
  return { ok: true, status: 200, json: async () => ({ success: true, data }) };
}

function stub(network: unknown) {
  vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url === '/api/plugins/route-network') return ok({ network });
    if (url === '/api/plugins/accounts/pre-enrollments') {
      return ok({ accounts: [{ id: accountId, status: 'pre_enrolled', source_lock: { id: 'fixture-plugin', version: '1.0.0' } }] });
    }
    throw new Error(`unexpected request: ${url}`);
  }));
}

const base = { route_version: 4, runner_ready: true, channels: [] };

describe('PluginsRoutingView', () => {
  it('drops the previous account label while reloading and falls back to the exact ID on failure', async () => {
    const network = { ...base, models: [{ public_model: 'public-alias', candidates: [
      candidate({ eligible: false, reason: 'runner_unavailable' }),
    ] }] };
    stub(network);
    render(<PluginsRoutingView />);
    const oldLabel = 'fixture-plugin@1.0.0 · ' + accountId.slice(-8);
    expect(await screen.findByText(oldLabel)).toBeTruthy();
    let rejectLabels!: (error: Error) => void;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/api/plugins/route-network'
      ? ok({ network: { ...network, route_version: 5 } })
      : new Promise<never>((_, reject) => { rejectLabels = reject; })));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '刷新插件路由一览' })); });
    expect(screen.getByText(/路由快照版本 5/)).toBeTruthy();
    expect(screen.queryByText(oldLabel)).toBeNull();
    expect(screen.getByText(accountId)).toBeTruthy();
    await act(async () => { rejectLabels(new TypeError('offline')); });
    expect(screen.getByText('无法读取账号名称，账号按 ID 显示。')).toBeTruthy();
    expect(screen.getByText(accountId)).toBeTruthy();
    expect(screen.queryByText(oldLabel)).toBeNull();
  });

  it('distinguishes an empty search from a genuinely unconfigured plugin network', async () => {
    stub({ ...base, models: [{ public_model: 'public-alias', candidates: [candidate()] }] });
    const { unmount } = render(<PluginsRoutingView />);
    const search = await screen.findByRole('searchbox');
    fireEvent.change(search, { target: { value: 'missing' } });
    expect(screen.getByText('没有匹配的模型别名。')).toBeTruthy();
    expect(screen.queryByText('尚未配置插件路由。')).toBeNull();
    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getByRole('heading', { name: 'public-alias' })).toBeTruthy();
    unmount();
    stub({ ...base, models: [] });
    render(<PluginsRoutingView />);
    expect(await screen.findByText('尚未配置插件路由。')).toBeTruthy();
    expect(screen.queryByText('没有匹配的模型别名。')).toBeNull();
  });

  it('shows snapshot version, runner state, and per-reason exclusion breakdown with raw codes', async () => {
    stub({
      ...base,
      models: [{ public_model: 'public-alias', candidates: [candidate(), candidate({ account_id: '00000000-0000-4000-8000-000000000002', eligible: false, reason: 'runner_unavailable' })] }],
    });
    render(<PluginsRoutingView />);
    const detail = await screen.findByRole('alert', { name: '' }).catch(() => null);
    expect(detail).toBeNull(); // no error alert in the happy path
    expect(await screen.findByRole('heading', { name: '插件路由一览' })).toBeTruthy();
    const sub = document.querySelector('.prv-sub');
    expect(sub?.textContent).toContain('路由快照版本 4');
    expect(sub?.textContent).toContain('已就绪');
    const table = document.querySelector('.prv-table') as HTMLElement;
    expect(within(table).getByText('隔离执行器尚未就绪')).toBeTruthy();
    expect(within(table).getByText('runner_unavailable')).toBeTruthy();
    expect(within(table).getByText('1')).toBeTruthy();
  });

  it('flags a model whose candidates are all excluded', async () => {
    stub({ ...base, models: [{ public_model: 'dead-alias', candidates: [candidate({ visible: false, eligible: false, reason: 'account_revoked' })] }] });
    render(<PluginsRoutingView />);
    expect(await screen.findByText('该别名目前没有任何可用的插件线路。')).toBeTruthy();
    expect(screen.getByText('全部线路被排除 1', { exact: false })).toBeTruthy();
  });

  it('says "no candidates" for aliases that were never published, not "lost all"', async () => {
    stub({ ...base, models: [{ public_model: 'never-alias', candidates: [] }] });
    render(<PluginsRoutingView />);
    expect(await screen.findByText('该别名没有任何已审核候选（尚未发布或未绑定路由渠道）。')).toBeTruthy();
    expect(screen.queryByText('该别名目前没有任何可用的插件线路。')).toBeNull();
    expect(screen.getByText('无候选')).toBeTruthy();
  });

  it('shows an error with retry when the network cannot be read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })));
    render(<PluginsRoutingView />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('重试')).toBeTruthy();
  });
});
