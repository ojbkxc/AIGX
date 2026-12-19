import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PluginAccountPreEnrollments from './PluginAccountPreEnrollments';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (value: string) => value }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const root = '/api/plugins/accounts/pre-enrollments';
const source = {
  id: 'agent2api-fixture', version: '1.0.0', target: 'wasm32-unknown-unknown',
  catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 62,
};
const account = { id: '00000000-0000-4000-8000-000000000001', instance_id: '00000000-0000-4000-8000-000000000002',
  revision: 1, status: 'pre_enrolled', source_lock: source, runtime_authorized: false };
const path = root + '/' + account.id + '/catalog';
const catalog = { instance_id: account.instance_id, account_id: account.id, account_revision: account.revision, source_lock: source,
  catalog_revision: 1, model_ids: ['account-source'], state: 'approved', approved_model_ids: ['account-source'],
  approved_aliases: [{alias:'public-alias',model_id:'account-source'}], origin: 'plugin_sync', sync_state:'fresh',sync_error:null,
  route_preflight:[],publication_blockers:[],published:false,customer_visible:false,route_eligible:false,route_version:2,published_models:[] };
const receipt = {account_id:account.id, account_revision:1, catalog_revision:1, method:'models.list', model_ids:['declared-only'],
  remote_refresh_verified:false,catalog_changed:false,error_code:null};
const reply = (data: object, status = 200) => ({ ok: status === 200, status, json: async () => ({success:true,data}) });
const expected = {expected_account_revision:1,expected_catalog_revision:1};
type Answer = ReturnType<typeof reply>;
function install(handler: (url: string, init?: RequestInit) => Answer | Promise<Answer>) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if(url === root && init?.method === 'GET') return reply({accounts:[account]});
    if(url === path && init?.method === 'GET') return reply({catalog});
    return handler(url,init);
  });
  vi.stubGlobal('fetch',fetch);
  return fetch;
}
async function open() {
  render(<PluginAccountPreEnrollments />);
  fireEvent.click(await screen.findByRole('button',{name:'模型草稿'}));
  return screen.findByRole('button',{name:'只读检查模型'});
}
function checkRefresh() {
  fireEvent.click(screen.getByRole('checkbox',{name:/从此账号同步/}));
  fireEvent.click(screen.getByRole('button',{name:'从远端刷新草稿'}));
}

describe('account-bound catalog methods',()=>{
  it('inspects only on click and does not import model IDs or overwrite unsaved aliases',async()=>{
    const fetch = install((url,init)=>{
      expect(url).toBe(path+'/inspect');expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual(expected);
      return reply({inspection:receipt});
    });
    const button=await open();expect(fetch).toHaveBeenCalledTimes(2);
    const aliases=screen.getByDisplayValue('public-alias => account-source') as HTMLTextAreaElement;
    fireEvent.change(aliases,{target:{value:'edited-alias => account-source'}});
    expect((screen.getByRole('checkbox',{name:/从此账号同步/}) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(await screen.findByText('declared-only')).toBeTruthy();
    expect(screen.getByDisplayValue('account-source')).toBeTruthy();
    expect(aliases.value).toBe('edited-alias => account-source');
    expect(fetch.mock.calls.map(([u])=>u)).toEqual([root,path,path+'/inspect']);
  });
  it.each([
    {account_id:'00000000-0000-4000-8000-000000000099'}, {account_revision:2}, {catalog_revision:2},
    {remote_refresh_verified:true}, {catalog_changed:true}, {model_ids:null,error_code:'secret-fixture-value'},
  ])('rejects a foreign/untrusted inspection without showing ids or raw error: %j',async(delta)=>{
    install(()=>reply({inspection:{...receipt,...delta}}));
    fireEvent.click(await open());
    expect(await screen.findByText('未取得可信的检查结果；草稿未修改。')).toBeTruthy();
    expect(screen.queryByText('declared-only')).toBeNull();expect(screen.queryByText(/secret-fixture-value/)).toBeNull();
    expect(screen.getByDisplayValue('public-alias => account-source')).toBeTruthy();
  });
  it('unchecks confirmation when changing dialect and accepts a real unchanged refresh revision',async()=>{
    const fetch=install((url,init)=>{expect(url).toBe(path+'/refresh');expect(JSON.parse(String(init?.body))).toEqual(expected);return reply({catalog});});
    await open();
    const confirm=screen.getByRole('checkbox',{name:/从此账号同步/}) as HTMLInputElement;
    fireEvent.click(confirm);
    fireEvent.change(screen.getByRole('combobox',{name:'同步方式'}),{target:{value:'sync'}});
    expect(confirm.checked).toBe(false);
    fireEvent.change(screen.getByRole('combobox',{name:'同步方式'}),{target:{value:'refresh'}});
    checkRefresh();await screen.findByText('已同步此账号的上游模型，请核对草稿。');
    expect(fetch.mock.calls.map(([u])=>u)).toEqual([root,path,path+'/refresh']);
    expect(screen.getByDisplayValue('public-alias => account-source')).toBeTruthy();
  });
  it.each([403,404,409])('never switches dialect or retries after HTTP %i; recover by an explicit GET',async(status)=>{
    const fetch=install(()=>reply({error:'secret-fixture-value'},status));
    await open();checkRefresh();
    await screen.findByText(status===403?'无权读取此账号的模型目录。请核对管理员权限后重新读取。':status===404?'此账号或所选目录操作不可用；未尝试其他方式。':'账号或草稿已变化，请重新核对；未自动重试。');
    expect(screen.queryByText(/secret-fixture-value/)).toBeNull();
    expect(screen.queryByDisplayValue('account-source')).toBeNull();
    expect(fetch.mock.calls.map(([u])=>u)).toEqual([root,path,path+'/refresh']);
    fireEvent.click(screen.getByRole('button',{name:'重新读取草稿'}));
    await screen.findByRole('button',{name:'只读检查模型'});
    expect(fetch.mock.calls.map(([u])=>u)).toEqual([root,path,path+'/refresh',path]);
    expect((screen.getByRole('checkbox',{name:/从此账号同步/}) as HTMLInputElement).checked).toBe(false);
  });
  it('drops a late inspection when closing the account editor',async()=>{
    let resolve!:(r:Answer)=>void;const fetch=install(()=>new Promise<Answer>(r=>{resolve=r;}));
    fireEvent.click(await open());
    fireEvent.click(screen.getByRole('button',{name:'收起模型草稿'}));
    fireEvent.click(screen.getByRole('button',{name:'模型草稿'}));
    await screen.findByRole('button',{name:'只读检查模型'});
    await act(async()=>{resolve(reply({inspection:receipt}));});
    expect(screen.queryByText('declared-only')).toBeNull();
    expect(fetch.mock.calls.map(([u])=>u)).toEqual([root,path,path+'/inspect',path]);
    expect(within(screen.getByRole('region',{name:'模型草稿'})).getByDisplayValue('account-source')).toBeTruthy();
  });
});
