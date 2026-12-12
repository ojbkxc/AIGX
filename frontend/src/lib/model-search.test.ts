import { describe, expect, it } from 'vitest';
import { createModelSearchMatcher } from './model-search';

const model = {
  id: 'GPT-Model',
  owned_by: 'OpenAI',
  provider_label: 'Gateway',
  aliases: ['FAST'],
  sources: [{ kind: 'channel', channel_id: 'ch-1', name: '备用渠道' }],
};

describe('model catalog search', () => {
  it('keeps substring and field ordering semantics', () => {
    const match = createModelSearchMatcher();
    for (const query of ['', 'gpt-model', 'openai', 'gateway', 'fast', '备用渠道', 'fast 备用']) {
      expect(match(model, query)).toBe(true);
    }
    expect(match(model, 'ch-1')).toBe(false);
    expect(match(model, 'not-found')).toBe(false);
  });

  it('builds text lazily, reuses it for subsequent queries, and refreshes for a new row', () => {
    let reads = 0;
    const first = { ...model, get aliases() { reads += 1; return ['FAST']; } };
    const match = createModelSearchMatcher();
    expect(match(first, '')).toBe(true);
    expect(reads).toBe(0);
    expect(match(first, 'fast')).toBe(true);
    expect(match(first, 'gpt')).toBe(true);
    expect(reads).toBe(1);
    const replacement = { ...model, aliases: ['NEW'] };
    expect(match(replacement, 'fast')).toBe(false);
    expect(match(replacement, 'new')).toBe(true);
  });
});
