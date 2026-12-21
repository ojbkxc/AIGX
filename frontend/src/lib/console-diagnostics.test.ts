import assert from 'node:assert/strict';
import { test } from 'vitest';
import { buildConsoleDiagnostic } from './console-diagnostics.ts';

const translate = (label: string) => label;
const base = {
  fetchedAt: Date.parse('2026-12-13T04:00:00Z'),
  uptimeSeconds: 120,
  refreshFailed: false,
  hasUnsavedDraft: false,
  translate,
};

test('read-only snapshot only serializes allowlisted fields', () => {
  const observation = {
    ...base,
    settings: { secret: 'never-copy-secret' },
    runtime: { upstream: 'https://never-copy-internal.example.test' },
    prompt: 'never-copy-request',
    counts: { hits: 873519 },
  };
  const payload = buildConsoleDiagnostic(observation);
  assert.match(payload, /2026-12-13T04:00:00.000Z/);
  assert.match(payload, /120 秒/);
  assert.doesNotMatch(payload, /never-copy|873519/);
});

test('failed refresh never describes a stale read as current, and draft data is excluded', () => {
  const observation = {
    ...base, refreshFailed: true, hasUnsavedDraft: true, draft: 'never-copy-draft',
  };
  const payload = buildConsoleDiagnostic(observation);
  assert.match(payload, /最近一次读取失败/);
  assert.match(payload, /未保存的草稿已排除/);
  assert.doesNotMatch(payload, /never-copy-draft/);
});

test('invalid observations are unknown, not zero or an invented timestamp', () => {
  const payload = buildConsoleDiagnostic({ ...base, fetchedAt: Infinity, uptimeSeconds: -1 });
  assert.match(payload, /尚未读取/);
  assert.match(payload, /最近一次读取成功：未记录/);
  assert.match(payload, /运行时长（读取时）：未记录/);
});
