import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import BuiltinAccountModelsPane from './BuiltinAccountModelsPane';
import type { Account } from './types';
import { readPrivateModels, inspectPrivateModels, savePrivateModels, refreshPrivateModels, canSavePrivateModels } from './builtinAccountModels';
import { getProviderAccount } from './api';
import { request } from '../../api/pluginRouteNetwork';

vi.mock('react-i18next', () => ({useTranslation:()=>({t:(key:string)=>key})}));
vi.mock('./api', () => ({getProviderAccount:vi.fn()}));
vi.mock('../../api/pluginRouteNetwork', async original => ({...await original<typeof import('../../api/pluginRouteNetwork')>(),request:vi.fn()}));

const id='00000000-0000-4000-8000-000000000001';
const enrollment='00000000-0000-4000-8000-000000000002';
const source={id:'provider',version:'1.0.0',target:'wasm32-unknown-unknown',catalog_sha256:'a'.repeat(64),archive_sha256:'b'.repeat(64),archive_bytes:1024};
const account: Account={id,pre_enroll_account_id:enrollment,provider:'provider',tenant_id:'default',source_lock:source,
  revision:9,generation:2,status:'active',credential:{present:true,version:2,updated_at_ms:1,expires_at_ms:null},
  dispatch:{eligible:true,reason:'eligible',tenant_id:'default',account_id:id,provider:'provider',generation:2},
  login_session:null,created_at_ms:1,updated_at_ms:1};
const path='/api/plugins/accounts/pre-enrollments/'+enrollment+'/catalog';
const receipt=(models:string[],revision=2, state='draft',published=false)=>({catalog:{account_id:enrollment,account_revision:1,
  source_lock:source,catalog_revision:revision,model_ids:models,state,published}});
const inspection={inspection:{account_id:enrollment,account_revision:1,catalog_revision:2,method:'models.list',
  remote_refresh_verified:false,catalog_changed:false,error_code:null,model_ids:['alpha','beta','gamma']}};
const signal=new AbortController().signal;
afterEach(()=>{ vi.resetAllMocks(); });

