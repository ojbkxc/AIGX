import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CheckinActionStatus from './CheckinActionStatus';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key:string) => key }) }));
afterEach(cleanup);
const account = {account_id:'account A', plugin_id:'plugin', account_revision:2, account_active:true, plugin_version:'1.0', package_digest:'a'.repeat(64)};
const mode = {mode:'read_only_provider_activity_reference', account_active:true, plugin_id:'plugin', plugin_version:'1.0', archive_sha256:account.package_digest, customer_checkin_separate:true};
const daily = {manual_preview:'eligible',capability_evidence:'admin_recorded',schedule_configuration:'configured_disabled'};
const other = {independent_activity:{execution:'not_implemented',reference_evidence:'reference_only'}, reward_claim:{manual:'not_implemented',schedule:'not_implemented'}};
const response = (id = account.account_id, override = {}) => ({...mode,account_id:id,actions:{daily,...other},...override});
const toggle = () => fireEvent.click(screen.getByRole('button',{name:'账号操作状态（只读）'}));

describe('upstream provider account action evidence', () => {
  it('reads only after opening and keeps eligibility, schedules and rewards separate', async () => {
    const read=vi.fn(async () => response());
    render(<CheckinActionStatus account={account} read={read}/>);
    expect(read).not.toHaveBeenCalled();
    toggle();
    expect(await screen.findByText('符合本地预检条件')).toBeTruthy();
    expect(screen.getByText('已配置，未启用')).toBeTruthy();
    expect(screen.getAllByText('未接入')).toHaveLength(3);
    expect(screen.getByText('仅发布者资料，未验证执行')).toBeTruthy();
    expect(screen.queryByText('已确认签到成功')).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(expect.any(AbortSignal),'/api/plugins/checkins/accounts/account%20A/activity-capability');
    expect(within(screen.getByRole('region')).getAllByRole('button').map(x=>x.textContent)).toEqual(['重新读取']);
  });
  it.each([
    ['not_configured','未配置'],['not_available','不可用'],
    ['legacy_cron_enabled','已启用旧版 Cron 计划'],['calendar_window_enabled','已启用本地日期窗口'],
  ])('reports %s as configuration, not a run',async (cfg, expected) => {
    const read=vi.fn(async()=>response(account.account_id,{actions:{daily:{...daily,manual_preview:'already_claimed',schedule_configuration:cfg},...other}}));
    render(<CheckinActionStatus account={account} read={read}/>);toggle();
    expect(await screen.findByText(expected)).toBeTruthy();
    expect(screen.getByText('当日已有记录，不代表已签到成功')).toBeTruthy();
    expect(screen.queryByText('已确认签到成功')).toBeNull();
  });
  it('does not reuse stale evidence when switching accounts, even if a late read ignores abort', async () => {
    let resolveA: ((v: Record<string,unknown>) => void) | undefined;
    const read=vi.fn(async (_signal:AbortSignal, path:string)=>path.includes('account%20A') ?
      new Promise<Record<string,unknown>>(resolve=>{resolveA=resolve;}) : response('other',{account_active:false,actions:{...other,daily:{...daily,manual_preview:'account_inactive'}}}));
    const view=render(<CheckinActionStatus account={account} read={read}/>);toggle();
    view.rerender(<CheckinActionStatus account={{...account,account_id:'other',account_active:false}} read={read}/>);
    expect(await screen.findByText('账号已撤销')).toBeTruthy();
    await act(async()=>{resolveA?.(response());});
    expect(read.mock.calls[0][0].aborted).toBe(true);
    expect(screen.queryByText('符合本地预检条件')).toBeNull();
  });
  it.each([{account_id:'different'},{archive_sha256:'b'.repeat(64)},{plugin_version:'1.1'},{customer_checkin_separate:false}])('rejects a mismatched identity or mode',async wrong=>{
    render(<CheckinActionStatus account={account} read={async()=>response(account.account_id,wrong)}/>);toggle();
    expect((await screen.findByRole('alert')).textContent).toContain('不匹配');
    expect(screen.queryByText('符合本地预检条件')).toBeNull();
  });
  it('labels old servers without the action projection, without inferring unsupported rewards', async()=>{
    render(<CheckinActionStatus account={account} read={async()=>response(account.account_id,{actions:undefined})}/>);toggle();
    expect(await screen.findByText('服务器未提供此账号的操作状态。')).toBeTruthy();
    expect(screen.queryByText('未接入')).toBeNull();
  });
  it('keeps unknown enum or absent fields unknown; it never invents a capability',async()=>{
    const read=async()=>response(account.account_id,{actions:{daily:{...daily,manual_preview:'toString'},reward_claim:{manual:'not_implemented'}}});
    render(<CheckinActionStatus account={account} read={read}/>);toggle();
    expect(await screen.findByText('已配置，未启用')).toBeTruthy();
    expect(screen.getAllByText('未知状态')).toHaveLength(4);
    expect(screen.getAllByText('未接入')).toHaveLength(1);
  });
  it('handles forbidden and allows an explicit read-only retry without leaking server text',async()=>{
    const read=vi.fn().mockRejectedValueOnce(Object.assign(new Error('private error detail'),{status:403})).mockResolvedValueOnce(response());
    render(<CheckinActionStatus account={account} read={read}/>);toggle();
    expect(await screen.findByText('没有权限查看此账号的操作状态。')).toBeTruthy();
    expect(screen.queryByText('private error detail')).toBeNull();
    fireEvent.click(screen.getByRole('button',{name:'重新读取'}));
    await waitFor(()=>expect(screen.getByText('符合本地预检条件')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
  });
});
