import { describe, expect, it } from 'vitest';
import {
  MAX_EXTEND_DAYS,
  MAX_EXTEND_HOURS,
  MAX_CONCURRENT_LIMIT,
  buildBatchExecutionPlan,
  computeExpiryUpdateForKey,
  computeScopeUpdateForKey,
  emptyScopeDraft,
  getActiveFields,
  normalizeListMode,
  normalizeStrList,
  parseExtendDurationMs,
  parseMaxConcurrentInput,
  previewExpiry,
  previewScopeDimension,
  type BatchDraft,
  type KeyBatchEntry,
  type ScopeDraft,
} from './keysBatchLogic';
import { EMPTY_USAGE_LIMIT_FORM } from '../components/UsageLimitEditor';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function entry(over: Partial<KeyBatchEntry> = {}): KeyBatchEntry {
  return { id: 1, ...over };
}

function draft(over: Partial<BatchDraft> = {}): BatchDraft {
  return {
    expiry: { op: 'keep', overwriteInput: '', extendAmount: '', extendUnit: 'days' },
    scopes: {
      providers: emptyScopeDraft(),
      accounts: emptyScopeDraft(),
      routingGroups: emptyScopeDraft(),
      models: emptyScopeDraft(),
    },
    maxConcurrent: { dirty: false, input: '' },
    usageLimit: { dirty: false, form: EMPTY_USAGE_LIMIT_FORM },
    ...over,
  };
}

describe('normalizeListMode', () => {
  it('deny 视作黑名单，其余一律白名单', () => {
    expect(normalizeListMode('deny')).toBe('deny');
    expect(normalizeListMode('DENY')).toBe('deny');
    expect(normalizeListMode(' allow ')).toBe('allow');
    expect(normalizeListMode('')).toBe('allow');
    expect(normalizeListMode(null)).toBe('allow');
    expect(normalizeListMode(undefined)).toBe('allow');
  });
});

describe('normalizeStrList', () => {
  it('数组去空白去重保序', () => {
    expect(normalizeStrList([' a ', 'b', 'a', '', '  '])).toEqual(['a', 'b']);
  });
  it('逗号串与 JSON 串解析', () => {
    expect(normalizeStrList('a, b ,a')).toEqual(['a', 'b']);
    expect(normalizeStrList('["x","y"]')).toEqual(['x', 'y']);
    expect(normalizeStrList('[bad')).toEqual(['[bad']);
  });
  it('null/undefined/空串', () => {
    expect(normalizeStrList(null)).toEqual([]);
    expect(normalizeStrList(undefined)).toEqual([]);
    expect(normalizeStrList('  ')).toEqual([]);
  });
});

describe('parseExtendDurationMs', () => {
  it('合法天/小时', () => {
    expect(parseExtendDurationMs('2', 'days')).toEqual({ ok: true, ms: 2 * DAY, amount: 2, unit: 'days' });
    expect(parseExtendDurationMs('3', 'hours')).toEqual({ ok: true, ms: 3 * HOUR, amount: 3, unit: 'hours' });
  });
  it('空 / 非正 / 非整数拒绝', () => {
    expect(parseExtendDurationMs('', 'days')).toEqual({ ok: false, code: 'extend_empty' });
    expect(parseExtendDurationMs('0', 'days')).toEqual({ ok: false, code: 'extend_not_positive' });
    expect(parseExtendDurationMs('-1', 'days')).toEqual({ ok: false, code: 'extend_not_positive' });
    expect(parseExtendDurationMs('1.5', 'days')).toEqual({ ok: false, code: 'extend_not_positive' });
    expect(parseExtendDurationMs('abc', 'days')).toEqual({ ok: false, code: 'extend_not_positive' });
  });
  it('上限', () => {
    expect(parseExtendDurationMs(String(MAX_EXTEND_DAYS), 'days').ok).toBe(true);
    expect(parseExtendDurationMs(String(MAX_EXTEND_DAYS + 1), 'days')).toEqual({ ok: false, code: 'extend_max_days' });
    expect(parseExtendDurationMs(String(MAX_EXTEND_HOURS), 'hours').ok).toBe(true);
    expect(parseExtendDurationMs(String(MAX_EXTEND_HOURS + 1), 'hours')).toEqual({ ok: false, code: 'extend_max_hours' });
  });
});

