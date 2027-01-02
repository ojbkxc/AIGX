import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const id = 'local-task-e2e-jobs';
const sourceId = 'e2e-task-jobs-fixture';
const target = 'task-script';
const version = '1.0.0';
const tool = fileURLToPath(new URL('../../tools/package_local_quickjs.py', import.meta.url));
const hash = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function taskScript() {
  const header = JSON.stringify({
    id, name: 'Task Jobs E2E', version,
    defaultCron: '0 12 * * *', defaultTimezone: 'UTC', defaultTimeout: 20,
    permissions: { domains: [], notify: false, captcha: false },
    fields: [
      { key: 'account', label: '账号', type: 'text', required: true },
      { key: 'pass', label: '密码', type: 'password' },
    ],
    actions: [{ id: 'echo', label: 'Echo' }],
    statusFields: [{ key: 'count', label: 'Count' }],
  });
  const body = [
    'export async function onSchedule(ctx) {',
    "  if (ctx.form.account === 'slow') {",
    '    await ctx.sleep(15000);',
    "    return { message: 'late' };",
    '  }',
    "  const seen = await ctx.storage.get('count');",
    "  const current = seen === null || seen === undefined || seen === '' ? 0 : Number(seen);",
    '  const next = String(current + 1);',
    "  await ctx.storage.set('count', next);",
    "  ctx.log('tick', next);",
    '  return {',
    "    message: 'ran:' + ctx.task.trigger + ':' + next + ':' + ctx.form.account,",
    "    level: 'info',",
    '    status: { count: next },',
    '  };',
    '}',
    'export async function onAction(action, ctx) {',
    "  const stored = await ctx.storage.get('count');",
    '  return {',
    "    message: 'action:' + action + ':' + ctx.form.account,",
    "    level: 'success',",
    "    status: { count: String(stored === null || stored === undefined ? '' : stored) },",
    '  };',
    '}',
  ].join('\n');
  return Buffer.from(`/* @agent2api-task-plugin\n${header}\n*/\n${body}\n`);
}

function wrap(raw) {
  return spawnSync(
    'python3', ['-I', tool, '--id', id, '--version', version, '--source-sha256', hash(raw)],
    { input: raw, timeout: 5000, maxBuffer: 512 * 1024 },
  );
}

