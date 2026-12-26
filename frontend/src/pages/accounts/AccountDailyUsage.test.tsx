import {act,render,screen} from '@testing-library/react';
import {afterEach,describe,expect,it,vi} from 'vitest';
import AccountDailyUsage from './AccountDailyUsage';
import {dailyReading,parseDailyUsage} from './dailyUsage';
import type {Account} from './types';
vi.mock('react-i18next',()=>({useTranslation:()=>({t:(k:string)=>k,i18n:{language:'en'}})}));
const account={id:'a',tenant_id:'t',provider:'p',generation:1,status:'active',credential:{present:true}} as Account;
const now=new Date(2026,2,8,14,0).getTime();
const next=new Date(2026,2,9,0,0).getTime();
const r={account_id:'a',tenant_id:'t',provider:'p',generation:1,started_at_ms:now-2000,
  checked_at_ms:now-1000,resets_at_ms:next,used:0,unit:'points'};
const row={account_id:'a',provider:'p',supported:true,dailyUsage:r};
afterEach(()=>{vi.useRealTimers();});
describe('provider daily usage',()=>{
  it('accepts explicit zero in the matching local day and expires without a network refresh',()=>{
    vi.useFakeTimers();vi.setSystemTime(next-500);
    render(<AccountDailyUsage account={account} row={row}/>);
    expect(screen.getByText(/0 points/)).toBeTruthy();
    act(()=>{vi.advanceTimersByTime(500);});
    expect(screen.queryByText(/0 points/)).toBeNull();
    expect(screen.getByText('—')).toBeTruthy();
  });
  it('rejects foreign accounts, stale generations, future/past or differently aligned readings',()=>{
    for(const change of [{account_id:'b'},{provider:'q'},{tenant_id:'u'},{generation:2},
      {started_at_ms:new Date(2026,2,7,23,59).getTime()},{checked_at_ms:now+1},{resets_at_ms:next-1},
      {resets_at_ms:next+3600000},{used:-1},{used:Infinity},{unit:'%'},{unit:'unknown'}]) {
      expect(dailyReading({account,row:{...row,dailyUsage:{...r,...change}}},now)).toBeUndefined();
    }
    expect(dailyReading({account,row:{...row,supported:false}},now)).toBeUndefined();
    expect(dailyReading({account,row:{...row,provider:undefined}},now)).toBeUndefined();
    expect(dailyReading({account:{...account,status:'disabled'},row},now)).toBeUndefined();
  });
  it('does not infer from ordinary balances or coerce amounts, drops unrecognized fields',()=>{
    expect(dailyReading({account,row:{...row,dailyUsage:undefined,usage:{balance:0,used:100}}},now)).toBeUndefined();
    expect(parseDailyUsage({...r,used:'1'})).toBeUndefined();
    expect(parseDailyUsage({...r,secret:'hidden'})).toEqual(r);
  });
});
