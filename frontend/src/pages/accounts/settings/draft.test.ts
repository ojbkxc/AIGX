import { describe, expect, it } from 'vitest';
import type { Account } from '../types';
import {
  buildConfigChanges,
  draftFromAccount,
  intervalSecondsOf,
  usageCredentialConfigured,
  verifySavedFields,
} from './draft';

function makeAccount(extra: Partial<Account> = {}): Account {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    provider: 'demo',
    tenant_id: 'own',
    revision: 3,
    generation: 1,
    status: 'active',
    credential: { present: true, version: 2, updated_at_ms: 10, expires_at_ms: null },
    source_lock: { id: 'plug', version: '1', target: 'wasm32-unknown-unknown', catalog_sha256: 'a', archive_sha256: 'b', archive_bytes: 1 } as Account['source_lock'],
    dispatch: { eligible: true, reason: 'eligible', tenant_id: 'own', account_id: 'x', provider: 'demo', generation: 1 },
    login_session: null,
    created_at_ms: 1,
    updated_at_ms: 1,
    ...extra,
  };
}

describe('settings draft helpers', () => {
  it('retains the account mode and rejects missing or conflicting schedule acknowledgements', () => {
    const account = makeAccount({ usageQuery: { schedule_mode: 'global', interval_seconds: 900 } });
    const draft = draftFromAccount(account);
    expect(buildConfigChanges(account, draft).dirtyFields).toEqual([]);
    draft.scheduleMode = 'fixed';
    const { patch } = buildConfigChanges(account, draft);
    expect(patch.usageQuery?.schedule_mode).toBe('fixed');
    for (const schedule_mode of [undefined, 'global', 'fixed'] as const) {
      const saved = makeAccount({ usageQuery: { ...patch.usageQuery, schedule_mode } });
      expect(verifySavedFields(saved, patch).ok).toBe(schedule_mode === 'fixed');
    }
  });

  it('converts interval units to seconds and closes with 0', () => {
    const account = makeAccount({ usageQuery: { interval_seconds: 900, timeout_seconds: 60, retry_count: 2 } });
    const draft = draftFromAccount(account);
    expect(draft.usageEnabled).toBe(true);
    expect(draft.intervalInput).toBe('15');
    expect(draft.unit).toBe('minutes');
    expect(intervalSecondsOf(draft)).toBe(900);

    draft.unit = 'hours';
    draft.intervalInput = '2';
    expect(intervalSecondsOf(draft)).toBe(7200);

    draft.usageEnabled = false;
    expect(intervalSecondsOf(draft)).toBe(0);
  });

  it('builds a single dirty-field patch and verifies server echo honestly', () => {
    const account = makeAccount();
    const draft = draftFromAccount(account);
    draft.concurrency = '12';
    draft.userAgent = 'custom-agent/1.0';
    draft.usageEnabled = true;
    draft.intervalInput = '45';
    draft.unit = 'seconds';
    draft.credentialMode = 'custom';
    draft.credentialDraft = 'tok-secret';
    draft.lowBalanceInput = '5.5';

    const changes = buildConfigChanges(account, draft);
    expect(changes.tab).toBeNull();
    expect(changes.patch).toMatchObject({
      maxConcurrent: 12,
      userAgent: 'custom-agent/1.0',
      usageQuery: {
        interval_seconds: 45,
        timeout_seconds: 60,
        retry_count: 3,
        credential_mode: 'custom',
        credential_value: 'tok-secret',
        low_balance_threshold: 5.5,
      },
    });

    // 服务端没有持久化并发字段 -> 核验失败
    expect(verifySavedFields({ ...account }, changes.patch).ok).toBe(false);
    const echoed = {
      ...account,
      maxConcurrent: 12,
      userAgent: 'custom-agent/1.0',
      usageQuery: {
        interval_seconds: 45,
        timeout_seconds: 60,
        retry_count: 3,
        credential_mode: 'custom',
        credential_configured: true,
        low_balance_threshold: 5.5,
      },
    } as unknown as Account;
    expect(verifySavedFields(echoed, changes.patch)).toEqual({ ok: true });
    expect(usageCredentialConfigured(echoed)).toBe(true);
  });

  it('rejects invalid concurrency, interval and timeout with the owning tab', () => {
    const account = makeAccount();
    const draft = draftFromAccount(account);
    draft.concurrency = '1000';
    draft.intervalInput = '10';
    draft.usageEnabled = true;
    draft.unit = 'seconds';
    const changes = buildConfigChanges(account, draft);
    expect(changes.errors.maxConcurrent).toBeTruthy();
    expect(changes.errors.usageQuery).toBeTruthy();
    expect(changes.tab).toBe('basic');
  });
});
