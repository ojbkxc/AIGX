// Explicit opt-in only. This tests a pinned original package on a normalized
// loopback source, never the upstream catalog or real status/notification delivery.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const pluginId = 'agent2api-task-ai-status-watch';
const version = '1.0.0';
const sourceId = 'e2e-pinned-status-watch';
const archiveSha256 = '06eb45d958cf3e5f67d464aa27e1fa91ea353d48582d191870d1a286d0149256';
const moduleSha256 = 'a40a225d578f8d2f79c7e747ae374c0b059ad3eaee491447b2a5c3ae9690c5c8';
const trustedKey = {
  key_id: 'official-2026',
  public_key: '7cdac378ff9bf23b72ae1b686f19859b3c802c26eed13c699f7df39f027352d6',
};

export function pinnedTaskArchive() {
  assert.equal(process.env.AIGX_E2E_OFFICIAL_TASK_ONLY, '1');
  const path = process.env.AIGX_TEST_PINNED_SIGNED_TASK_ZIP;
  assert.ok(path, 'AIGX_TEST_PINNED_SIGNED_TASK_ZIP is required');
  assert.equal(process.platform, 'linux');
  // Include down/unaddressed devices; only lo may exist in the isolated namespace.
  const devices = readFileSync('/proc/self/net/dev', 'utf8').trim().split('\n').slice(2);
  assert.deepEqual(devices.map((row) => row.split(':')[0].trim()), ['lo'],
    'loopback-only network namespace required');
  assert.equal(statSync(path).size, 10625);
  const archive = readFileSync(path);
  assert.equal(createHash('sha256').update(archive).digest('hex'), archiveSha256);
  return archive;
}

