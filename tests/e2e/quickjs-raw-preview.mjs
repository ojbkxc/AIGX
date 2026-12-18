import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

// Invoked only against the disposable backend in run-browser-e2e.mjs.
// No guest is executed and no task is scheduled.
export async function verifyRawTaskPreview({ base, adminToken }) {
  const authority = new URL(base);
  assert.equal(authority.protocol, 'http:');
  assert.equal(authority.hostname, '127.0.0.1');
  const inspect = '/api/plugins/package/inspect';
  const receipts = '/api/plugins/package/receipts';
  const rawKind = 'scheduled_task_script';
  const cap = 256 * 1024;
  const head = {
    id: 'raw-e2e-task', name: 'Inert E2E task', version: '1.0.0',
    defaultCron: '0 12 * * *', defaultTimezone: 'UTC',
    permissions: { domains: [], notify: false, captcha: false },
    fields: [{
      key: 'fixture', label: 'raw-e2e-hidden-label-177', type: 'password', required: true,
      defaultValue: 'raw-e2e-hidden-default-391',
    }],
    actions: [{ id: 'check', label: 'raw-e2e-hidden-label-177', placement: 'inline', attachToField: 'fixture' }],
    statusFields: [{ key: 'lastResult', label: 'raw-e2e-hidden-label-177' }],
  };
  const scriptFor = header => Buffer.from(`/* @agent2api-task-plugin\n${JSON.stringify(header)}\n*/\n// raw-e2e-hidden-body-784\n`);
  const script = scriptFor(head);
  const sha = createHash('sha256').update(script).digest('hex');
  const admin = { authorization: `Bearer ${adminToken}` };
  const post = async (path, body, { kind, mime = 'text/javascript', authenticated = true, digest } = {}) => {
    const response = await fetch(base + path, { method: 'POST', redirect: 'error',
      headers: { 'content-type': mime, ...(authenticated ? admin : {}),
        ...(kind ? { 'x-plugin-package-kind': kind } : {}), ...(digest ? { 'x-plugin-sha256': digest } : {}) }, body });
    const text = await response.text();
    assert.ok(!text.includes('raw-e2e-hidden-default-391') && !text.includes('raw-e2e-hidden-body-784') &&
      !text.includes('raw-e2e-hidden-label-177') && !text.includes('raw-e2e-hidden-reference-196'),
      'task source and field defaults must never be echoed');
    return { status: response.status, json: JSON.parse(text) };
  };
  const list = async () => {
    const response = await fetch(base + receipts, { headers: admin, redirect: 'error' });
    assert.equal(response.status, 200, 'SQLite receipt list');
    const body = await response.json();
    assert.ok(Array.isArray(body.data?.receipts));
    return body.data.receipts;
  };
  const before = await list();
  const accepted = await post(inspect, script, { kind: rawKind, digest: sha });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.json.success, true);
  const data = accepted.json.data;
  assert.equal(data.mode, 'offline_script_inspection');
  assert.equal(data.runtime_compatibility, 'not_checked');
  assert.equal(data.authorization, 'not_granted');
  assert.equal(data.inspection.sha256, sha);
  assert.equal(data.inspection.expectedDigest, 'matched');
  assert.equal(data.inspection.layout, 'recognized');
  assert.deepEqual([data.inspection.scheduledTask.id, data.inspection.scheduledTask.version,
    data.inspection.scheduledTask.fieldCount], ['raw-e2e-task', '1.0.0', 1]);
  assert.deepEqual(data.inspection.scheduledTask.registrationReview, {
    scope: 'declared_identifiers_fields_and_schedule_defaults_only',
    requiredFieldCount: 1, secretFieldCount: 1, findings: [],
  });
  const invalid = await post(inspect, scriptFor({
    ...head, defaultCron: '* * * * * *', defaultTimezone: '+08:00', defaultTimeout: 301,
    fields: [...head.fields, { key: 'fixture', type: 'opaque', when: { key: 'raw-e2e-hidden-reference-196' } }],
    actions: [{ ...head.actions[0], attachToField: 'raw-e2e-hidden-reference-196' }],
    statusFields: [{ key: '__proto__', label: 'raw-e2e-hidden-label-177' }],
  }), { kind: rawKind });
  assert.equal(invalid.status, 200);
  assert.equal(invalid.json.data.inspection.layout, 'recognized', 'declaration findings do not change inspection acceptance');
  assert.equal(invalid.json.data.authorization, 'not_granted');
  assert.deepEqual(invalid.json.data.inspection.scheduledTask.registrationReview.findings, [
    'invalid_default_cron', 'invalid_default_timezone', 'invalid_default_timeout',
    'duplicate_field_identifier', 'invalid_status_identifier', 'unsupported_field_type',
    'unknown_field_condition_reference', 'unknown_inline_action_target',
  ]);
  const mismatch = await post(inspect, script, { kind: rawKind, digest: '0'.repeat(64) });
  assert.equal(mismatch.status, 200);
  assert.equal(mismatch.json.data.inspection.expectedDigest, 'mismatch');
  assert.equal(mismatch.json.data.inspection.layout, 'not_checked');
  assert.ok(!mismatch.json.data.inspection.scheduledTask);
  assert.equal((await post(inspect, script)).status, 415, 'raw MIME requires the explicit JS kind');
  assert.equal((await post(inspect, script, { kind: 'scheduled_task' })).status, 415, 'ZIP kind will not inspect raw JS');
  const noSniff = await post(inspect, script, { mime: 'application/octet-stream' });
  assert.equal(noSniff.status, 200, 'default ZIP inspection reports a bounded rejection');
  assert.equal(noSniff.json.data.mode, 'offline_archive_inspection');
  assert.equal(noSniff.json.data.inspection.layout, 'rejected');
  assert.ok(!noSniff.json.data.inspection.scheduledTask, 'no kind sniffing');
  assert.equal((await post(inspect, script, { kind: rawKind, authenticated: false })).status, 401);
  assert.equal((await post(receipts, script, { kind: rawKind })).status, 400);
  const tooLarge = Buffer.concat([script, Buffer.alloc(cap + 1 - script.length, 0x20)]);
  const atLimit = await post(inspect, tooLarge.subarray(0, cap), { kind: rawKind });
  assert.equal(atLimit.status, 200);
  assert.equal(atLimit.json.data.inspection.layout, 'recognized');
  assert.equal((await post(inspect, tooLarge, { kind: rawKind })).status, 413);
  if (process.env.AIGX_E2E_ORIGINAL_QUICKJS === 'true') {
    const originalPath = process.env.AIGX_E2E_ORIGINAL_QUICKJS_FILE;
    assert.ok(originalPath, 'exact publisher fixture must be supplied explicitly');
    const original = Buffer.alloc(31_049);
    const file = await open(originalPath, 'r');
    try {
      const stat = await file.stat();
      assert.ok(stat.isFile() && stat.size === 31_048, 'unexpected publisher fixture length');
      let offset = 0;
      while (offset < original.length) {
        const { bytesRead } = await file.read(original, offset, original.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      assert.equal(offset, 31_048);
    } finally {
      await file.close();
    }
    const bytes = original.subarray(0, 31_048);
    const pinned = 'a40a225d578f8d2f79c7e747ae374c0b059ad3eaee491447b2a5c3ae9690c5c8';
    assert.equal(createHash('sha256').update(bytes).digest('hex'), pinned);
    const publishedPreview = await post(inspect, bytes, { kind: rawKind, digest: pinned });
    const preview = publishedPreview.json.data;
    assert.equal(publishedPreview.status, 200);
    assert.equal(publishedPreview.json.success, true);
    assert.equal(preview.mode, 'offline_script_inspection');
    assert.equal(preview.authorization, 'not_granted');
    assert.equal(preview.runtime_compatibility, 'not_checked');
    assert.equal(preview.inspection.sha256, pinned);
    assert.equal(preview.inspection.expectedDigest, 'matched');
    assert.equal(preview.inspection.layout, 'recognized');
    const task = preview.inspection.scheduledTask;
    assert.deepEqual([task.id, task.version, task.fieldCount, task.actionCount, task.statusFieldCount],
      ['agent2api-task-ai-status-watch', '1.0.0', 3, 2, 4]);
    assert.deepEqual([task.defaultCron, task.defaultTimezone, task.defaultTimeout],
      ['0,10,20,30,40,50 * * * *', 'Asia/Shanghai', 60]);
    assert.equal(task.permissions.domains.length, 16);
    assert.equal(task.permissions.notify, true);
    assert.equal(task.manifestSupplied, false);
    assert.equal(task.registrationReview.requiredFieldCount, 1);
    assert.equal(task.registrationReview.secretFieldCount, 0);
    assert.ok(!Object.hasOwn(task, 'fields'), 'publisher field definitions must not be echoed');
  }
  assert.deepEqual(await list(), before, 'raw inspection never changes receipt storage');
  if (process.env.AIGX_E2E_ORIGINAL_QUICKJS === 'true') {
    console.log('pinned-original-ai-status-watch-raw-preview-verified');
  }
}