describe('computeScopeUpdateForKey', () => {
  const keep = emptyScopeDraft();
  it('keep 维度不变', () => {
    expect(computeScopeUpdateForKey(entry({ allowed_models: ['a'] }), 'models', keep)).toEqual({ kind: 'unchanged' });
  });
  it('overwrite 直接应用（含黑名单）', () => {
    const sd: ScopeDraft = { op: 'overwrite', listMode: 'deny', values: ['x', 'y'] };
    expect(computeScopeUpdateForKey(entry(), 'accounts', sd)).toEqual({
      kind: 'apply',
      list: ['x', 'y'],
      listMode: 'deny',
    });
  });
  it('add 只追加新项，跳过 unlimited / deny / no_change', () => {
    const add: ScopeDraft = { op: 'add', listMode: 'allow', values: ['b', 'c'] };
    expect(computeScopeUpdateForKey(entry({ allowed_models: ['a', 'b'] }), 'models', add)).toEqual({
      kind: 'apply',
      list: ['a', 'b', 'c'],
      listMode: 'allow',
    });
    expect(computeScopeUpdateForKey(entry({ allowed_models: [] }), 'models', add)).toEqual({
      kind: 'skip',
      reason: 'unlimited',
    });
    expect(
      computeScopeUpdateForKey(entry({ allowed_models: ['a'], model_list_mode: 'deny' }), 'models', add),
    ).toEqual({ kind: 'skip', reason: 'deny' });
    expect(computeScopeUpdateForKey(entry({ allowed_models: ['b'] }), 'models', { op: 'add', listMode: 'allow', values: ['b'] })).toEqual({
      kind: 'skip',
      reason: 'no_change',
    });
  });
  it('remove 不空白名单，no-op 报 no_change', () => {
    const remove: ScopeDraft = { op: 'remove', listMode: 'allow', values: ['a'] };
    expect(computeScopeUpdateForKey(entry({ allowed_routing_groups: ['a', 'b'] }), 'routingGroups', remove)).toEqual({
      kind: 'apply',
      list: ['b'],
      listMode: 'allow',
    });
    expect(computeScopeUpdateForKey(entry({ allowed_routing_groups: ['a'] }), 'routingGroups', remove)).toEqual({
      kind: 'skip',
      reason: 'would_empty',
    });
    expect(
      computeScopeUpdateForKey(entry({ allowed_routing_groups: ['b'] }), 'routingGroups', remove),
    ).toEqual({ kind: 'skip', reason: 'no_change' });
  });
  it('add/remove 值为空视为 unchanged', () => {
    expect(
      computeScopeUpdateForKey(entry({ allowed_models: ['a'] }), 'models', { op: 'remove', listMode: 'allow', values: [] }),
    ).toEqual({ kind: 'unchanged' });
  });
});

describe('previewScopeDimension', () => {
  it('统计各类跳过', () => {
    const stats = previewScopeDimension(
      [
        entry({ id: 1, allowed_accounts: ['a', 'b'] }),
        entry({ id: 2, allowed_accounts: [] }),
        entry({ id: 3, allowed_accounts: ['a'], account_list_mode: 'deny' }),
        entry({ id: 4, allowed_accounts: ['a', 'c'] }),
      ],
      'accounts',
      { op: 'add', listMode: 'allow', values: ['c'] },
    );
    expect(stats.applicable).toBe(1);
    expect(stats.skippedUnlimited).toBe(1);
    expect(stats.skippedDeny).toBe(1);
    expect(stats.skippedNoChange).toBe(1);
  });
});

describe('computeExpiryUpdateForKey', () => {
  const now = 1_700_000_000_000;
  it('keep 不变 / overwrite 永久', () => {
    expect(computeExpiryUpdateForKey(entry(), { op: 'keep', overwriteInput: '', extendAmount: '', extendUnit: 'days' }, now)).toEqual({
      kind: 'unchanged',
    });
    expect(
      computeExpiryUpdateForKey(entry(), { op: 'overwrite', overwriteInput: '', extendAmount: '', extendUnit: 'days' }, now),
    ).toEqual({ kind: 'apply', expiresAtSec: null });
  });
  it('overwrite 指定日期', () => {
    const iso = '2025-01-01T00:00:00Z';
    const expectSec = Math.floor(new Date(iso).getTime() / 1000);
    expect(
      computeExpiryUpdateForKey(entry(), { op: 'overwrite', overwriteInput: iso, extendAmount: '', extendUnit: 'days' }, now),
    ).toEqual({ kind: 'apply', expiresAtSec: expectSec });
  });
  it('extend 永久 Key 跳过', () => {
    expect(
      computeExpiryUpdateForKey(entry({ expires_at: null }), { op: 'extend', overwriteInput: '', extendAmount: '1', extendUnit: 'days' }, now),
    ).toEqual({ kind: 'skip', reason: 'permanent' });
  });
  it('extend 未过期从原到期时间起算', () => {
    const expiresSec = Math.floor(now / 1000) + 100;
    const res = computeExpiryUpdateForKey(
      entry({ expires_at: expiresSec }),
      { op: 'extend', overwriteInput: '', extendAmount: '1', extendUnit: 'days' },
      now,
    );
    expect(res).toEqual({ kind: 'apply', expiresAtSec: expiresSec + 86400, extendedFromNow: false });
  });
  it('extend 已过期从当前时间起算', () => {
    const expiresSec = Math.floor(now / 1000) - 100;
    const res = computeExpiryUpdateForKey(
      entry({ expires_at: expiresSec }),
      { op: 'extend', overwriteInput: '', extendAmount: '1', extendUnit: 'hours' },
      now,
    );
    expect(res).toEqual({ kind: 'apply', expiresAtSec: Math.floor(now / 1000) + 3600, extendedFromNow: true });
  });
});

