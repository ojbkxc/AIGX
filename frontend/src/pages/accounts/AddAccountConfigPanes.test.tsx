import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import AddAccountConfigPanes from './AddAccountConfigPanes';
import type { Account } from './types';

afterEach(cleanup);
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
