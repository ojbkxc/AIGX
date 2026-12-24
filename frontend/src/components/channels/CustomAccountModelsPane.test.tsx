import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import CustomAccountModelsPane, { draftModelRequest } from './CustomAccountModelsPane';

const mocks = vi.hoisted(() => ({ fetchChannelModels: vi.fn(), addChannel: vi.fn(), patchChannel: vi.fn() }));
vi.mock('../../api', () => ({ api: mocks }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });
const connection = { channelType: 'openai_compatible', baseUrl: 'https://example.invalid/v1', apiKey: 'fixture', noKey: false, hasOverrides: false };
function Harness({ config = connection }: { config?: typeof connection }) {
  const [selected, setSelected] = useState<string[]>([]);
  return <><CustomAccountModelsPane connection={config} selected={selected} onChange={setSelected} disabled={false}/>
    <output data-testid="selected">{JSON.stringify(selected)}</output></>;
}

it('adds and deduplicates manual IDs, searches and stages filtered choices without writing or fetching', () => {
  render(<Harness />);
  fireEvent.change(screen.getByLabelText('上游模型 ID'), {target:{ value:'alpha, ALPHA\nbeta' }});
  fireEvent.click(screen.getByRole('button', {name:'添加'}));
  expect(screen.getByTestId('selected').textContent).toBe('["alpha","beta"]');
  fireEvent.change(screen.getByRole('textbox', {name:'搜索模型'}), {target:{value:'alp'}});
  fireEvent.click(screen.getByRole('button', {name:'取消选中筛选结果'}));
  expect(screen.getByTestId('selected').textContent).toBe('["beta"]');
  expect((screen.getByRole('checkbox', {name:'alpha'}) as HTMLInputElement).checked).toBe(false);
  fireEvent.click(screen.getByRole('button', {name:'选中筛选结果'}));
  expect(screen.getByTestId('selected').textContent).toBe('["beta","alpha"]');
  expect(mocks.fetchChannelModels).not.toHaveBeenCalled();
  expect(mocks.addChannel).not.toHaveBeenCalled();
  expect(mocks.patchChannel).not.toHaveBeenCalled();
});
it('fetches only on request and stages no models until selected, without cleanup or a saved channel ID', async () => {
  mocks.fetchChannelModels.mockResolvedValue({success:true,data:{models:['One','Two','ONE']}});
  render(<Harness />);
  expect(mocks.fetchChannelModels).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'获取模型'}));
  await screen.findByRole('checkbox',{name:'One'});
  expect(mocks.fetchChannelModels).toHaveBeenCalledWith({channel_type:'openai_compatible',base_url:connection.baseUrl,api_key:'fixture',cleanup:false});
  expect(screen.getByTestId('selected').textContent).toBe('[]');
  fireEvent.click(screen.getByRole('checkbox',{name:'Two'}));
  expect(screen.getByTestId('selected').textContent).toBe('["Two"]');
});
it('ignores an old discovery result after connection changes and permits manual drafts', async () => {
  let complete: (result: unknown) => void = () => {};
  mocks.fetchChannelModels.mockImplementation(() => new Promise(resolve => {complete=resolve;}));
  const view = render(<Harness />);
  fireEvent.click(screen.getByRole('button',{name:'获取模型'}));
  view.rerender(<Harness config={{...connection, baseUrl:'https://other.invalid'}}/>);
  complete({success:true,data:{models:['stale']}});
  await waitFor(() => expect((screen.getByRole('button',{name:'获取模型'}) as HTMLButtonElement).disabled).toBe(false));
  expect(screen.queryByRole('checkbox',{name:'stale'})).toBeNull();
  fireEvent.change(screen.getByLabelText('上游模型 ID'), {target:{value:'local'}});
  fireEvent.click(screen.getByRole('button',{name:'添加'}));
  expect(screen.getByTestId('selected').textContent).toBe('["local"]');
});
it.each([
  {hasOverrides:true}, {noKey:true}, {apiKey:''}, {channelType:'vertex'},
  {baseUrl:'http://example.invalid'}, {baseUrl:'https://user:password@example.invalid'},
  {baseUrl:'https://example.invalid?key=sensitive'},
])('refuses an unrepresentable discovery connection: %o', patch => {
  expect(draftModelRequest({...connection,...patch})).toBeNull();
});
