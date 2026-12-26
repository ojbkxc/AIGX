import { afterEach, expect, it, vi } from 'vitest';
import { getSharedConnection } from '../api';
import { readSharedConnection } from './sharedConnection';

afterEach(() => { vi.unstubAllGlobals(); });
const scope = { id:'account-1',tenant_id:'own',channel_id:'channel',provider:'p',revision:3,generation:2 };
const connection = { origin:null,declared_protocol:null,configured_headers:0,configured_body_fields:0,body_mode:'default' };
const receipt = { account_id:scope.id,tenant_id:scope.tenant_id,channel_id:scope.channel_id,provider:scope.provider,
  revision:3,generation:2,tenant_bound_accounts:1,connection };

it('selects the read-only account route and never falls back to the full channel record on older servers',async()=>{
  const fetch=vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({success:true,data:receipt})))
    .mockResolvedValueOnce(new Response(null,{status:404}));
  vi.stubGlobal('fetch',fetch);
  const controller=new AbortController();
  expect(readSharedConnection(await getSharedConnection(controller.signal,scope.id),scope)).toEqual({
    origin:null,protocol:null,headers:0,fields:0,mode:'default',count:1});
  await expect(getSharedConnection(controller.signal,scope.id)).rejects.toMatchObject({status:404});
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledWith('/api/plugins/provider-accounts/account-1/shared-connection',
    expect.objectContaining({method:'GET',body:undefined,cache:'no-store',redirect:'error'}));
});

it('rejects stale and mismatched identities, unsafe URLs and unprojected fields',()=>{
  for(const patch of [{account_id:'other'},{tenant_id:'other'},{channel_id:'other'},{provider:'other'},
    {revision:2},{generation:1},{tenant_bound_accounts:0},{tenant_bound_accounts:1.5}]) {
    expect(()=>readSharedConnection({...receipt,...patch},scope)).toThrow();
  }
  for(const patch of [{origin:'https://user:private@example.invalid/private?secret=value'},
    {origin:'file:///private'},{origin:'https://example.invalid/login'},{declared_protocol:'private-value'},
    {body_mode:'secret'},{configured_headers:-1},{configured_body_fields:null}]) {
    expect(()=>readSharedConnection({...receipt,connection:{...connection,...patch}},scope)).toThrow();
  }
});
