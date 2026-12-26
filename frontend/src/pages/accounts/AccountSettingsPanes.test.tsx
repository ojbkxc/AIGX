import {cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach,expect,it,vi} from 'vitest';
import AccountSettingsDialog from './AccountSettingsDialog';
import {getAccountDetailReadings,getSharedConnection,readCatalogSummary} from './api';
import {usageWindowsOf} from './AccountSettingsPanes';
import type {Account} from './types';
vi.mock('./AccountUsageDetail',()=>({default:()=> <div>usage-detail-fixture</div>}));
vi.mock('./api',()=>({
  getSharedConnection:vi.fn(), getAccountDetailReadings:vi.fn().mockResolvedValue({usage:null,bodyPhases:[],usageFields:null}),
  accountRpmPolicy:vi.fn(),accountUsageSchedule:vi.fn(),failureStatus:()=>undefined,
  readCatalogSummary:vi.fn().mockResolvedValue({models:2}),
}));
afterEach(()=>{cleanup();vi.clearAllMocks();});
const account={id:'id', provider:'test',revision:1,generation:2,tenant_id:'own',status:'active',
  credential:{present:false},source_lock:{id:'example',version:'1',archive_sha256:'fixed'},pre_enroll_account_id:'catalog'} as Account;
/** 页签顺序对齐 A2A 基本信息/网络/限流/限制器/查询/凭据，并保留 AIGX 的提供商/用量窗口/导出。 */
const TABS=['基本信息','代理','限流','限制器','查询','凭据','提供商','用量窗口','导出'] as const;
function show(status:Account['status']='active', groups:string[]=[]) {
  const props={account:{...account,status},pending:false,groups,onSaveMeta:vi.fn(),onSaveSettings:vi.fn(),onClose:vi.fn(),onRevoke:vi.fn(),onLogin:vi.fn(),onRenew:vi.fn(),onLinkCatalog:vi.fn()};
  render(<MemoryRouter><AccountSettingsDialog {...props}/></MemoryRouter>);return props;
}
it('exposes every A2A settings group as an accessible tab with roving keyboard navigation',()=>{
  show();
  const tabs=screen.getAllByRole('tab');
  expect(tabs.map(tab=>tab.textContent)).toEqual([...TABS]);
  fireEvent.keyDown(screen.getByRole('tab',{name:'基本信息'}),{key:'ArrowRight'});
  expect(document.activeElement).toBe(screen.getByRole('tab',{name:'代理'}));
  fireEvent.click(screen.getByRole('tab',{name:'凭据'}));
  const actions=screen.getByRole('tabpanel',{name:'凭据'});
  fireEvent.click(within(actions).getByRole('button',{name:'续期'}));
  fireEvent.keyDown(screen.getByRole('tab',{name:'凭据'}),{key:'ArrowRight'});
  expect(document.activeElement).toBe(screen.getByRole('tab',{name:'提供商'}));
  // 末尾标签的 ←/→ 环绕
  fireEvent.click(screen.getByRole('tab',{name:'导出'}));
  fireEvent.keyDown(screen.getByRole('tab',{name:'导出'}),{key:'ArrowRight'});
  expect(document.activeElement).toBe(screen.getByRole('tab',{name:'基本信息'}));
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
  expect(within(provider).getAllByRole('link',{name:'查看审核模型'})[0].getAttribute('href')).toBe('/model-manage?tab=review&registry_account=id&tenant=own&provider=test&generation=2&catalog_account=catalog');
});

