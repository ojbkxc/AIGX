import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AccountTable, { ACCOUNT_TABLE_COLUMNS, type RowActionHandlers } from './AccountTable';
import type { Account } from './types';
import * as api from './api';
import { moveToAccountAnchor } from './mappers';

afterEach(() => { vi.unstubAllGlobals(); });

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
  }),
}));
vi.mock('../../components/plugins/PluginDetailLink', () => ({ default: () => null }));

const sha = 'a'.repeat(64);
const lock = { id: 'agent2api-wasm-codearts', version: '0.1.0', target: 'wasm32-unknown-unknown', catalog_sha256: sha, archive_sha256: sha, archive_bytes: 1024 };
const base = (over: Partial<Account>): Account => ({
  id: over.id!, tenant_id: 'default', channel_id: 'codearts-cn', provider: 'CodeArts',
  source_lock: lock,
  revision: 2, generation: 1, status: 'active',
  credential: { present: true, version: 2, updated_at_ms: 1_700_000_000_000, expires_at_ms: null },
  dispatch: { eligible: true, reason: 'eligible', tenant_id: 'default', account_id: over.id!, channel_id: 'codearts-cn', provider: 'CodeArts', generation: 1 },
  login_session: null, created_at_ms: 1, updated_at_ms: 2,
  ...over,
});

const handlers = (): RowActionHandlers => ({
  onLogin: vi.fn(), onRenew: vi.fn(), onRevoke: vi.fn(), onDelete: vi.fn(), onCancelLogin: vi.fn(),
  onToggleStatus: vi.fn(), onSettings: vi.fn(), onTogglePick: vi.fn(),
  onMove: vi.fn(), onToggleGroup: vi.fn(), onRequery: vi.fn(),
});

const counts = { all: 2, active: 1, pending_login: 0, disabled: 1, revoked: 0 };

