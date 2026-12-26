import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getProviderAccount, linkPrivateCatalog } from '../accounts/api';
import type { Account } from '../accounts/types';
import type { ModelRegistryRow } from '../../api/modelRegistryDirectory';
import ModelRegistryDirectory from './ModelRegistryDirectory';

vi.mock('react-i18next', () => ({useTranslation: () => ({t: (key: string) => key})}));
vi.mock('../accounts/api', () => ({getProviderAccount: vi.fn(), linkPrivateCatalog: vi.fn()}));

const id = '00000000-0000-4000-8000-000000000001';
const row: ModelRegistryRow = {provider_account_id:id, tenant_id:'first', provider:'chat', plugin_id:'demo',
  generation:2, revision:6, label:'Shared name', status:'active', binding_state:'unlinked', catalog_account_id:null};
const account: Account = {id, pre_enroll_account_id:null, provider:'chat', tenant_id:'first',
  source_lock:{id:'demo', version:'1.0.0', target:'wasm32-unknown-unknown', catalog_sha256:'a'.repeat(64),archive_sha256:'b'.repeat(64),archive_bytes:32},
  revision:6, generation:2, status:'active', credential:{present:true,version:2,updated_at_ms:1,expires_at_ms:null},
  dispatch:{eligible:true,reason:'eligible',tenant_id:'first',account_id:id,provider:'chat',generation:2},login_session:null,created_at_ms:1,updated_at_ms:1};

afterEach(() => {cleanup(); vi.resetAllMocks();});
function show() {
  const reload=vi.fn();
  render(<MemoryRouter><ModelRegistryDirectory rows={[row]} focused reload={reload}/></MemoryRouter>);
  return reload;
}
describe('registry private catalog linking', () => {
  it('finds a verified secondary email or nickname even when two accounts share a remark', () => {
    const second = '00000000-0000-4000-8000-000000000002';
    render(<MemoryRouter><ModelRegistryDirectory rows={[row, {...row, provider_account_id:second,
      display_profile:{name:'Example User', nickname:'Example Nick', email:'Second@example.test'}}]}
      focused={false} reload={vi.fn()}/></MemoryRouter>);
    const search = screen.getByRole('searchbox', {name:'搜索插件账号'});
    for (const query of ['second@example.test','example nick','Example User']) {
      fireEvent.change(search, {target:{value:query}});
      const links = screen.getAllByRole('link', {name:'Shared name'});
      expect(links).toHaveLength(1);
      expect(links[0].getAttribute('href')).toContain(second);
    }
    expect(getProviderAccount).not.toHaveBeenCalled();
  });

  it('only links the selected account on explicit confirmation, then reloads its projection', async () => {
    vi.mocked(getProviderAccount).mockResolvedValue(account);
    const reload=show(), button=screen.getByRole('button',{name:'创建并关联模型目录'});
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(getProviderAccount).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox')); fireEvent.click(button); fireEvent.click(button);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(getProviderAccount).toHaveBeenCalledWith(expect.any(AbortSignal),id);
    expect(linkPrivateCatalog).toHaveBeenCalledTimes(1);
    expect(linkPrivateCatalog).toHaveBeenCalledWith(expect.any(AbortSignal),account);
  });

  it.each([{tenant_id:'second'},{revision:7},{generation:3},{status:'revoked' as const},
    {source_lock:{...account.source_lock,id:'other'}}, {pre_enroll_account_id:'00000000-0000-4000-8000-000000000002'}])(
    'refuses a changed or already linked server account: %o', async patch => {
      vi.mocked(getProviderAccount).mockResolvedValue({...account,...patch});
      const reload=show();
      fireEvent.click(screen.getByRole('checkbox')); fireEvent.click(screen.getByRole('button',{name:'创建并关联模型目录'}));
      expect(await screen.findByRole('alert')).toBeTruthy();
      expect(linkPrivateCatalog).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button',{name:'重新读取'})); expect(reload).toHaveBeenCalledTimes(1);
    });
});
