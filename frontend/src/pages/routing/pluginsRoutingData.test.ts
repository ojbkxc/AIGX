import { describe, expect, it } from 'vitest';
import { accountLabel, filterModels, summarizeModel, summarizeNetwork } from './pluginsRoutingData';
import type { RouteNetwork } from '../../api/pluginRouteNetwork';

const cand = (overrides: Partial<RouteNetwork['models'][number]['candidates'][number]> = {}) => ({
  public_model: 'alias', model_id: 'm', account_id: 'a1', plugin_id: 'p', plugin_version: '1',
  target: 'wasm32', catalog_revision: 1, route_version: 1, channel_id: 'c', channel_name: 'C',
  mode: 'ordinary' as const, role: 'primary' as const, priority: 0, weight: 1, eligible: true, reason: 'eligible',
  ...overrides,
});

describe('summarizeModel', () => {
  it('counts eligible vs excluded and groups exclusions by reason (count desc)', () => {
    const summary = summarizeModel({
      public_model: 'alias',
      candidates: [
        cand({ account_id: 'a1' }),
        cand({ account_id: 'a2', eligible: false, reason: 'runner_unavailable' }),
        cand({ account_id: 'a3', eligible: false, reason: 'catalog_stale' }),
        cand({ account_id: 'a4', eligible: false, reason: 'runner_unavailable' }),
      ],
    });
    expect(summary.eligibleCount).toBe(1);
    expect(summary.excludedCount).toBe(3);
    expect(summary.total).toBe(4);
    expect(summary.lostAll).toBe(false);
    expect(summary.noCandidates).toBe(false);
    expect(summary.reasons[0]).toEqual({ reason: 'runner_unavailable', count: 2, accountIds: ['a2', 'a4'] });
    expect(summary.reasons[1]).toEqual({ reason: 'catalog_stale', count: 1, accountIds: ['a3'] });
  });

  it('keeps unknown reason codes verbatim (never folds into a catch-all)', () => {
    const summary = summarizeModel({ public_model: 'x', candidates: [cand({ eligible: false, reason: 'brand_new_code' })] });
    expect(summary.reasons).toEqual([{ reason: 'brand_new_code', count: 1, accountIds: ['a1'] }]);
  });

  it('flags lostAll only when candidates exist but none is eligible', () => {
    expect(summarizeModel({ public_model: 'x', candidates: [cand({ eligible: false, reason: 'account_revoked' })] }).lostAll).toBe(true);
    const empty = summarizeModel({ public_model: 'y', candidates: [] });
    expect(empty.lostAll).toBe(false);
    expect(empty.noCandidates).toBe(true);
  });
});

describe('summarizeNetwork', () => {
  const network: RouteNetwork = {
    route_version: 3, runner_ready: false, channels: [],
    models: [
      { public_model: 'ok', candidates: [cand({ public_model: 'ok' })] },
      { public_model: 'lost', candidates: [cand({ public_model: 'lost', eligible: false, reason: 'publication_blocked' })] },
      { public_model: 'empty', candidates: [] },
    ],
  };
  it('separates routable / lost / empty models', () => {
    const s = summarizeNetwork(network);
    expect(s.routableModels).toBe(1);
    expect(s.lostModels).toBe(1);
    expect(s.emptyModels).toBe(1);
    expect(s.models.map((m) => m.publicModel)).toEqual(['ok', 'lost', 'empty']);
  });
});

describe('filterModels / accountLabel', () => {
  const models = summarizeNetwork({
    route_version: 1, runner_ready: true, channels: [],
    models: [{ public_model: 'GPT-4o', candidates: [] }, { public_model: 'claude-3', candidates: [] }],
  }).models;
  it('matches case-insensitively and returns all on empty query', () => {
    expect(filterModels(models, 'gpt').map((m) => m.publicModel)).toEqual(['GPT-4o']);
    expect(filterModels(models, '  ')).toHaveLength(2);
  });
  it('falls back to the raw id when no label exists', () => {
    expect(accountLabel(new Map([['a1', 'p@1 · 0001']]), 'a1')).toBe('p@1 · 0001');
    expect(accountLabel(new Map(), 'a2')).toBe('a2');
  });
});
