import { afterEach, expect, it, vi } from 'vitest';
import {accountRpmPolicy} from './api';
vi.mock('../../api/auth-session',()=>({authHeaders:()=>({}),handleUnauthorized:()=>{}}));
const id='00000000-0000-4000-8000-000000000001';
const dto={account_id:id,policy_revision:0,max_rpm:0,storage_supports_enable:true,scope:'native_plugin_conversation_attempts',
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
it('requires matching identity and bounded, typed timestamp/count for a window observation',async()=>{
  const valid={...dto,account_id:id,max_rpm:1,policy_revision:2,window_observation:{checked_at_ms:1700000000000,counted_attempts:2}};
  const send=vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>();
  vi.stubGlobal('fetch',send);const signal=new AbortController().signal;
  send.mockResolvedValueOnce(receipt(valid));
  expect((await accountRpmPolicy(signal,id)).observation).toEqual({checkedAt:1700000000000,counted:2});
  for(const changed of [{account_id:undefined},{account_id:'wrong'},{max_rpm:0},{storage_supports_enable:false},
    {window_observation:{checked_at_ms:0,counted_attempts:0}},{window_observation:{checked_at_ms:1700000000000,counted_attempts:601}}]){
    send.mockResolvedValueOnce(receipt({...valid,...changed}));
    await expect(accountRpmPolicy(signal,id)).rejects.toThrow();
  }
  send.mockResolvedValueOnce(receipt({...valid,window_observation:null}));
  expect((await accountRpmPolicy(signal,id)).observation).toBeUndefined();
});

it('never acknowledges an unidentified or non-successor policy receipt, even without a window observation', async()=>{
  const send=vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>();
  vi.stubGlobal('fetch',send);
  const signal=new AbortController().signal;
  const change={expected_account_revision:4,expected_policy_revision:3,max_rpm:30};
  const valid={...dto,max_rpm:30,policy_revision:4};
  for(const account_id of [undefined,'00000000-0000-4000-8000-000000000002']){
    for(const command of [undefined,change]){
      send.mockResolvedValueOnce(receipt({...valid,account_id}));
      await expect(accountRpmPolicy(signal,id,command)).rejects.toThrow('Invalid RPM policy receipt');
    }
  }
  send.mockResolvedValueOnce(receipt({...valid,policy_revision:5}));
  await expect(accountRpmPolicy(signal,id,change)).rejects.toThrow('Invalid RPM policy receipt');
  expect(send).toHaveBeenCalledTimes(5);
});
