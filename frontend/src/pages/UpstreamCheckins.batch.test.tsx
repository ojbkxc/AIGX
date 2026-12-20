import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import UpstreamCheckins from './UpstreamCheckins';
import type { BatchMonitor } from '../api/checkinBatch';

vi.mock('react-i18next', () => ({useTranslation:()=>({t:(key:string)=>key})}));
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
const ids=Array.from({length:17},(_,i)=>'00000000-0000-4000-8000-'+String(i+1).padStart(12,'0'));
const index=(count:number)=>({mode:'admin_upstream_checkin',host_available:true,customer_checkin_separate:true,accounts:ids.slice(0,count).map((account_id,i)=>({
  account_id,account_revision:1,account_active:true,plugin_id:'provider'+i,plugin_version:'1',
  package_digest:'a'.repeat(64),capability:{state:'supported',reason:'provider_declares_checkin',method:'checkin.claim'},
  plan:{cron:'0 8 * * *',timezone:'UTC',auto_enabled:false,revision:0,exists:false,updated_utc_ms:null},latest:null,history_count:0,
}))});
const fence=(account_id:string)=>({account_id,account_revision:1,account_generation:1,authority_revision:1,plan_revision:0,
  package_digest:'a'.repeat(64),occurrence_day:'2026-12-19'});
