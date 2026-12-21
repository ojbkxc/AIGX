import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import AccountTable, { type RowActionHandlers } from './AccountTable';
import type { Account } from './types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
  }),
}));
vi.mock('../../components/plugins/PluginDetailLink', () => ({ default: () => null }));

const sha = 'a'.repeat(64);
const base = (over: Partial<Account>): Account => ({
  id: over.id!, tenant_id: 'default', channel_id: 'codearts-cn', provider: 'CodeArts',
  source_lock: { id: 'agent2api-wasm-codearts', version: '0.1.0', target: 'wasm32-wasip1', catalog_sha256: sha, archive_sha256: sha, archive_bytes: 1024 },
  revision: 2, generation: 1, status: 'active',
  credential: { present: true, version: 2, updated_at_ms: 1_700_000_000_000, expires_at_ms: null },
  dispatch: { eligible: true, reason: 'eligible', tenant_id: 'default', account_id: over.id!, channel_id: 'codearts-cn', provider: 'CodeArts', generation: 1 },
  login_session: null, created_at_ms: 1, updated_at_ms: 2,
  ...over,
});

const handlers = (): RowActionHandlers => ({
  onLogin: vi.fn(), onRenew: vi.fn(), onDisable: vi.fn(), onEnable: vi.fn(),
  onRevoke: vi.fn(), onCancelLogin: vi.fn(), onLinkCatalog: vi.fn(),
});

const counts = { all: 2, active: 1, pending_login: 0, disabled: 1, revoked: 0 };

describe('AccountTable', () => {
  it('renders grouped rows with status actions appropriate to state', () => {
    const on = handlers();
    const active = base({ id: 'a1', status: 'active' });
    const disabled = base({ id: 'a2', status: 'disabled', pre_enroll_account_id: 'p1', dispatch: { eligible: false, reason: 'account_disabled', tenant_id: 'default', account_id: 'a2', channel_id: 'codearts-cn', provider: 'CodeArts', generation: 1 } });
    render(
      <AccountTable
        rows={[{ provider: 'CodeArts', accounts: [active, disabled] }]}
        counts={counts}
        pending={false}
        locale="zh"
        handlers={on}
        loginPanelFor={() => null}
        unsupported={new Set()}
      />,
    );
    expect(screen.getByRole('heading', { name: /CodeArts/ })).toBeTruthy();
    // active row: 续期/停用/登录; disabled row: 启用 + no 模型目录 CTA (already linked)
    fireEvent.click(screen.getAllByRole('button', { name: '续期' })[0]);
    expect(on.onRenew).toHaveBeenCalledWith(active);
    fireEvent.click(screen.getByRole('button', { name: '启用' }));
    expect(on.onEnable).toHaveBeenCalledWith(disabled);
    // 登录 omitted for the disabled row? it is shown (status !== revoked). Two login buttons total.
    expect(screen.getAllByRole('button', { name: '登录' })).toHaveLength(2);
  });

  it('shows the 创建模型目录 CTA only for unlinked, revocable accounts', () => {
    const on = handlers();
    const unlinked = base({ id: 'a3', status: 'pending_login', pre_enroll_account_id: null, dispatch: { eligible: false, reason: 'login_pending', tenant_id: 'default', account_id: 'a3', channel_id: 'codearts-cn', provider: 'CodeArts', generation: 1 } });
    render(
      <AccountTable rows={[{ provider: 'CodeArts', accounts: [unlinked] }]} counts={{ ...counts, all: 1, active: 0, pending_login: 1 }} pending={false} locale="zh" handlers={on} loginPanelFor={() => null} unsupported={new Set(['a3'])} />,
    );
    fireEvent.click(screen.getByRole('button', { name: '创建模型目录' }));
    expect(on.onLinkCatalog).toHaveBeenCalledWith(unlinked);
    expect(screen.getByText('部分账号的登录方式当前页面不支持，其他账号不受影响。')).toBeTruthy();
  });

  it('shows a pending-login cancel action instead of 登录 and renders the login panel slot', () => {
    const on = handlers();
    const pending = base({
      id: 'a4', status: 'pending_login',
      login_session: { id: 's1', kind: 'login', phase: 'pending', expected_revision: 2, expected_generation: 1, created_at_ms: 1, expires_at_ms: 2, failure_code: null, challenge: { kind: 'form', instructions: 'x', fields: [{ name: 'k', label: 'K', secret: false, required: true }] } },
    });
    render(
      <AccountTable rows={[{ provider: 'CodeArts', accounts: [pending] }]} counts={{ ...counts, all: 1, active: 0, pending_login: 1 }} pending={false} locale="zh" handlers={on} loginPanelFor={() => <p>登录面板</p>} unsupported={new Set()} />,
    );
    expect(screen.queryByRole('button', { name: '登录' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '取消登录' }));
    expect(on.onCancelLogin).toHaveBeenCalledWith(pending);
    expect(screen.getByText('登录面板')).toBeTruthy();
  });
});
