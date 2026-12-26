import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import LoginPanel from '../LoginPanel';
import type { LoginMethodInfo, LoginMethodPrompt } from '../types';

afterEach(cleanup);
const token: LoginMethodPrompt = { key: 'token', label: 'Fixture secret', secret: true, optional: false, placeholder: '' };
const selector: LoginMethodPrompt = { key: 'region', label: 'Fixture region', optional: false, secret: false,
  placeholder: '', options: [{ value: 'us', label: 'US' }, { value: 'eu', label: 'EU' }] };
const dynamic: LoginMethodInfo = { method_index: 0, kind: 'api', label: 'Declared', dynamic_prompts: true, prompts: [selector, token] };
function mount(methods: LoginMethodInfo[], refresh?: (index: number, inputs: Record<string, string>) => Promise<LoginMethodPrompt[] | null>) {
  const onImport = vi.fn(), onImportFile = vi.fn();
  const view = render(<LoginPanel accountId="fixture" session={null}
    state={{kind:'picking', accountId:'fixture', revision:1, generation:1, methods}}
    disabled={false} onImport={onImport} onImportFile={onImportFile} onStart={vi.fn()} onStep={vi.fn()}
    onCancel={vi.fn()} onClose={vi.fn()} onRefreshPrompts={refresh}/>);
  return { view, onImport, onImportFile };
}
const submit = () => screen.getByRole('button', {name:'导入凭据'}) as HTMLButtonElement;
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

it('waits for this selector’s field receipt; ignores stale reads and never preflights a secret', async () => {
  const old = deferred<LoginMethodPrompt[]>(), fresh = deferred<LoginMethodPrompt[]>();
  const refresh = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  const { onImport } = mount([dynamic], refresh);
  fireEvent.change(screen.getByLabelText(/Fixture secret/), {target:{value:'fixture-secret'}});
  await waitFor(() => expect(refresh).toHaveBeenCalledWith(0, {region:'us'}));
  fireEvent.change(screen.getByLabelText('Fixture region'), {target:{value:'eu'}});
  await waitFor(() => expect(refresh).toHaveBeenCalledWith(0, {region:'eu'}));
  expect(submit().disabled).toBe(true);
  await act(async () => { fresh.resolve([selector, token]); });
  expect(submit().disabled).toBe(true);
  expect((screen.getByLabelText(/Fixture secret/) as HTMLInputElement).value).toBe('');
  fireEvent.change(screen.getByLabelText(/Fixture secret/), {target:{value:'fixture-secret'}});
  expect(submit().disabled).toBe(false);
  await act(async () => { old.resolve([{...token, key:'old',label:'Obsolete'}]); });
  expect(screen.queryByLabelText(/Obsolete/)).toBeNull();
  fireEvent.click(submit());
  expect(onImport).toHaveBeenCalledWith('fixture', expect.objectContaining({method_index:0}), {region:'eu', token:'fixture-secret'});
  expect(refresh.mock.calls).toEqual([[0,{region:'us'}],[0,{region:'eu'}]]);
});

it('retries failed/invalid schemas explicitly; empty fallback cannot authorize an empty form', async () => {
  const refresh = vi.fn().mockRejectedValueOnce(new Error('fixture failure')).mockResolvedValueOnce([])
    .mockResolvedValueOnce([{...token, key:'signal'}]).mockResolvedValueOnce([token]);
  const { onImport } = mount([{ ...dynamic, prompts:[token] }], refresh);
  fireEvent.change(screen.getByLabelText(/Fixture secret/), {target:{value:'local-only'}});
  for (let i = 0; i < 3; i++) {
    const retry = await screen.findByRole('button', {name:'重试读取方式'});
    expect(submit().disabled).toBe(true);
    fireEvent.click(submit());
    expect(onImport).not.toHaveBeenCalled();
    fireEvent.click(retry);
  }
  await waitFor(() => expect(submit().disabled).toBe(false));
  expect(refresh.mock.calls).toEqual(Array.from({length:4}, () => [0,{}]));
});

it('does not send a previous file after selecting an invalid file or a slow file from another method', async () => {
  const fileMethod: LoginMethodInfo = {method_index:0, kind:'api', label:'File', prompts:[token],
    file:{accept:'.txt', binary:false, field:'token', max_bytes:16}};
  const {view, onImport, onImportFile} = mount([fileMethod, {...fileMethod, method_index:1, label:'Second method'}]);
  const choose = (size:number, text:() => Promise<string>) =>
    fireEvent.change(view.container.querySelector('input[type=file]')!, { target:{files:[{name:'fixture.txt',size,text}]} });
  choose(5, async () => 'first');
  await waitFor(() => expect(submit().disabled).toBe(false));
  const slow = deferred<string>();
  choose(4, () => slow.promise);
  expect(submit().disabled).toBe(true);
  choose(17, async () => 'oversized');
  await act(async () => { slow.resolve('late'); });
  expect(submit().disabled).toBe(true);
  expect(screen.getByRole('alert')).toBeTruthy();
  fireEvent.click(submit());
  expect(onImportFile).not.toHaveBeenCalled(); expect(onImport).not.toHaveBeenCalled();
  const previous = deferred<string>();
  choose(4, () => previous.promise);
  fireEvent.change(screen.getByLabelText('登录方式'), {target:{value:'1'}});
  await act(async () => { previous.resolve('late'); });
  expect(submit().disabled).toBe(true);
  choose(5, async () => 'fresh');
  await waitFor(() => expect(submit().disabled).toBe(false));
  fireEvent.click(submit());
  expect(onImportFile).toHaveBeenCalledWith('fixture', expect.objectContaining({method_index:1}),
    {content:'fresh',fileName:'fixture.txt'}, {token:'fresh'});
  choose(5, async () => { throw new Error('private file name'); });
  await screen.findByRole('alert');
  expect(submit().disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', {name:'取消选择'}));
  fireEvent.change(screen.getByLabelText(/Fixture secret/), {target:{value:'manual'}});
  fireEvent.click(submit());
  expect(onImport).toHaveBeenCalledWith('fixture', expect.objectContaining({method_index:1}), {token:'manual'});
  expect(onImportFile).toHaveBeenCalledTimes(1);
});
