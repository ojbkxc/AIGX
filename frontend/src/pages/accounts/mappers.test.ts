import { describe, expect, it } from 'vitest';
import {
  credentialView, displayName, expiryState, formatDateTime, groupByProvider, matchesAccount,
  moveWithinProviderGroup, rowsByProvider, selectionSummary, sourceLabel, statusCounts,
} from './mappers';
import { isAccount, isLoginMethod, isPreEnrollment, readAccountList } from './types';

const sha = 'a'.repeat(64);
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const lock = { id: 'agent2api-wasm-codearts', version: '0.1.0', target: 'wasm32-unknown-unknown', catalog_sha256: sha, archive_sha256: sha, archive_bytes: 1024 };
const credential = { present: true, version: 2, updated_at_ms: 1_700_000_000_000, expires_at_ms: null };
const account = (over: Partial<Record<string, unknown>> & { id: string; provider: string; status: string }) => ({
  tenant_id: 'default',
  channel_id: 'codearts-cn',
  source_lock: lock,
  revision: 1,
  generation: 1,
  credential,
  dispatch: {
    eligible: over.status === 'active', reason: over.status === 'active' ? 'eligible' : 'login_pending',
    tenant_id: 'default', account_id: over.id, channel_id: 'codearts-cn', provider: over.provider, generation: 1,
  },
  login_session: null,
  created_at_ms: 1,
  updated_at_ms: 2,
  ...over,
});

const rows = [
  account({ id: uuid(1), provider: 'WB', status: 'active' }),
  account({ id: uuid(2), provider: 'WB', status: 'pending_login' }),
  account({ id: uuid(3), provider: 'CodeArts', status: 'disabled' }),
  account({ id: uuid(4), provider: 'CodeArts', status: 'revoked' }),
];

describe('groupByProvider', () => {
  it('groups by provider sorted by name and counts each status', () => {
    const groups = groupByProvider(rows as never);
    expect(groups.map(group => group.provider)).toEqual(['CodeArts', 'WB']);
    expect(groups[0]).toMatchObject({ total: 2, disabled: 1, revoked: 1, active: 0, pendingLogin: 0 });
    expect(groups[1]).toMatchObject({ total: 2, active: 1, pendingLogin: 1 });
  });
});

describe('rowsByProvider', () => {
  it('restores the saved provider order as well as each group’s account order', () => {
    const out = rowsByProvider(rows as never) as unknown as { provider: string; accounts: { id: string }[] }[];
    expect(out.map(row => row.provider)).toEqual(['WB', 'CodeArts']);
    expect(out[0].accounts.map(item => item.id)).toEqual([uuid(1), uuid(2)]);
    const reordered = rowsByProvider([rows[3], rows[1], rows[2], rows[0]]);
    expect(reordered.map(group => [group.provider, group.accounts.map(a => a.id)])).toEqual([
      ['CodeArts', [uuid(4), uuid(3)]], ['WB', [uuid(2), uuid(1)]],
    ]);
  });
});

describe('statusCounts', () => {
  it('counts all + each status', () => {
    expect(statusCounts(rows as never)).toEqual({ all: 4, active: 1, pending_login: 1, disabled: 1, revoked: 1 });
  });
});

describe('matchesAccount', () => {
  it('filters by provider, status and free-text across channel/provider/tenant/source', () => {
    expect(rows.filter(row => matchesAccount(row as never, { provider: 'WB' }))).toHaveLength(2);
    expect(rows.filter(row => matchesAccount(row as never, { status: 'revoked' }))).toHaveLength(1);
    expect(rows.filter(row => matchesAccount(row as never, { query: 'codearts-cn' }))).toHaveLength(4);
    expect(rows.filter(row => matchesAccount(row as never, { query: 'agent2api-wasm-codearts' }))).toHaveLength(4);
    expect(rows.filter(row => matchesAccount(row as never, { query: 'nothing' }))).toHaveLength(0);
  });
});

describe('expiryState', () => {
  const now = 1_700_000_000_000;
  it('classifies missing, expired, soon and later', () => {
    expect(expiryState(null, now)).toEqual({ kind: 'none' });
    expect(expiryState(now - 86_400_000, now)).toEqual({ kind: 'expired', days: 1 });
    // 过期天数按四舍五入：恰好 2 天显示 2，2 天+1ms 不跳到 3（ceil 边界修正）
    expect(expiryState(now - 2 * 86_400_000, now)).toEqual({ kind: 'expired', days: 2 });
    expect(expiryState(now - 2 * 86_400_000 - 1, now)).toEqual({ kind: 'expired', days: 2 });
    expect(expiryState(now + 2 * 86_400_000, now)).toEqual({ kind: 'soon', days: 2 });
    expect(expiryState(now + 10 * 86_400_000, now)).toEqual({ kind: 'later', days: 10 });
  });
});