it('renders real proxy form, limiter rules editor and export controls instead of read-only placeholders',()=>{
  show();
  fireEvent.click(screen.getByRole('tab',{name:'代理'}));
  const proxy=screen.getByRole('tabpanel',{name:'代理'});
  expect(within(proxy).getByRole('radio',{name:'直连'})).toBeTruthy();
  expect(within(proxy).queryByText('尚未支持')).toBeNull();

  fireEvent.click(screen.getByRole('tab',{name:'限制器'}));
  const limiter=screen.getByRole('tabpanel',{name:'限制器'});
  expect(within(limiter).getByRole('button',{name:'添加限制器'})).toBeTruthy();

  fireEvent.click(screen.getByRole('tab',{name:'导出'}));
  const exported=screen.getByRole('tabpanel',{name:'导出'});
  expect(within(exported).getByText(/可用：导出单个账号文件/)).toBeTruthy();
  expect(within(exported).getByText(/可用：在「凭据」页查看并下载/)).toBeTruthy();
  // 默认弹窗内走真实 exportAccountFiles（mock 未提供时给出跳转凭据页的入口），绝不摆点了没反应的假控件
  expect(within(exported).getByRole('button',{name:'查看凭据'})).toBeTruthy();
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
  const props={account:{...account,status:'revoked' as const},pending:false,groups:[],onSaveMeta:vi.fn(),onClose:vi.fn(),onRevoke:vi.fn(),onDelete,onLogin:vi.fn(),onRenew:vi.fn(),onLinkCatalog:vi.fn()};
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

it('preserves unsaved basic inputs across panes; revoked account cannot use credential lifecycle',()=>{
  const p=show('revoked');
  const input=screen.getByPlaceholderText('例如：主力 / 备用');
  fireEvent.change(input,{target:{value:'draft'}});
  fireEvent.click(screen.getByRole('tab',{name:'凭据'}));
  expect(screen.queryByRole('button',{name:'登录'})).toBeNull();
  expect(screen.queryByRole('button',{name:'续期'})).toBeNull();
  fireEvent.click(screen.getByRole('tab',{name:'基本信息'}));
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
  expect(screen.getByRole('tab',{name:/基本信息/}).getAttribute('data-dirty')).toBe('true');
  for(const tab of ['凭据','查询','提供商'] as const){
    fireEvent.click(screen.getByRole('tab',{name:tab}));
    const panel=screen.getByRole('tabpanel',{name:tab});
    expect(within(panel).getByText('概览页有未保存修改，请先保存或放弃后再执行此操作。')).toBeTruthy();
  }
});
it('submits a single scoped save intent when metadata and status both change',()=>{
  const p=show();
  fireEvent.change(screen.getByPlaceholderText('例如：主力 / 备用'),{target:{value:'  Main  '}});
  fireEvent.click(screen.getAllByRole('switch')[0]);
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


it('reads the provider receipt only on request and projects validated fields for this account',async()=>{
  vi.mocked(readCatalogSummary).mockResolvedValueOnce({account_id:'catalog',catalog_revision:7,state:'approved',
    model_ids:['one'],approved_model_ids:['one'],approved_aliases:[],published:false,customer_visible:false,
    route_eligible:false,published_models:[],unexpected:'must-not-be-displayed'});
  show();
  fireEvent.click(screen.getByRole('tab',{name:'提供商'}));
  const summary=within(screen.getByRole('region',{name:'模型目录摘要'}));
  expect(readCatalogSummary).not.toHaveBeenCalled();
  const read=summary.getByRole('button',{name:'读取已保存的目录快照'});
  fireEvent.click(read);
  expect(await summary.findByText('7')).toBeTruthy();
  expect(summary.getByText('0')).toBeTruthy();
  expect(summary.queryByText(/must-not-be-displayed/)).toBeNull();
  vi.mocked(readCatalogSummary).mockResolvedValueOnce({account_id:'another',catalog_revision:9});
  fireEvent.click(read);
  expect(await summary.findByText('模型目录摘要读取失败（不影响账号设置保存）。')).toBeTruthy();
  expect(summary.queryByText('7')).toBeNull();
});

it('opens only the explicitly bound shared channel and guards a dirty draft',()=>{
  const p=show();
  fireEvent.click(screen.getByRole('tab',{name:'提供商'}));
  expect(screen.queryByRole('link',{name:'管理供应商'})).toBeNull();
  cleanup();
  render(<MemoryRouter><AccountSettingsDialog {...p} account={{...p.account,channel_id:'bound-channel'}} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('tab',{name:'提供商'}));
  expect(screen.queryByRole('link',{name:'管理供应商'})).toBeNull();
  fireEvent.click(screen.getByRole('tab',{name:'基本信息'}));
  fireEvent.change(screen.getByPlaceholderText('例如：主力 / 备用'),{target:{value:'pending'}});
  fireEvent.click(screen.getByRole('tab',{name:'提供商'}));
  expect(screen.queryByRole('link',{name:'管理供应商'})).toBeNull();
});

it('reads only the exact bound channel on demand, hides URL secrets and rejects a changed binding',async()=>{
  const p=show();
  cleanup();
  render(<MemoryRouter><AccountSettingsDialog {...p} account={{...p.account,channel_id:'bound-channel'}} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('tab',{name:'提供商'}));
  const channel=within(screen.getByRole('region',{name:'供应渠道'}));
  expect(getSharedConnection).not.toHaveBeenCalled();
  const connection={origin:'https://example.invalid',declared_protocol:'responses',configured_headers:2,
    configured_body_fields:0,body_mode:'default'};
  const data={channel_id:'bound-channel',account_id:account.id,tenant_id:account.tenant_id,provider:account.provider,
    revision:account.revision,generation:account.generation,tenant_bound_accounts:3,checked_at_ms:10000,channel_updated_at_ms:9000,connection};
  vi.mocked(getSharedConnection).mockResolvedValueOnce(data);
  fireEvent.click(channel.getByRole('button',{name:'读取配置'}));
  expect(await channel.findByText('https://example.invalid')).toBeTruthy();
  expect(channel.getByText('OpenAI Responses')).toBeTruthy();
  expect(channel.getByText('渠道记录更新时间').nextElementSibling?.querySelector('time')?.dateTime).toBe(new Date(9000).toISOString());
  expect(channel.getByText('已配置的附加请求头数').nextElementSibling?.textContent).toBe('2');
  expect(channel.getByText('已配置的附加请求体字段数').nextElementSibling?.textContent).toBe('0');
  expect(channel.queryByText('请求体合并方式')).toBeNull();
  const link=channel.getByRole('link',{name:'管理供应商'});
  expect(link.getAttribute('href')).toBe('/channels?channel_id=bound-channel');
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toContain('noopener');
  vi.mocked(getSharedConnection).mockResolvedValueOnce({...data,checked_at_ms:12000,channel_updated_at_ms:11000, connection:{...connection,origin:'https://updated.invalid',configured_body_fields:1,body_mode:'override'}});
  fireEvent.click(channel.getByRole('button',{name:'读取配置'}));
  expect(await channel.findByText('https://updated.invalid')).toBeTruthy();
  expect(channel.queryByText('https://example.invalid')).toBeNull();
  expect(channel.getByText('覆盖同名字段')).toBeTruthy();
  expect(channel.getByText('相较上次读取，此次可见配置或关联范围变化：')).toBeTruthy();
  expect(channel.getByText('渠道记录更新时间变化（也可能由运行记录更新引起）。')).toBeTruthy();
  expect(channel.getByRole('list').textContent).toContain('主机');
  expect(channel.getByRole('list').textContent).toContain('已配置的附加请求体字段数');
  expect(channel.getByText('本租户绑定此渠道的在册账号数').nextElementSibling?.textContent).toBe('3');
  expect(getSharedConnection).toHaveBeenCalledWith(expect.any(AbortSignal),account.id);
  vi.mocked(getSharedConnection).mockResolvedValueOnce({...data,provider:'different'});
  fireEvent.click(channel.getByRole('button',{name:'读取配置'}));
  expect(await channel.findByText('加载失败')).toBeTruthy();
  expect(channel.queryByText('https://updated.invalid')).toBeNull();
  expect(channel.queryByText('相较上次读取，此次可见配置或关联范围变化：')).toBeNull();
  expect(channel.queryByRole('link',{name:'管理供应商'})).toBeNull();
});

it('keeps saved-only RPM fields separate from native enforcement',()=>{
  show();
  fireEvent.click(screen.getByRole('tab',{name:'限流'}));
  const summary=screen.getByText('兼容配置（仅保存，不控制原生限流）');
  const details=summary.closest('details')!;
  expect(details.open).toBe(false);
  fireEvent.click(summary);
  expect(details.open).toBe(true);
  expect(within(details).getByText('此值不会使原生请求进入等待队列。')).toBeTruthy();
});
