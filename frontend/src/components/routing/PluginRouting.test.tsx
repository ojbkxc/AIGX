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

it('exposes ordering only with backend support and only PUTs the explicitly reviewed order', async () => {
  const { fireEvent, waitFor } = await import('@testing-library/react');
  const b='00000000-0000-4000-8000-000000000002';
  const ids=[accountId,b];
  let writes=0, previews=0;
  const row=(id:string) => ({account_id:id,role:'primary',priority:0,weight:1,available:true,account_status:'active',reason:null});
  const net=(enabled:boolean,order:string[])=>({supports_account_order:true,route_version:3,runner_ready:true,
    channels:[{channel_id:'channel-a',name:'Channel A',mode:'ordinary',revision:2,use_account_order:enabled,accounts:order.map(row)}],models:[]});
  const fetch=vi.fn(async (url:unknown,init?:RequestInit) => {
    if (url==='/api/plugins/route-network') return ok({network:net(false,ids)});
    if (url==='/api/plugins/accounts/pre-enrollments') return ok({accounts:[]});
    const body=JSON.parse(String(init?.body));
    expect(body.use_account_order).toBe(true);
    expect(body.accounts.map((entry:{account_id:string})=>entry.account_id)).toEqual([b,accountId]);
    expect(body.expected_revision).toBe(2); expect(body.expected_route_version).toBe(3);
    if(url==='/api/plugins/route-channels/channel-a/preview'){
      previews++;
      return ok({impact:{kind:'draft_impact',scope:'plugin_routes_only',channel_id:'channel-a',base_channel_revision:2,
        base_route_version:3,use_account_order:true,impact_token:'a'.repeat(64),changed_models:[{public_model:'public-alias',
          before_eligible_count:2,after_eligible_count:2,lost_last_eligible_plugin_route:false,
          before_candidates:ids.map(account_id=>candidate({account_id})),candidates:[b,accountId].map(account_id=>candidate({account_id}))}]}});
    }
    if(url==='/api/plugins/route-channels/channel-a' && init?.method==='PUT'){
      writes++;expect(body.expected_impact_token).toBe('a'.repeat(64));return ok({network:net(true,[b,accountId])});
    }
    throw Error('unexpected');
  });
  vi.stubGlobal('fetch',fetch);
  const onSaved = vi.fn();
  render(<MemoryRouter><PluginRouting model="" onModel={()=>{}} onSaved={onSaved}/></MemoryRouter>);
  const editBtn = await screen.findByRole('button',{name:'编辑该渠道'});
  editBtn.focus();
  fireEvent.click(editBtn);
  const toggle=screen.getByRole('checkbox',{name:'使用本渠道的账号顺序'}) as HTMLInputElement;
  expect(toggle.checked).toBe(false);
  fireEvent.click(toggle);
  fireEvent.click(screen.getAllByRole('button',{name:'下移'})[0]);
  fireEvent.submit(toggle.closest('form')!);
  expect(await screen.findByText('保存后：可用候选顺序')).toBeTruthy();
  expect(previews).toBe(1);expect(writes).toBe(0);
  fireEvent.click(screen.getByRole('button',{name:'确认并保存草稿'}));
  await waitFor(()=>expect(screen.getByText('路由渠道已保存。')).toBeTruthy());
  expect(writes).toBe(1);
  expect(onSaved).toHaveBeenCalledTimes(1);
});
