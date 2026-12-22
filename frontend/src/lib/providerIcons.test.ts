import { describe, expect, it } from 'vitest';
import { normalizeProviderKey, providerIconUrl, providerInitial } from './providerIcons';

describe('providerIcons', () => {
  it('normalizes AIGX plugin entry ids to short provider keys', () => {
    expect(normalizeProviderKey('agent2api-wasm-codearts')).toBe('codearts');
    expect(normalizeProviderKey('Agent2API-WASM-WorkBuddy-Intl')).toBe('workbuddy-intl');
    expect(normalizeProviderKey(' agent2api-deepseek-web ')).toBe('deepseek-web');
    expect(normalizeProviderKey('custom')).toBe('custom');
  });

  it('maps bundled png and A2A alias ids to /providers assets', () => {
    expect(providerIconUrl('agent2api-wasm-codearts')).toBe('/providers/codearts.png');
    expect(providerIconUrl('agent2api-wasm-workbuddy-intl')).toBe('/providers/workbuddy.png');
    expect(providerIconUrl('agent2api-wasm-deepseek-web')).toBe('/providers/deepseek.png');
    expect(providerIconUrl('cline-free')).toBe('/providers/cline.png');
    expect(providerIconUrl('claude-subscription')).toBe('/providers/anthropic.png');
    expect(providerIconUrl('codex-subscription')).toBe('/providers/openai.png');
  });

  it('maps A2A svg assets added in this wave (kiro, qwenwork, cursor, …)', () => {
    expect(providerIconUrl('agent2api-wasm-kiro')).toBe('/providers/kiro.svg');
    expect(providerIconUrl('agent2api-wasm-qwenwork-intl')).toBe('/providers/qwenwork.svg');
    expect(providerIconUrl('agent2api-wasm-cursor')).toBe('/providers/cursor.svg');
    expect(providerIconUrl('minimax-code-global')).toBe('/providers/minimax-code.svg');
    expect(providerIconUrl('gemini-subscription')).toBe('/providers/gemini-cli.svg');
  });

  it('maps hot provider brands added for the add-account picker (welfare hub / AMD / SCNet / dumate / codar)', () => {
    expect(providerIconUrl('welfare-hub-loomy')).toBe('/providers/welfare-hub-loomy.png');
    expect(providerIconUrl('welfare-hub-comate')).toBe('/providers/welfare-hub-comate.svg');
    expect(providerIconUrl('welfare-hub-scnet')).toBe('/providers/welfare-hub-scnet.svg');
    expect(providerIconUrl('agent2api-wasm-amd-token-factory')).toBe('/providers/amd-token-factory.png');
    expect(providerIconUrl('scnet-agent2api')).toBe('/providers/scnet.svg');
    expect(providerIconUrl('scnet-lite-agent2api')).toBe('/providers/scnet.svg');
    expect(providerIconUrl('agent2api-wasm-dumate')).toBe('/providers/dumate.png');
    expect(providerIconUrl('agent2api-wasm-codar')).toBe('/providers/codar.png');
    expect(providerIconUrl('longcat-agent2api')).toBe('/providers/longcat.svg');
  });

  it('falls back to a base provider for unreferenced -intl / -cn variants and returns null when unknown', () => {
    expect(providerIconUrl('agent2api-wasm-raccoon-intl')).toBe('/providers/raccoon.png');
    expect(providerIconUrl('agent2api-wasm-cline-cn')).toBe('/providers/cline.png');
    expect(providerIconUrl('agent2api-wasm-unknown')).toBeNull();
    expect(providerIconUrl('')).toBeNull();
    expect(providerIconUrl(null)).toBeNull();
  });

  it('builds a safe single-character initial fallback', () => {
    expect(providerInitial('codearts')).toBe('C');
    expect(providerInitial('  codearts')).toBe('C');
    expect(providerInitial('')).toBe('?');
    expect(providerInitial(undefined)).toBe('?');
  });
});
