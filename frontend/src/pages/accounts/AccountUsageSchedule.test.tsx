import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import AccountUsageSchedule from './AccountUsageSchedule';
import type {Account} from './types';
const account={id:'00000000-0000-4000-8000-000000000001',revision:2,generation:1,dispatch:{eligible:true}} as Account;
const policy={account_id:account.id,account_revision:2,generation:1,policy_revision:0,enabled:false,interval_minutes:60,next_run_ms:null,last_job_id:null,pause_reason:null,worker_available:true,automatic_retries:0};
const reply=(body:unknown)=>new Response(JSON.stringify({success:true,data:{schedule:body}}));
const btn=(name:string)=>screen.getByRole('button',{name}) as HTMLButtonElement;
const setup=()=>{const send=vi.fn<Parameters<typeof fetch>,ReturnType<typeof fetch>>();vi.stubGlobal('fetch',send);
  render(<AccountUsageSchedule account={account} disabled={false} onSaving={vi.fn()}/>);return send;};
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
it('reads only on demand, sends exactly one version-fenced PUT after explicit opt-in',async()=>{
  const send=setup();expect(send).not.toHaveBeenCalled();send.mockResolvedValueOnce(reply(policy))
    .mockResolvedValueOnce(reply({...policy,enabled:true,policy_revision:1,next_run_ms:1900000000000}));
  fireEvent.click(btn('读取查询计划'));fireEvent.click(await screen.findByRole('checkbox'));expect(send).toHaveBeenCalledTimes(1);
  fireEvent.click(btn('保存查询计划'));await screen.findByText('查询计划已保存。');
  expect(send.mock.calls[1]?.[0]).toBe('/api/plugins/provider-accounts/'+account.id+'/usage-schedule');
  expect(send.mock.calls[1]?.[1]?.method).toBe('PUT');expect(JSON.parse(String(send.mock.calls[1]?.[1]?.body))).toEqual({
    enabled:true,interval_minutes:60,expected_revision:2,expected_generation:1,expected_policy_revision:0});
});
it('blocks activation when automatic queries are disabled but allows stopping a previous plan',async()=>{
  const send=setup();
  send.mockResolvedValueOnce(reply({...policy,query_enabled:false}))
    .mockResolvedValueOnce(reply({...policy,query_enabled:false,enabled:true,policy_revision:2}))
    .mockResolvedValueOnce(reply({...policy,query_enabled:false,policy_revision:3}));
  fireEvent.click(btn('读取查询计划'));
  const toggle=await screen.findByRole('checkbox') as HTMLInputElement;
  expect(toggle.disabled).toBe(true);
  expect(btn('保存查询计划').disabled).toBe(true);
  fireEvent.click(btn('读取查询计划'));
  await screen.findByText('计划已暂停');
  expect(toggle.disabled).toBe(false);
  fireEvent.click(toggle);
  fireEvent.click(btn('保存查询计划'));
  await screen.findByText('查询计划已保存。');
  expect(JSON.parse(String(send.mock.calls[2]?.[1]?.body)).enabled).toBe(false);
  expect(toggle.disabled).toBe(true);
});
it('rejects wrong-account receipts, does not offer save or retry',async()=>{
  const send=setup();send.mockResolvedValueOnce(reply({...policy,account_id:'wrong'}));
  fireEvent.click(btn('读取查询计划'));await screen.findByText('无法读取此账号的查询计划。');
  expect(screen.queryByRole('checkbox')).toBeNull();expect(send).toHaveBeenCalledTimes(1);
});
it('can disable an existing policy on an unavailable worker but cannot re-enable',async()=>{
  const send=setup();send.mockResolvedValueOnce(reply({...policy,worker_available:false,enabled:true,policy_revision:3})).mockResolvedValueOnce(reply({...policy,worker_available:false,policy_revision:4}));
  fireEvent.click(btn('读取查询计划'));fireEvent.click(await screen.findByRole('checkbox'));fireEvent.click(btn('保存查询计划'));
  await screen.findByText('查询计划已保存。');expect((screen.getByRole('checkbox') as HTMLInputElement).disabled).toBe(true);
});
it('rebinds a stale paused policy only after confirmation, preserving off until a separate opt-in',async()=>{
  const send=setup();send.mockResolvedValueOnce(reply({...policy,account_revision:1,policy_revision:4,pause_reason:'account_changed'}))
    .mockResolvedValueOnce(reply({...policy,policy_revision:5}));fireEvent.click(btn('读取查询计划'));
  fireEvent.click(await screen.findByRole('button',{name:'重新绑定已关闭的计划'}));expect(send).toHaveBeenCalledTimes(1);
  fireEvent.click(btn('取消'));expect(send).toHaveBeenCalledTimes(1);
  fireEvent.click(btn('重新绑定已关闭的计划'));fireEvent.click(btn('确认重新绑定'));
  await screen.findByText('查询计划已保存。');
  expect(JSON.parse(String(send.mock.calls[1]?.[1]?.body))).toEqual({enabled:false,expected_revision:2,expected_generation:1,expected_policy_revision:4,interval_minutes:60});
  const checkbox=screen.getByRole('checkbox') as HTMLInputElement;expect(checkbox.checked).toBe(false);expect(checkbox.disabled).toBe(false);
});
it.each([[true,true],[false,false]])('no rebind for stale policy enabled=%s available=%s',async(enabled,available)=>{
  const send=setup();send.mockResolvedValueOnce(reply({...policy,account_revision:1,enabled,worker_available:available}));
  fireEvent.click(btn('读取查询计划'));await screen.findByRole('checkbox');
  expect(screen.queryByRole('button',{name:'重新绑定已关闭的计划'})).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
});
