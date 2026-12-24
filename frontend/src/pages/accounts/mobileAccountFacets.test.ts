import {expect,it} from 'vitest';
import type { CredentialStatus } from './types';
import { hasBalanceReading, mobileExpiry } from './mobileAccountFacets';

const now = 1700000000000;
const cred = (expires_at_ms: number|null,present = true): CredentialStatus =>
  ({present, expires_at_ms, updated_at_ms: now, version: 1});
it('uses a seven-day inclusive near-expiry window and does not invent an immortal credential', () => {
  expect(mobileExpiry(cred(now),now)).toBe('expired');
  expect(mobileExpiry(cred(now+7*86400000),now)).toBe('soon');
  expect(mobileExpiry(cred(now+7*86400000+1),now)).toBe('later');
  expect(mobileExpiry(cred(null),now)).toBe('no_date');
  expect(mobileExpiry(cred(now,false),now)).toBe('no_date');
});
it('distinguishes zero availability from absent, unsupported, invalid and spend-only observations', () => {
  const row = {account_id:'a', supported:true};
  for (const value of [0,'0','0.50',-1]) expect(hasBalanceReading({...row,usage:{remaining:value}})).toBe(true);
  for (const usage of [{balance:null},{remaining:'?unknown'},{available:Infinity},{used:10},{limit:3},{unlimited:true}])
    expect(hasBalanceReading({...row,usage})).toBe(false);
  expect(hasBalanceReading({...row,supported:false,usage:{balance:1}})).toBe(false);
});
