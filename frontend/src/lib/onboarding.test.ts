import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ONBOARDING_STEPS, defaultOnboardingState, deriveCompletion, isUsableToken,
  readOnboardingState, shouldAutoOpen, writeOnboardingState,
} from './onboarding';
import { STORAGE_KEYS } from './storage-keys';
import type { TokenItem } from '../types';

function token(over: Partial<TokenItem> = {}): TokenItem {
  return { id: 'k1', name: 'key', status: 'active', ...over } as TokenItem;
}

beforeEach(() => { localStorage.clear(); });
afterEach(() => { localStorage.clear(); });

describe('onboarding state', () => {
  it('defaults to an active first step when nothing was saved', () => {
    const state = readOnboardingState();
    expect(state).toEqual(defaultOnboardingState());
    expect(state.status).toBe('active');
    expect(state.step).toBe(0);
    expect(shouldAutoOpen(state)).toBe(true);
  });

  it('persists choices and clamps an out-of-range step', () => {
    const saved = writeOnboardingState({ status: 'active', step: 99, scene: 'coding', model: 'gpt-x' });
    expect(saved.step).toBe(ONBOARDING_STEPS - 1);
    expect(saved.scene).toBe('coding');
    expect(saved.model).toBe('gpt-x');
    const read = readOnboardingState();
    expect(read.scene).toBe('coding');
    expect(read.model).toBe('gpt-x');
    expect(read.step).toBe(ONBOARDING_STEPS - 1);
  });

  it('treats skipped and done as no-auto-open, and bad payloads as default', () => {
    writeOnboardingState({ status: 'skipped' });
    expect(shouldAutoOpen(readOnboardingState())).toBe(false);
    writeOnboardingState({ status: 'done' });
    expect(shouldAutoOpen(readOnboardingState())).toBe(false);

    localStorage.setItem(STORAGE_KEYS.ONBOARDING.STATE, '{"version":2,"status":"done"}');
    expect(readOnboardingState().status).toBe('active');
    localStorage.setItem(STORAGE_KEYS.ONBOARDING.STATE, 'not json');
    expect(readOnboardingState().status).toBe('active');
  });

  it('never stores a key value in the persisted onboarding state', () => {
    writeOnboardingState({ model: 'm', scene: 'chat' });
    const raw = localStorage.getItem(STORAGE_KEYS.ONBOARDING.STATE) ?? '';
    expect(raw).not.toMatch(/sk-/);
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual(['model', 'scene', 'status', 'step', 'updatedAt', 'version']);
  });
});

describe('isUsableToken', () => {
  const now = 1_700_000_000;

  it('accepts an active, unexpired, uncapped key', () => {
    expect(isUsableToken(token(), now)).toBe(true);
  });

  it('rejects disabled, expired, over-quota and usage-exceeded keys', () => {
    expect(isUsableToken(token({ status: 'disabled' }), now)).toBe(false);
    expect(isUsableToken(token({ expires_at: now - 1 } as Partial<TokenItem>), now)).toBe(false);
    expect(isUsableToken(token({ quota_limit: 10, used_quota: 10 } as Partial<TokenItem>), now)).toBe(false);
    expect(isUsableToken(token({ usage: { exceeded: true } as never }), now)).toBe(false);
  });

  it('keeps a key whose usage snapshot exists but is not exceeded', () => {
    expect(isUsableToken(token({ usage: { exceeded: false } as never }), now)).toBe(true);
  });
});

describe('deriveCompletion', () => {
  it('requires models, a usable key and a real request', () => {
    expect(deriveCompletion({ modelCount: 1, hasUsableKey: true, hasRequests: false }).complete).toBe(false);
    expect(deriveCompletion({ modelCount: 0, hasUsableKey: true, hasRequests: true }).complete).toBe(false);
    expect(deriveCompletion({ modelCount: 1, hasUsableKey: false, hasRequests: true }).complete).toBe(false);
    expect(deriveCompletion({ modelCount: 1, hasUsableKey: true, hasRequests: true }).complete).toBe(true);
  });
});
