import { describe, expect, it } from 'vitest';
import type { ManagedModel } from '../types';
import {
  DEFAULT_TIMEOUT_SECS,
  batchTestReasoningFor,
  computeConnStats,
  computeFpStats,
  connectivityBlockReason,
  failedTestTargets,
  fingerprintBlockReason,
  isNonChatModel,
  modelAliases,
  modelRowKey,
  parseTimeoutSecs,
  resetAbortedConnMap,
  resetAbortedFpMap,
  type ConnItemState,
  type FpItemState,
} from './modelBatchTest';

function model(patch: Partial<ManagedModel> = {}): ManagedModel {
  return {
    provider: 'openai_compatible',
    provider_label: 'OpenAI 兼容',
    id: 'glm-4.7-flash',
    enabled: true,
    default_enabled: true,
    sources: [{ kind: 'channel', channel_id: 'ch-1', name: 'Channel One' }],
    owned_by: 'zhipu',
    capabilities: ['chat'],
    model_ratio: 1,
    aliases: [],
    alias_entries: [],
    ...patch,
  } as ManagedModel;
}

describe('modelBatchTest helpers', () => {
  it('keys rows by provider|id', () => {
    expect(modelRowKey({ provider: 'p', id: 'm' })).toBe('p|m');
  });

  it('exposes customer aliases with enabled state and falls back to aliases', () => {
    const withEntries = model({
      aliases: ['a', 'b'],
      alias_entries: [
        { alias: 'a', target: 'glm-4.7-flash', enabled: true },
        { alias: 'b', target: 'glm-4.7-flash', enabled: false },
      ],
    });
    expect(modelAliases(withEntries)).toEqual([
      { alias: 'a', enabled: true, reasoning_effort: null },
      { alias: 'b', enabled: false, reasoning_effort: null },
    ]);

    const fallback = model({ aliases: ['old-a', 'old-b'], alias_entries: undefined });
    expect(modelAliases(fallback)).toEqual([
      { alias: 'old-a', enabled: true, reasoning_effort: null },
      { alias: 'old-b', enabled: true, reasoning_effort: null },
    ]);
  });

  it('detects non-chat models from capability tags', () => {
    expect(isNonChatModel(model({ capabilities: ['embedding'] }))).toBe(true);
    expect(isNonChatModel(model({ capabilities: ['rerank'] }))).toBe(true);
    expect(isNonChatModel(model({ capabilities: ['image'] }))).toBe(true);
    expect(isNonChatModel(model({ capabilities: ['chat', 'image'] }))).toBe(false);
    expect(isNonChatModel(model({ capabilities: [] }))).toBe(false);
  });

  it('blocks connectivity for models without sources or non-chat models', () => {
    expect(connectivityBlockReason(model())).toBe('');
    expect(connectivityBlockReason(model({ sources: [] }))).toBe('no_source');
    expect(connectivityBlockReason(model({ capabilities: ['embedding'] }))).toBe('non_chat');
  });

  it('blocks fingerprint only when there is no source', () => {
    expect(fingerprintBlockReason(model())).toBe('');
    expect(fingerprintBlockReason(model({ sources: [] }))).toBe('no_source');
    expect(fingerprintBlockReason(model({ capabilities: ['embedding'] }))).toBe('');
  });

  it('chooses the highest declared positive reasoning level unless bound or disabled', () => {
    expect(batchTestReasoningFor(model({ reasoning_levels: ['low', 'high', 'medium'] }))).toBe('high');
    expect(batchTestReasoningFor(model({ reasoning_levels: ['off', 'none'] }))).toBe('');
    expect(batchTestReasoningFor(model({ reasoning_levels: ['high'], default_enabled: false }))).toBe('');
    expect(batchTestReasoningFor(model({ reasoning_levels: ['high'], capabilities: ['embedding'] }))).toBe('');
    expect(batchTestReasoningFor(model({
      reasoning_levels: ['high'],
      alias_entries: [{ alias: 'a', target: 'glm-4.7-flash', enabled: true, reasoning_effort: 'low' }],
    }))).toBe('');
  });

  it('skips only when all sources explicitly deny direct tests; mixed and legacy stay eligible', () => {
    const base = { kind: 'channel', channel_id: 'known', name: 'channel' };
    const unsupported = { ...base, supports_direct_model_test: false };
    for (const block of [connectivityBlockReason, fingerprintBlockReason]) {
      expect(block(model({ sources: [unsupported] }))).toBe('unsupported_source');
      expect(block(model({ sources: [unsupported, { ...base, channel_id: 'legacy' }] }))).toBe('');
      expect(block(model({ sources: [unsupported, { ...base, channel_id: 'direct', supports_direct_model_test: true }] }))).toBe('');
    }
  });

  it('validates timeout seconds within 10..=600', () => {
    expect(parseTimeoutSecs('')).toBe(DEFAULT_TIMEOUT_SECS);
    expect(parseTimeoutSecs('  30 ')).toBe(30);
    expect(parseTimeoutSecs('10')).toBe(10);
    expect(parseTimeoutSecs('600')).toBe(600);
    expect(parseTimeoutSecs('9')).toBeNull();
    expect(parseTimeoutSecs('601')).toBeNull();
    expect(parseTimeoutSecs('12.5')).toBeNull();
    expect(parseTimeoutSecs('abc')).toBeNull();
  });

  it('computes connectivity and fingerprint stats', () => {
    const models = [
      model({ id: 'a' }), model({ id: 'b' }), model({ id: 'c' }), model({ id: 'd' }), model({ id: 'e' }),
    ];
    const conn: Record<string, ConnItemState> = {
      'openai_compatible|a': { status: 'ok' },
      'openai_compatible|b': { status: 'fail' },
      'openai_compatible|c': { status: 'skipped' },
      'openai_compatible|d': { status: 'queued' },
      'openai_compatible|e': { status: 'aborted' },
    };
    expect(computeConnStats(models, conn)).toEqual({
      ok: 1, fail: 1, skipped: 1, aborted: 1, active: 0, queued: 1, finished: 3, pct: 60,
    });

    const fp: Record<string, FpItemState> = {
      'openai_compatible|a': { status: 'done', verdict: 'match' },
      'openai_compatible|b': { status: 'done', verdict: 'mismatch' },
      'openai_compatible|c': { status: 'fail', verdict: 'error' },
      'openai_compatible|d': { status: 'done', verdict: 'unscorable' },
      'openai_compatible|e': { status: 'aborted' },
    };
    expect(computeFpStats(models, fp)).toEqual({
      match: 1, mismatch: 1, drift: 0, blind: 0, notModel: 0, unscorable: 1,
      skipped: 0, fail: 1, aborted: 1, finished: 4, pct: 80,
    });
  });

  it('marks aborted in-flight states as aborted on abort while preserving completed results', () => {
    const conn: Record<string, ConnItemState> = {
      a: { status: 'ok', detail: 'HTTP 200' },
      b: { status: 'running' },
      c: { status: 'queued' },
      d: { status: 'fail', detail: 'boom', httpStatus: 500, errorCode: null },
    };
    expect(resetAbortedConnMap(conn)).toEqual({
      a: { status: 'ok', detail: 'HTTP 200' },
      b: { status: 'aborted' },
      c: { status: 'aborted' },
      d: { status: 'fail', detail: 'boom', httpStatus: 500, errorCode: null },
    });
    const fp: Record<string, FpItemState> = {
      a: { status: 'done', verdict: 'match' },
      b: { status: 'running', round: 2, totalRounds: 3 },
      c: { status: 'queued' },
      d: { status: 'skipped', skipReason: 'x' },
    };
    expect(resetAbortedFpMap(fp)).toEqual({
      a: { status: 'done', verdict: 'match' },
      b: { status: 'aborted' },
      c: { status: 'aborted' },
      d: { status: 'skipped', skipReason: 'x' },
    });
  });

  it('targets only diagnostic failures for retry, regardless of model state', () => {
    const models = [
      model({ id: 'fail-on', enabled: true }),
      model({ id: 'fail-off', enabled: false }),
      model({ id: 'ok-on', enabled: true }),
    ];
    const conn: Record<string, ConnItemState> = {
      'openai_compatible|fail-on': { status: 'fail' },
      'openai_compatible|fail-off': { status: 'fail' },
      'openai_compatible|ok-on': { status: 'ok' },
    };
    expect(failedTestTargets(models, 'connectivity', conn, {}).map((m) => m.id)).toEqual(['fail-on', 'fail-off']);

    const fp: Record<string, FpItemState> = {
      'openai_compatible|fail-on': { status: 'fail', verdict: 'error' },
      'openai_compatible|fail-off': { status: 'done', verdict: 'mismatch' },
      'openai_compatible|ok-on': { status: 'done', verdict: 'match' },
    };
    expect(failedTestTargets(models, 'fingerprint', {}, fp).map((m) => m.id)).toEqual(['fail-on']);
  });
});
