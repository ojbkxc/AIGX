import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginSource } from '../../api/pluginCenter';
import PluginSourceDiscovery from './PluginSourceDiscovery';
import { officialTarget, type Release } from '../../api/officialTaskCustody';
vi.mock('react-i18next',()=>({useTranslation:()=>({i18n:{language:'en'},t:(s:string)=>s})}));
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
const h=(x:string)=>x.repeat(64);
const src:PluginSource={id:'official',url:'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json',revision:2,signature_format:'a2a_task_v1',
  trusted_keys:[{key_id:'publisher',public_key:h('a')}],snapshot:{revision:4,source_revision:2,catalog_sha256:h('b'),fetched_at_utc_ms:1,
    omitted_entries:0,entries:[],schema_version:2,official_task_transport:true}};
const release:Release={release_ref:'release-1',prerelease:false,official_task_delivery:true,artifact:{version:'1.2.3',target:'task-script',size:16,sha256:h('c')}};
const entry={id:'qa-task',name:'QA Task',family:'scheduled_task',enabled:true,require_signed:true,status:'listed_only',releases:[release]};
const feed={feed_kind:'official',packages:[entry]};
const target=officialTarget(src,'official',entry,release)!;
const binding={source_id:'official',source_revision:2,snapshot_revision:4,catalog_sha256:h('b'),plugin_id:'qa-task',version:'1.2.3',release_ref:'release-1',
  archive_sha256:h('c'),archive_bytes:16,module_sha256:h('d'),module_bytes:8,permissions_sha256:h('e'),format:'a2a_task_publisher_bound_v1',
  publisher_key_id:'publisher',publisher_key_sha256:h('f')};
const flags={install_approved:false,runtime_authorized:false};
const stage={mode:'official_a2a_task_staged_only',artifact_staged:true,preview_saved:false,stage_sha256:h('9'),staged:{binding},...flags};
const permissions={domains:['example.test'],requires:[],origins:[],helpers:[],additional_fields:[],roots:{},notify:true,captcha:false,uninspected_permission_fields:0};
const review={mode:'official_a2a_task_custody_review_read_only',review:{stage_sha256:h('9'),permissions,staged:{binding},approval_revision:0},approval_issued:false,...flags};
const verify={mode:'official_a2a_task_verification_read_only',evidence:{...binding,declared_archive_sha256:h('c'),declared_archive_bytes:16,verification_state:'verified',
  signature_state:'verified',module_binding:'matched_publisher_signature',permissions_digest:h('e')},preview_saved:false,...flags};
