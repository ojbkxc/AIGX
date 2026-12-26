import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AccountRpmPolicy from './AccountRpmPolicy';
import { accountRpmPolicy, failureStatus } from './api';
import type {Account} from './types';
vi.mock('./api',()=>({accountRpmPolicy:vi.fn(),failureStatus:vi.fn((e:{status?:number})=>e.status)}));
vi.mock('react-i18next',()=>({useTranslation:()=>({t:(s:string)=>s})}));
const acct={id:'00000000-0000-4000-8000-000000000001',revision:4,pre_enroll_account_id:'verified'} as Account;
const policy={policy_revision:2,max_rpm:0,storage_supports_enable:true};
const btn=(s:string)=>screen.getByRole('button',{name:s});
afterEach(()=>{cleanup();vi.clearAllMocks();});
describe('scoped RPM policy',()=>{
  it('does not fetch implicitly; requires preview and explicit confirmation with both versions',async()=>{
    const request=vi.mocked(accountRpmPolicy);request.mockResolvedValueOnce(policy).mockResolvedValueOnce({...policy,policy_revision:3,max_rpm:120});
    render(<AccountRpmPolicy account={acct} disabled={false} onSaving={vi.fn()}/>);
    expect(request).not.toHaveBeenCalled();fireEvent.click(btn('读取 RPM 策略'));
    const input=await screen.findByRole('spinbutton');fireEvent.change(input,{target:{value:'601'}});
    expect((btn('预览 RPM 变更') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input,{target:{value:'120'}});fireEvent.click(btn('预览 RPM 变更'));
    expect(request).toHaveBeenCalledTimes(1);fireEvent.click(btn('确认 RPM 变更'));
    await screen.findByText('服务端已确认 RPM 策略。');
    expect(request.mock.calls[1].slice(1)).toEqual([acct.id,{expected_account_revision:4,expected_policy_revision:2,max_rpm:120}]);
  });
  it('allows disabling only on unsupported storage; conflicts invalidate the draft and never replay',async()=>{
    const request=vi.mocked(accountRpmPolicy);request.mockResolvedValueOnce({...policy,storage_supports_enable:false,max_rpm:60}).mockRejectedValueOnce({status:409});
    render(<AccountRpmPolicy account={acct} disabled={false} onSaving={vi.fn()}/>);
    fireEvent.click(btn('读取 RPM 策略'));const input=await screen.findByRole('spinbutton');
    fireEvent.change(input,{target:{value:'30'}});expect((btn('预览 RPM 变更') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input,{target:{value:'0'}});fireEvent.click(btn('预览 RPM 变更'));fireEvent.click(btn('确认 RPM 变更'));
    await screen.findByText('账号未关联或策略已变化。请刷新账号并重新核对。');
    expect(screen.queryByRole('spinbutton')).toBeNull();expect(request).toHaveBeenCalledTimes(2);
  });
  it('no linked account means no controls; unavailable endpoints offer no write',async()=>{
    const request=vi.mocked(accountRpmPolicy);request.mockRejectedValueOnce({status:404});
    const props={disabled:false,onSaving:vi.fn()};
    const {rerender}=render(<AccountRpmPolicy {...props} account={{...acct,pre_enroll_account_id:undefined}}/>);
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<AccountRpmPolicy {...props} account={acct}/>);fireEvent.click(btn('读取 RPM 策略'));
    await waitFor(()=>expect(failureStatus).toHaveBeenCalled());
    expect(screen.queryByRole('spinbutton')).toBeNull();expect(screen.getByText('当前部署不支持此 RPM 策略。')).toBeTruthy();
  });
});
it('shows a scoped window snapshot, including zero and over-cap, and never presents missing data as zero',async()=>{
  const checkedAt=1700000000000;
  const request=vi.mocked(accountRpmPolicy);const enabled={...policy,max_rpm:2};
  request.mockResolvedValueOnce({...enabled,observation:{checkedAt,counted:3}})
    .mockResolvedValueOnce({...enabled,observation:{checkedAt,counted:0}}).mockResolvedValueOnce(enabled);
  render(<AccountRpmPolicy account={acct} disabled={false} onSaving={vi.fn()}/>);
  fireEvent.click(btn('读取 RPM 策略'));await screen.findByText('3 / 2');
  expect(screen.getByText('读取时已达本地上限')).toBeTruthy();
  expect(document.querySelector('time')?.dateTime).toBe(new Date(checkedAt).toISOString());
  fireEvent.click(btn('读取 RPM 策略'));await screen.findByText('0 / 2');
  expect(screen.queryByText('读取时已达本地上限')).toBeNull();
  fireEvent.click(btn('读取 RPM 策略'));await screen.findByText('没有可验证的尝试次数读数。');
  expect(screen.queryByText('0 / 2')).toBeNull();
  expect(request.mock.calls.every(call=>call[2]===undefined)).toBe(true);
});

it('requires a new read/preview when the target changes, even for equal revisions',async()=>{
  const request=vi.mocked(accountRpmPolicy);request.mockResolvedValue(policy);
  const props={disabled:false,onSaving:vi.fn()};
  const {rerender}=render(<AccountRpmPolicy account={acct} {...props}/>);
  fireEvent.click(btn('读取 RPM 策略'));
  fireEvent.change(await screen.findByRole('spinbutton'),{target:{value:'100'}});
  fireEvent.click(btn('预览 RPM 变更'));expect(btn('确认 RPM 变更')).toBeTruthy();
  const other={...acct,id:'00000000-0000-4000-8000-000000000002',status:'revoked'} as Account;
  rerender(<AccountRpmPolicy account={other} {...props}/>);
  expect(screen.queryByRole('spinbutton')).toBeNull();
  expect(screen.queryByRole('button',{name:'确认 RPM 变更'})).toBeNull();
  fireEvent.click(btn('读取 RPM 策略'));
  expect((await screen.findByRole('spinbutton') as HTMLInputElement).disabled).toBe(true);
  expect(request.mock.calls.map(call=>call.slice(1))).toEqual([[acct.id,undefined],[other.id,undefined]]);
});

it('invalidates the draft on an unverifiable receipt without reporting a successful write', async()=>{
  const request=vi.mocked(accountRpmPolicy);
  request.mockResolvedValueOnce(policy).mockRejectedValueOnce(new Error('Invalid RPM policy receipt'));
  render(<AccountRpmPolicy account={acct} disabled={false} onSaving={vi.fn()}/>);
  fireEvent.click(btn('读取 RPM 策略'));
  fireEvent.change(await screen.findByRole('spinbutton'),{target:{value:'100'}});
  fireEvent.click(btn('预览 RPM 变更'));fireEvent.click(btn('确认 RPM 变更'));
  await screen.findByText('无法核实此账号的 RPM 策略回执。请重新读取，不会自动重试。');
  expect(screen.queryByRole('spinbutton')).toBeNull();
  expect(screen.queryByText('服务端已确认 RPM 策略。')).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
});