const eligible=(account_id:string)=>({account_id,outcome:'eligible',fence:fence(account_id)});
const mount=()=>render(<MemoryRouter initialEntries={['/channels/checkins']}><Routes><Route path="/channels/checkins" element={<UpstreamCheckins/>}/></Routes></MemoryRouter>);
const mountWith=(monitor:BatchMonitor)=>render(<MemoryRouter initialEntries={['/channels/checkins']}><Routes><Route path="/channels/checkins" element={<UpstreamCheckins batchMonitor={monitor}/>}/></Routes></MemoryRouter>);
const reply=(data:unknown,status=200)=>({ok:status===200,status,json:async()=>({success:status===200,data})});
const base='/api/plugins/checkins';
async function start(...indexes:number[]) {
  fireEvent.click(await screen.findByRole('button',{name:'批量签到'}));
  indexes.forEach(i=>fireEvent.click(screen.getByRole('checkbox',{name:'选择账号 '+ids[i]})));
}
const selected=(id:string)=>({account_id:id,excluded:false});
describe('standalone check-in: explicit reviewed batch',()=>{
  it('previews once, confirms only reviewed nonexcluded fences, and renders per-account receipts',async()=>{
    const preview=[eligible(ids[0]),eligible(ids[1]),{account_id:ids[2],outcome:'already_claimed',fence:null}];
    const fetch=vi.fn(async(path:string,opts:RequestInit)=>{
      if(opts.method==='GET') return reply(index(3));
      const body=JSON.parse(String(opts.body));
      if(path===base+'/batch/preview'){
        expect(body.accounts).toEqual(ids.slice(0,3).map(selected));return reply({mode:'manual_preview',results:preview});
      }
      expect(path).toBe(base+'/batch/run');
      expect(body.accounts).toEqual([{...selected(ids[0]),fence:fence(ids[0])},{account_id:ids[1],excluded:true},{account_id:ids[2],excluded:true}]);
      return reply({mode:'manual_run',results:[{account_id:ids[0],outcome:'confirmed',checked_in:true},...ids.slice(1,3).map(account_id=>({account_id,outcome:'excluded'}))]});
    });
    vi.stubGlobal('fetch',fetch);mount();await start(0,1,2);
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button',{name:'预检所选账号'}));
    fireEvent.click(await screen.findByRole('checkbox',{name:'排除账号 '+ids[1]}));
    expect(fetch).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button',{name:'确认执行签到 (1)'}));
    expect(await screen.findByText('已确认签到成功。')).toBeTruthy();
    expect(screen.getAllByText('已排除，不执行')).toHaveLength(2);
    expect(screen.queryByRole('button',{name:/确认执行签到/})).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it('consumes stale and unknown results without automatic retry or success',async()=>{
    let attempt=0;
    const fetch=vi.fn(async(path:string)=>{
      if(path===base) return reply(index(1));
      if(path.endsWith('preview'))return reply({mode:'manual_preview',results:[eligible(ids[0])]});
      if(attempt++===0) return reply({mode:'manual_run',results:[{account_id:ids[0],outcome:'stale_preview'}]});
      throw new Error('lost response');
    });
    vi.stubGlobal('fetch',fetch);mount();await start(0);
    for(const message of ['预检已过期，请重新预检。','未能确认整批结果。请先查看各账号记录，不会自动重试。']){
      fireEvent.click(screen.getByRole('button',{name:'预检所选账号'}));
      fireEvent.click(await screen.findByRole('button',{name:'确认执行签到 (1)'}));
      expect(await screen.findByText(message)).toBeTruthy();
      expect(screen.queryByRole('button',{name:/确认执行签到/})).toBeNull();
      expect(screen.queryByText('已确认签到成功。')).toBeNull();
    }
    expect(fetch).toHaveBeenCalledTimes(5);
  });
  it('rejects a mismatched account fence and never offers confirmation',async()=>{
    const fetch=vi.fn(async(path:string)=>path===base?reply(index(1)):reply({mode:'manual_preview',results:[{...eligible(ids[0]),fence:fence(ids[1])}]}));
    vi.stubGlobal('fetch',fetch);mount();await start(0);
    fireEvent.click(screen.getByRole('button',{name:'预检所选账号'}));
    expect((await screen.findByRole('alert')).textContent).toBe('无法读取预检结果，未执行签到。');
    expect(screen.queryByRole('button',{name:/确认执行签到/})).toBeNull();expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('keeps filtered selections explicit, limits batches to 16 and invalidates review on editing',async()=>{
    const expected = ids.slice(0, 16);
    const fetch = vi.fn(async (path: string, init: RequestInit) => {
      if (path === base) return reply(index(17));
      expect(path).toBe(base + '/batch/preview');
      expect(init.method).toBe('POST');
      expect(JSON.parse(String(init.body))).toEqual({ accounts: expected.map(selected) });
      return reply({ mode: 'manual_preview', results: expected.map(eligible) });
    });
    vi.stubGlobal('fetch', fetch);
    await act(async () => { mount(); });
    fireEvent.click(screen.getByRole('button', { name: '批量签到' }));

    // Discover the sixteen targets once. A full accessibility-tree search per
    // click made this single business assertion depend on CI CPU contention.
    const boxes = screen.getAllByLabelText<HTMLInputElement>(/^选择账号 /);
    expect(boxes.map(box => box.getAttribute('aria-label'))).toEqual(ids.map(id => '选择账号 ' + id));
    act(() => boxes.slice(0, 16).forEach(box => fireEvent.click(box)));
    expect(boxes[16].disabled).toBe(true);

    const search = screen.getByRole('searchbox');
    const previewButton = screen.getByRole<HTMLButtonElement>('button', { name: '预检所选账号' });
    fireEvent.change(search, { target: { value: 'provider13' } });
    expect(previewButton.disabled).toBe(true);
    fireEvent.click(previewButton);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: /确认执行签到/ })).toBeNull();

    fireEvent.change(search, { target: { value: '' } });
    await act(async () => { fireEvent.click(previewButton); });
    const confirm = screen.getByRole<HTMLButtonElement>('button', { name: '确认执行签到 (16)' });
    expect(confirm.disabled).toBe(false);
    fireEvent.change(search, { target: { value: 'provider13' } });
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(fetch).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByLabelText('选择账号 ' + ids[13]));
    expect(screen.queryByRole('button', { name: /确认执行签到/ })).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('starts the async job only on explicit click, never auto-retries and never stops on unmount',async()=>{
    const fetch=vi.fn(async(path:string)=>{
      if(path===base) return reply(index(1));
      if(path.endsWith('preview')) return reply({mode:'manual_preview',results:[eligible(ids[0])]});
      throw new Error('unexpected '+path);
    });
    const start=vi.fn().mockResolvedValue(undefined);
    const stop=vi.fn().mockResolvedValue(undefined);
    const off=vi.fn();
    const monitor:BatchMonitor={subscribe:cb=>{cb(null);return off;},start,stop};
    vi.stubGlobal('fetch',fetch);
    const view=mountWith(monitor);await start_(0);
    expect(start).not.toHaveBeenCalled();
    expect(screen.getByText('暂无可确认的批次进度。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button',{name:'预检所选账号'}));
    await screen.findByRole('button',{name:'确认执行签到 (1)'});
    fireEvent.click(screen.getByRole('button',{name:'后台执行签到 (1)'}));
    await screen.findByText('已提交后台批次，进度见上方异步批量签到。');
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith([{account_id:ids[0],excluded:false,fence:fence(ids[0])}]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button',{name:/确认执行签到/})).toBeNull();
    expect(screen.queryByText(/继续执行/)).toBeNull();
    view.unmount();
    expect(off).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('reports an async start conflict without retrying or claiming success',async()=>{
    const fetch=vi.fn(async(path:string)=>{
      if(path===base) return reply(index(1));
      if(path.endsWith('preview')) return reply({mode:'manual_preview',results:[eligible(ids[0])]});
      throw new Error('unexpected '+path);
    });
    const start=vi.fn().mockRejectedValue(Object.assign(new Error('busy'),{status:409}));
    const monitor:BatchMonitor={subscribe:cb=>{cb(null);return ()=>{};},start};
    vi.stubGlobal('fetch',fetch);
    mountWith(monitor);await start_(0);
    fireEvent.click(screen.getByRole('button',{name:'预检所选账号'}));
    await screen.findByRole('button',{name:'后台执行签到 (1)'});
    fireEvent.click(screen.getByRole('button',{name:'后台执行签到 (1)'}));
    await screen.findByText('已有批量签到正在执行，请查看上方进度，不会自动重试。');
    expect(start).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('已提交后台批次，进度见上方异步批量签到。')).toBeNull();
  });
});

async function start_(...indexes:number[]) {
  fireEvent.click(await screen.findByRole('button',{name:'批量签到'}));
  indexes.forEach(i=>fireEvent.click(screen.getByRole('checkbox',{name:'选择账号 '+ids[i]})));
}
