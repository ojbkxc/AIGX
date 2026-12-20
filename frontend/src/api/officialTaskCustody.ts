// The upstream directory never yields an install handle. These four admin-only
// operations use an exact server-issued source epoch, not a download URL.
import { authHeaders } from './auth-session';
import { isPermissionSet, requestPluginCenter, type PermissionSet, type PluginSource } from './pluginCenter';

const official = 'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json';
const slug = /^[a-z0-9-]{1,64}$/;
const segment = /^(?!\.{1,2}$)[A-Za-z0-9.+-]{1,128}$/;
const hash = (x: unknown): x is string => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const positive = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0;
function obj(x: unknown): Record<string,unknown> {
  return x !== null && typeof x === 'object' && !Array.isArray(x) ? x as Record<string,unknown> : {};
}
function assert(ok: unknown): asserts ok { if (!ok) throw new Error('Invalid official task custody evidence'); }

export type Release = {release_ref:string;prerelease:boolean;official_task_delivery?:boolean;artifact?:{version:string;target:string;size:number;sha256:string;asset_url?:string}};
export type Candidate = {plugin_id:string;version:string;release_ref:string;archive_sha256:string;expected_source_revision:number;expected_snapshot_revision:number;expected_catalog_sha256:string};
export type Target = {source:string;bytes:number;candidate:Candidate};
type Package = {id:string;family:string;enabled:boolean;require_signed?:boolean;status:string;releases:Release[]};
export function officialTarget(source:PluginSource | undefined, feed:string, entry:Package, release:Release):Target | null {
  const snapshot=source?.snapshot, a=release.artifact;
  if (!source || !snapshot || feed!=='official' || source.url!==official || source.signature_format!=='a2a_task_v1' ||
      !source.trusted_keys.length || !slug.test(source.id) || !slug.test(entry.id) || snapshot.official_task_transport!==true ||
      !positive(source.revision) || !positive(snapshot.revision) || snapshot.source_revision!==source.revision || !hash(snapshot.catalog_sha256) ||
      entry.family!=='scheduled_task' || entry.status!=='listed_only' || entry.enabled!==true || entry.require_signed!==true ||
      release.prerelease!==false || release.official_task_delivery!==true || !segment.test(release.release_ref) || !a ||
      !segment.test(a.version) || a.target!=='task-script' || !hash(a.sha256) || !positive(a.size) || a.size>2*1024*1024 ||
      entry.releases.filter(r=>r.release_ref===release.release_ref).length!==1 ||
      entry.releases.filter(r=>!r.prerelease && r.artifact?.version===a.version).length!==1) return null;
  return {source:source.id,bytes:a.size,candidate:{plugin_id:entry.id,version:a.version,release_ref:release.release_ref,
    archive_sha256:a.sha256,expected_source_revision:source.revision,expected_snapshot_revision:snapshot.revision,expected_catalog_sha256:snapshot.catalog_sha256}};
}

const actions={verify:'verify',stage:'stage',review:'approval-review',approve:'approve'} as const;
type Action=keyof typeof actions;
type Proof={module:string;permissionsHash:string};
export type Stage=Proof & {stageHash:string;keyId:string;keyHash:string};
export type Review=Stage & {revision:0|1;permissions:PermissionSet};
export type CustodyResult={kind:'verified';proof:Proof}|{kind:'staged';stage:Stage}|{kind:'reviewed';review:Review}|{kind:'approved';review:Review};
function bound(row:Record<string,unknown>,target:Target) {
  const c=target.candidate;
  return row.source_id===target.source && row.source_revision===c.expected_source_revision &&
    row.snapshot_revision===c.expected_snapshot_revision && row.catalog_sha256===c.expected_catalog_sha256 &&
    row.plugin_id===c.plugin_id && row.version===c.version && row.release_ref===c.release_ref &&
    row.archive_sha256===c.archive_sha256 && row.archive_bytes===target.bytes;
}
export function stageProof(binding:unknown,stageHash:unknown,target:Target):Stage {
  const row=obj(binding);
  assert(bound(row,target) && row.format==='a2a_task_publisher_bound_v1' && hash(row.module_sha256) && positive(row.module_bytes) &&
    hash(row.permissions_sha256) && hash(row.publisher_key_sha256) && typeof row.publisher_key_id==='string' &&
    /^[A-Za-z0-9._-]{1,64}$/.test(row.publisher_key_id) && hash(stageHash));
  return {stageHash,module:row.module_sha256,permissionsHash:row.permissions_sha256,keyId:row.publisher_key_id,keyHash:row.publisher_key_sha256};
}
export function canConfirm(review:Review): boolean {
  return review.revision===0 && review.permissions.uninspected_permission_fields===0 && !review.permissions.additional_fields.length;
}
export const permissionKeys=new Set(['requires','origins','helpers','domains','notify','captcha','memory_mib','concurrency','additional_fields','roots','uninspected_permission_fields']);
export async function custody(action:Action,target:Target,signal:AbortSignal,review?:Review):Promise<CustodyResult> {
  assert(slug.test(target.source));
  const c=target.candidate;
  let body:unknown=c;
  if(action==='approve') {
    assert(review && canConfirm(review));
    body={candidate:c,expected_stage_sha256:review.stageHash,expected_permissions_sha256:review.permissionsHash,
      expected_approval_revision:review.revision,confirm_permissions:true};
  }
  const data=await requestPluginCenter('/api/plugins/sources/'+encodeURIComponent(target.source)+'/upstream-task/'+actions[action],
    {method:'POST',body:JSON.stringify(body),headers:{...authHeaders(),'Content-Type':'application/json'},signal});
  assert(data.install_approved===false && data.runtime_authorized===false);
  if(action==='verify') {
    const e=obj(data.evidence);
    assert(data.mode==='official_a2a_task_verification_read_only' && data.preview_saved===false && bound(e,target) &&
      e.declared_archive_sha256===c.archive_sha256 && e.declared_archive_bytes===target.bytes && e.verification_state==='verified' &&
      e.signature_state==='verified' && e.module_binding==='matched_publisher_signature' && hash(e.module_sha256) && positive(e.module_bytes) && hash(e.permissions_digest));
    return {kind:'verified',proof:{module:e.module_sha256,permissionsHash:e.permissions_digest}};
  }
  if(action==='stage') {
    assert(data.mode==='official_a2a_task_staged_only' && data.artifact_staged===true && data.preview_saved===false);
    return {kind:'staged',stage:stageProof(obj(data.staged).binding,data.stage_sha256,target)};
  }
  if(action==='review') {
    const r=obj(data.review), p=r.permissions;
    assert(data.mode==='official_a2a_task_custody_review_read_only' && data.approval_issued===false &&
      (r.approval_revision===0 || r.approval_revision===1) && isPermissionSet(p) && Object.keys(p).every(k=>permissionKeys.has(k)));
    return {kind:'reviewed',review:{...stageProof(obj(r.staged).binding,r.stage_sha256,target),revision:r.approval_revision,permissions:p}};
  }
  const receipt=obj(data.approval), proof=stageProof(receipt.binding,receipt.stage_sha256,target);
  assert(review && data.mode==='official_a2a_task_custody_approved_only' && data.custody_approved===true && receipt.approval_revision===1 &&
    proof.stageHash===review.stageHash && proof.module===review.module && proof.permissionsHash===review.permissionsHash &&
    proof.keyHash===review.keyHash && proof.keyId===review.keyId);
  return {kind:'approved',review:{...review,revision:1}};
}
