import {cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,expect,it,vi} from 'vitest';
import AccountSettingsDialog from './AccountSettingsDialog';
import {getAccountDetailReadings} from './api';
import {usageWindowsOf} from './AccountSettingsPanes';
import type {Account} from './types';
vi.mock('./AccountUsageDetail',()=>({default:()=> <div>usage-detail-fixture</div>}));
vi.mock('./api',()=>({
  getAccountDetailReadings:vi.fn().mockResolvedValue({usage:null,bodyPhases:[],usageFields:null}),
  accountRpmPolicy:vi.fn(),accountUsageSchedule:vi.fn(),failureStatus:()=>undefined,
}));
afterEach(()=>{cleanup();vi.clearAllMocks();});
const account={id:'00000000-0000-4000-8000-000000000001', provider:'test',revision:1,generation:2,tenant_id:'own',status:'active',
  credential:{present:false},source_lock:{id:'example',version:'1',archive_sha256:'fixed'},pre_enroll_account_id:'catalog'} as Account;
/** A2A accounts-settings-dialog 的分组：基本信息 / 凭据 / 查询 / 限流 / 代理 / 提供商，外加用量窗口与导出。 */
const TABS=['概览','凭据','查询','提供商','代理','限流','用量窗口','导出'] as const;
function show(status:Account['status']='active', groups:string[]=[]) {
  const props={account:{...account,status},pending:false,groups,onSaveSettings:vi.fn(),onClose:vi.fn(),onRevoke:vi.fn(),onLogin:vi.fn(),onRenew:vi.fn(),onLinkCatalog:vi.fn()};
  render(<MemoryRouter><AccountSettingsDialog {...props}/></MemoryRouter>);return props;
}
it('exposes every A2A settings group as an accessible tab with roving keyboard navigation',()=>{
  show();
  const tabs=screen.getAllByRole('tab');
  expect(tabs.map(tab=>tab.textContent)).toEqual([...TABS]);
  expect(screen.queryByText('usage-detail-fixture')).toBeNull();
  fireEvent.keyDown(screen.getByRole('tab',{name:'概览'}),{key:'ArrowRight'});
  expect(document.activeElement).toBe(screen.getByRole('tab',{name:'凭据'}));
  const actions=screen.getByRole('tabpanel',{name:'凭据'});
  fireEvent.click(within(actions).getByRole('button',{name:'续期'}));
  fireEvent.keyDown(document.activeElement!,{key:'ArrowRight'});
  expect(screen.getByText('usage-detail-fixture')).toBeTruthy();
  // 末尾标签的 ←/→ 环绕
  fireEvent.click(screen.getByRole('tab',{name:'导出'}));
  fireEvent.keyDown(screen.getByRole('tab',{name:'导出'}),{key:'ArrowRight'});
  expect(document.activeElement).toBe(screen.getByRole('tab',{name:'概览'}));
  fireEvent.keyDown(document.activeElement!,{key:'ArrowLeft'});
  expect(document.activeElement).toBe(screen.getByRole('tab',{name:'导出'}));
});

it('keeps AIGX-only provider facts inside the provider pane',()=>{
  const p=show();
  fireEvent.click(screen.getByRole('tab',{name:'凭据'}));
  const actions=screen.getByRole('tabpanel',{name:'凭据'});
  fireEvent.click(within(actions).getByRole('button',{name:'续期'}));
  expect(p.onRenew).toHaveBeenCalledWith(p.account);
  fireEvent.click(screen.getByRole('tab',{name:'提供商'}));
  expect(screen.queryByText('usage-detail-fixture')).toBeNull();
  const provider=screen.getByRole('tabpanel',{name:'提供商'});
  expect(within(provider).getByRole('link',{name:'管理网络代理池'}).getAttribute('href')).toBe('/routing?tab=proxy');
  expect(within(provider).getByText(/无法验证此账号是否经过指定代理/)).toBeTruthy();
  expect(within(provider).getByRole('link',{name:'查看审核模型'}).getAttribute('href')).toContain('account=catalog');
});

