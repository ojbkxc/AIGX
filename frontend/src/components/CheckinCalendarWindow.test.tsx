import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CheckinCalendarWindow, { pauseCheckinCalendarWindow } from './CheckinCalendarWindow';

vi.mock('react-i18next', () => ({useTranslation:()=>({t:(key:string)=>key,i18n:{resolvedLanguage:'en-US'}})}));
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
const calendar={schema:1,enabled:true,plan_revision:7,authority_revision:2,timezone:'America/New_York',
  window:{start_minute:90,end_minute:90},next:{local_date:'2026-11-01',at_utc_ms:Date.parse('2026-11-01T05:30:00Z')}};
const response=(value:unknown,state='planned',status=200)=>({ok:status===200,status,json:async()=>({success:true,data:{
  mode:'fixed_local_calendar_window',status:state,calendar:value,catch_up:false,rolling_windows_supported:false,
}})});
const mount=(planRevision=7,refreshAccount=vi.fn())=>render(<CheckinCalendarWindow accountId="fixture"
  accountRevision={6} planRevision={planRevision} timezone="America/New_York" legacyEnabled={false} mayEnable disabled={false}
  refreshAccount={refreshAccount}/>);
const open=()=>fireEvent.click(screen.getByRole('button',{name:'每日签到时段'}));
describe('local-calendar check-in window',()=>{
  it('reads only on opening and shows persisted repeated DST minute as the first occurrence',async()=>{
    const fetch=vi.fn(async()=>response(calendar));vi.stubGlobal('fetch',fetch);mount();expect(fetch).not.toHaveBeenCalled();open();
    expect(await screen.findByText('已保存的下次执行时间（不代表签到成功）')).toBeTruthy();
    expect(screen.getByText(/2026-11-01 01:30 GMT-4/).getAttribute('datetime')).toBe('2026-11-01T05:30:00.000Z');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls).toHaveLength(1);
  });
  it('requires explicit opt-in, validates same-day times and sends both revisions; 409 never retries',async()=>{
    const fetch=vi.fn(async(path:string,init:RequestInit)=>{
      expect(path.endsWith('/fixture/calendar-window')).toBe(true);
      if(init.method==='GET') return response(null,'no_current_window');
      expect(JSON.parse(String(init.body))).toEqual({expected_account_revision:6,expected_plan_revision:3,enabled:true,
        timezone:'America/New_York',window:{start_minute:480,end_minute:540}});
      return response(null,'no_current_window',409);
    });
    vi.stubGlobal('fetch',fetch);mount(3);open();
    const save=await screen.findByRole('button',{name:'保存并启用签到时段'}) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('时段结束'),{target:{value:'07:00'}});
    let check=screen.getByRole('checkbox');fireEvent.click(check);expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('时段结束'),{target:{value:'09:00'}});
    expect(save.disabled).toBe(true);check=screen.getByRole('checkbox');fireEvent.click(check);fireEvent.click(save);
    expect(await screen.findByText('账号或状态已变化，请重新读取后再试。')).toBeTruthy();
    expect(screen.queryByRole('button',{name:'保存并启用签到时段'})).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('disables the saved plan, not any edited fields; an elapsed slot is never labeled next',async()=>{
    const refresh=vi.fn();
    const fetch=vi.fn(async(_:string,init:RequestInit)=>{
      if(init.method==='GET')return response(calendar,'past_slot_awaiting_rollover');
      expect(JSON.parse(String(init.body))).toEqual({expected_account_revision:6,expected_plan_revision:7,
        enabled:false,timezone:calendar.timezone,window:calendar.window});
      return response({...calendar,enabled:false,next:null,plan_revision:8},'disabled');
    });
    vi.stubGlobal('fetch',fetch);mount(7,refresh);open();
    expect(await screen.findByText('已过的执行时间（不代表签到成功）')).toBeTruthy();
    expect(screen.queryByText('已保存的下次执行时间（不代表签到成功）')).toBeNull();
    fireEvent.change(screen.getByLabelText('计划时区'),{target:{value:'Asia/Shanghai'}});
    fireEvent.click(screen.getByRole('button',{name:'停用签到时段'}));
    expect(await screen.findByText('已停用每日签到时段。')).toBeTruthy();
    expect(screen.queryByText(/GMT-4/)).toBeNull();expect(fetch).toHaveBeenCalledTimes(2);expect(refresh).toHaveBeenCalledTimes(1);
  });
});

it('bulk pause sends the persisted fields with both revisions and refuses a stale target', async () => {
  const sent: string[] = [];
  const fetch = vi.fn(async (_: string, init: RequestInit) => {
    sent.push(init.method ?? 'GET');
    if (init.method === 'GET') return response(calendar);
    expect(JSON.parse(String(init.body))).toEqual({ expected_account_revision: 6, expected_plan_revision: 7,
      enabled: false, timezone: calendar.timezone, window: calendar.window });
    return response({...calendar, enabled: false, plan_revision: 8, next: null}, 'disabled');
  });
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  await expect(pauseCheckinCalendarWindow('fixture', 6, 6, signal)).rejects.toMatchObject({status: 409});
  expect(sent).toEqual(['GET']);
  await expect(pauseCheckinCalendarWindow('fixture', 6, 7, signal)).resolves.toBeUndefined();
  expect(sent).toEqual(['GET', 'GET', 'PUT']);
});
