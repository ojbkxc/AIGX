import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import RouteHistory from './PluginRouteHistory';
import { readRollbackImpact } from '../../api/pluginRouteNetwork';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t:(value:string) => value }) }));
afterEach(() => {cleanup();vi.unstubAllGlobals();});
const account={account_id:'account-A',role:'primary' as const,available:true,priority:3,weight:2};
const channel={channel_id:'channel',name:'Current',mode:'ordinary' as const,revision:3,accounts:[]};
const history={channel_id:'channel',current_revision:3,route_version:7,retention:8,revisions:[{revision:2,name:'Archived',mode:'ordinary' as const,accounts:[account]}]};
const impact={kind:'rollback_impact',scope:'plugin_routes_only',channel_id:'channel',base_channel_revision:3,base_route_version:7,
  impact_token:'c'.repeat(64),restored_from_revision:2,forced_unavailable:[{account_id:'account-A',reason:'account_revoked'}],
  changed_models:[{public_model:'alias',before_eligible_count:1,after_eligible_count:0,lost_last_eligible_plugin_route:true,candidates:[]}]};
const draft={expected_revision:3,expected_route_version:7,target_revision:2};
const newNetwork={route_version:8,runner_ready:true,channels:[{...channel,revision:4}],models:[]};
const response=(data:unknown,status=200)=>new Response(JSON.stringify({success:status===200,data}),{status});

async function exercise(status:number){
  const onSaved=vi.fn(),onReload=vi.fn();
  const fetcher=vi.fn(async (url:string,init?:RequestInit)=>{
    if(url.endsWith('/history') && init?.method==='GET') return response({history});
    if(url.endsWith('/rollback/preview') && init?.method==='POST') return response({impact});
    if(url.endsWith('/rollback') && init?.method==='POST') return response({network:newNetwork},status);
    throw new Error('Unexpected action');
  });
  vi.stubGlobal('fetch',fetcher);
  render(<RouteHistory channel={channel} routeVersion={7} labels={new Map([['account-A','Provider A']])} onClose={vi.fn()} onSaved={onSaved} onReload={onReload}/>);
  fireEvent.change(await screen.findByLabelText('选择历史版本'),{target:{value:'2'}});
  fireEvent.click(screen.getByRole('button',{name:'预演恢复影响'}));
  expect(await screen.findByText('以下账号会保持停用')).toBeTruthy();
  expect(screen.getByText('Provider A · 账号已撤销')).toBeTruthy();
  expect(screen.getByText('将失去最后一条可用插件线路')).toBeTruthy();
  expect(screen.getByText('恢复会创建新版本，不会恢复凭据或重新发布模型。')).toBeTruthy();
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual(draft);
  fireEvent.click(screen.getByRole('button',{name:'确认恢复并创建新版本'}));
  expect(JSON.parse(String(fetcher.mock.calls[2][1]?.body))).toEqual({...draft,expected_impact_token:'c'.repeat(64)});
  return {fetcher,onSaved,onReload};
}
describe('route rollback UI',()=>{
  it('previews separately, labels forced-unavailable accounts, then accepts a new revision',async()=>{
    const {onSaved}=await exercise(200);
    await vi.waitFor(()=>expect(onSaved).toHaveBeenCalledWith(newNetwork));
  });
  it('invalidates the receipt and never retries automatically after a 409',async()=>{
    const {fetcher,onSaved,onReload}=await exercise(409);
    await screen.findByText('配置已变化。请重新读取，再预演恢复。');
    expect(screen.queryByRole('button',{name:'确认恢复并创建新版本'})).toBeNull();
    expect(onSaved).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button',{name:'重新读取路由与版本记录'}));
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('refuses a generic route-impact token, a wrong target, or a foreign forced account',()=>{
    for (const change of [{kind:'draft_impact'},{restored_from_revision:1},
      {forced_unavailable:[{account_id:'different-account',reason:'account_revoked'}]}])
      expect(()=>readRollbackImpact({impact:{...impact,...change}},'channel',draft,history.revisions[0])).toThrow();
  });
});
