import { expect,it } from 'vitest';
import { matchedUsage, readUsageSnapshot, usageSummary } from './safeUsageReadings';
const t=(s:string)=>s, account={id:'own',provider:'provider'};
const row={account_id:'own',provider:'provider',supported:true};
it('renders zero, declared amount and safe units without dumping provider objects',()=>{
  expect(usageSummary({...row,usage:{balance:0,unit:'USD',opaque:'fixture-secret'}},t)).toBe('余额: 0 · USD');
  expect(usageSummary({...row,usage:{totalLeft:'12.50',unit:'points'}},t)).toBe('剩余: 12.5 · points');
  expect(usageSummary({...row,usage:{opaque:'fixture-secret',unit:'fixture-secret'}},t)).toBe('暂未返回可用额度');
  expect(usageSummary({...row,supported:false,reason:'fixture-secret'},t)).not.toContain('fixture-secret');
});
it('rejects foreign, provider-mismatched, duplicate identities',()=>{
  expect(matchedUsage([account],[row])).toEqual([row]);
  expect(matchedUsage([account],[{...row,provider:'wrong'},{...row,account_id:'foreign'}])).toEqual([]);
  expect(matchedUsage([account],[row,row])).toEqual([]);
  for (const provider of [undefined,'']) expect(matchedUsage([account],[{...row,provider}])).toEqual([]);
  expect(matchedUsage([account,{...account,provider:'other'}],[{...row,provider:'other'}])).toEqual([]);
});

it('binds saved readings to generation and timestamps without treating missing balance as zero',()=>{
  const v={generation:2,started_at_ms:1000,checked_at_ms:1001,supported:true,reason:null,unit:'USD',balance:null};
  expect(readUsageSnapshot(v,2)?.balance).toBeNull();
  expect(readUsageSnapshot({...v,balance:0},2)?.balance).toBe(0);
  expect(readUsageSnapshot(v,1)).toBeNull();
  expect(readUsageSnapshot({...v,checked_at_ms:999},2)).toBeNull();
  expect(readUsageSnapshot({...v,unit:'unknown-credential'},2)?.unit).toBeNull();
});
