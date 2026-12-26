import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useRpmEvidence } from './useRpmEvidence';
import { accountRpmPolicy } from './api';
import type { Account } from './types';
vi.mock('./api',()=>({accountRpmPolicy:vi.fn()}));
afterEach(()=>{ vi.useRealTimers(); vi.resetAllMocks(); });
const row={id:'00000000-0000-4000-8000-000000000123',provider:'P',tenant_id:'T',generation:1,revision:2,status:'active',pre_enroll_account_id:'linked'} as Account;
it('does not query on mount or at expiry and drops old/future observations or a changed account revision',async()=>{
  vi.useFakeTimers(); vi.setSystemTime(2_000_000);
  const receipt=(checkedAt:number)=>({storage_supports_enable:true,policy_revision:2,max_rpm:5,observation:{checkedAt,counted:5}});
  const query=vi.mocked(accountRpmPolicy);
  const {result,rerender}=renderHook(({account})=>useRpmEvidence([account],false),{initialProps:{account:row}});
  expect(query).not.toHaveBeenCalled();
  for(const at of [Date.now()-60_000,Date.now()+1,Date.now()]){
    query.mockResolvedValueOnce(receipt(at));
    await act(async()=>result.current.read());
    expect(result.current.matches(row,'reached')).toBe(at===Date.now());
  }
  act(()=>vi.advanceTimersByTime(60_000));
  expect(result.current.matches(row,'unknown')).toBe(true);
  expect(query).toHaveBeenCalledTimes(3);
  query.mockResolvedValueOnce(receipt(Date.now()));
  await act(async()=>result.current.read());
  rerender({account:{...row,revision:3}});
  expect(result.current.matches({...row,revision:3},'unknown')).toBe(true);
  expect(query).toHaveBeenCalledTimes(4);
});
