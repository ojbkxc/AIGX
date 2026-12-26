import { cleanup, fireEvent, render, screen, waitFor, act } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import SelectedUsageQuery from './SelectedUsageQuery';
import { querySingleAccountUsage, type ProviderUsageItem } from './api';
import type { Account } from './types';

vi.mock('./api',()=>({querySingleAccountUsage:vi.fn()}));
vi.mock('react-i18next',()=>({useTranslation:()=>({t:(key:string)=>key})}));
afterEach(()=>{cleanup();vi.resetAllMocks();});
const a=(id:string,active=true)=>({id,label:id,provider:'Example',tenant_id:'test',generation:1,status:active?'active':'disabled',credential:{present:active}} as Account);
const receipt=(id:string):ProviderUsageItem=>({account_id:id,provider:'Example',supported:true,usage:{balance:12,unit:'USD',secret:'must-not-render'}});
const button=()=>screen.getByRole('button',{name:/查询所选账号余额/});
it('dispatches only eligible selected accounts and distinguishes success, unsupported, mismatched and failed receipts',async()=>{
  const query=vi.mocked(querySingleAccountUsage);
  query.mockResolvedValueOnce(receipt('a')).mockResolvedValueOnce({account_id:'b',provider:'Example',supported:false,reason:'provider_usage_query_unsupported'})
    .mockResolvedValueOnce(receipt('foreign')).mockRejectedValueOnce(new Error('must-not-render'));
  const busy=vi.fn();
  render(<SelectedUsageQuery accounts={[a('a'),a('off',false),a('b'),a('c'),a('d')]} disabled={false} onBusy={busy}/>);
  expect(query).not.toHaveBeenCalled();
  fireEvent.click(button());
  await waitFor(()=>expect(screen.getByRole('status').textContent).toContain('已完成 4/4'));
  expect(screen.getByRole('status').textContent).toMatch(/成功 1.*查询失败 2.*不支持 1/);
  expect(query.mock.calls.map(([,id])=>id)).toEqual(['a','b','c','d']);
  expect(document.body.textContent).not.toContain('must-not-render');
  expect(document.body.textContent).not.toContain('foreign');
  expect(busy.mock.calls.map(([b])=>b)).toEqual([true,false]);
});
it('stops queued work without claiming cancellation of the active query',async()=>{
  let finish!:(r:ProviderUsageItem)=>void;
  vi.mocked(querySingleAccountUsage).mockImplementationOnce(()=>new Promise(r=>{finish=r;}));
  render(<SelectedUsageQuery accounts={[a('a'),a('b')]} disabled={false} onBusy={vi.fn()}/>);
  fireEvent.click(button()); fireEvent.click(screen.getByRole('button',{name:'停止后续查询'}));
  expect(screen.getByRole('status').textContent).toContain('已发出的请求可能仍在运行');
  expect(vi.mocked(querySingleAccountUsage).mock.calls[0][0].aborted).toBe(false);
  await act(async()=>finish(receipt('a')));
  expect(screen.getByRole('status').textContent).toContain('已完成 1/2');
  expect(querySingleAccountUsage).toHaveBeenCalledTimes(1);
});
it('does not publish old balance details or queue another account when the visible selection changes', async()=>{
  let finish!:(r:ProviderUsageItem)=>void;
  const busy=vi.fn();
  vi.mocked(querySingleAccountUsage).mockImplementationOnce(()=>new Promise(r=>{finish=r;}));
  const {rerender}=render(<SelectedUsageQuery accounts={[a('a'),a('b')]} disabled={false} onBusy={busy}/>);
  fireEvent.click(button()); rerender(<SelectedUsageQuery accounts={[a('b')]} disabled={false} onBusy={busy}/>);
  await act(async()=>finish(receipt('a')));
  expect(querySingleAccountUsage).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).not.toContain('USD');
});
it('explicit retry targets only a matching failure receipt, keeps prior successes and never resubmits unknown outcomes',async()=>{
  const query=vi.mocked(querySingleAccountUsage);
  query.mockResolvedValueOnce(receipt('a'))
    .mockResolvedValueOnce({account_id:'b',provider:'Example',supported:false,reason:'timeout'})
    .mockResolvedValueOnce(receipt('wrong')).mockResolvedValueOnce(receipt('b'));
  render(<SelectedUsageQuery accounts={[a('a'),a('b'),a('c')]} disabled={false} onBusy={vi.fn()}/>);
  fireEvent.click(button());
  await waitFor(()=>expect(screen.getByRole('status').textContent).toContain('已完成 3/3'));
  fireEvent.click(screen.getByRole('checkbox',{name:'仅看查询失败'}));
  expect(screen.queryByText('USD',{exact:false,selector:'li'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:/只重查已确认失败的账号/}));
  await waitFor(()=>expect(screen.getByRole('status').textContent).toMatch(/成功 2.*查询失败 1/));
  expect(query.mock.calls.map(([,key])=>key)).toEqual(['a','b','c','b']);
  expect((screen.getByRole('button',{name:/只重查已确认失败的账号/}) as HTMLButtonElement).disabled).toBe(true);
});

it('uses the matching profile and hides its identity in an existing result when masking is enabled', async () => {
  const account = { ...a('exact-account-id'), label: '', display_profile: { nickname: 'Real selected profile' } };
  vi.mocked(querySingleAccountUsage).mockResolvedValueOnce(receipt(account.id));
  const props = { accounts: [account], ordinals: new Map([[account.id, 7]]), disabled: false, onBusy: vi.fn() };
  const view = render(<SelectedUsageQuery {...props} masked={false} />);
  fireEvent.click(button());
  await screen.findByText(account.id);
  expect(screen.getByRole('listitem').textContent).toContain('Real selected profile');
  view.rerender(<SelectedUsageQuery {...props} masked />);
  expect(screen.getByRole('listitem').textContent).toContain('•••• · #7');
  expect(screen.getByRole('listitem').textContent).not.toMatch(/Real selected profile|exact-account-id/);
  expect(querySingleAccountUsage).toHaveBeenCalledTimes(1);
});