const approval={mode:'official_a2a_task_custody_approved_only',custody_approved:true,approval:{binding,approval_revision:1,stage_sha256:h('9')},...flags};
const response=(data:unknown)=>Response.json({success:true,data});
const panel=(s:PluginSource=src)=><PluginSourceDiscovery source={s} snapshotRevision={4} value={feed}/>;
const click=(label:string)=>fireEvent.click(screen.getByRole('button',{name:label,hidden:true}));
function scripted(...responses:Response[]) {
  const f=vi.fn(async(_url:RequestInfo|URL,_init?:RequestInit)=>{ const r=responses.shift();if(!r)throw Error('unexpected extra request');return r; });
  vi.stubGlobal('fetch',f);return f;
}
function expand() { fireEvent.click(screen.getByText('QA Task'));
  const manage=screen.queryByRole('button',{name:'Manage package custody'}); if(manage) fireEvent.click(manage);
}
describe('official QuickJS version-bound custody workspace',()=>{
  it('does not derive custody authority from a label or from a compatible-looking URL alone',()=>{
    expect(target).toBeTruthy();
    expect(officialTarget({...src,signature_format:undefined},'official',entry,release)).toBeNull();
    expect(officialTarget({...src,snapshot:{...src.snapshot!,official_task_transport:false}},'official',entry,release)).toBeNull();
    expect(officialTarget({...src,url:src.url+'?mirror=1'},'official',entry,release)).toBeNull();
    expect(officialTarget({...src,revision:3},'official',entry,release)).toBeNull();
    expect(officialTarget(src,'community_native_v1',entry,release)).toBeNull();
    expect(officialTarget(src,'official',{...entry,require_signed:false},release)).toBeNull();
    expect(officialTarget(src,'official',{...entry,releases:[release,{...release,release_ref:'other'}]},release)).toBeNull();
    expect(officialTarget(src,'official',entry,{...release,official_task_delivery:undefined})).toBeNull();
    const f=scripted();render(panel({...src,signature_format:'detached_zip_sha256'}));expand();
    expect(screen.queryByText('Official task package custody')).toBeNull();expect(f).not.toHaveBeenCalled();
  });
  it('requires an explicit click at each stage, exact permission consent and never calls the legacy install API',async()=>{
    const f=scripted(response(verify),response(stage),response(review),response(approval));
    render(panel());expand();expect(f).not.toHaveBeenCalled();
    click('Download and verify');await screen.findByText('Package verified. This action did not stage it.');
    click('Stage verified package');await screen.findByText('Staged. Review this version’s permissions separately.');
    expect(f).toHaveBeenCalledTimes(2);click('Review staged permissions');
    await screen.findByText(/Network domains/, {selector:'b'});expect((screen.getByText('Approve custody only').closest('button') as HTMLButtonElement).disabled).toBe(true);
    expect(f).toHaveBeenCalledTimes(3);fireEvent.click(screen.getByRole('checkbox'));click('Approve custody only');
    await screen.findByText('Custody approved. This receipt does not authorize installation or execution.');
    expect(f.mock.calls.map(c=>String(c[0]))).toEqual(['verify','stage','approval-review','approve'].map(a=>'/api/plugins/sources/official/upstream-task/'+a));
    for(const [,init] of f.mock.calls){expect(init).toMatchObject({method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error'});}
    for(const [,init] of f.mock.calls.slice(0,3))expect(JSON.parse(String(init?.body))).toEqual(target.candidate);
    expect(JSON.parse(String(f.mock.calls[3][1]?.body))).toEqual({candidate:target.candidate,expected_stage_sha256:h('9'),expected_permissions_sha256:h('e'),expected_approval_revision:0,confirm_permissions:true});
    expect(screen.queryByText('Approve custody only')).toBeNull();
  });
  it('rejects mixed or contradictory evidence without offering approval',async()=>{
    const f=scripted(response({...review,review:{...review.review,staged:{binding:{...binding,source_revision:9}}}}),response({...review,runtime_authorized:true}));
    render(panel());expand();
    for(let i=0;i<2;i++){
      click('Review staged permissions');await screen.findByRole('alert');expect(screen.queryByRole('checkbox')).toBeNull();
    }expect(f).toHaveBeenCalledTimes(2);
  });
  it('shows uninspected fields but never offers permission confirmation for them',async()=>{
    scripted(response({...review,review:{...review.review,permissions:{...permissions,additional_fields:['future'],uninspected_permission_fields:1}}}));
    render(panel());expand();click('Review staged permissions');await screen.findByText('Some permissions are not understood. Approval is unavailable here.');
    expect(screen.queryByRole('checkbox')).toBeNull();expect(screen.queryByText('Approve custody only')).toBeNull();
  });
  it('invalidates the review on a conflict without replaying a write or acknowledging a new epoch',async()=>{
    const f=scripted(response(review),new Response('',{status:409}),response({...review,review:{...review.review,approval_revision:1}}));
    render(panel());expand();click('Review staged permissions');await screen.findByText(/Network domains/, {selector:'b'});
    fireEvent.click(screen.getByRole('checkbox'));click('Approve custody only');await screen.findByRole('alert');
    expect(f).toHaveBeenCalledTimes(2);expect(screen.queryByRole('checkbox')).toBeNull();
    click('Review staged permissions');await screen.findByText('Custody approved. This receipt does not authorize installation or execution.');
    expect(f).toHaveBeenCalledTimes(3);expect(screen.queryByRole('checkbox')).toBeNull();
  });
  it('discards a late response after switching the source revision',async()=>{
    let finish!:(r:Response)=>void;
    const f=vi.fn((_u:RequestInfo|URL,_i?:RequestInit)=>new Promise<Response>(res=>{finish=res;}));vi.stubGlobal('fetch',f);
    const page=render(panel());expand();click('Review staged permissions');
    page.rerender(panel({...src,revision:3,snapshot:{...src.snapshot!,source_revision:3}}));
    expect(f.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await act(async()=>{finish(response(review));});
    expect(screen.queryByRole('checkbox')).toBeNull();expect(screen.queryByText('example.test')).toBeNull();expect(f).toHaveBeenCalledTimes(1);
  });
});