describe('AccountTable', () => {
  it('masks list names, row identifiers and accessible labels across remounts without changing row actions', () => {
    const on = handlers();
    const first = base({ id: 'a1', label: 'alice@internal', group: 'private-team' });
    const second = base({ id: 'a2', label: 'bob@internal' });
    const table = <MemoryRouter><AccountTable rows={[{ provider: 'CodeArts', accounts: [first, second] }]}
      counts={counts} pending={false} locale="zh" handlers={on} loginPanelFor={() => null} unsupported={new Set()}
      selected={new Set()} collapsed={new Set()} /></MemoryRouter>;
    const initial = render(table);
    expect(screen.getByText('alice@internal')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '隐藏列表账号名' }));
    initial.unmount();
    render(table);
    const show = screen.getByRole('button', { name: '显示列表账号名' });
    try {
      expect(show.getAttribute('aria-pressed')).toBe('true');
      expect(screen.queryByText(/alice@internal|bob@internal|private-team|^a[12]$/)).toBeNull();
      expect(screen.queryByRole('checkbox', { name: /bob@internal/ })).toBeNull();
      const secondRow = screen.getByText('•••• · #2').closest('tr')!;
      fireEvent.click(within(secondRow).getByRole('checkbox'));
      expect(on.onTogglePick).toHaveBeenCalledWith('a2', true);
      fireEvent.click(within(secondRow).getByRole('button', { name: '设置' }));
      expect(on.onSettings).toHaveBeenCalledWith(second);
    } finally { fireEvent.click(show); }
    expect(screen.getByText('alice@internal')).toBeTruthy();
  });

  it('shows the verified account nickname and separate email in the actual table cell instead of the plugin or channel identity', () => {
    const first = base({ id: 'first', display_profile: { nickname: 'Original Alice', email: 'alice@example.test', name: 'Alice Provider' } });
    const second = base({ id: 'second', label: 'My remark', display_profile: { nickname: 'Original Bob', email: 'bob@example.test' } });
    const on = handlers();
    const { container } = render(<MemoryRouter><AccountTable rows={[{ provider: 'CodeArts', accounts: [first, second] }]}
      counts={counts} pending={false} locale="zh" handlers={on} loginPanelFor={() => null} unsupported={new Set()}
      selected={new Set()} collapsed={new Set()} /></MemoryRouter>);
    const a = container.querySelector<HTMLElement>('tr[data-account-id="first"]')!;
    const b = container.querySelector<HTMLElement>('tr[data-account-id="second"]')!;
    expect(a.querySelector('.pa-acct-name')?.textContent).toBe('Original Alice');
    expect(b.querySelector('.pa-acct-name')?.textContent).toBe('My remark');
    expect(within(a).getByText('alice@example.test')).toBeTruthy();
    expect(within(b).getByText('bob@example.test')).toBeTruthy();
    expect(within(b).queryByText('alice@example.test')).toBeNull();
    expect(a.querySelector('.pa-acct-name')?.getAttribute('title')).toContain('Alice Provider');
    fireEvent.click(within(b).getByRole('button', { name: '设置' }));
    expect(on.onSettings).toHaveBeenCalledWith(second);
    fireEvent.click(screen.getByRole('button', { name: '隐藏列表账号名' }));
    try {
      expect(container.textContent).not.toMatch(/Original Alice|alice@example.test|My remark|bob@example.test/);
      for (const row of [a, b]) expect(row.querySelector('.pa-acct-name')?.getAttribute('title')).toBeNull();
    } finally { fireEvent.click(screen.getByRole('button', { name: '显示列表账号名' })); }
  });

  it('keeps same-plugin accounts distinct and opens the registry row, not the catalog enrollment', () => {
    const first = base({ id: '00000000-0000-4000-8000-000000000011', pre_enroll_account_id: '00000000-0000-4000-8000-000000000099' });
    const second = base({ id: '00000000-0000-4000-8000-000000000012', status: 'pending_login',
      credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null } });
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    const { container } = render(<MemoryRouter><AccountTable rows={[{ provider: 'CodeArts', accounts: [first, second] }]}
      counts={counts} pending={false} locale="zh" handlers={handlers()} loginPanelFor={() => null} unsupported={new Set()}
      selected={new Set()} collapsed={new Set()} usageRows={[{ account_id:first.id,provider:first.provider,supported:true,
        usage:{ windows:[{window:'weekly',remaining:0,unit:'credits',details:'do-not-display'}] } }]} /></MemoryRouter>);
    for (const account of [first, second]) {
      const row = container.querySelector<HTMLElement>(`tr[data-account-id="${account.id}"]`)!;
      expect(row.querySelector('.pa-acct-name')?.textContent).toBe(account.id);
      const link = within(row).getByRole('link', { name: '查看签到详情' }) as HTMLAnchorElement;
      const url = new URL(link.href);
      expect(url.pathname).toBe('/channels/checkins');
      expect(url.searchParams.get('registry_account')).toBe(account.id);
      expect(url.searchParams.has('account')).toBe(false);
      const catalog = within(row).getByRole('link', { name: account.pre_enroll_account_id ? '查看审核模型' : '查看模型管理' }) as HTMLAnchorElement;
      const destination = new URL(catalog.href);
      expect(destination.pathname).toBe('/model-manage');
      expect(destination.searchParams.get('tab')).toBe('review');
      expect(destination.searchParams.get('registry_account')).toBe(account.id);
      expect(destination.searchParams.get('tenant')).toBe(account.tenant_id);
      expect(destination.searchParams.get('provider')).toBe(account.provider);
      expect(destination.searchParams.get('generation')).toBe(String(account.generation));
      expect(destination.searchParams.get('catalog_account')).toBe(account.pre_enroll_account_id ?? null);
    }
    const firstRow = container.querySelector<HTMLElement>(`tr[data-account-id="${first.id}"]`)!;
    const details = firstRow.querySelector('details.pa-row-quota-details')!;
    fireEvent.click(within(details as HTMLElement).getByText('明细'));
    expect(within(details as HTMLElement).getByText('每周')).toBeTruthy();
    expect(within(details as HTMLElement).getByText('0 credits')).toBeTruthy();
    const pending = container.querySelector<HTMLElement>(`tr[data-account-id="${second.id}"]`)!;
    expect(within(pending).getByText('未保存凭据')).toBeTruthy();
    expect(pending.querySelector('details.pa-row-quota-details')).toBeNull();
    expect(container.textContent).not.toContain('do-not-display');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('moves focus through enabled row-menu actions and returns to the trigger on Escape', () => {
    render(<MemoryRouter><AccountTable rows={[{ provider: 'CodeArts', accounts: [base({id:'a1'})] }]}
      counts={counts} pending={false} locale="zh" handlers={handlers()} loginPanelFor={() => null} unsupported={new Set()}
      selected={new Set()} collapsed={new Set()} /></MemoryRouter>);
    const trigger = screen.getByRole('button', {name:'更多操作'});
    fireEvent.click(trigger);
    const menu = screen.getByRole('menu');
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', {name:'登录'}));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', {name:'删除'}));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', {name:'登录'}));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(document.activeElement).toBe(trigger);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('requests only the clicked eligible account and rejects a mismatched receipt', async () => {
    const query = vi.spyOn(api, 'querySingleAccountUsage').mockResolvedValue({
      account_id: 'other', provider: 'CodeArts', supported: true, usage: { balance: 999 }
    });
    try {
      render(<MemoryRouter><AccountTable rows={[{provider:'CodeArts',accounts:[base({id:'first'}),base({id:'second'})]}]}
        counts={counts} pending={false} locale="zh" handlers={handlers()} loginPanelFor={() => null}
        unsupported={new Set()} selected={new Set()} collapsed={new Set()} /></MemoryRouter>);
      expect(query).not.toHaveBeenCalled();
      fireEvent.click(screen.getAllByRole('button', {name:'查询该账号余额'})[1]);
      await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('查询失败'));
      expect(query).toHaveBeenCalledWith(expect.any(AbortSignal), 'second');
      expect(screen.queryByText(/999/)).toBeNull();
      query.mockResolvedValue({ account_id:'second', provider:'CodeArts', supported:true, usage:{ balance:0, unit:'USD' } });
      fireEvent.click(screen.getAllByRole('button', {name:'查询该账号余额'})[1]);
      expect(await screen.findByText('余额: 0 · USD')).toBeTruthy();
      expect(screen.queryByRole('alert')).toBeNull();
    } finally { query.mockRestore(); }
  });

  it('displays an explicit daily counter only for its active owner in the optional column', () => {
    const now=Date.now();
    const end=new Date(now); end.setHours(24,0,0,0);
    const account=base({id:'daily-account'});
    const reading={account_id:account.id,tenant_id:account.tenant_id,provider:account.provider,
      generation:account.generation,started_at_ms:now,checked_at_ms:now,resets_at_ms:end.getTime(),used:12,unit:'credits'};
    render(<MemoryRouter><AccountTable rows={[{provider:account.provider,accounts:[account]}]} counts={counts}
      usageRows={[{account_id:account.id,provider:account.provider,supported:true,dailyUsage:reading}]}
      pending={false} locale="zh" handlers={handlers()} loginPanelFor={()=>null} unsupported={new Set()}
      selected={new Set()} collapsed={new Set()}/></MemoryRouter>);
    fireEvent.click(screen.getByRole('button',{name:'列设置'}));
    const toggle=screen.getByRole('checkbox',{name:'显示：今日消耗'});
    fireEvent.click(toggle);
    expect(screen.getByText(/12 credits/)).toBeTruthy();
    fireEvent.click(toggle);
  });

  it('sorts only matching daily units without persisting group order; a real zero precedes missing', async () => {
    const now = Date.now();
    const end = new Date(now); end.setHours(24, 0, 0, 0);
    const accounts = ['missing','other-unit','zero','largest'].map(id => base({ id }));
    const receipt = (a: Account, used: number, unit = 'points') => ({ account_id: a.id, provider: a.provider,
      supported: true, dailyUsage: { account_id: a.id, provider: a.provider, tenant_id: a.tenant_id,
        generation: a.generation, started_at_ms: now, checked_at_ms: now, resets_at_ms: end.getTime(), used, unit } });
    const on = { ...handlers(), onDropAt: vi.fn() };
    const query = vi.spyOn(api, 'querySingleAccountUsage').mockResolvedValue(receipt(accounts[0]!, 99));
    try {
      const { container } = render(<MemoryRouter><AccountTable rows={[{ provider:'CodeArts', accounts }]}
        usageRows={[receipt(accounts[1]!, 500, 'USD'), receipt(accounts[2]!, 0), receipt(accounts[3]!, 5)]}
        counts={counts} pending={false} locale="zh" handlers={on} loginPanelFor={() => null}
        unsupported={new Set()} selected={new Set()} collapsed={new Set()} /></MemoryRouter>);
      const ids = () => Array.from(container.querySelectorAll<HTMLTableRowElement>('tr[data-account-id]'), r => r.dataset.accountId);
      fireEvent.click(screen.getByRole('button', { name: '列设置' }));
      const column = screen.getByRole('checkbox', { name: '显示：今日消耗' });
      if (!(column as HTMLInputElement).checked) fireEvent.click(column);
      const sort = screen.getByRole('combobox', { name: '组内今日用量降序' });
      fireEvent.change(sort, { target: { value: 'points' } });
      expect(ids()).toEqual(['largest','zero','missing','other-unit']);
      expect(screen.queryByRole('button', { name: '拖动调整顺序（或聚焦后按上下方向键）' })).toBeNull();
      expect(query).not.toHaveBeenCalled();
      fireEvent.click(within(container.querySelector('tr[data-account-id="missing"]') as HTMLElement)
        .getByRole('button', { name: '查询该账号余额' }));
      await waitFor(() => expect(ids()).toEqual(['missing','largest','zero','other-unit']));
      fireEvent.change(sort, { target: { value: '' } });
      expect(ids()).toEqual(accounts.map(a => a.id));
      expect(on.onMove).not.toHaveBeenCalled();
      expect(on.onDropAt).not.toHaveBeenCalled();
      fireEvent.click(column);
    } finally { query.mockRestore(); }
  });

  it('renders the A2A-style column set, group band and per-state row actions', () => {
    const on = handlers();
    const active = base({ id: 'a1', status: 'active' });
    const disabled = base({
      id: 'a2', status: 'disabled', pre_enroll_account_id: 'p1',
      dispatch: { eligible: false, reason: 'account_disabled', tenant_id: 'default', account_id: 'a2', channel_id: 'codearts-cn', provider: 'CodeArts', generation: 1 },
    });
    render(
      <MemoryRouter>
      <AccountTable
        rows={[{ provider: 'CodeArts', accounts: [active, disabled] }]}
        counts={counts}
        pending={false}
        locale="zh"
        handlers={on}
        loginPanelFor={() => null}
        unsupported={new Set()}
        selected={new Set(['a1'])}
        collapsed={new Set()}
      />
      </MemoryRouter>,
    );
    // 表头列与 A2A 对齐：默认隐藏的列（今日消耗，照 A2A visible:false）不渲染，可在列设置里打开
    for (const column of ACCOUNT_TABLE_COLUMNS) {
      if (column.visible === false) {
        expect(screen.queryByRole('columnheader', { name: new RegExp(`^${column.label}`) })).toBeNull();
        continue;
      }
      const header = screen.getByRole('columnheader', { name: new RegExp(`^${column.label}`) });
      expect(header).toBeTruthy();
      expect(header.getAttribute('title') ?? '').not.toMatch(/历史余额序列/);
    }
    // 分组带：provider 名 + 数量 + 折叠开关 + provider 图标（16px，照 A2A .grp-logo）
    const band = screen.getByRole('button', { name: '折叠 CodeArts' });
    expect(band.getAttribute('aria-expanded')).toBe('true');
    expect(band.querySelector('.pa-band-logo img')?.getAttribute('src')).toBe('/providers/codearts.png');
    fireEvent.click(band);
    expect(on.onToggleGroup).toHaveBeenCalledWith('CodeArts');
    // 来源仍然可见，未命名的账号以各自的登记 ID 区分。
    expect(screen.getAllByText('agent2api-wasm-codearts · 0.1.0').length).toBeGreaterThan(0);
    const pickBoxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(pickBoxes[0].checked).toBe(true);
    // 状态开关：active → 停用；disabled → 启用
    fireEvent.click(screen.getByRole('switch', { name: '停用 a1' }));
    expect(on.onToggleStatus).toHaveBeenCalledWith(active, false);
    fireEvent.click(screen.getByRole('switch', { name: '启用 a2' }));
    expect(on.onToggleStatus).toHaveBeenCalledWith(disabled, true);
    // 操作列对齐 A2A：行内平铺「余额 / 设置 / ⋯」，登录 / 续期 / 重查 / 详情 / 撤销 / 删除收进 ⋯ 菜单
    const firstRowMore = screen.getAllByRole('button', { name: '更多操作' })[0];
    fireEvent.click(firstRowMore);
    fireEvent.click(screen.getByRole('menuitem', { name: '续期' }));
    expect(on.onRenew).toHaveBeenCalledWith(active);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(firstRowMore);
    fireEvent.click(screen.getByRole('menuitem', { name: '登录' }));
    expect(on.onLogin).toHaveBeenCalledWith(active);
    fireEvent.click(screen.getAllByRole('button', { name: '设置' })[0]);
    expect(on.onSettings).toHaveBeenCalledWith(active);
    fireEvent.click(firstRowMore);
    fireEvent.click(screen.getByRole('menuitem', { name: '撤销' }));
    expect(on.onRevoke).toHaveBeenCalledWith(active);
    // 删除：两行 ⋯ 菜单里都有入口，点击后触发 onDelete
    fireEvent.click(firstRowMore);
    const deleteItem = screen.getByRole('menuitem', { name: '删除' });
    expect(deleteItem.className).toContain('pa-more-danger');
    expect(deleteItem.getAttribute('title')).toContain('不可恢复');
    fireEvent.click(deleteItem);
    expect(on.onDelete).toHaveBeenCalledWith(active);
    // 顺序列：组内序号 + 上移/下移
    fireEvent.click(screen.getAllByRole('button', { name: /^下移 / })[0]);
    expect(on.onMove).toHaveBeenCalledWith('a1', 1);
    // 已关联模型目录显示链接
    expect(screen.getByRole('link', { name: '查看审核模型' }).getAttribute('href'))
      .toBe('/model-manage?tab=review&registry_account=a2&tenant=default&provider=CodeArts&generation=1&catalog_account=p1');
    fireEvent.click(screen.getByRole('button', { name: '列设置' }));
    expect((screen.getByRole('checkbox', { name: '显示：账号' }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: '显示：有效期' }));
    expect(screen.queryByRole('columnheader', { name: /^有效期/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
    expect(screen.getByRole('columnheader', { name: /^有效期/ })).toBeTruthy();
  });

  it('retains queue position through filters and limits select-all to the matched results', () => {
    const on = { ...handlers(), onPickPage: vi.fn(), onDropAt: vi.fn() };
    const a = base({ id: 'a' }), b = base({ id: 'b' }), c = base({ id: 'c' });
    render(<MemoryRouter><AccountTable rows={[{ provider: 'CodeArts', accounts: [b, c] }]}
      orderedRows={[{ provider: 'CodeArts', accounts: [a, b, c] }]} counts={counts} pending={false}
      locale="zh" handlers={on} loginPanelFor={() => null} unsupported={new Set()}
      selected={new Set(['a', 'b'])} collapsed={new Set()} /></MemoryRouter>);
    expect(screen.getByText('#2')).toBeTruthy();
    expect(screen.getByText('2 / 3')).toBeTruthy();
    expect(screen.queryByText('#1')).toBeNull();
    const all = screen.getByRole('checkbox', { name: '选择本页账号' }) as HTMLInputElement;
    expect(all.indeterminate).toBe(true);
    fireEvent.click(all);
    expect(on.onPickPage).toHaveBeenCalledWith(['b', 'c'], true);
    fireEvent.keyDown(screen.getAllByRole('button', { name: /拖动调整顺序/ })[0], { key: 'ArrowUp' });
    expect(on.onMove).toHaveBeenCalledWith('b', -1);
    expect(on.onDropAt).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole('button', {name:'更多操作'})[0]);
    fireEvent.click(screen.getByRole('menuitem', {name:'移至组首'}));
    expect(on.onDropAt).toHaveBeenCalledWith('b', 'a', false);
  });

  it('anchors drag against the complete provider queue, rejecting cross-provider or stale targets', () => {
    const queue = ['a', 'other', 'b', 'c', 'd'].map(id => ({ id, provider: id === 'other' ? 'web' : 'agent' }));
    expect(moveToAccountAnchor(queue, 'a', 'c', true)).toEqual(['b', 'other', 'c', 'a', 'd']);
    expect(moveToAccountAnchor(queue, 'd', 'b', false)).toEqual(['a', 'other', 'd', 'b', 'c']);
    expect(moveToAccountAnchor(queue, 'a', 'other', true)).toBeNull();
    expect(moveToAccountAnchor(queue, 'a', 'gone', true)).toBeNull();
    expect(moveToAccountAnchor(queue, 'a', 'b', false)).toBeNull();
  });

  it('collapsing a group keeps only its band row', () => {
    const on = handlers();
    render(
      <MemoryRouter>
      <AccountTable
        rows={[{ provider: 'CodeArts', accounts: [base({ id: 'a1', label: '主力账号' })] }]}
        counts={{ ...counts, all: 1, active: 1, disabled: 0 }}
        pending={false}
        locale="zh"
        handlers={on}
        loginPanelFor={() => null}
        unsupported={new Set()}
        selected={new Set()}
        collapsed={new Set(['CodeArts'])}
      />
      </MemoryRouter>,
    );
    expect(screen.getByRole('button', { name: '展开 CodeArts' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '设置' })).toBeNull();
  });

  it('shows an initial badge on the group band when the provider has no bundled icon', () => {
    const on = handlers();
    render(
      <MemoryRouter>
      <AccountTable
        rows={[{ provider: 'agent2api-wasm-unknown', accounts: [base({ id: 'u1', provider: 'agent2api-wasm-unknown' })] }]}
        counts={{ ...counts, all: 1, active: 1, disabled: 0 }}
        pending={false}
        locale="zh"
        handlers={on}
        loginPanelFor={() => null}
        unsupported={new Set()}
        selected={new Set()}
        collapsed={new Set()}
      />
      </MemoryRouter>,
    );
    const band = screen.getByRole('button', { name: '折叠 agent2api-wasm-unknown' });
    expect(band.querySelector('.pa-band-logo')?.textContent).toBe('A');
    expect(band.querySelector('.pa-band-logo img')).toBeNull();
  });

  it('shows the label as display name and the source lock underneath', () => {
    const on = handlers();
    render(
      <MemoryRouter>
      <AccountTable
        rows={[{ provider: 'CodeArts', accounts: [base({ id: 'a3', label: '主力账号' })] }]}
        counts={{ ...counts, all: 1, active: 1, disabled: 0 }}
        pending={false}
        locale="zh"
        handlers={on}
        loginPanelFor={() => null}
        unsupported={new Set(['a3'])}
        selected={new Set()}
        collapsed={new Set()}
      />
      </MemoryRouter>,
    );
    expect(screen.getByText('主力账号')).toBeTruthy();
    expect(screen.getAllByText('agent2api-wasm-codearts · 0.1.0').length).toBeGreaterThan(0);
    expect(screen.getByText('部分账号的登录方式当前页面不支持，其他账号不受影响。')).toBeTruthy();
  });

  it('shows a pending-login cancel action instead of 登录 and renders the login panel slot', () => {
    const on = handlers();
    const pending = base({
      id: 'a4', status: 'pending_login', credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null },
      login_session: { id: 's1', kind: 'login', phase: 'pending', expected_revision: 2, expected_generation: 1, created_at_ms: 1, expires_at_ms: 2, failure_code: null, challenge: { kind: 'form', instructions: 'x', fields: [{ name: 'k', label: 'K', secret: false, required: true }] } },
    });
    render(
      <MemoryRouter>
      <AccountTable
        rows={[{ provider: 'CodeArts', accounts: [pending] }]}
        counts={{ ...counts, all: 1, active: 0, pending_login: 1, disabled: 0 }}
        pending={false}
        locale="zh"
        handlers={on}
        loginPanelFor={() => <p>登录面板</p>}
        unsupported={new Set()}
        selected={new Set()}
        collapsed={new Set()}
      />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('button', { name: '登录' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '取消登录' }));
    expect(on.onCancelLogin).toHaveBeenCalledWith(pending);
    expect(screen.getByText('登录面板')).toBeTruthy();
  });

  it('windows mobile cards with 加载更多 while keeping small lists fully visible', () => {
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((q: string) => ({
      matches: q.includes('max-width'), media: q, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
      addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
    const many = Array.from({ length: 30 }, (_, i) => base({ id: `m-${i}`, label: `账号 ${i}` }));
    const on = handlers();
    render(
      <MemoryRouter>
        <AccountTable
          rows={[{ provider: 'CodeArts', accounts: many }]}
          counts={{ all: 30, active: 30, pending_login: 0, disabled: 0, revoked: 0 }}
          pending={false}
          locale="zh"
          handlers={on}
          loginPanelFor={() => null}
          unsupported={new Set()}
          selected={new Set()}
          collapsed={new Set()}
        />
      </MemoryRouter>,
    );
    expect(document.querySelectorAll('article.pa-mobile-card')).toHaveLength(25);
    const loadMore = screen.getByRole('button', { name: /加载更多/ });
    expect(loadMore.textContent).toContain('加载更多（已显示 {{shown}} / {{total}}） {"shown":25,"total":30}');
    fireEvent.click(loadMore);
    expect(document.querySelectorAll('article.pa-mobile-card')).toHaveLength(30);
    expect(screen.queryByRole('button', { name: /加载更多/ })).toBeNull();
  });

  it('highlights the drag-over row and clears the indicator on cancel', () => {
    const on = { ...handlers(), onDropAt: vi.fn() };
    const a = base({ id: 'a' }), b = base({ id: 'b' });
    const { container } = render(
      <MemoryRouter>
        <AccountTable
          rows={[{ provider: 'CodeArts', accounts: [a, b] }]}
          counts={{ ...counts, all: 2, active: 2, disabled: 0 }}
          pending={false}
          locale="zh"
          handlers={on}
          loginPanelFor={() => null}
          unsupported={new Set()}
          selected={new Set()}
          collapsed={new Set()}
        />
      </MemoryRouter>,
    );
    const rowB = container.querySelector('tr[data-account-id="b"]') as HTMLTableRowElement;
    const gripA = screen.getAllByRole('button', { name: /拖动调整顺序/ })[0]!;
    const origPoint = document.elementFromPoint;
    document.elementFromPoint = vi.fn(() => rowB);
    gripA.setPointerCapture = vi.fn();
    const emitPointer = (type: string, init: MouseEventInit & { pointerId: number; isPrimary?: boolean }) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: init.button, clientX: init.clientX, clientY: init.clientY });
      Object.defineProperty(event, 'pointerId', { value: init.pointerId });
      Object.defineProperty(event, 'isPrimary', { value: init.isPrimary ?? true });
      gripA.dispatchEvent(event);
    };
    try {
      emitPointer('pointerdown', { pointerId: 1, button: 0, isPrimary: true, clientX: 0, clientY: 0 });
      emitPointer('pointermove', { pointerId: 1, clientX: 0, clientY: 20 });
      expect(rowB.dataset.dragOver).toBe('true');
      emitPointer('pointercancel', { pointerId: 1 });
      expect(rowB.dataset.dragOver).toBeUndefined();
    } finally {
      document.elementFromPoint = origPoint;
    }
  });

  it('invokes onDelete for a revoked account when provided', () => {
    const on = { ...handlers(), onDelete: vi.fn() };
    const revoked = base({
      id: 'r1', status: 'revoked',
      credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null },
      dispatch: { eligible: false, reason: 'account_revoked', tenant_id: 'default', account_id: 'r1', channel_id: 'codearts-cn', provider: 'CodeArts', generation: 1 },
    });
    render(
      <MemoryRouter>
        <AccountTable
          rows={[{ provider: 'CodeArts', accounts: [revoked] }]}
          counts={{ all: 1, active: 0, pending_login: 0, disabled: 0, revoked: 1 }}
          pending={false}
          locale="zh"
          handlers={on}
          loginPanelFor={() => null}
          unsupported={new Set()}
          selected={new Set()}
          collapsed={new Set()}
        />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
    expect(on.onDelete).toHaveBeenCalledWith(revoked);
  });

  it('shows the real connection count when the endpoint listed the account, and an explained dash otherwise', () => {
    const withReading = base({ id: 'c1' });
    const withoutReading = base({ id: 'c2' });
    const view = (connections: ReadonlyMap<string, number> | null, connectionsError?: number) => (
      <MemoryRouter>
        <AccountTable
          rows={[{ provider: 'CodeArts', accounts: [withReading, withoutReading] }]}
          counts={{ all: 2, active: 2, pending_login: 0, disabled: 0, revoked: 0 }}
          pending={false}
          locale="zh"
          handlers={handlers()}
          loginPanelFor={() => null}
          unsupported={new Set()}
          selected={new Set()}
          collapsed={new Set()}
          connections={connections}
          connectionsError={connectionsError}
        />
      </MemoryRouter>
    );
    const { unmount } = render(view(new Map([['c1', 3]])));
    const cells = () => Array.from(document.querySelectorAll('td.cell-connections')) as HTMLElement[];
    // 有读数（active>0）：显示数字，title 说明几个请求正在用
    expect(cells()[0].textContent).toBe('3');
    expect(cells()[0].firstElementChild?.getAttribute('title')).toBe('{{n}} 个请求正在使用该账号（含还在下发内容的流式请求） {"n":3}');
    // 不在接口返回的列表里：显示「—」+ 「暂无活跃连接数读数」，绝不显示 0
    expect(cells()[1].textContent).toBe('—');
    expect(cells()[1].firstElementChild?.getAttribute('title')).toBe('暂无活跃连接数读数');
    unmount();
    // 还没读到（null）与读取失败（带 HTTP 状态）同样不伪造 0，title 写原因
    const second = render(view(null, 500));
    expect(cells()[0].textContent).toBe('—');
    expect(cells()[0].firstElementChild?.getAttribute('title')).toBe('连接数读取失败（HTTP {{status}}），未显示读数 {"status":500}');
    second.unmount();
  });
});
