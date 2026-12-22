import {cleanup,fireEvent,render,screen,within} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import AccountSettingsDialog from './AccountSettingsDialog';
import type {Account} from './types';
vi.mock('./AccountUsageDetail',()=>({default:()=> <div>usage-detail-fixture</div>}));
afterEach(cleanup);
const account={id:'id', provider:'test',revision:1,generation:2,tenant_id:'own',status:'active',
  credential:{present:false},source_lock:{id:'example',version:'1',archive_sha256:'fixed'},pre_enroll_account_id:'catalog'} as Account;
function show(status:Account['status']='active') {
  const props={account:{...account,status},pending:false,onSaveMeta:vi.fn(),onClose:vi.fn(),onRevoke:vi.fn(),onLogin:vi.fn(),onRenew:vi.fn(),onLinkCatalog:vi.fn()};
  render(<AccountSettingsDialog {...props}/>);return props;
}
it('provides scoped accessible tabs with keyboard navigation and mounts query only on demand',()=>{
  const p=show();
  expect(screen.getAllByRole('tab')).toHaveLength(4);
  expect(screen.queryByText('usage-detail-fixture')).toBeNull();
  const basic=screen.getByRole('tab',{name:'概览'});
  fireEvent.keyDown(basic,{key:'ArrowRight'});
  expect(document.activeElement).toBe(screen.getByRole('tab',{name:'凭据'}));
  const actions=screen.getByRole('tabpanel',{name:'凭据'});
  fireEvent.click(within(actions).getByRole('button',{name:'续期'}));
  expect(p.onRenew).toHaveBeenCalledWith(p.account);
  fireEvent.keyDown(document.activeElement!,{key:'ArrowRight'});
  expect(screen.getByText('usage-detail-fixture')).toBeTruthy();
  fireEvent.click(screen.getByRole('tab',{name:'提供商'}));
  expect(screen.queryByText('usage-detail-fixture')).toBeNull();
  expect(screen.getByRole('link',{name:'管理网络代理池'}).getAttribute('href')).toBe('/routing?tab=proxy');
  expect(screen.getByText(/无法验证此账号是否经过指定代理/)).toBeTruthy();
  expect(screen.getByRole('link',{name:'查看审核模型'}).getAttribute('href')).toContain('account=catalog');
});
it('preserves unsaved basic inputs across panes; revoked account cannot use credential lifecycle',()=>{
  const p=show('revoked');
  const input=screen.getByPlaceholderText('例如：主力 / 备用');
  fireEvent.change(input,{target:{value:'draft'}});
  fireEvent.click(screen.getByRole('tab',{name:'凭据'}));
  expect(screen.queryByRole('button',{name:'登录'})).toBeNull();
  expect(screen.queryByRole('button',{name:'续期'})).toBeNull();
  fireEvent.click(screen.getByRole('tab',{name:'概览'}));
  expect((input as HTMLInputElement).value).toBe('draft');
  fireEvent.click(screen.getAllByRole('button',{name:'关闭'}).slice(-1)[0]!);
  expect(p.onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'放弃修改'}));
  expect(p.onClose).toHaveBeenCalledOnce();
});
