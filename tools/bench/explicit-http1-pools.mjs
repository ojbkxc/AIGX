// Bounded localhost-only HTTP/1 connection-state proof for benchmark fixtures.
import assert from 'node:assert/strict';
import { Agent, request as httpRequest } from 'node:http';

function localUrl(value) {
  const url = new URL(value);
  assert(url.protocol === 'http:' && url.hostname === '127.0.0.1' && !url.username
    && !url.password && !url.search && !url.hash, 'Only plain 127.0.0.1 benchmark URLs are allowed');
  return url.href.replace(/\/$/, '');
}

const monotonicMs = () => Number(process.hrtime.bigint()) / 1e6;

function explicitFetch(url, { agent, timing, method = 'GET', headers = {}, signal, body }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(localUrl(url), {
      agent, method, headers: { ...headers, ...(body && { 'content-length': Buffer.byteLength(body) }) }, signal,
    }, (res) => {
      timing.httpVersion = res.httpVersion;
      resolve({
        status: res.statusCode,
        ok: res.statusCode >= 200 && res.statusCode < 300,
        headers: { get: (name) => res.headers[name] },
        body: Object.assign(res, { cancel: async () => res.destroy() }),
      });
    });
    req.once('error', reject);
    req.once('socket', (socket) => {
      timing.socket = socket;
      timing.assignedAt = monotonicMs();
      timing.reused = req.reusedSocket;
      if (socket.connecting) {
        socket.once('connect', () => { timing.connectedAt = monotonicMs(); });
      }
    });
    req.once('finish', () => { timing.finishedWritingAt = monotonicMs(); });
    req.end(body);
  });
}

export async function poolWave({ endpoint, key, origin, width, arm, health, deadlineMs, request, summarize, keyFor, percentile }) {
  assert(Number.isInteger(width) && width >= 1 && width <= 1024);
  assert(arm === 'fresh' || arm === 'pre-established');
  endpoint = localUrl(endpoint);
  origin = localUrl(origin);
  health = localUrl(health);
  assert.equal(new URL(endpoint).origin, new URL(health).origin);
  // One private single-socket agent per slot, never shared across arms.
  const agents = Array.from({ length: width }, () => new Agent({
    keepAlive: true, maxSockets: 1, maxFreeSockets: 1,
  }));
  try {
    const beginWarm = monotonicMs();
    const warmed = arm === 'pre-established' ? await Promise.all(agents.map(async (agent) => {
      const timing = {};
      const response = await explicitFetch(health, { agent, timing, signal: AbortSignal.timeout(deadlineMs) });
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        assert(bytes <= 4096, 'Prewarm health body too large');
      }
      assert(response.status === 200 && timing.httpVersion === "1.1" && timing.socket && timing.connectedAt != null && !timing.reused,
        'Prewarm must open a new HTTP/1 socket and finish a 200 response');
      return timing.socket;
    })) : [];
    const warmupMs = warmed.length ? monotonicMs() - beginWarm : 0;
    assert.equal(new Set(warmed).size, warmed.length, 'Prewarm socket count mismatch');
    const start = monotonicMs();
    const rows = await Promise.all(agents.map((agent, index) => request(
      endpoint, keyFor(key, index), 'healthy', deadlineMs, false,
      (url, options, timing) => explicitFetch(url, { ...options, agent, timing }))));
    const elapsedMs = monotonicMs() - start;
    const maxSpreadMs = 1000; // guaranteed width must be invoked within the offered one-second window
    const dispatchSpreadMs = rows.at(-1).sentAt - rows[0].sentAt;
    const data = await fetch(origin + '/events', { redirect: 'error', signal: AbortSignal.timeout(4000) });
    assert(data.ok, 'Fixture event log unavailable');
    const events = await data.json();
    const report = summarize('healthy', rows, events);
    const uniqueSockets = new Set(rows.flatMap((r) => r.socket ? [r.socket] : [])).size;
    const matchedPrewarm = rows.filter((r, i) => r.reused && r.socket === warmed[i]).length;
    const newHandshakes = rows.filter((r) => !r.reused && r.connectedAt != null).length;
    const generatorMisses = rows.filter((r) => !Number.isFinite(r.sentAt) || r.sentAt - start > maxSpreadMs).length;
    const noWrongFixture = rows.every((r) => events[r.id]?.primary === 1 && events[r.id]?.backup === 0);
    const p99 = (fn) => percentile(rows.flatMap((r) => {
      const value = fn(r);
      return Number.isFinite(value) && value >= 0 ? [value] : [];
    }), .99);
    const valid = width === rows.length && new Set(rows.map((r) => r.id)).size === width
      && generatorMisses === 0 && dispatchSpreadMs <= maxSpreadMs
      && report.complete === width && noWrongFixture
      && rows.every((row) => row.httpVersion === "1.1")
      && report.extraDispatches === 0 && report.duplicateOutput === 0 && uniqueSockets === width
      && (arm === 'fresh' ? newHandshakes === width && matchedPrewarm === 0
        : newHandshakes === 0 && matchedPrewarm === width);
    return {
      arm, width, valid, warmupMs, prewarmSockets: warmed.length, uniqueSockets, matchedPrewarm,
      newHandshakes, generatorMisses, dispatchSpreadMs, elapsedMs,
      p99InvokeToClientSocketAssignmentMs: p99(r => r.assignedAt - r.sentAt),
      p99SocketAssignmentToClientConnectEventMs: p99(r => r.connectedAt - r.assignedAt),
      p99InvokeToClientWriteFinishMs: p99(r => r.finishedWritingAt - r.sentAt),
      ...report,
    };
  } finally {
    agents.forEach(agent => agent.destroy());
  }
}
