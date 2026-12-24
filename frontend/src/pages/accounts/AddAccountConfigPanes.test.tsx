import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import AddAccountConfigPanes from './AddAccountConfigPanes';
import type { Account } from './types';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const account={id:'00000000-0000-4000-8000-000000000001',status:'pending_login',dispatch:{eligible:false},
  credential:{present:false}, pre_enroll_account_id:'00000000-0000-4000-8000-000000000002'} as Account;
function mount(row: Account|null) {
  return render(<AddAccountConfigPanes account={row} onSaving={()=>{}} disabled={false} models={<div>model-target</div>}>
    <input aria-label="draft" defaultValue=""/>
  </AddAccountConfigPanes>);
}
it('keeps created-account operations out of the pre-create form and preserves basic draft across navigation',()=>{
  mount(null);
  expect(screen.getAllByRole('tab')).toHaveLength(6);
  fireEvent.change(screen.getByRole('textbox',{name:'draft'}),{target:{value:'my draft'}});
  fireEvent.click(screen.getByRole('tab',{name:'查询设置'}));
  expect(screen.getByRole('tabpanel').textContent).toContain('创建账号后');
  expect(screen.queryByRole('button',{name:'读取查询计划'})).toBeNull();
  fireEvent.keyDown(screen.getByRole('tab',{name:'查询设置'}),{key:'Home'});
  expect((screen.getByRole('textbox',{name:'draft'}) as HTMLInputElement).value).toBe('my draft');
});
it('uses the receipt-bound model route; links to the existing network pool without a fake binding',()=>{
  mount(account);
  fireEvent.click(screen.getByRole('tab',{name:'转发行为'}));
  expect(screen.getByRole('link').getAttribute('href')).toBe('/routing?tab=plugins&account='+account.pre_enroll_account_id);
  fireEvent.click(screen.getByRole('tab',{name:'限流'}));
  expect(screen.getByRole('button',{name:'读取 RPM 策略'})).toBeTruthy();
  fireEvent.click(screen.getByRole('tab',{name:'网络'}));
  expect(screen.getByRole('link').getAttribute('href')).toBe('/routing?tab=proxy');
  expect(screen.queryByRole('combobox')).toBeNull();
});

it('reopening the created account limiter reads a fresh local receipt for that exact account, never an upstream call',async()=>{
  const id=account.id, url='/api/plugins/provider-accounts/'+id+'/rpm-policy';
  let count=0;
  const send=vi.fn(async()=>new Response(JSON.stringify({success:true,data:{
    account_id:id,policy_revision:3,max_rpm:10,storage_supports_enable:true,
    scope:'native_plugin_conversation_attempts',window_ms:60000,external_executor_when_enabled:'blocked',
    waiting_supported:false,window_observation:{checked_at_ms:1700000000000,counted_attempts:count++},
  }})));
  vi.stubGlobal('fetch',send);mount(account);
  for(const n of [0,1]){
    fireEvent.click(screen.getByRole('tab',{name:'限流'}));
    fireEvent.click(screen.getByRole('button',{name:'读取 RPM 策略'}));
    expect(await screen.findByText(n+' / 10')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab',{name:'基本设置'}));
  }
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenNthCalledWith(1,url,expect.objectContaining({method:'GET'}));
  expect(send).toHaveBeenNthCalledWith(2,url,expect.objectContaining({method:'GET'}));
});

it('mounts the model pane only after opening it and preserves its draft when changing tabs',()=>{
  render(<AddAccountConfigPanes account={null} onSaving={()=>{}} disabled={false}
    models={<input aria-label="model-draft" defaultValue=""/>}>
    <p>basic</p>
  </AddAccountConfigPanes>);
  expect(document.querySelector('[aria-label="model-draft"]')).toBeNull();
  fireEvent.click(screen.getByRole('tab',{name:'模型目录'}));
  fireEvent.change(screen.getByRole('textbox',{name:'model-draft'}),{target:{value:'fixture-model'}});
  fireEvent.click(screen.getByRole('tab',{name:'基本设置'}));
  expect(screen.queryByRole('textbox',{name:'model-draft'})).toBeNull();
  fireEvent.click(screen.getByRole('tab',{name:'模型目录'}));
  expect((screen.getByRole('textbox',{name:'model-draft'}) as HTMLInputElement).value).toBe('fixture-model');
});
