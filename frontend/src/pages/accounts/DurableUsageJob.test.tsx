import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {afterEach,describe,it,expect,vi} from 'vitest';
import DurableUsageJob from './DurableUsageJob';
import {usageJobRequest} from './api';
import {readUsageJob} from './usageJobReceipt';
import type {Account} from './types';
vi.mock('./api',()=>({usageJobRequest:vi.fn(),failureStatus:(e:{status?:number})=>e.status}));
vi.mock('react-i18next',()=>({useTranslation:()=>({t:(s:string)=>s})}));
const id='00000000-0000-4000-8000-000000000001', jid='00000000-0000-4000-8000-000000000002';
const pin={id,revision:2,generation:1};
const acct={...pin,provider:'test',tenant_id:'t',status:'active',credential:{present:true},dispatch:{eligible:true}} as Account;
const ok=(job:string,phase='running',status='queued')=>({id:job,phase,revision:1,created_at_ms:1,deadline_ms:100,items:[{...pin,status,balance:null,unit:null,reason:null}]});
const get=(s:string)=>screen.getByRole('button',{name:s});
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.resetAllMocks();});
describe('durable selected-account usage',()=>{
 it('sends no implicit writes, validates scope, and does not report a cancel request as stopped',async()=>{
   vi.mocked(usageJobRequest).mockImplementation(async(_signal,id,op)=>ok(id,op==='cancel'?'cancel_requested':'running'));
   render(<DurableUsageJob accounts={[acct]} disabled={false} onBusy={vi.fn()}/>);
   fireEvent.click(get('后台余额任务')); expect(usageJobRequest).not.toHaveBeenCalled();
   fireEvent.click(get('启动后台余额查询 (1)'));
   const cancel=await screen.findByRole('button',{name:'请求停止后续查询'});
   expect(vi.mocked(usageJobRequest).mock.calls[0][3]).toEqual([pin]);
   fireEvent.click(cancel);
   await waitFor(()=>expect(screen.getByRole('status').textContent).toContain('已请求停止'));
   expect(screen.queryByRole('button',{name:'请求停止后续查询'})).toBeNull();
   expect(vi.mocked(usageJobRequest).mock.calls.map(c=>c[2])).toEqual(['start','cancel']);
 });
 it('ambiguous submission retains original ID, permits readback only, no fallback or automatic replay',async()=>{
   vi.mocked(usageJobRequest).mockRejectedValueOnce(new Error('private')).mockImplementationOnce(async(_s,id)=>ok(id,'completed','succeeded'));
   render(<DurableUsageJob accounts={[acct]} disabled={false} onBusy={vi.fn()}/>);
   fireEvent.click(get('后台余额任务'));fireEvent.click(get('启动后台余额查询 (1)'));
   await screen.findByRole('alert');
   const first=vi.mocked(usageJobRequest).mock.calls[0][1];
   expect(screen.getByText(first)).toBeTruthy();
   expect((get('启动后台余额查询 (1)') as HTMLButtonElement).disabled).toBe(true);
   fireEvent.click(get('读取任务状态'));await screen.findByText(/已完成 · 已完成/);
   expect(vi.mocked(usageJobRequest).mock.calls.map(c=>[c[1],c[2]])).toEqual([[first,'start'],[first,'read']]);
   expect(document.body.textContent).not.toContain('private');
 });
 it('rejects mixed tenants, foreign or duplicate receipts, changed pins and untrusted unit strings',()=>{
   render(<DurableUsageJob accounts={[acct,{...acct,id:jid,tenant_id:'other'}]} disabled={false} onBusy={vi.fn()}/>);
   fireEvent.click(get('后台余额任务'));expect((get('启动后台余额查询 (2)') as HTMLButtonElement).disabled).toBe(true);
   const receipt=ok(jid,'completed','succeeded'), item=receipt.items[0];
   for(const items of [[{...item,id:jid}],[item,item],[{...item,generation:8}],[{...item,status:'queued'}]]){
     expect(()=>readUsageJob({...receipt,items},jid,[pin])).toThrow();
   }
   expect(readUsageJob({...receipt,secret:'never',items:[{...item,balance:0,unit:'private',reason:'private'}]},jid,[pin]).items[0])
     .toEqual({...pin,status:'succeeded',balance:0,unit:null});
 });
 it('can recover an exact job by ID after reload without launching or transferring it',async()=>{
   vi.mocked(usageJobRequest).mockResolvedValue(ok(jid,'completed','succeeded'));
   const props={disabled:false,onBusy:vi.fn()};
   const {rerender}=render(<DurableUsageJob {...props} accounts={[acct]}/>);
   fireEvent.click(get('后台余额任务'));fireEvent.change(screen.getByRole('textbox'),{target:{value:jid}});
   fireEvent.click(get('按编号读取任务'));await screen.findByText(/已完成 · 已完成/);
   rerender(<DurableUsageJob {...props} accounts={[{...acct,tenant_id:'another'}]}/>);
   expect(screen.queryByText('查询详情')).toBeNull();
   expect(usageJobRequest).toHaveBeenCalledTimes(1);expect(vi.mocked(usageJobRequest).mock.calls[0][2]).toBe('read');
 });
});
