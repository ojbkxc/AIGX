// Normalize exact evidence before enabling a private installation operation.
import { authHeaders } from './auth-session';
import { isPermissionSet, requestPluginCenter } from './pluginCenter';
import { permissionKeys, stageProof, type Review, type Target } from './officialTaskCustody';

export type InstallReview = Omit<Review, 'revision'> & {
  receipt: string; approvalRevision: 1; installRevision: 0 | 1;
};
const hex = (x: unknown): x is string => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid private-install evidence');
  return value as Record<string, unknown>;
}
function assert(ok: unknown): asserts ok {
  if (!ok) throw Error('Invalid private-install evidence');
}
export function readPrivateInstallReview(data: unknown, target: Target, approved: Review): InstallReview {
  const d = object(data), r = object(d.review), p = r.permissions;
  assert(d.mode === 'official_a2a_task_private_install_review_read_only' && d.install_enabled === false &&
    d.runtime_authorized === false && approved.revision === 1 && r.approval_revision === 1 &&
    (r.install_revision === 0 || r.install_revision === 1) && hex(r.receipt_sha256) &&
    isPermissionSet(p) && Object.keys(p).every(k => permissionKeys.has(k)));
  const proof = stageProof(r.binding, r.stage_sha256, target);
  assert(proof.stageHash === approved.stageHash && proof.module === approved.module &&
    proof.permissionsHash === approved.permissionsHash && proof.keyId === approved.keyId && proof.keyHash === approved.keyHash);
  return { ...proof, receipt: r.receipt_sha256, permissions: p, approvalRevision: 1, installRevision: r.install_revision };
}
export function privateInstallInput(target: Target, review: InstallReview) {
  assert(review.installRevision === 0 && review.permissions.uninspected_permission_fields === 0 &&
    review.permissions.additional_fields.length === 0 && hex(review.receipt));
  return { candidate: target.candidate, expected_receipt_sha256: review.receipt,
    expected_stage_sha256: review.stageHash, expected_permissions_sha256: review.permissionsHash,
    expected_approval_revision: review.approvalRevision, expected_install_revision: 0, confirm_install: true };
}
export function verifyPrivateInstallReceipt(data: unknown, target: Target, review: InstallReview): string {
  const d = object(data), i = object(d.installation), p = stageProof(i.binding, i.stage_sha256, target);
  assert(d.mode === 'official_a2a_task_private_install_disabled' && d.install_recorded === true &&
    d.install_enabled === false && d.runtime_authorized === false && i.scope === 'private_custody' &&
    i.enabled === false && i.runtime_authorized === false && i.revision === 1 && i.receipt_sha256 === review.receipt &&
    p.stageHash === review.stageHash && p.module === review.module && p.permissionsHash === review.permissionsHash &&
    p.keyId === review.keyId && p.keyHash === review.keyHash && typeof i.installation_id === 'string' &&
    /^[A-Za-z0-9_-]{1,128}$/.test(i.installation_id));
  return i.installation_id;
}

export function privateInstallAdapter(target: Target) {
  const prefix = '/api/plugins/sources/' + encodeURIComponent(target.source) + '/upstream-task/';
  function post(endpoint: 'install-review' | 'install', payload: unknown, signal: AbortSignal) {
    return requestPluginCenter(prefix + endpoint, { method: 'POST', signal, body: JSON.stringify(payload),
      headers: { ...authHeaders(), 'Content-Type': 'application/json' } });
  }
  return {
    review: (current: Target, signal: AbortSignal) => {
      assert(current.source === target.source && sameCandidate(current.candidate, target.candidate));
      return post('install-review', current.candidate, signal);
    },
    install: (input: ReturnType<typeof privateInstallInput>, signal: AbortSignal) => {
      assert(sameCandidate(input.candidate, target.candidate));
      return post('install', input, signal);
    },
  };
}

function sameCandidate(a: Target['candidate'], b: Target['candidate']) {
  return a.plugin_id === b.plugin_id && a.version === b.version && a.release_ref === b.release_ref &&
    a.archive_sha256 === b.archive_sha256 && a.expected_source_revision === b.expected_source_revision &&
    a.expected_snapshot_revision === b.expected_snapshot_revision && a.expected_catalog_sha256 === b.expected_catalog_sha256;
}
