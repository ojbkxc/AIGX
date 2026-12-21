import { describe, expect, it } from 'vitest';
import { UNGROUPED_LABEL, groupChannels, providerOf } from './channel-groups';

describe('providerOf', () => {
  it('maps known upstream hosts to a stable brand name', () => {
    expect(providerOf('https://api.openai.com/v1')).toBe('OpenAI');
    expect(providerOf('api.anthropic.com')).toBe('Anthropic');
    expect(providerOf('https://generativelanguage.googleapis.com')).toBe('Google');
    expect(providerOf('https://api.deepseek.com/v1')).toBe('DeepSeek');
    expect(providerOf('https://ark.cn-beijing.volces.com/api/v3')).toBe('ByteDance');
  });

  it('falls back to the hostname for unknown upstreams and strips www', () => {
    expect(providerOf('https://www.example-llm.com/v1')).toBe('example-llm.com');
    expect(providerOf('')).toBe('');
    expect(providerOf(undefined)).toBe('');
  });
});

describe('groupChannels', () => {
  const rows = [
    { id: 1, base_url: 'https://api.openai.com', status: 'enabled' },
    { id: 2, base_url: 'https://api.openai.com', status: 'disabled' },
    { id: 3, base_url: 'https://api.deepseek.com', status: 'enabled' },
    { id: 4, base_url: '', status: 'enabled' },
  ];

  it('groups rows by provider and counts enabled channels', () => {
    const groups = groupChannels(rows);
    const openai = groups.find((g) => g.key === 'OpenAI');
    const deepseek = groups.find((g) => g.key === 'DeepSeek');
    expect(openai).toMatchObject({ total: 2, enabled: 1 });
    expect(openai?.rows.map((r) => r.id)).toEqual([1, 2]);
    expect(deepseek).toMatchObject({ total: 1, enabled: 1 });
    expect(groups.some((g) => g.key === UNGROUPED_LABEL)).toBe(true);
  });

  it('puts groups with a lower enabled ratio first so broken upstreams surface', () => {
    const groups = groupChannels([
      { id: 'a', base_url: 'https://ok-provider.com', status: 'enabled' },
      { id: 'b', base_url: 'https://broken-provider.com', status: 'disabled' },
    ]);
    expect(groups[0].key).toBe('broken-provider.com');
  });

  it('returns nothing for an empty list', () => {
    expect(groupChannels([])).toEqual([]);
  });
});
