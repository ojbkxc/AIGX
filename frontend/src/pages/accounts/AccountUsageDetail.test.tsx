import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import type {Account} from './types';
import AccountUsageDetail from './AccountUsageDetail';
import {getSavedAccountUsage,querySingleAccountUsage} from './api';
vi.mock('./api',()=>({getSavedAccountUsage:vi.fn().mockResolvedValue(null),querySingleAccountUsage:vi.fn()}));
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
  vi.mocked(getSavedAccountUsage).mockResolvedValue({generation:1,started_at_ms:1000,checked_at_ms:2000,supported:true,balance:0,unit:null,reason:null});
  vi.mocked(querySingleAccountUsage).mockResolvedValue({account_id:'self',provider:'p',supported:true,usage:{balance:3}});
  const {container}=render(<AccountUsageDetail account={{...account,generation:1}} disabled={false}/>);
  await screen.findByText(/余额: 0/);
  expect(container.querySelector('time')?.dateTime).toBe('1970-01-01T00:00:02.000Z');
  expect(querySingleAccountUsage).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button'));
  await screen.findByText(/余额: 3/);
  expect(screen.queryByText(/余额: 0/)).toBeNull();
});
