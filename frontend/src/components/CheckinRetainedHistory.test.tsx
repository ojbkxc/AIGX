import { act,cleanup,fireEvent,render,screen,waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach,describe,expect,it,vi } from 'vitest';
import CheckinRetainedHistory from './CheckinRetainedHistory';

vi.mock('react-i18next',()=>({useTranslation:()=>({t:(s:string,opts?:{count:number})=>s.replace('{{count}}',String(opts?.count))})}));
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
const id='00000000-0000-4000-8000-000000000001';
const event=(seq:number,outcome='confirmed')=>({account_id:id,current_plugin_id:'workbuddy',
  event:{seq,outcome,at_utc_ms:1797638400000,trigger:'manual',occurrence_day:'2026-12-19'}});
const cursor={before_utc_ms:1797638400000,before_account_id:id,before_seq:2};
const reply=(events:unknown[],next_cursor:unknown,status=200)=>({status,ok:status===200,json:async()=>({success:true,
  data:{events,next_cursor,retained_per_account:200}})});
const mount=()=>render(<MemoryRouter initialEntries={['/channels/checkins']}><CheckinRetainedHistory plugins={['workbuddy']} accounts={[{account_id:id,plugin_id:'workbuddy'}]} /></MemoryRouter>);
const search=()=>fireEvent.click(screen.getByRole('button',{name:'查询签到记录'}));
describe('retained upstream history',()=>{
  it('sends all cursor fields with the original filters, preserves equal timestamps and displays retention',async()=>{
    let calls=0;
    const fetch=vi.fn(async(path:string,init:RequestInit)=>{
      expect(init.method).toBe('GET');
      const q=new URL(path,'http://localhost').searchParams;
      expect(q.get('account_id')).toBe(id);expect(q.get('limit')).toBe('25');expect(q.get('keyword')).toBe('成功');expect(q.get('keyword_outcomes')).toBe('confirmed');expect(q.get('plugin_id')).toBe('workbuddy');expect(q.get('source')).toBe('manual');
      if(calls++===0){expect(q.has('before_seq')).toBe(false);return reply([event(2)],cursor);}
      expect(q.get('before_seq')).toBe('2');expect(q.get('before_utc_ms')).toBe(String(cursor.before_utc_ms));expect(q.get('before_account_id')).toBe(id);
      return reply([event(1)],null);
    });
    vi.stubGlobal('fetch',fetch);mount();expect(fetch).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('搜索保留记录（账号名称或 ID、插件、结果、本地日期）'),{target:{value:' 成功 '}});
    fireEvent.change(screen.getByLabelText('插件'),{target:{value:'workbuddy'}});
    fireEvent.change(screen.getByLabelText('账号'),{target:{value:id}});
    fireEvent.change(screen.getByLabelText('执行来源'),{target:{value:'manual'}});
    search();
    expect(await screen.findByText('每个账号最多保留 200 条记录。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button',{name:'加载更多记录'}));
    await waitFor(()=>expect(screen.getAllByRole('link',{name:/workbuddy/})).toHaveLength(2));
    expect(screen.queryByRole('button',{name:'加载更多记录'})).toBeNull();
    fireEvent.change(screen.getByLabelText('执行来源'),{target:{value:'scheduled'}});
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('reports busy and invalid dates without automatic retries or a false empty result',async()=>{
    const fetch=vi.fn(async()=>reply([],null,429));vi.stubGlobal('fetch',fetch);mount();
    fireEvent.change(screen.getByLabelText('起始日期（UTC）'),{target:{value:'2026-12-20'}});
    fireEvent.change(screen.getByLabelText('结束日期（UTC）'),{target:{value:'2026-12-19'}});
    search();expect(screen.getByRole('alert').textContent).toBe('请选择有效的 UTC 日期范围。');expect(fetch).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('结束日期（UTC）'),{target:{value:'2026-12-20'}});
    search();expect((await screen.findByRole('alert')).textContent).toBe('签到记录读取繁忙，请稍后重试。');
    expect(screen.queryByText('筛选范围内没有已保留的签到记录。')).toBeNull();expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('syncs plugin filter from pluginContext changes while permitting manual override',()=>{
    const {rerender}=render(<MemoryRouter initialEntries={['/channels/checkins']}><CheckinRetainedHistory plugins={['alpha','beta']} pluginContext="alpha" /></MemoryRouter>);
    const select=()=>screen.getByLabelText('插件') as HTMLSelectElement;
    expect(select().value).toBe('alpha');
    fireEvent.change(select(),{target:{value:'beta'}});
    expect(select().value).toBe('beta');
    rerender(<MemoryRouter initialEntries={['/channels/checkins']}><CheckinRetainedHistory plugins={['alpha','beta']} pluginContext="" /></MemoryRouter>);
    expect(select().value).toBe('');
  });
  it('discards late keyword results when the page-level plugin changes',async()=>{
    let resolveFirst!: (r:ReturnType<typeof reply>)=>void;
    const fetch=vi.fn().mockImplementationOnce(()=>new Promise(resolve=>{resolveFirst=resolve;}))
      .mockResolvedValueOnce(reply([],null));
    vi.stubGlobal('fetch',fetch);
    const ui=(pluginContext:string)=><MemoryRouter><CheckinRetainedHistory plugins={['alpha','beta']} pluginContext={pluginContext}/></MemoryRouter>;
    const {rerender}=render(ui('alpha'));
    fireEvent.change(screen.getByLabelText('搜索保留记录（账号名称或 ID、插件、结果、本地日期）'),{target:{value:'alpha'}});
    search();
    const oldSignal=fetch.mock.calls[0][1].signal as AbortSignal;
    rerender(ui('beta'));
    expect(oldSignal.aborted).toBe(true);
    await act(async()=>{resolveFirst(reply([event(2)],cursor));});
    expect(screen.queryByRole('list')).toBeNull();
    search();
    expect(await screen.findByText('筛选范围内没有已保留的签到记录。')).toBeTruthy();
    const query=new URL(String(fetch.mock.calls[1][0]),'http://localhost').searchParams;
    expect(query.get('plugin_id')).toBe('beta');
    expect(query.has('before_account_id')).toBe(false);
  });
  it('reacts to viewport matchMedia changes via useSyncExternalStore',()=>{
    let matches=false;
    const listeners=new Set<()=>void>();
    vi.stubGlobal('matchMedia',()=>({
      get matches(){return matches;},
      addEventListener:(_:string,cb:()=>void)=>listeners.add(cb),
      removeEventListener:(_:string,cb:()=>void)=>listeners.delete(cb),
    }));
    render(<MemoryRouter initialEntries={['/channels/checkins']}><CheckinRetainedHistory plugins={['alpha']} /></MemoryRouter>);
    expect(screen.queryByRole('button',{name:/筛选/})).toBeNull();
    act(()=>{
      matches=true;
      listeners.forEach(cb=>cb());
    });
    expect(screen.getByRole('button',{name:/筛选/})).toBeTruthy();
  });
});
