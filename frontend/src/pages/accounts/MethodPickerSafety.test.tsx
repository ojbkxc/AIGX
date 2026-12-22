import {cleanup, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import LoginPanel from './LoginPanel';
import type {LoginMethodInfo} from './types';

const methods: LoginMethodInfo[] = [0,1].map(method_index => ({
  method_index, kind:'api', label:'Method '+method_index, prompts:[{
    key:'key', label:'Fixture value', placeholder:'', secret:true, optional:false,
  }],
}));
afterEach(cleanup);
it('clears transient fields on method, account, revision and submit; never submits while empty', () => {
  const onImport=vi.fn();
  const panel = (id:string, revision:number) => <LoginPanel accountId={id} session={null}
    state={{kind:'picking',accountId:id,revision,generation:1,methods}}
    disabled={false} onImport={onImport} onStart={vi.fn()} onStep={vi.fn()} onCancel={vi.fn()} onClose={vi.fn()}/>;
  const {rerender} = render(panel('a',1));
  const field = () => screen.getByLabelText(/Fixture value/) as HTMLInputElement;
  const submit = () => screen.getByRole('button',{name:'导入凭据'}) as HTMLButtonElement;
  expect(submit().disabled).toBe(true);
  fireEvent.change(field(),{target:{value:'fixture-a'}});
  fireEvent.change(screen.getByRole('combobox'),{target:{value:'1'}});
  expect(field().value).toBe('');
  fireEvent.change(field(),{target:{value:'fixture-b'}});
  rerender(panel('b',1)); expect(field().value).toBe('');
  fireEvent.change(field(),{target:{value:'fixture-c'}});
  rerender(panel('b',2)); expect(field().value).toBe('');
  fireEvent.change(field(),{target:{value:'user-entered-fixture'}});
  fireEvent.click(submit());
  expect(onImport).toHaveBeenCalledTimes(1);
  expect(onImport).toHaveBeenCalledWith('b',methods[0],{key:'user-entered-fixture'});
  expect(field().value).toBe(''); expect(submit().disabled).toBe(true);
});

it('hides and drops enterprise-only values when switching to personal login', () => {
  const fields: LoginMethodInfo[] = [{ method_index:0,kind:'oauth',label:'Login',prompts:[
    {key:'loginMethod',label:'Account type',secret:false,optional:false,placeholder:'',options:[
      {value:'personal',label:'Personal'},{value:'enterprise',label:'Enterprise'}]},
    {key:'org',label:'Enterprise field',secret:true,optional:false,placeholder:'',
      when:{key:'loginMethod',op:'eq',value:'enterprise'}},
  ]}];
  const onStart=vi.fn();
  render(<LoginPanel accountId="scope" session={null} state={{kind:'picking',accountId:'scope',revision:1,generation:1,methods:fields}}
    disabled={false} onImport={vi.fn()} onStart={onStart} onStep={vi.fn()} onCancel={vi.fn()} onClose={vi.fn()}/>);
  const change=(value:string)=>fireEvent.change(screen.getByLabelText('Account type'),{target:{value}});
  const button=()=>screen.getByRole('button',{name:'开始登录'}) as HTMLButtonElement;
  expect(screen.queryByLabelText(/Enterprise field/)).toBeNull(); expect(button().disabled).toBe(false);
  change('enterprise'); expect(button().disabled).toBe(true);
  fireEvent.change(screen.getByLabelText(/Enterprise field/),{target:{value:'fixture-enterprise'}});
  expect(button().disabled).toBe(false);
  change('personal'); change('enterprise');
  expect((screen.getByLabelText(/Enterprise field/) as HTMLInputElement).value).toBe('');
  change('personal'); fireEvent.click(button());
  expect(onStart).toHaveBeenCalledWith('scope',fields[0],{loginMethod:'personal'});
});