describe('previewExpiry', () => {
  it('统计 applicable / permanent / expiredFromNow', () => {
    const now = 1_700_000_000_000;
    const stats = previewExpiry(
      [
        entry({ id: 1, expires_at: null }),
        entry({ id: 2, expires_at: Math.floor(now / 1000) - 10 }),
        entry({ id: 3, expires_at: Math.floor(now / 1000) + 10 }),
      ],
      { op: 'extend', overwriteInput: '', extendAmount: '1', extendUnit: 'days' },
      now,
    );
    expect(stats).toEqual({ applicable: 2, skippedPermanent: 1, expiredFromNow: 1 });
  });
});

describe('parseMaxConcurrentInput', () => {
  it('空/0 = 不限', () => {
    expect(parseMaxConcurrentInput('')).toEqual({ ok: true, value: null });
    expect(parseMaxConcurrentInput('0')).toEqual({ ok: true, value: null });
  });
  it('合法正整数', () => {
    expect(parseMaxConcurrentInput('5')).toEqual({ ok: true, value: 5 });
    expect(parseMaxConcurrentInput(String(MAX_CONCURRENT_LIMIT))).toEqual({ ok: true, value: MAX_CONCURRENT_LIMIT });
  });
  it('越界/非整数拒绝', () => {
    expect(parseMaxConcurrentInput('-1')).toEqual({ ok: false });
    expect(parseMaxConcurrentInput('1.5')).toEqual({ ok: false });
    expect(parseMaxConcurrentInput(String(MAX_CONCURRENT_LIMIT + 1))).toEqual({ ok: false });
    expect(parseMaxConcurrentInput('abc')).toEqual({ ok: false });
  });
});

describe('getActiveFields / buildBatchExecutionPlan', () => {
  it('无激活字段报 no_active_fields', () => {
    expect(getActiveFields(draft())).toEqual([]);
    expect(buildBatchExecutionPlan([entry()], draft())).toEqual({ ok: false, error: { code: 'no_active_fields' } });
  });

  it('add/remove 为空值报错', () => {
    const d = draft();
    d.scopes.models = { op: 'add', listMode: 'allow', values: [] };
    expect(buildBatchExecutionPlan([entry()], d)).toEqual({
      ok: false,
      error: { code: 'scope_add_values_empty', dim: 'models' },
    });
  });

  it('覆盖账号白名单，跳过无变化的 Key', () => {
    const d = draft();
    d.scopes.accounts = { op: 'overwrite', listMode: 'allow', values: ['acct-a'] };
    const plan = buildBatchExecutionPlan([entry({ id: 1 }), entry({ id: 2 })], d);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.activeFields).toEqual(['accounts']);
    expect(plan.operations).toHaveLength(2);
    expect(plan.operations[0].patch).toEqual({ allowed_accounts: ['acct-a'], account_list_mode: 'allow' });
    expect(plan.skippedKeysCount).toBe(0);
  });

  it('add 只对有限定白名单 Key 生效，其余跳过计数', () => {
    const d = draft();
    d.scopes.routingGroups = { op: 'add', listMode: 'allow', values: ['rg-1'] };
    const plan = buildBatchExecutionPlan(
      [
        entry({ id: 1, allowed_routing_groups: ['rg-0'] }),
        entry({ id: 2, allowed_routing_groups: [] }),
      ],
      d,
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.operations).toHaveLength(1);
    expect(plan.operations[0].entry.id).toBe(1);
    expect(plan.operations[0].patch).toEqual({
      allowed_routing_groups: ['rg-0', 'rg-1'],
      routing_group_list_mode: 'allow',
    });
    expect(plan.skippedKeysCount).toBe(1);
  });

  it('并发与用量限额一并写入补丁', () => {
    const d = draft();
    d.maxConcurrent = { dirty: true, input: '3' };
    d.usageLimit = { dirty: true, form: { ...EMPTY_USAGE_LIMIT_FORM, total: '100' } };
    const plan = buildBatchExecutionPlan([entry({ id: 1 })], d);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const patch = plan.operations[0].patch;
    expect(patch.max_concurrent).toBe(3);
    expect(patch.usageLimit).toEqual({ metric: 'tokens', daily: null, weekly: null, monthly: null, total: 100 });
  });

  it('非法并发/用量拒绝', () => {
    const bad = draft();
    bad.maxConcurrent = { dirty: true, input: '-1' };
    expect(buildBatchExecutionPlan([entry()], bad)).toEqual({ ok: false, error: { code: 'conc_invalid' } });

    const badUsage = draft();
    badUsage.usageLimit = { dirty: true, form: { ...EMPTY_USAGE_LIMIT_FORM, total: 'abc' } };
    expect(buildBatchExecutionPlan([entry()], badUsage)).toEqual({ ok: false, error: { code: 'usage_invalid' } });
  });

  it('非法延长期拒绝', () => {
    const d = draft();
    d.expiry = { op: 'extend', overwriteInput: '', extendAmount: '0', extendUnit: 'days' };
    expect(buildBatchExecutionPlan([entry()], d)).toEqual({ ok: false, error: { code: 'extend_not_positive' } });
  });
});
