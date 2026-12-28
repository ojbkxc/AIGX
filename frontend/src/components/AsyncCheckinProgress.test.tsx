import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {MemoryRouter} from 'react-router-dom';
import AsyncCheckinProgress,{type BatchReceipt,type BatchMonitor} from './AsyncCheckinProgress';
import {createCheckinBatchMonitor} from '../api/checkinBatchMonitor';
vi.mock('react-i18next',()=>({useTranslation:()=>({t:(s:string)=>s})}));
afterEach(cleanup);
it('requires a separate confirmation and never treats the stop request as completion',()=>{
 const receipt:BatchReceipt={id:'batch-a',revision:8,total:5,done:2,failed:1,remainingSeconds:10,phase:'running',manualAccountIds:['a/b']};
 const stop=vi.fn().mockResolvedValue(undefined),off=vi.fn();
 const monitor:BatchMonitor={subscribe:cb=>{cb(receipt);return off;},stop};
 const v=render(<MemoryRouter><AsyncCheckinProgress monitor={monitor}/></MemoryRouter>);
 expect(screen.getByRole('link').getAttribute('href')).toBe('/channels/checkins?account=a%2Fb&batch=batch-a');
 expect(document.getElementById('batch-progress')).toBeTruthy();
 fireEvent.click(screen.getByText('停止此批次'));expect(stop).not.toHaveBeenCalled();
 fireEvent.click(screen.getByText('确认停止'));expect(stop).toHaveBeenCalledWith('batch-a',8);
 expect(screen.getByText('已请求停止，等待批次确认。')).toBeTruthy();
 v.unmount();expect(off).toHaveBeenCalledOnce();expect(stop).toHaveBeenCalledOnce();
});
it('does not expose stop when no async adapter exists',()=>{
 render(<AsyncCheckinProgress/>);expect(screen.queryByRole('button')).toBeNull();
});
it('closing the page only unsubscribes and never stops the running batch',()=>{
 const receipt:BatchReceipt={id:'batch-leave',revision:2,total:3,done:1,failed:0,remainingSeconds:30,phase:'running',manualAccountIds:[]};
 const stop=vi.fn().mockResolvedValue(undefined),off=vi.fn();
 const monitor:BatchMonitor={subscribe:cb=>{cb(receipt);return off;},stop};
 const v=render(<MemoryRouter><AsyncCheckinProgress monitor={monitor}/></MemoryRouter>);
 expect(screen.getByText('运行中 · batch-leave')).toBeTruthy();
 v.unmount();
 expect(off).toHaveBeenCalledOnce();
 expect(stop).not.toHaveBeenCalled();
});
it('never auto-retries a failed stop or invents a continue button',async()=>{
 const receipt:BatchReceipt={id:'batch-fail',revision:3,total:2,done:1,failed:0,remainingSeconds:20,phase:'running',manualAccountIds:[]};
 const stop=vi.fn().mockRejectedValue(new Error('network'));
 const monitor:BatchMonitor={subscribe:cb=>{cb(receipt);return ()=>{};},stop};
 render(<MemoryRouter><AsyncCheckinProgress monitor={monitor}/></MemoryRouter>);
 fireEvent.click(screen.getByText('停止此批次'));
 fireEvent.click(screen.getByText('确认停止'));
 expect(await screen.findByText('停止结果未知，请核对批次状态。')).toBeTruthy();
 expect(stop).toHaveBeenCalledTimes(1);
 expect(screen.queryByText(/继续执行/)).toBeNull();
 expect(screen.queryByRole('button',{name:/停止/})).toBeNull();
});
it('shows terminal batches without stop or retry controls',()=>{
 for (const phase of ['completed','cancelled','deadline'] as const) {
  const receipt:BatchReceipt={id:'batch-'+phase,revision:9,total:2,done:2,failed:0,remainingSeconds:0,phase,manualAccountIds:['acc/manual']};
  const monitor:BatchMonitor={subscribe:cb=>{cb(receipt);return ()=>{};},stop:vi.fn()};
  const v=render(<MemoryRouter><AsyncCheckinProgress monitor={monitor}/></MemoryRouter>);
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByText(/继续执行/)).toBeNull();
  expect(screen.getByRole('link').getAttribute('href')).toBe('/channels/checkins?account=acc%2Fmanual&batch=batch-'+phase);
  v.unmount();
 }
});
it('uses a real HTTP monitor to hydrate, poll progress and detach without stop',async()=>{
 const calls:{url:string;method:string}[]=[];
 let polls=0;
 const reply=(data:unknown)=>({ok:true,status:200,json:async()=>({success:true,data})});
 const fetchImpl=vi.fn(async (input:RequestInfo|URL,init?:RequestInit)=>{
  const url=String(input);
  calls.push({url,method:init?.method??'GET'});
  if(url==='/api/plugins/checkins/batch/status'){
   return reply({receipt:{id:'batch-real',revision:1,phase:'running',total:2,done:0,failed:0,remainingSeconds:44,manualAccountIds:[]}});
  }
  if(url==='/api/plugins/checkins/batch/status/batch-real'){
   polls+=1;
   return reply({receipt:polls===1
    ?{id:'batch-real',revision:2,phase:'running',total:2,done:1,failed:0,remainingSeconds:30,manualAccountIds:['acc/manual']}
    :{id:'batch-real',revision:3,phase:'completed',total:2,done:2,failed:0,remainingSeconds:0,manualAccountIds:['acc/manual']}});
  }
  throw new Error('unexpected '+url);
 });
 const monitor=createCheckinBatchMonitor({fetchImpl:fetchImpl as unknown as typeof fetch,pollMs:5});
 const v=render(<MemoryRouter><AsyncCheckinProgress monitor={monitor}/></MemoryRouter>);
 expect(await screen.findByText('运行中 · batch-real')).toBeTruthy();
 await waitFor(()=>expect(screen.getByText('1 / 2')).toBeTruthy());
 expect(await screen.findByText('已结束 · batch-real')).toBeTruthy();
 expect(screen.getByRole('link').getAttribute('href')).toBe('/channels/checkins?account=acc%2Fmanual&batch=batch-real');
 const settled=calls.length;
 await new Promise(resolve=>setTimeout(resolve,30));
 expect(calls.length).toBe(settled);
 v.unmount();
 expect(calls.every(call=>call.method==='GET')).toBe(true);
 expect(calls.some(call=>call.url.endsWith('/stop'))).toBe(false);
});
it('notifies onSettled once when the terminal state is first observed (hydration or transition)', async()=>{
 const receipt:BatchReceipt={id:'batch-to',revision:1,phase:'running',total:1,done:0,failed:0,remainingSeconds:5,manualAccountIds:[]};
 const done:BatchReceipt={id:'batch-to',revision:2,phase:'completed',total:1,done:1,failed:0,remainingSeconds:0,manualAccountIds:[]};
 const emitted=done;
 const onSettled=vi.fn();
 const monitor:BatchMonitor={subscribe:cb=>{cb(receipt);cb(emitted);return ()=>{};},stop:vi.fn()};
 render(<MemoryRouter><AsyncCheckinProgress monitor={monitor} onSettled={onSettled}/></MemoryRouter>);
 await waitFor(()=>expect(onSettled).toHaveBeenCalledTimes(1));
 expect(onSettled).toHaveBeenCalledWith();
});
it('never notifies onSettled while the batch is still running', async()=>{
 const receipt:BatchReceipt={id:'batch-live',revision:1,phase:'running',total:2,done:1,failed:0,remainingSeconds:30,manualAccountIds:[]};
 const onSettled=vi.fn();
 const monitor:BatchMonitor={subscribe:cb=>{cb(receipt);return ()=>{};},stop:vi.fn()};
 const v=render(<MemoryRouter><AsyncCheckinProgress monitor={monitor} onSettled={onSettled}/></MemoryRouter>);
 await new Promise(resolve=>setTimeout(resolve,20));
 expect(onSettled).not.toHaveBeenCalled();
 v.unmount();
});
