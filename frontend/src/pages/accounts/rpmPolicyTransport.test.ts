import { afterEach, expect, it, vi } from 'vitest';
import {accountRpmPolicy} from './api';
vi.mock('../../api/auth-session',()=>({authHeaders:()=>({}),handleUnauthorized:()=>{}}));
const id='00000000-0000-4000-8000-000000000001';
const dto={policy_revision:0,max_rpm:0,storage_supports_enable:true,scope:'native_plugin_conversation_attempts',
  window_ms:60000,external_executor_when_enabled:'blocked',waiting_supported:false};
const receipt=(data:unknown)=>new Response(JSON.stringify({success:true,data}));
afterEach(()=>{ vi.unstubAllGlobals(); });
it('uses read-only GET and one explicitly fenced PUT, verifies echoed policy and revision',async()=>{
  const send=vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>().mockResolvedValueOnce(receipt(dto)).mockResolvedValueOnce(receipt({...dto,max_rpm:10,policy_revision:1}));
  vi.stubGlobal('fetch',send);const signal=new AbortController().signal;await accountRpmPolicy(signal,id);
  const change={expected_account_revision:3,expected_policy_revision:0,max_rpm:10};
  await accountRpmPolicy(signal,id,change);
  expect(send.mock.calls.map(([url,opts])=>[url,opts?.method,opts?.body])).toEqual([
    ['/api/plugins/provider-accounts/'+id+'/rpm-policy','GET',undefined],['/api/plugins/provider-accounts/'+id+'/rpm-policy','PUT',JSON.stringify(change)],
  ]);
});
it('rejects unknown scope, queue semantics, stale PUT receipt or invalid target before dispatch',async()=>{
  const send=vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>().mockResolvedValueOnce(receipt({...dto,scope:'all_connections'}))
    .mockResolvedValueOnce(receipt({...dto,waiting_supported:true})).mockResolvedValueOnce(receipt({...dto,max_rpm:10}));
  vi.stubGlobal('fetch',send);const signal=new AbortController().signal;
  await expect(accountRpmPolicy(signal,'unverified')).rejects.toThrow();
  await expect(accountRpmPolicy(signal,id)).rejects.toThrow();await expect(accountRpmPolicy(signal,id)).rejects.toThrow();
  await expect(accountRpmPolicy(signal,id,{expected_account_revision:3,expected_policy_revision:0,max_rpm:10})).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(3);
});