describe('credentialView', () => {
  const now = 1_700_000_000_000;
  it('never fabricates a token tail — absent vs present with version', () => {
    expect(credentialView({ present: false, version: null, updated_at_ms: null, expires_at_ms: null }, now)).toEqual({ kind: 'absent' });
    expect(credentialView(credential, now)).toMatchObject({ kind: 'present', version: 2, expiry: { kind: 'none' } });
  });
});

describe('formatDateTime / sourceLabel', () => {
  it('renders a dash for missing timestamps and a stable source label', () => {
    expect(formatDateTime(0, 'zh')).toBe('—');
    expect(formatDateTime(1_700_000_000_000, 'zh')).not.toBe('—');
    expect(sourceLabel(lock)).toBe('agent2api-wasm-codearts · 0.1.0');
  });
});

describe('runtime validators', () => {
  it('accepts a well-formed account and rejects tampered dispatch', () => {
    expect(isAccount(rows[0])).toBe(true);
    expect(isAccount({ ...rows[0], dispatch: { ...(rows[0] as { dispatch: object }).dispatch, provider: 'other' } })).toBe(false);
    expect(isAccount({ ...rows[0], id: 'not-a-uuid' })).toBe(false);
  });

  it('accepts a pre-enrollment with runtime_authorized=false only', () => {
    const pre = { id: uuid(9), instance_id: uuid(10), revision: 1, status: 'pre_enrolled', source_lock: lock, runtime_authorized: false };
    expect(isPreEnrollment(pre)).toBe(true);
    expect(isPreEnrollment({ ...pre, runtime_authorized: true })).toBe(false);
    expect(isPreEnrollment({ ...pre, status: 'revoked' })).toBe(false);
  });

  it('readAccountList strips unsupported challenge sessions but keeps the account', () => {
    const unknownKind = {
      ...rows[0],
      login_session: {
        id: uuid(11), kind: 'login', phase: 'pending', expected_revision: 1, expected_generation: 1,
        created_at_ms: 1, expires_at_ms: 2, failure_code: null,
        challenge: { kind: 'future_kind', instructions: 'x' },
      },
    };
    const parsed = readAccountList([unknownKind]);
    expect(parsed.unsupported.has(uuid(1))).toBe(true);
    expect(parsed.accounts[0].login_session).toBeNull();
  });

  it('isLoginMethod rejects prototype-polluting prompt keys', () => {
    const method = { method_index: 0, kind: 'api', label: 'API', prompts: [{ key: '__proto__', label: 'x', placeholder: '', secret: true, optional: false }] };
    expect(isLoginMethod(method)).toBe(false);
    expect(isLoginMethod({ method_index: 0, kind: 'api', label: 'API', prompts: [{ key: 'token', label: 'Token', placeholder: '', secret: true, optional: false }] })).toBe(true);
  });
});

describe('displayName', () => {
  it('prefers the admin label and falls back to the source lock', () => {
    expect(displayName({ label: '  主力  ', source_lock: lock })).toBe('主力');
    expect(displayName({ label: null, source_lock: lock })).toBe('agent2api-wasm-codearts · 0.1.0');
    expect(displayName({ label: undefined, source_lock: lock })).toBe('agent2api-wasm-codearts · 0.1.0');
  });
});

describe('moveWithinProviderGroup', () => {
  const ordered = [
    { id: 'a', provider: 'CodeArts' },
    { id: 'b', provider: 'CodeArts' },
    { id: 'c', provider: 'WB' },
    { id: 'd', provider: 'CodeArts' },
  ];
  it('swaps with the adjacent account inside the same provider group', () => {
    expect(moveWithinProviderGroup(ordered, 'b', -1)).toEqual(['b', 'a', 'c', 'd']);
    expect(moveWithinProviderGroup(ordered, 'a', 1)).toEqual(['b', 'a', 'c', 'd']);
    // 组内最后一行不能再下移（WB 在中间不算同组邻居）
    expect(moveWithinProviderGroup(ordered, 'd', 1)).toBeNull();
    expect(moveWithinProviderGroup(ordered, 'c', -1)).toBeNull();
  });
  it('returns null for unknown ids', () => {
    expect(moveWithinProviderGroup(ordered, 'zz', 1)).toBeNull();
  });
});

describe('selectionSummary', () => {
  const visible = [{ id: 'a' }, { id: 'b' }];
  it('reports all/some/none selection states', () => {
    expect(selectionSummary(visible, new Set())).toEqual({ allPicked: false, somePicked: false });
    expect(selectionSummary(visible, new Set(['a']))).toEqual({ allPicked: false, somePicked: true });
    expect(selectionSummary(visible, new Set(['a', 'b']))).toEqual({ allPicked: true, somePicked: false });
    expect(selectionSummary([], new Set(['a']))).toEqual({ allPicked: false, somePicked: false });
  });
});
