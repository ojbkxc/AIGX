import { afterEach, expect, it } from 'vitest';
import { readImagePrompts, writeImagePrompts } from './image-prompt-history';

afterEach(() => localStorage.clear());

it('bounds and deduplicates records per authenticated owner and clears only that owner', () => {
  const prompts = Array.from({ length: 12 }, (_, i) => `prompt ${i}`);
  writeImagePrompts(localStorage, 'person/a', [prompts[0], ...prompts, 'x'.repeat(4001)]);
  writeImagePrompts(localStorage, 'person/b', ['private']);
  expect(readImagePrompts(localStorage, 'person/a')).toEqual(prompts.slice(0, 8));
  expect(readImagePrompts(localStorage, 'person/b')).toEqual(['private']);
  writeImagePrompts(localStorage, 'person/a', []);
  expect(readImagePrompts(localStorage, 'person/a')).toEqual([]);
  expect(readImagePrompts(localStorage, 'person/b')).toEqual(['private']);
  expect(localStorage.length).toBe(1);
});

it('ignores malformed or oversized persisted data rather than surfacing it', () => {
  writeImagePrompts(localStorage, 'one', ['prompt']);
  const ownerKey = localStorage.key(0)!;
  for (const value of ['{invalid', '{"prompt":"wrong shape"}', ' '.repeat(210_000)]) {
    localStorage.setItem(ownerKey, value);
    expect(readImagePrompts(localStorage, 'one')).toEqual([]);
  }
});
