import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PluginRouting from './PluginRouting';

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

describe('plugin routing candidate aliases', () => {
  it('shows the public alias next to the upstream model id when data is available', async () => {
    const network = {
      route_version: 1, runner_ready: true, channels: [],
      models: [{
        public_model: 'public-alias',
        candidates: [
          candidate(),
          candidate({ account_id: '00000000-0000-4000-8000-000000000002', eligible: false, reason: 'runner_unavailable' }),
        ],
      }],
    };
    const fetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url === '/api/plugins/route-network') return ok({ network });
      if (url === '/api/plugins/accounts/pre-enrollments') {
        return ok({ accounts: [{ id: accountId, status: 'pre_enrolled', source_lock: { id: 'fixture-plugin', version: '1.0.0' } }] });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    render(<MemoryRouter initialEntries={['/routing?tab=plugins&model=public-alias']}>
      <PluginRouting model="public-alias" onModel={() => {}} />
    </MemoryRouter>);
    const eligibleItem = (await screen.findByRole('heading', { name: '可参与路由 (1)' })).nextElementSibling as HTMLElement;
    const first = within(eligibleItem).getByRole('listitem');
    expect(within(first).getByText('public-alias')).toBeTruthy();
    expect(first.textContent).toContain('上游模型');
    expect(within(first).getByText('upstream/model')).toBeTruthy();
    const excludedItem = screen.getByRole('heading', { name: '已排除 (1)' }).nextElementSibling as HTMLElement;
    const second = within(excludedItem).getByRole('listitem');
    expect(within(second).getByText('public-alias')).toBeTruthy();
    expect(within(second).getByText('upstream/model')).toBeTruthy();
    expect(within(second).getByText('隔离执行器尚未就绪')).toBeTruthy();
  });

  it('shows primary/backup roles for candidates and channel accounts', async () => {
    const network = {
      route_version: 3, runner_ready: true,
      channels: [{
        channel_id: 'channel-a', name: 'Channel A', revision: 2, mode: 'ordinary',
        accounts: [
          { account_id: accountId, role: 'primary', priority: 0, weight: 2, available: true, account_status: 'active', reason: null },
          { account_id: '00000000-0000-4000-8000-000000000002', role: 'backup', priority: 5, weight: 1, available: false, account_status: 'active', reason: null },
        ],
      }],
      models: [{
        public_model: 'public-alias',
        candidates: [
          candidate({ role: 'primary', priority: 0, weight: 2 }),
          candidate({ account_id: '00000000-0000-4000-8000-000000000002', role: 'backup', priority: 5, weight: 1, eligible: false, reason: 'runner_unavailable' }),
        ],
      }],
    };
    const fetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url === '/api/plugins/route-network') return ok({ network });
      if (url === '/api/plugins/accounts/pre-enrollments') {
        return ok({ accounts: [
          { id: accountId, status: 'pre_enrolled', source_lock: { id: 'fixture-plugin', version: '1.0.0' } },
          { id: '00000000-0000-4000-8000-000000000002', status: 'pre_enrolled', source_lock: { id: 'fixture-plugin', version: '1.0.0' } },
        ] });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    const { container } = render(<MemoryRouter initialEntries={['/routing?tab=plugins&model=public-alias']}>
      <PluginRouting model="public-alias" onModel={() => {}} />
    </MemoryRouter>);
    const eligibleItem = (await screen.findByRole('heading', { name: '可参与路由 (1)' })).nextElementSibling as HTMLElement;
    const primary = within(eligibleItem).getByRole('listitem');
    expect(primary.querySelector('.pr-role-tag')?.textContent).toBe('主');
    expect(primary.classList.contains('is-eligible')).toBe(true);
    expect(primary.textContent).toContain('优先级 0 · 权重 2');
    const excludedItem = screen.getByRole('heading', { name: '已排除 (1)' }).nextElementSibling as HTMLElement;
    const backup = within(excludedItem).getByRole('listitem');
    expect(backup.querySelector('.pr-role-tag')?.textContent).toBe('备');
    expect(backup.classList.contains('is-excluded')).toBe(true);
    expect(backup.textContent).toContain('优先级 5 · 权重 1');

    await screen.findByText('Channel A');
    const chips = Array.from(container.querySelectorAll('.pr-account-chip'));
    expect(chips).toHaveLength(2);
    expect(chips[0].classList.contains('is-primary')).toBe(true);
    expect(chips[0].textContent).toContain('主');
    expect(chips[0].textContent).toContain('优先级 0 · 权重 2');
    expect(chips[1].textContent).toContain('备');
    expect(chips[1].textContent).toContain('优先级 5 · 权重 1');
    expect(chips[1].textContent).toContain('不可用');
  });
});
