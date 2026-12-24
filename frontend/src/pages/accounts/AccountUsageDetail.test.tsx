import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import type {Account} from './types';
import AccountUsageDetail from './AccountUsageDetail';
import {getAccountDetailReadings,querySingleAccountUsage} from './api';
vi.mock('./api',()=>({getAccountDetailReadings:vi.fn().mockResolvedValue({usage:null,bodyPhases:[],usageFields:null}),querySingleAccountUsage:vi.fn()}));
afterEach(()=>{cleanup();vi.resetAllMocks();});
const account={id:'self',provider:'p'} as Account;
it('does not query on open; a foreign receipt cannot display its balance',async()=>{
  vi.mocked(querySingleAccountUsage).mockResolvedValue({account_id:'other',supported:true,usage:{balance:123456}});
  render(<AccountUsageDetail account={account} disabled={false}/>);
  expect(querySingleAccountUsage).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button'));
  await screen.findByRole('alert');
  expect(querySingleAccountUsage).toHaveBeenCalledWith(expect.any(AbortSignal),'self');
  expect(screen.queryByText(/123456/)).toBeNull();
});
it('aborts outstanding reads on close',async()=>{
  vi.mocked(querySingleAccountUsage).mockImplementation(()=>new Promise(()=>{}));
  const view=render(<AccountUsageDetail account={account} disabled={false}/>);
  fireEvent.click(screen.getByRole('button'));
  await waitFor(()=>expect(querySingleAccountUsage).toHaveBeenCalledOnce());
  const signal=vi.mocked(querySingleAccountUsage).mock.calls[0]![0];
  view.unmount(); expect(signal.aborted).toBe(true);
});

it('shows dated local zero without upstream fetch; manual request replaces old display',async()=>{
  vi.mocked(getAccountDetailReadings).mockResolvedValue({usage:{generation:1,started_at_ms:1000,checked_at_ms:2000,supported:true,balance:0,unit:null,reason:null},bodyPhases:[],usageFields:null});
  vi.mocked(querySingleAccountUsage).mockResolvedValue({account_id:'self',provider:'p',supported:true,usage:{balance:3}});
  const {container}=render(<AccountUsageDetail account={{...account,generation:1}} disabled={false}/>);
  await screen.findByText(/余额: 0/);
  expect(container.querySelector('time')?.dateTime).toBe('1970-01-01T00:00:02.000Z');
  expect(querySingleAccountUsage).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button'));
  await screen.findByText(/余额: 3/);
  expect(screen.queryByText(/余额: 0/)).toBeNull();
});

it('shows only local protocol phases, refreshes through read-only detail and does not query an upstream balance',async()=>{
  vi.mocked(getAccountDetailReadings).mockResolvedValueOnce({usage:null,bodyPhases:[{protocol:'OpenAI Responses',count:0},{protocol:'Anthropic Messages',count:2}],usageFields:null})
    .mockResolvedValueOnce({usage:null,bodyPhases:[],usageFields:null});
  render(<AccountUsageDetail account={account} disabled={false}/>);
  const group=await screen.findByRole('region',{name:'本实例原生响应体阶段'});
  expect(group.querySelectorAll('dd')).toHaveLength(2);
  expect([...group.querySelectorAll('dd')].map(el=>el.textContent)).toEqual(['0','2']);
  expect(group.textContent).not.toContain('OpenAI Chat Completions');
  fireEvent.click(screen.getByRole('button',{name:'刷新本实例读数'}));
  await waitFor(()=>expect(screen.queryByRole('region',{name:'本实例原生响应体阶段'})).toBeNull());
  expect(getAccountDetailReadings).toHaveBeenCalledTimes(2);
  expect(querySingleAccountUsage).not.toHaveBeenCalled();
});

it('presents returned quota windows even without a top-level scalar balance',async()=>{
  vi.mocked(querySingleAccountUsage).mockResolvedValue({account_id:'self',provider:'p',supported:true,
    usage:{windows:[{window:'5h',remainingPercent:0},{window:'weekly',remainingPercent:70}]}});
  render(<AccountUsageDetail account={account} disabled={false}/>);
  fireEvent.click(screen.getByRole('button',{name:'查询余额'}));
  const list=await screen.findByRole('list',{name:'用量窗口'});
  expect(list.textContent).toContain('70%');
  expect(screen.queryByText('暂未返回可用额度')).toBeNull();
});

it('drops the prior account query result when an add-account panel changes identity without remounting',async()=>{
  vi.mocked(querySingleAccountUsage).mockResolvedValue({account_id:'self',provider:'p',supported:true,usage:{balance:123.5}});
  const view=render(<AccountUsageDetail account={account} disabled={false}/>);
  fireEvent.click(screen.getByRole('button',{name:'查询余额'}));
  await screen.findByText(/余额: 123.5/);
  view.rerender(<AccountUsageDetail account={{...account,id:'other'}} disabled={false}/>);
  expect(screen.queryByText(/123.5/)).toBeNull();
  expect(querySingleAccountUsage).toHaveBeenCalledTimes(1);
});

it('refreshing the local connection reading does not abort an explicit in-flight balance query',async()=>{
  vi.mocked(getAccountDetailReadings).mockResolvedValue({usage:null,bodyPhases:[{protocol:'OpenAI Responses',count:0}],usageFields:null});
  let finish!: (value:Awaited<ReturnType<typeof querySingleAccountUsage>>) => void;
  vi.mocked(querySingleAccountUsage).mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
  render(<AccountUsageDetail account={account} disabled={false}/>);
  const refresh=await screen.findByRole('button',{name:'刷新本实例读数'});
  fireEvent.click(screen.getByRole('button',{name:'查询余额'}));
  fireEvent.click(refresh);
  await waitFor(()=>expect(getAccountDetailReadings).toHaveBeenCalledTimes(2));
  expect(vi.mocked(querySingleAccountUsage).mock.calls[0]![0].aborted).toBe(false);
  finish({account_id:'self',provider:'p',supported:true,usage:{balance:8}});
  await screen.findByText(/余额: 8/);
});
