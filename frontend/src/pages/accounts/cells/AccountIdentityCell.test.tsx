import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AccountIdentityCell from './AccountIdentityCell';
import AccountStatusBadges from './AccountStatusBadges';
import type { Account } from '../types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh', resolvedLanguage: 'zh', isInitialized: false, exists: () => false } }),
}));

const now = Date.now();

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: '123e4567-e89b-42d3-a456-426614174000',
    provider: 'workbuddy',
    label: '主备注',
    email: 'alice@example.com',
    tenant_id: 'tenant-1',
    group: '分组A',
    status: 'active',
    revision: 3,
    generation: 2,
    credential: { present: true, version: 4, updated_at_ms: now - 60000, expires_at_ms: now + 3600_000 },
    source_lock: { id: 'plugin-lock', version: '1.2.3' },
    dispatch: { eligible: true, reason: 'eligible', tenant_id: 'tenant-1', account_id: '123e4567-e89b-42d3-a456-426614174000', provider: 'workbuddy', generation: 2 },
    created_at_ms: now - 7200_000,
    updated_at_ms: now - 1200_000,
    ...overrides,
  } as Account;
}

afterEach(() => cleanup());

describe('AccountIdentityCell', () => {
  it('prefers label as primary with email secondary line and rich hover title', () => {
    const { container } = render(<AccountIdentityCell account={makeAccount()} />);
    expect(screen.getByText('主备注')).toBeTruthy();
    expect(screen.getByText('alice@example.com')).toBeTruthy();
    const main = container.querySelector('.pa-acct-identity-main')!;
    expect(main.getAttribute('title')).toContain('123e4567-e89b-42d3-a456-426614174000');
    expect(main.getAttribute('title')).toContain('workbuddy');
    expect(main.getAttribute('title')).toContain('tenant-1');
    expect(main.getAttribute('title')).toContain('1.2.3');
    expect(main.getAttribute('title')).toContain('凭据到期时间');
    expect(main.getAttribute('title')).toContain('更新时间');
  });

  it('falls back to email, then identity, then short ID + provider', () => {
    const { rerender } = render(<AccountIdentityCell account={makeAccount({ label: null })} />);
    expect(screen.getByText('alice@example.com')).toBeTruthy();

    rerender(<AccountIdentityCell account={makeAccount({ label: '', email: null, identity: 'uid-9527' })} />);
    expect(screen.getByText('uid-9527')).toBeTruthy();

    rerender(<AccountIdentityCell account={makeAccount({ label: null, email: null, identity: null })} />);
    expect(screen.getByText(/123e4567… · workbuddy/)).toBeTruthy();
  });

  it('masks names to ••• when namesHidden and toggles via eye button', () => {
    const onToggle = vi.fn();
    const { container } = render(<AccountIdentityCell account={makeAccount()} namesHidden onToggleNamesHidden={onToggle} />);
    expect(screen.queryByText('主备注')).toBeNull();
    expect(screen.queryByText('alice@example.com')).toBeNull();
    expect(screen.getAllByText('•••').length).toBe(2);
    expect(container.querySelector('.pa-acct-identity-main')?.getAttribute('title')).not.toContain('alice@example.com');

    fireEvent.click(screen.getByRole('button', { name: '显示账号名' }));
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it('renders status and health tags: expiry/relogin, credential presence, limiter, intl edition', () => {
    const { rerender } = render(<AccountStatusBadges account={makeAccount({ limiters: [{ id: 'x', enabled: true, kind: 'request', threshold: 10, window_seconds: 60 }] })} />);
    expect(screen.getByText('已授权')).toBeTruthy();
    expect(screen.getByText('凭据存在')).toBeTruthy();
    expect(screen.getByText('有限流规则')).toBeTruthy();

    rerender(<AccountStatusBadges account={makeAccount({
      provider: 'workbuddy-intl',
      credential: { present: true, version: 1, updated_at_ms: now - 9999, expires_at_ms: now - 5000 },
    })} />);
    expect(screen.getByText('凭据已过期')).toBeTruthy();
    expect(screen.getByText('需要重新登录')).toBeTruthy();
    expect(screen.getByText('国际版')).toBeTruthy();

    rerender(<AccountStatusBadges account={makeAccount({ status: 'pending_login', credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null } })} />);
    expect(screen.getByText('待登录')).toBeTruthy();
    expect(screen.getByText('未登录')).toBeTruthy();

    rerender(<AccountStatusBadges account={makeAccount({ status: 'revoked' })} />);
    expect(screen.getByText('已撤销')).toBeTruthy();
  });
});