// Real-backend QuickJS task plugin e2e: signed task ZIP admission, metadata
// listing, job CRUD, manual run with encrypted secrets + persisted ctx.storage
// + captured logs, declared action, single-flight stop -> uncertain outcome,
// duplicate without secrets and history cleanup. Requires the plugin-runtime
// capture_state/initial_storage contract (plugin-runtime branch).
export async function verifyTaskPlugins({ base, api, adminToken }) {
  const gateway = new URL(base);
  assert.equal(gateway.protocol, 'http:');
  assert.equal(gateway.hostname, '127.0.0.1');
  const raw = taskScript();
  const zipped = wrap(raw);
  assert.equal(zipped.status, 0, zipped.stderr.toString());
  const archive = zipped.stdout;
  assert.ok(archive.length > 0);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const keyId = 'local-ci-task-jobs';
  const trusted = {
    key_id: keyId,
    public_key: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex'),
  };
  const signature = {
    algorithm: 'ed25519',
    key_id: keyId,
    signature: crypto.sign(null, Buffer.from(hash(archive), 'hex'), privateKey).toString('hex'),
  };
  const files = new Map();
  const catalogServer = http.createServer((req, res) => {
    const body = req.method === 'GET' ? files.get(req.url) : undefined;
    res.writeHead(body ? 200 : 404, {
      'content-type': req.url === '/catalog.json' ? 'application/json' : 'application/octet-stream',
    });
    res.end(body);
  });
  await new Promise((resolve, reject) => {
    catalogServer.once('error', reject);
    catalogServer.listen(0, '127.0.0.1', resolve);
  });
  try {
    const origin = `http://127.0.0.1:${catalogServer.address().port}`;
    files.set('/1.0.0.zip', archive);
    files.set('/catalog.json', Buffer.from(JSON.stringify({
      schemaVersion: 2,
      plugins: [{ id, name: 'Task Jobs E2E', category: 'scheduled_task', releases: [{
        version, signature,
        asset: {
          url: `${origin}/1.0.0.zip`, size: archive.length,
          sha256: hash(archive), module_sha256: hash(raw), target,
        },
      }] }],
    })));

    const send = (method, path, body) => api(base, method, path, body, adminToken);
    const data = async (method, path, body) => {
      const result = await send(method, path, body);
      assert.ok(result.ok && result.body?.success, `${method} ${path}: ${result.status} ${result.text}`);
      return result.body.data;
    };
    const anonymous = await api(base, 'GET', '/api/task-jobs', undefined, undefined);
    assert.ok([401, 403].includes(anonymous.status), 'task jobs must require admin');

    const src = `/api/plugins/sources/${sourceId}`;
    const install = `/api/plugins/installs/${id}`;
    const saved = await data('PUT', src, {
      expected_revision: 0, trusted_keys: [trusted], url: `${origin}/catalog.json`,
    });
    const { source } = await data('POST', `${src}/refresh`, { expected_revision: saved.source.revision });
    const preview = (await data('POST', `${src}/verify`, {
      plugin_id: id, version, expected_source_revision: source.revision,
      expected_snapshot_revision: source.snapshot.revision,
    })).preview;
    assert.equal(preview.signature_state, 'verified');
    assert.equal(preview.verification_state, 'verified');
    const approved = await data('POST', `${install}/approve`, {
      source_id: sourceId, version, expected_install_revision: 0,
      expected_preview_revision: preview.preview_revision, acknowledge_unsigned: false,
    });
    const enabled = await data('POST', `${install}/enable`, {
      version, expected_revision: approved.install.revision,
    });
    assert.equal(enabled.runtime_authorized, true);

    const listed = await data('GET', '/api/task-plugins');
    const plugin = listed.plugins.find((item) => item.id === id);
    assert.ok(plugin, 'enabled task plugin must be listed');
    assert.equal(plugin.version, version);
    assert.equal(plugin.defaultCron, '0 12 * * *');
    assert.equal(plugin.defaultTimezone, 'UTC');
    assert.equal(plugin.defaultTimeout, 20);
    assert.equal(plugin.fields.length, 2);
    assert.deepEqual(plugin.actions.map((item) => item.id), ['echo']);
    assert.deepEqual(plugin.statusFields.map((item) => item.key), ['count']);
    assert.equal(plugin.runtimeReady, true);
    // 通知中心投递已接入：渠道报告为 notification_center；该脚本未声明
    // permissions.notify，因此 notifyAllowed 仍为 false。
    assert.equal(plugin.notifyChannel, 'notification_center');
    assert.equal(plugin.notifyAllowed, false);
    // 人机验证由管理台「待处理人机验证」作答；该脚本未声明 permissions.captcha。
    assert.equal(plugin.captchaChannel, 'admin_console');
    assert.equal(plugin.captchaAllowed, false);
    assert.equal(plugin.archiveSha256, hash(archive));
    assert.equal(plugin.moduleSha256, hash(raw));

    const parsed = await data('POST', '/api/task-plugins/parse', {
      rawScript: raw.toString('utf8'),
    });
    assert.equal(parsed.plugin.id, id);
    assert.equal(parsed.plugin.fields[1].secret, true);
    assert.ok(parsed.rawScript.includes('@agent2api-task-plugin'));

    const cron = await data('POST', '/api/task-jobs/cron-preview', {
      cronExpression: '0 8 * * *', timezone: 'UTC', count: 3,
    });
    assert.equal(cron.valid, true);
    assert.equal(cron.nextRuns.length, 3);
    assert.ok(cron.nextRuns[0] < cron.nextRuns[1] && cron.nextRuns[1] < cron.nextRuns[2]);
    const badCron = await data('POST', '/api/task-jobs/cron-preview', {
      cronExpression: '0 0 * * * *', timezone: 'UTC',
    });
    assert.equal(badCron.valid, false);
    assert.ok(typeof badCron.error === 'string' && badCron.error.length > 0);
    const validated = await data('POST', '/api/task-jobs/validate-cron', {
      cronExpression: '0 8 * * *', timezone: 'UTC',
    });
    assert.equal(validated.nextRuns.length, 3);
    const badValidate = await send('POST', '/api/task-jobs/validate-cron', {
      cronExpression: 'not a cron', timezone: 'UTC',
    });
    assert.equal(badValidate.status, 400);

    const secret = 's3cret-e2e-value';
    const jobCron = '0 12 31 12 *';
    const created = await data('POST', '/api/task-jobs', {
      pluginId: id, name: 'E2E Task', cronExpression: jobCron, timezone: 'UTC',
      timeoutSeconds: 10, enabled: false,
      values: { account: 'alice', pass: secret },
    });
    const jobId = created.job.id;
    assert.ok(jobId.startsWith('job-'));
    assert.equal(created.job.enabled, false);
    assert.equal(created.job.nextRunAt, null);
    assert.equal(created.job.values.account, 'alice');
    assert.equal(created.job.values.pass, undefined);
    assert.equal(created.job.savedSecrets.pass, true);
    assert.ok(!JSON.stringify(created).includes(secret), 'plaintext secret leaked');
    const jobPath = `/api/task-jobs/${jobId}`;

    const patched = await data('PATCH', jobPath, { enabled: true });
    assert.equal(patched.job.enabled, true);
    assert.ok(patched.job.nextRunAt > Date.now());

    const first = await data('POST', `${jobPath}/run`);
    assert.equal(first.outcome.success, true);
    assert.equal(first.outcome.uncertain, false);
    assert.equal(first.outcome.message, 'ran:manual:1:alice');
    assert.equal(first.outcome.level, 'info');
    assert.equal(first.outcome.storageUpdated, true);
    assert.equal(first.outcome.statusPatch.count, '1');
    assert.equal(first.job.lastStatus, 'success');
    assert.equal(first.job.statusSummary.count, '1');
    assert.ok(!JSON.stringify(first).includes(secret), 'secret leaked through run outcome');
    assert.ok(!JSON.stringify(first.job).includes(secret), 'secret leaked through job view');

    const second = await data('POST', `${jobPath}/run`);
    assert.equal(second.outcome.success, true);
    assert.equal(second.outcome.message, 'ran:manual:2:alice');
    assert.equal(second.outcome.statusPatch.count, '2');
    assert.equal(second.job.statusSummary.count, '2');

    const manualRuns = await data('GET', `${jobPath}/runs?limit=10`);
    assert.equal(manualRuns.runs.length, 2);
    assert.equal(manualRuns.runs[0].status, 'success');
    assert.equal(manualRuns.runs[0].triggerType, 'manual');
    assert.equal(manualRuns.runs[0].triggerLabel, '手动');
    assert.ok(manualRuns.runs[0].output.includes('[log] tick 2'));
    assert.ok(!JSON.stringify(manualRuns).includes(secret), 'secret leaked through run history');

    const beforeAction = (await data('GET', '/api/task-jobs')).jobs.find((item) => item.id === jobId);
    const action = await data('POST', `${jobPath}/action`, {
      actionId: 'echo', values: { account: 'draft', pass: '' },
    });
    assert.equal(action.outcome.success, true);
    assert.equal(action.outcome.message, 'action:echo:draft');
    assert.equal(action.outcome.statusPatch.count, '2');
    assert.equal(action.job.lastRunAt, beforeAction.lastRunAt);
    assert.equal(action.job.lastStatus, beforeAction.lastStatus);
    assert.equal(action.job.statusSummary.count, '2');
    const actionRuns = await data('GET', `${jobPath}/runs?limit=10`);
    assert.equal(actionRuns.runs[0].triggerType, 'action');
    assert.equal(actionRuns.runs[0].triggerLabel, '按钮 · Echo');

    // Slow scheduled-path manual run proves the single-flight guard and stop
    // -> uncertain semantics (no automatic retry).
    const updated = await data('PUT', jobPath, {
      pluginId: id, name: 'E2E Task', cronExpression: jobCron, timezone: 'UTC',
      timeoutSeconds: 10, enabled: true, values: { account: 'slow' },
    });
    assert.equal(updated.job.values.account, 'slow');
    assert.equal(updated.job.savedSecrets.pass, true, 'omitted secret must be preserved');
    const slowRunPromise = send('POST', `${jobPath}/run`);
    let running = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const listing = await data('GET', '/api/task-jobs');
      if (listing.jobs.find((item) => item.id === jobId)?.lastStatus === 'running') {
        running = true;
        break;
      }
      await sleep(100);
    }
    assert.equal(running, true, 'slow manual run must report running');
    const conflict = await send('POST', `${jobPath}/run`);
    assert.equal(conflict.status, 409, 'single-flight guard must reject concurrent run');
    const stopped = await data('POST', `${jobPath}/stop`);
    assert.equal(stopped.stopped, true);
    const slowResult = await slowRunPromise;
    assert.ok(slowResult.ok && slowResult.body?.success, slowResult.text);
    const slowOutcome = slowResult.body.data.outcome;
    assert.equal(slowOutcome.success, false);
    assert.equal(slowOutcome.uncertain, true);
    assert.equal(slowOutcome.failureCode, 'cancelled');
    assert.equal(slowOutcome.error, '任务已被手动停止');
    assert.equal(slowResult.body.data.job.lastStatus, 'uncertain');
    const stoppedRuns = await data('GET', `${jobPath}/runs?limit=10`);
    assert.equal(stoppedRuns.runs[0].status, 'uncertain');
    assert.equal(stoppedRuns.runs[0].failureCode, 'cancelled');

    const duplicated = await data('POST', `${jobPath}/duplicate`);
    assert.notEqual(duplicated.job.id, jobId);
    assert.equal(duplicated.job.enabled, false);
    assert.deepEqual(duplicated.job.savedSecrets, {});
    assert.equal(duplicated.job.values.account, 'slow');
    assert.ok(!JSON.stringify(duplicated).includes(secret));
    const removedDuplicate = await data('DELETE', `/api/task-jobs/${duplicated.job.id}`);
    assert.equal(removedDuplicate.deleted, duplicated.job.id);

    const cleared = await data('DELETE', `${jobPath}/runs`);
    assert.equal(cleared.cleared, true);
    const emptyRuns = await data('GET', `${jobPath}/runs`);
    assert.equal(emptyRuns.runs.length, 0);

    const removedJob = await data('DELETE', jobPath);
    assert.equal(removedJob.deleted, jobId);
    const afterDelete = await send('DELETE', jobPath);
    assert.equal(afterDelete.status, 404);

    const disabled = await data('POST', `${install}/disable`, {
      expected_revision: enabled.install.revision,
    });
    await data('POST', `${install}/uninstall`, { expected_revision: disabled.install.revision });
    console.log('task-plugin-jobs-e2e-verified state_storage=persisted stop=uncertain secrets=encrypted');
  } finally {
    await new Promise((resolve) => {
      catalogServer.close(resolve);
      catalogServer.closeAllConnections();
    });
  }
}
