import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PluginsRoutingView, { PluginsRoutingOverview } from './PluginsRoutingView';
import { readNetwork } from '../../api/pluginRouteNetwork';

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

it('controlled overview follows the selected alias and does not guess a replacement', () => {
  const network = readNetwork({ network: {
    ...base, models: [
      { public_model: 'alpha', candidates: [candidate({ public_model: 'alpha' })] },
      { public_model: 'beta', candidates: [candidate({ public_model: 'beta' })] },
    ],
  } });
  const onAlias = vi.fn();
  const props = { network, labels: new Map(), labelsUnavailable: false, onAlias };
  const { rerender } = render(<PluginsRoutingOverview {...props} alias="BETA" />);
  expect(screen.getByRole('heading', { name: 'beta' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /alpha/ }));
  expect(onAlias).toHaveBeenCalledWith('alpha');
  rerender(<PluginsRoutingOverview {...props} alias="removed" />);
  expect(screen.queryByRole('heading', { name: 'alpha' })).toBeNull();
  expect(screen.getByText('此别名不在当前路由快照中。')).toBeTruthy();
});