it('exposes the real native RPM editor on the limiter tab without pretending other limits are supported',()=>{
  show();
  fireEvent.click(screen.getByRole('tab',{name:'代理'}));
  const proxy=screen.getByRole('tabpanel',{name:'代理'});
  expect(within(proxy).getByText('尚未支持')).toBeTruthy();
  expect(within(proxy).getByText(/当前后端没有账号级代理字段/)).toBeTruthy();
  expect(within(proxy).getByText(/example@1/)).toBeTruthy();
  // 只读页里不能有保存/连接之类的写操作按钮
  expect(within(proxy).queryAllByRole('button',{name:/保存|连接|应用/})).toHaveLength(0);

  fireEvent.click(screen.getByRole('tab',{name:'限流'}));
  const limiter=screen.getByRole('tabpanel',{name:'限流'});
  expect(within(limiter).getByText(/尚无保存接口/)).toBeTruthy();
  expect(within(limiter).getByRole('button',{name:'读取 RPM 策略'})).toBeTruthy();

  fireEvent.click(screen.getByRole('tab',{name:'导出'}));
  const exported=screen.getByRole('tabpanel',{name:'导出'});
  expect(within(exported).getByText(/可用：导出单个账号文件/)).toBeTruthy();
  expect(within(exported).getByText(/可用：查看服务端保存的凭据明文/)).toBeTruthy();
  // 导出页的按钮由页面回调驱动；未传回调时禁用（不摆假控件）
  expect((within(exported).getByRole('button',{name:'导出账号'}) as HTMLButtonElement).disabled).toBe(true);
  expect((within(exported).getByRole('button',{name:'查看凭据'}) as HTMLButtonElement).disabled).toBe(true);
});

it('reads the saved reading only when the usage-window pane opens and shows the real fields',async()=>{
  const readings=vi.mocked(getAccountDetailReadings);
  readings.mockResolvedValue({usage:null,bodyPhases:[],usageFields:{balance:42.5,used:'7',unit:'USD',remaining:null}});
  show();
  expect(readings).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('tab',{name:'用量窗口'}));
  await waitFor(()=>expect(readings).toHaveBeenCalledTimes(1));
  const pane=screen.getByRole('tabpanel',{name:'用量窗口'});
  expect(await within(pane).findByText('42.5')).toBeTruthy();
  expect(within(pane).getByText('7')).toBeTruthy();
  expect(within(pane).getByText('USD')).toBeTruthy();
  // null 的字段不显示（不当 0）
  expect(within(pane).queryByText('剩余')).toBeNull();
});

it('distinguishes a failed saved-reading fetch from absence and retries locally',async()=>{
  const readings=vi.mocked(getAccountDetailReadings);
  readings.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({usage:null,bodyPhases:[],usageFields:{balance:0}});
  show();
  fireEvent.click(screen.getByRole('tab',{name:'用量窗口'}));
  const pane=within(screen.getByRole('tabpanel',{name:'用量窗口'}));
  expect(await pane.findByRole('alert')).toBeTruthy();
  expect(pane.queryByText(/还没有该账号的额度读数/)).toBeNull();
  fireEvent.click(pane.getByRole('button',{name:'重新读取'}));
  expect(await pane.findByText('0')).toBeTruthy();
  expect(readings).toHaveBeenCalledTimes(2);
});

it('says no reading exists instead of inventing window numbers',async()=>{
  vi.mocked(getAccountDetailReadings).mockResolvedValue({usage:null,bodyPhases:[],usageFields:null});
  show();
  fireEvent.click(screen.getByRole('tab',{name:'用量窗口'}));
  const pane=screen.getByRole('tabpanel',{name:'用量窗口'});
  expect(await within(pane).findByText(/还没有该账号的额度读数/)).toBeTruthy();
});

it('maps only the额度 fields the backend actually returned',()=>{
  const translate=(key:string)=>key;
  expect(usageWindowsOf(undefined,translate)).toEqual([]);
  expect(usageWindowsOf({},translate)).toEqual([]);
  expect(usageWindowsOf({balance:'12',used:'3',unit:'USD'},translate)).toEqual([
    {key:'balance',label:'余额',value:'12'},
    {key:'used',label:'已用',value:'3'},
  ]);
  // 非数字/坏形状一律跳过，不补 0
  expect(usageWindowsOf({balance:'n/a',used:null,limit:Infinity},translate)).toEqual([]);
});

