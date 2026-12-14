import type { MembershipTier } from '../types';

export function isMembershipTier(value: unknown): value is MembershipTier {
  return value === 'default' || value === 'plus' || value === 'pro';
}