async function installPinned(data, archive) {
  const src = '/api/plugins/sources/' + sourceId;
  const install = '/api/plugins/installs/' + pluginId;
  const files = new Map([['/task.zip', archive]]);
  const server = http.createServer((req, res) => {
    const bytes = req.method === 'GET' && files.get(req.url);
    res.writeHead(bytes ? 200 : 404, {
      'content-type': req.url === '/catalog.json' ? 'application/json' : 'application/octet-stream',
    });
    res.end(bytes || '');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    files.set('/catalog.json', Buffer.from(JSON.stringify({
      schemaVersion: 2,
      plugins: [{ id: pluginId, name: 'AI Status Watch', category: 'scheduled_task', releases: [{
        version, asset: {
          url: origin + '/task.zip', size: archive.length, target: 'task-script',
          sha256: archiveSha256, module_sha256: moduleSha256,
        },
      }] }],
    })));
    const saved = await data('PUT', src, {
      expected_revision: 0, trusted_keys: [trustedKey], signature_format: 'a2a_task_v1',
      url: origin + '/catalog.json',
    });
    const { source } = await data('POST', src + '/refresh', { expected_revision: saved.source.revision });
    const verified = await data('POST', src + '/verify', {
      plugin_id: pluginId, version, expected_source_revision: source.revision,
      expected_snapshot_revision: source.snapshot.revision,
    });
    assert.equal(verified.install_approved, false);
    assert.equal(verified.runtime_authorized, false);
    const { preview } = verified;
    assert.equal(preview.verification_state, 'verified');
    assert.equal(preview.signature_state, 'verified');
    assert.equal(preview.signature_detail, 'verified_a2a_task_v1');
    assert.equal(preview.archive_sha256, archiveSha256);
    assert.equal(preview.module_sha256, moduleSha256);
    assert.equal(preview.permissions.notify, true);
    assert.equal(preview.permissions.captcha, false);
    assert.ok(preview.permissions.domains.includes('www.githubstatus.com'));
    const approved = await data('POST', install + '/approve', {
      source_id: sourceId, version, expected_install_revision: 0,
      expected_preview_revision: preview.preview_revision, acknowledge_unsigned: false,
    });
    assert.equal(approved.install_approved, true);
    assert.equal(approved.runtime_authorized, false);
    const approval = approved.install.versions[version].approval;
    assert.equal(approval.permissions_digest, preview.permissions_digest);
    assert.equal(approval.signature_format, 'a2a_task_v1');
    const enabled = await data('POST', install + '/enable', {
      version, expected_revision: approved.install.revision,
    });
    assert.equal(enabled.install.versions[version].installed, true);
    assert.equal(enabled.runtime_authorized, true);
    console.log('official-task-admission', JSON.stringify({
      sourceId, pluginId, version, archiveSha256, moduleSha256,
      signature: preview.signature_detail, permissions: approval.permissions_digest,
      approvalRevision: approval.revision, installRevision: enabled.install.revision,
    }));
    return enabled.install.revision;
  } finally {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
}

function checkHistory(run, trigger) {
  assert.equal(run.triggerType, trigger);
  assert.equal(run.status, 'success', run.error);
  assert.ok(run.finishedAt >= run.startedAt);
  assert.match(run.output, /开始巡检 1 家/);
  assert.match(run.output, /\[失败\] GitHub/);
}

export async function verifyOfficialTask({ base, api, adminToken, restart }) {
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
  const send = (method, path, body) => api(base, method, path, body, adminToken);
  const data = async (method, path, body) => {
    const result = await send(method, path, body);
    assert.ok(result.ok && result.body?.success, [method, path, result.status, result.text].join(' '));
    return result.body.data;
  };
  const revision = await installPinned(data, pinnedTaskArchive());
  async function checkRunner() {
    const listing = await data('GET', '/api/task-plugins');
    assert.equal(listing.proxy_supported, true);
    assert.equal(listing.notify_supported, true);
    assert.equal(listing.captcha_supported, true);
    const plugin = listing.plugins.find((entry) => entry.id === pluginId);
    assert.equal(plugin?.runtimeReady, true);
    assert.equal(plugin.archiveSha256, archiveSha256);
    assert.equal(plugin.moduleSha256, moduleSha256);
    assert.equal(plugin.notifyChannel, 'notification_center');
    assert.equal(plugin.captchaChannel, 'admin_console');
  }
  await checkRunner();
  const { job } = await data('POST', '/api/task-jobs', {
    pluginId, name: 'Offline Status Watch', timezone: 'UTC', cronExpression: '* * * * *',
    enabled: false, timeoutSeconds: 25, values: { services: ['github'], notifyPolicy: 'off' },
  });
  const path = '/api/task-jobs/' + job.id;
  const history = async () => (await data('GET', path + '/runs')).runs;
  const readJob = async () => (await data('GET', '/api/task-jobs')).jobs.find((item) => item.id === job.id);
  assert.equal(job.nextRunAt, null);
  const manual = await data('POST', path + '/run');
  assert.equal(manual.outcome.success, true, manual.outcome.error);
  // The script ran, but its live probe must fail inside this network namespace.
  assert.equal(manual.outcome.level, 'error');
  assert.match(manual.outcome.message, /全部厂商状态页请求失败/);
  assert.equal(manual.outcome.storageUpdated, true);
  const first = await history();
  assert.equal(first.length, 1);
  checkHistory(first[0], 'manual');
  const armed = await data('PATCH', path, { enabled: true });
  const due = armed.job.nextRunAt;
  assert.ok(due > first[0].finishedAt && due <= Date.now() + 60000);
  // From this point to completion use only read endpoints. No clock edits,
  // manual invocation, forged trigger or direct DB updates.
  await sleep(Math.max(0, due - Date.now()));
  let scheduled;
  while (Date.now() < due + 40000) {
    const runs = await history();
    if (runs.length === 2 && runs[0].status !== 'running') {
      scheduled = runs[0];
      break;
    }
    await sleep(500);
  }
  assert.ok(scheduled, 'scheduler did not finish the due job');
  checkHistory(scheduled, 'schedule');
  assert.notEqual(scheduled.id, first[0].id);
  assert.ok(scheduled.startedAt >= due);
  const after = await readJob();
  assert.equal(after.nextRunAt, due + 60000);
  assert.match(after.statusSummary.monitoredCount, /^1 家.*失败 1/);
  const paused = await data('PATCH', path, { enabled: false });
  assert.equal(paused.job.nextRunAt, null);
  console.log('official-task-offline-runs', JSON.stringify({
    jobId: job.id, due, nextRunAt: after.nextRunAt, monitoredCount: after.statusSummary.monitoredCount,
    runs: [first[0], scheduled].map(({ id, triggerType, startedAt, finishedAt, status }) =>
      ({ id, triggerType, startedAt, finishedAt, status })),
    probe: 'failed_offline', notification: 'off',
  }));

  adminToken = await restart();
  await checkRunner();
  assert.deepEqual(await history(), [scheduled, first[0]]);
  assert.equal((await readJob()).nextRunAt, null);
  const install = '/api/plugins/installs/' + pluginId;
  const disabled = await data('POST', install + '/disable', { expected_revision: revision });
  assert.equal(disabled.runtime_authorized, false);
  assert.equal((await send('POST', path + '/run')).status, 409);
  const removed = await data('POST', install + '/uninstall', { expected_revision: disabled.install.revision });
  assert.equal(removed.runtime_authorized, false);
  assert.equal(removed.runner_attached, false);
  assert.equal((await send('POST', path + '/run')).status, 409);
  assert.deepEqual(await history(), [scheduled, first[0]]);
  console.log('official-task-offline-restart-history-disable-uninstall-verified');
}
