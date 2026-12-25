import { describe, expect, it } from 'vitest';
import { buildBatchPatch, INITIAL_BATCH_EDIT_DRAFT } from './KeysBatchEditModal';

describe('buildBatchPatch：批量编辑只提交改动项', () => {
  it('returns an error when nothing is marked dirty', () => {
    const res = buildBatchPatch(INITIAL_BATCH_EDIT_DRAFT);
    expect(res.patch).toBeUndefined();
    expect(res.error).toBeTruthy();
  });

  it('only includes dirty sections and leaves unselected fields untouched', () => {
    const res = buildBatchPatch({
      ...INITIAL_BATCH_EDIT_DRAFT,
      dirtyConcurrency: true,
      maxConcurrent: '5',
      dirtyExpiry: true,
      expiresAt: '',
    });
    expect(res.error).toBeUndefined();
    expect(res.patch).toEqual({ expires_at: null, max_concurrent: 5 });
    expect(res.patch).not.toHaveProperty('allowed_providers');
    expect(res.patch).not.toHaveProperty('usageLimit');
  });

  it('converts datetime-local expiry to unix seconds and rejects invalid values', () => {
    const valid = buildBatchPatch({ ...INITIAL_BATCH_EDIT_DRAFT, dirtyExpiry: true, expiresAt: '2030-01-01T00:00' });
    expect(valid.patch?.expires_at).toBe(Math.floor(new Date('2030-01-01T00:00').getTime() / 1000));
    const invalid = buildBatchPatch({ ...INITIAL_BATCH_EDIT_DRAFT, dirtyExpiry: true, expiresAt: 'not-a-date' });
    expect(invalid.patch).toBeUndefined();
    expect(invalid.error).toBeTruthy();
  });

  it('validates max concurrent bounds (1-10000, empty/0 clears)', () => {
    expect(buildBatchPatch({ ...INITIAL_BATCH_EDIT_DRAFT, dirtyConcurrency: true, maxConcurrent: '0' }).patch)
      .toEqual({ max_concurrent: null });
    expect(buildBatchPatch({ ...INITIAL_BATCH_EDIT_DRAFT, dirtyConcurrency: true, maxConcurrent: '' }).patch)
      .toEqual({ max_concurrent: null });
    for (const bad of ['0.5', '-1', '10001', 'abc']) {
      const res = buildBatchPatch({ ...INITIAL_BATCH_EDIT_DRAFT, dirtyConcurrency: true, maxConcurrent: bad });
      expect(res.patch).toBeUndefined();
      expect(res.error).toBeTruthy();
    }
    expect(buildBatchPatch({ ...INITIAL_BATCH_EDIT_DRAFT, dirtyConcurrency: true, maxConcurrent: '10000' }).patch)
      .toEqual({ max_concurrent: 10000 });
  });
});