describe('private catalog model picker',()=>{
  it('only reads the linked saved catalog; rejects stale account and mismatched scope',async()=>{
    vi.mocked(getProviderAccount).mockResolvedValue({...account,tenant_id:'other'});
    await expect(readPrivateModels(signal,account)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    vi.mocked(getProviderAccount).mockResolvedValue(account);
    vi.mocked(request).mockResolvedValue({...receipt(['alpha']),catalog:{...receipt(['alpha']).catalog,account_id:id}});
    await expect(readPrivateModels(signal,account)).rejects.toThrow();
    vi.mocked(request).mockResolvedValue(receipt(['alpha']));
    expect(await readPrivateModels(signal,account)).toEqual({revision:2,enrollmentRevision:1,ids:['alpha'],state:'draft',published:false});
    expect(request).toHaveBeenLastCalledWith(signal,path);
  });

  it('inspects only on demand, stages filtered results and CAS saves the exact private account with explicit confirmation',async()=>{
    vi.mocked(getProviderAccount).mockResolvedValue(account);
    vi.mocked(request).mockResolvedValueOnce(receipt(['alpha'])).mockResolvedValueOnce(inspection)
      .mockResolvedValueOnce(receipt(['alpha','beta'],3));
    const onSaving=vi.fn();
    render(<MemoryRouter><BuiltinAccountModelsPane account={account} onSaving={onSaving}/></MemoryRouter>);
    expect((await screen.findByRole('checkbox',{name:'alpha'}) as HTMLInputElement).checked).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button',{name:'检查账号模型'}));
    expect((await screen.findByRole('checkbox',{name:'beta'}) as HTMLInputElement).checked).toBe(false);
    expect(request).toHaveBeenLastCalledWith(expect.any(AbortSignal),path+'/inspect',{expected_account_revision:1,expected_catalog_revision:2});
    fireEvent.change(screen.getByRole('textbox',{name:'搜索模型'}),{target:{value:'beta'}});
    fireEvent.click(screen.getByRole('button',{name:'全选当前结果'}));
    expect((screen.getByRole('checkbox',{name:'beta'}) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByRole('checkbox',{name:'alpha'})).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
    expect((screen.getByRole('button',{name:'保存模型草稿'}) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox',{name:'确认仅保存当前账号的模型草稿，不发布模型。'}));
    fireEvent.click(screen.getByRole('button',{name:'保存模型草稿'}));
    expect(await screen.findByText('模型草稿已保存，仍未发布。')).toBeTruthy();
    expect(request).toHaveBeenLastCalledWith(expect.any(AbortSignal),path,
      {expected_account_revision:1,expected_catalog_revision:2,model_ids:['alpha','beta']},'PUT');
    await waitFor(()=>expect(onSaving).toHaveBeenLastCalledWith(false));
    expect(screen.getByRole('link',{name:'查看审核模型'}).getAttribute('href')).toBe('/model-manage?tab=review&registry_account='+id+'&tenant=default&provider=provider&generation=2&catalog_account='+enrollment);
  });

  it('reviews additions and removals even when the search hides the removed row',async()=>{
    vi.mocked(getProviderAccount).mockResolvedValue(account);
    vi.mocked(request).mockResolvedValueOnce(receipt(['alpha'])).mockResolvedValueOnce(inspection);
    render(<MemoryRouter><BuiltinAccountModelsPane account={account}/></MemoryRouter>);
    await screen.findByRole('checkbox',{name:'alpha'});
    fireEvent.click(screen.getByRole('button',{name:'检查账号模型'}));
    fireEvent.click(await screen.findByRole('checkbox',{name:'beta'}));
    fireEvent.click(screen.getByRole('checkbox',{name:'alpha'}));
    fireEvent.change(screen.getByRole('textbox',{name:'搜索模型'}),{target:{value:'beta'}});
    expect(screen.getByText('添加模型').nextElementSibling?.textContent).toBe('beta');
    expect(screen.getByText('移除模型').nextElementSibling?.textContent).toBe('alpha');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('invalidates the old snapshot when a reload cannot confirm account access',async()=>{
    vi.mocked(getProviderAccount).mockResolvedValueOnce(account).mockRejectedValueOnce(new Error('Access denied'));
    vi.mocked(request).mockResolvedValueOnce(receipt(['alpha']));
    render(<MemoryRouter><BuiltinAccountModelsPane account={account}/></MemoryRouter>);
    await screen.findByRole('checkbox',{name:'alpha'});
    fireEvent.click(screen.getByRole('button',{name:'重新读取'}));
    await screen.findByRole('alert');
    expect(screen.queryByRole('checkbox',{name:'alpha'})).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('blocks mutation controls for already reviewed/published catalogs and pending accounts',async()=>{
    vi.mocked(getProviderAccount).mockResolvedValue(account);
    vi.mocked(request).mockResolvedValue(receipt(['alpha'],2,'approved',true));
    render(<MemoryRouter><BuiltinAccountModelsPane account={account}/></MemoryRouter>);
    expect((await screen.findByRole('checkbox',{name:'alpha'}) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('button',{name:'全选当前结果'}) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button',{name:'保存模型草稿'})).toBeNull();
  });

  it('shows exact published aliases only for their approved models, never equating saved and published',async()=>{
    vi.mocked(getProviderAccount).mockResolvedValue(account);
    const row = receipt(['alpha','beta'],3,'approved',true).catalog;
    vi.mocked(request).mockResolvedValue({catalog:{...row,approved_model_ids:['alpha'],published_models:[
      {account_id:enrollment,model_id:'alpha',public_model:'public-alpha'}]}});
    render(<MemoryRouter><BuiltinAccountModelsPane account={account}/></MemoryRouter>);
    const alpha = await screen.findByRole('checkbox',{name:'alpha'});
    expect(alpha.closest('div')?.textContent).toContain('已审核 · 已发布：public-alpha');
    expect(screen.getByRole('checkbox',{name:'beta'}).closest('div')?.textContent).toContain('未审核 · 未发布');
    expect(screen.getByRole('link',{name:'public-alpha'}).getAttribute('href')).toBe('/model-manage?tab=review&registry_account='+id+'&tenant=default&provider=provider&generation=2&catalog_account='+enrollment+'&model=public-alpha');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('rejects another account’s alias receipt rather than displaying it or enabling edits',async()=>{
    vi.mocked(getProviderAccount).mockResolvedValue(account);
    const row = receipt(['alpha'],3,'approved',true).catalog;
    vi.mocked(request).mockResolvedValue({catalog:{...row,approved_model_ids:['alpha'],published_models:[
      {account_id:id,model_id:'alpha',public_model:'foreign-alias'}]}});
    render(<MemoryRouter><BuiltinAccountModelsPane account={account}/></MemoryRouter>);
    await screen.findByRole('alert');
    expect(screen.queryByText('foreign-alias')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('removes stale inspection-only candidates when a repeat inspection fails',async()=>{
    vi.mocked(getProviderAccount).mockResolvedValue(account);
    vi.mocked(request).mockResolvedValueOnce(receipt(['alpha'])).mockResolvedValueOnce(inspection)
      .mockRejectedValueOnce(new Error('unavailable'));
    render(<MemoryRouter><BuiltinAccountModelsPane account={account}/></MemoryRouter>);
    await screen.findByRole('checkbox',{name:'alpha'});
    fireEvent.click(screen.getByRole('button',{name:'检查账号模型'}));
    await screen.findByRole('checkbox',{name:'beta'});
    fireEvent.click(screen.getByRole('button',{name:'检查账号模型'}));
    await screen.findByRole('alert');
    expect(screen.queryByRole('checkbox',{name:'beta'})).toBeNull();
    expect(screen.getByRole('checkbox',{name:'alpha'})).toBeTruthy();
  });

  it('replaces only the private draft after separate confirmation and a fresh eligibility check',async()=>{
    const catalog = { ...receipt(['alpha']).catalog, origin:'manual_staging',sync_state:'manual',sync_error:null };
    vi.mocked(getProviderAccount).mockResolvedValue(account);
    vi.mocked(request).mockResolvedValueOnce({catalog}).mockResolvedValueOnce({catalog:{
      ...catalog,model_ids:['beta'],catalog_revision:3,origin:'plugin_sync',sync_state:'fresh',
    }});
    render(<MemoryRouter><BuiltinAccountModelsPane account={account}/></MemoryRouter>);
    const refresh = await screen.findByRole('button',{name:'从远端刷新草稿'}) as HTMLButtonElement;
    expect(refresh.disabled).toBe(true);
    fireEvent.click(refresh);
    expect(request).toHaveBeenCalledTimes(1);
    const confirm = screen.getByRole('checkbox',{name:'确认从此账号的插件刷新并替换当前草稿，不审核或发布模型。'});
    fireEvent.click(confirm);
    fireEvent.click(screen.getByRole('checkbox',{name:'alpha'}));
    expect(refresh.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button',{name:'放弃修改'}));
    expect(refresh.disabled).toBe(true);
    fireEvent.click(confirm);
    fireEvent.click(refresh);
    await screen.findByRole('checkbox',{name:'beta'});
    expect(screen.queryByRole('checkbox',{name:'alpha'})).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenLastCalledWith(expect.any(AbortSignal),path+'/refresh',
      {expected_account_revision:1,expected_catalog_revision:2});
    expect(refresh.disabled).toBe(true);
  });

  it('keeps the last IDs on failed refresh; permits an identical repeated stale receipt, never retries automatically',async()=>{
    const catalog={...receipt(['alpha']).catalog,origin:'plugin_sync',sync_state:'fresh',sync_error:null};
    const stale={...catalog,catalog_revision:3,sync_state:'stale',sync_error:'upstream_unreachable'};
    vi.mocked(getProviderAccount).mockResolvedValue(account);
    vi.mocked(request).mockResolvedValueOnce({catalog}).mockResolvedValueOnce({catalog:stale}).mockResolvedValueOnce({catalog:stale});
    render(<MemoryRouter><BuiltinAccountModelsPane account={account}/></MemoryRouter>);
    const refresh=await screen.findByRole('button',{name:'从远端刷新草稿'});
    for(const times of [2,3]){
      fireEvent.click(screen.getByRole('checkbox',{name:'确认从此账号的插件刷新并替换当前草稿，不审核或发布模型。'}));
      fireEvent.click(refresh);
      await screen.findByText('未取得最新模型，请查看同步状态。');
      expect(screen.getByRole('checkbox',{name:'alpha'})).toBeTruthy();
      expect(screen.queryByText('upstream_unreachable')).toBeNull();
      expect(request).toHaveBeenCalledTimes(times);
    }
  });

  it('refuses changed eligibility before POST and rejects fabricated or unexpectedly published refresh results',async()=>{
    const draft={revision:2,enrollmentRevision:1,ids:['alpha'],state:'draft' as const,published:false,
      sync:{state:'fresh' as const,error:null}};
    vi.mocked(getProviderAccount).mockResolvedValueOnce({...account,dispatch:{...account.dispatch,eligible:false}});
    await expect(refreshPrivateModels(signal,account,draft)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    vi.mocked(getProviderAccount).mockResolvedValue(account);
    const valid={...receipt(['alpha'],3).catalog,origin:'plugin_sync',sync_state:'fresh',sync_error:null};
    for (const changed of [{catalog_revision:2,model_ids:['changed']},{sync_state:'stale',sync_error:'timeout',model_ids:[]},
      {published:true},{origin:'manual_staging'},{account_id:id},{sync_state:'fresh',sync_error:'unexpected'},{catalog_revision:5}]) {
      vi.mocked(request).mockResolvedValueOnce({catalog:{...valid,...changed}});
      await expect(refreshPrivateModels(signal,account,draft)).rejects.toThrow();
    }
    expect(request).toHaveBeenCalledTimes(7);
  });

  it('rejects unsafe receipts, published drafts and oversized PUT bodies',async()=>{
    const draft={revision:2,enrollmentRevision:1,ids:['alpha'],state:'draft' as const,published:false};
    vi.mocked(getProviderAccount).mockResolvedValue(account);
    vi.mocked(request).mockResolvedValueOnce({inspection:{...inspection.inspection,remote_refresh_verified:true}});
    await expect(inspectPrivateModels(signal,account,draft)).rejects.toThrow();
    expect(canSavePrivateModels(draft,Array.from({length:30},(_,i)=>i+'x'.repeat(400)))).toBe(false);
    await expect(savePrivateModels(signal,account,{...draft,published:true},[])).rejects.toThrow();
    vi.mocked(request).mockResolvedValueOnce(receipt(['beta'],3,'draft',true));
    await expect(savePrivateModels(signal,account,draft,['beta'])).rejects.toThrow();
  });
});