it('offers delete in the credential pane only when wired, next to revoke',()=>{
  const onDelete=vi.fn();
  const props={account:{...account,status:'revoked' as const},pending:false,groups:[],onSaveSettings:vi.fn(),onClose:vi.fn(),onRevoke:vi.fn(),onDelete,onLogin:vi.fn(),onRenew:vi.fn(),onLinkCatalog:vi.fn()};
  render(<MemoryRouter><AccountSettingsDialog {...props}/></MemoryRouter>);
  fireEvent.click(screen.getByRole('tab',{name:'凭据'}));
  const panel=screen.getByRole('tabpanel',{name:'凭据'});
  // 已撤销的账号没有「撤销上游账号」，但仍可物理删除（清理残留记录）
  expect(within(panel).queryByRole('button',{name:'撤销上游账号'})).toBeNull();
  const del=within(panel).getByRole('button',{name:'删除账号'});
  expect(del.getAttribute('title')).toContain('不可恢复');
  fireEvent.click(del);
  expect(onDelete).toHaveBeenCalledWith(props.account);
});

it('preserves unsaved basic inputs across panes and blocks credential changes until saved',()=>{
  const p=show('active');
  const input=screen.getByPlaceholderText('例如：主力 / 备用');
  fireEvent.change(input,{target:{value:'draft'}});
  fireEvent.click(screen.getByRole('tab',{name:'凭据'}));
  expect((screen.getByRole('button',{name:'登录'}) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('button',{name:'续期'}) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('tab',{name:'概览'}));
  expect((input as HTMLInputElement).value).toBe('draft');
  fireEvent.click(screen.getAllByRole('button',{name:'关闭'}).slice(-1)[0]!);
  expect(p.onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'放弃修改'}));
  expect(p.onClose).toHaveBeenCalledOnce();
});

it('shows dirty-state inline hint on the panes that can act and scopes the group datalist id',()=>{
  show('active',['主力','备用']);
  const groupInput=screen.getByPlaceholderText('例如：主力 / 备用') as HTMLInputElement;
  const listId=groupInput.getAttribute('list');
  expect(listId).toBeTruthy();
  expect(listId).not.toBe('pa-group-options');
  expect(document.getElementById(listId!)?.tagName).toBe('DATALIST');
  fireEvent.change(groupInput,{target:{value:'临时'}});
  for(const tab of ['凭据','查询','提供商'] as const){
    fireEvent.click(screen.getByRole('tab',{name:tab}));
    const panel=screen.getByRole('tabpanel',{name:tab});
    expect(within(panel).getByText('概览页有未保存修改，请先保存或放弃后再执行此操作。')).toBeTruthy();
  }
});

it('submits a single scoped save intent when metadata and status both change',()=>{
  const p=show();
  fireEvent.change(screen.getByPlaceholderText('例如：主力 / 备用'),{target:{value:'  Main  '}});
  fireEvent.click(screen.getByRole('switch'));
  fireEvent.click(screen.getByRole('button',{name:'保存账号信息'}));
  expect(p.onSaveSettings).toHaveBeenCalledOnce();
  expect(p.onSaveSettings).toHaveBeenCalledWith(p.account,'','Main',false);
});
it('does not offer metadata changes or credential renewal for a revoked account',()=>{
  show('revoked');
  expect((screen.getByPlaceholderText('例如：主力 / 备用') as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('tab',{name:'凭据'}));
  expect(screen.queryByRole('button',{name:'登录'})).toBeNull();
  expect(screen.queryByRole('button',{name:'续期'})).toBeNull();
});

it('opens overlapping daily and weekly windows without treating them as a combined balance or issuing another query',async()=>{
  vi.mocked(getAccountDetailReadings).mockResolvedValue({usage:null,bodyPhases:[],usageFields:{windows:[
    {window:'daily',remaining:0,unit:'credits',label:'private token'},
    {window:'weekly',remainingPercent:74.5,resetsAt:1800000000000},
    {window:'weekly',remainingPercent:140,private:'bad'},
  ]}});
  show();
  fireEvent.click(screen.getByRole('tab',{name:'用量窗口'}));
  const panel=within(screen.getByRole('tabpanel',{name:'用量窗口'}));
  const windows=await panel.findByRole('list',{name:'用量窗口'});
  expect(within(windows).getAllByRole('listitem')).toHaveLength(2);
  expect(within(windows).getByText('0 credits')).toBeTruthy();
  expect(within(windows).getByText('74.5%')).toBeTruthy();
  expect(windows.querySelector('time')?.dateTime).toBe(new Date(1800000000000).toISOString());
  expect(windows.textContent).not.toMatch(/private|140|余额/);
});
