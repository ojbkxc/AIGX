// Local, deterministic gateway failover benchmark. No production traffic.
import assert from 'node:assert/strict';
import { poolWave } from './explicit-http1-pools.mjs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const cases = ['healthy', 'reject', 'slow', 'empty', 'midstream', 'protected'];
const prefix = 'bench-failover-';
const payloadTexts = ['fixture-first', 'fixture-last'];

function localUrl(value) {
  const url = new URL(value);
  assert(url.protocol === 'http:' && url.hostname === '127.0.0.1' && !url.username
    && !url.password && !url.search && !url.hash, 'Only plain 127.0.0.1 benchmark URLs are allowed');
  return url.href.replace(/\/$/, '');
}

function bounded(value, fallback, max) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  assert(Number.isInteger(n) && n >= 1 && n <= max, `Expected an integer between 1 and ${max}`);
  return n;
}

function benchmarkKeys(pool, single) {
  if (!pool) return single;
  assert(!single, 'Set a key pool or a single key, not both');
  let keys;
  try {
    keys = JSON.parse(pool);
  } catch {
    assert.fail('A key pool must be valid JSON');
  }
  assert(Array.isArray(keys) && keys.length >= 1 && keys.length <= 256 &&
    keys.every((key) => typeof key === 'string' && key.length > 0 && key.length <= 2048
      && /^[!-~]+$/.test(key)) && new Set(keys).size === keys.length,
  'A key pool must contain 1–256 distinct nonempty keys');
  return keys;
}

function keyFor(key, index) {
  return Array.isArray(key) ? key[index % key.length] : key;
}

function sse(res, id, model, values, done, reportedUsage = false) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const content of values) {
    const frame = { id, model, object: 'chat.completion.chunk', created: 1,
      choices: [{ index: 0, delta: { content }, finish_reason: null }] };
    res.write(`data: ${JSON.stringify(frame)}\n\n`);
  }
  if (done) {
    if (reportedUsage && values.length > 0) {
      const usage = { id, model, object: 'chat.completion.chunk', created: 1, choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } };
      res.write(`data: ${JSON.stringify(usage)}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  } else {
    // Flush a real output frame, then end the transport without a terminal event.
    setTimeout(() => res.destroy(), 75).unref();
  }
}

async function fixture(port = 0, reportedUsage = false) {
  const counts = new Map();
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/pool-health') return res.writeHead(200).end();
    if (req.method === 'GET' && req.url === '/events') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(Object.fromEntries(counts)));
    }
    const match = req.url?.match(/^\/(primary|backup)\/v1\/(chat\/completions|models)$/);
    if (!match) return res.writeHead(404).end();
    if (req.method === 'GET' && match[2] === 'models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ object: 'list', data: cases.map((name) => ({
        id: prefix + name, object: 'model', owned_by: 'fixture',
      })) }));
    }
    if (req.method !== 'POST' || match[2] !== 'chat/completions') return res.writeHead(405).end();
    try {
      let text = '';
      for await (const chunk of req) {
        text += chunk;
        if (text.length > 128 * 1024) return res.writeHead(413).end();
      }
      const { model, messages } = JSON.parse(text);
      // Some gateways expose a route-group alias while the fixture sees its backing model.
      const fixtureModel = typeof model === 'string' ? model.replace(/^upstream-/, '') : '';
      const name = fixtureModel.startsWith(prefix) ? fixtureModel.slice(prefix.length) : '';
      const marker = messages?.map((m) => typeof m.content === 'string' ? m.content : '')
        .map((line) => /(?:^|\s)(bench:[0-9a-f-]{36})(:overload)?(?:$|\s)/.exec(line)).find(Boolean);
      const id = marker?.[1];
      const injectOverload = !!marker?.[2];
      if (!id || !cases.includes(name)) return res.writeHead(400).end();
      if (counts.size >= 100_000 && !counts.has(id)) return res.writeHead(503).end();
      const lane = match[1];
      const item = counts.get(id) ?? { primary: 0, backup: 0 };
      item[lane] += 1;
      counts.set(id, item);
      if (lane === 'primary') {
        if (injectOverload || name === 'reject' || (name === 'protected' && item.primary === 1)) {
          if (injectOverload) item.injectedOverloads = (item.injectedOverloads ?? 0) + 1;
          res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' });
          return res.end(JSON.stringify({ error: { message: 'fixture upstream overloaded', type: 'server_error' } }));
        }
        if (name === 'slow') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(': startup heartbeat\n\n');
          const timer = setTimeout(() => res.end(), 60_000);
          res.on('close', () => clearTimeout(timer));
          return;
        }
        if (name === 'empty') return sse(res, id, model, [], true);
        if (name === 'midstream') return sse(res, id, model, payloadTexts.slice(0, 1), false);
      }
      return sse(res, id, model, payloadTexts, true, reportedUsage);
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

async function request(endpoint, key, name, deadlineMs, injectOverload = false, transport = null) {
  const start = performance.now();
  const id = `bench:${randomUUID()}`;
  const result = { id, status: null, headersMs: null, firstMs: null, lastContentMs: null, terminalMs: null,
    done: false, terminals: 0, contentAfterTerminal: false, errorFrame: false,
    duplicate: false, content: [], transportError: false, transportFailure: null };
  try {
    if (transport) result.sentAt = Number(process.hrtime.bigint()) / 1e6;
    const url = `${endpoint}/chat/completions`;
    const options = {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', ...(key && { authorization: `Bearer ${key}` }) },
      signal: AbortSignal.timeout(deadlineMs),
      body: JSON.stringify({ model: prefix + name, messages: [{ role: 'user', content: injectOverload ? id + ':overload' : id }],
        stream: true, max_tokens: 32 }),
    };
    const res = await (transport ? transport(url, options, result) : fetch(url, options));
    result.headersMs = performance.now() - start;
    result.status = res.status;
    if (!res.ok || !res.headers.get('content-type')?.includes('text/event-stream')) {
      await res.body?.cancel();
      return result;
    }
    const decoder = new TextDecoder();
    let state = '';
    for await (const bytes of res.body) {
      state += decoder.decode(bytes, { stream: true });
      if (state.length > 128 * 1024) throw new Error('Oversized SSE fixture response');
      let line;
      while ((line = state.indexOf('\n')) !== -1) {
        const frame = state.slice(0, line).trimEnd();
        state = state.slice(line + 1);
        if (frame === 'event: error') result.errorFrame = true;
        if (!frame.startsWith('data:')) continue;
        const data = frame.slice(5).trim();
        if (!data) continue;
        if (data === '[DONE]') {
          result.done = true;
          result.terminals += 1;
          result.terminalMs ??= performance.now() - start;
          continue;
        }
        const chunk = JSON.parse(data);
        if (chunk.error) result.errorFrame = true;
        for (const item of chunk.choices ?? []) {
          const piece = item.delta?.content;
          if (typeof piece === 'string' && piece.length > 0) {
            result.lastContentMs = performance.now() - start;
            result.firstMs ??= result.lastContentMs;
            result.contentAfterTerminal ||= result.done;
            result.content.push(piece);
          }
        }
      }
    }
  } catch (error) {
    result.transportError = true;
    result.transportFailure = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      ? 'client-deadline' : 'transport-or-decode';
  } finally {
    const text = result.content.join('');
    result.duplicate = payloadTexts.some((needle) => text.split(needle).length > 2);
  }
  return result;
}

function percentile(values, p) {
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted.length ? Math.round(sorted[Math.ceil(sorted.length * p) - 1]) : null;
}

function summarize(name, rows, events) {
  const valid = rows.filter((row) => row.status === 200 && row.terminals === 1 && !row.contentAfterTerminal
    && !row.errorFrame && !row.transportError && row.content.join('') === payloadTexts.join(''));
  const validRows = new Set(valid);
  const sample = (select) => valid.flatMap((row) => {
    const ms = select(row);
    return ms == null ? [] : [ms];
  });
  const times = sample((row) => row.firstMs);
  const headers = sample((row) => row.headersMs);
  const headerToContent = sample((row) => row.firstMs == null || row.headersMs == null
    ? null : row.firstMs - row.headersMs);
  const firstToTerminal = sample((row) => row.terminalMs == null || row.firstMs == null
    ? null : row.terminalMs - row.firstMs);
  const lastToTerminal = sample((row) => row.terminalMs == null || row.lastContentMs == null
    ? null : row.terminalMs - row.lastContentMs);
  const terminal = sample((row) => row.terminalMs);
  const fixtureObserved = rows.filter((row) => events[row.id]).length;
  const statuses = {};
  const transportFailures = {};
  for (const row of rows) {
    const code = row.status == null ? 'no-response' : String(row.status);
    statuses[code] = (statuses[code] ?? 0) + 1;
    if (row.transportFailure) {
      const failure = row.transportFailure;
      transportFailures[failure] = (transportFailures[failure] ?? 0) + 1;
    }
  }
  return {
    requests: rows.length,
    complete: valid.length,
    silentIncomplete: rows.filter((row) => row.status === 200 && !row.errorFrame
      && !row.transportError && !validRows.has(row)).length,
    fixtureObserved,
    statuses,
    transportFailures,
    validContinuations: name === 'midstream'
      ? rows.filter((row) => row.content.join('') === payloadTexts[0] && !row.done
        && (row.errorFrame || row.transportError) && !events[row.id]?.backup).length
      : null,
    failedOver: valid.filter((row) => events[row.id]?.primary && events[row.id]?.backup).length,
    extraDispatches: rows.reduce((sum, { id }) => sum + Math.max(0,
      (events[id]?.primary ?? 0) + (events[id]?.backup ?? 0) - 1), 0),
    protectedWithBackup: name === 'protected' ? rows.filter(({ id }) => events[id]?.backup).length : null,
    duplicateOutput: rows.filter((row) => row.duplicate).length,
    userVisibleErrors: rows.filter((row) => row.errorFrame || row.transportError || row.status !== 200).length,
    p50FirstContentMs: percentile(times, 0.5),
    p95FirstContentMs: percentile(times, 0.95),
    p99FirstContentMs: percentile(times, 0.99),
    p95HeadersMs: percentile(headers, 0.95),
    p95HeadersToFirstContentMs: percentile(headerToContent, 0.95),
    p95FirstContentToTerminalMs: percentile(firstToTerminal, 0.95),
    p95LastContentToTerminalMs: percentile(lastToTerminal, 0.95),
    p95TerminalMs: percentile(terminal, 0.95),
    p99TerminalMs: percentile(terminal, 0.99),
  };
}

async function run(endpoint, key, origin, samples, concurrency, deadlineMs, scenarios = cases) {
  const result = {};
  for (const name of scenarios) {
    const rows = [];
    let i = 0;
    const started = performance.now();
    await Promise.all(Array.from({ length: concurrency }, async () => {
      let slot;
      while ((slot = i++) < samples) {
        rows.push(await request(endpoint, keyFor(key, slot), name, deadlineMs));
      }
    }));
    const elapsed = Math.max(performance.now() - started, 0.01);
    const data = await fetch(`${origin}/events`, { redirect: 'error', signal: AbortSignal.timeout(2_000) });
    assert(data.ok, 'Fixture event log unavailable');
    const outcomes = summarize(name, rows, await data.json());
    result[name] = { ...outcomes, elapsedMs: Math.round(elapsed), completionsPerSecond: Math.round(outcomes.complete * 1000 / elapsed) };
  }
  return result;
}

// An absolute schedule gives both gateways the same offered load. If the
// generator misses a slot, never make it up in a burst or hide it from the gate.
async function runPaced(endpoint, key, origin, samples, concurrency, deadlineMs, rps, burstWidth = 0, faultEvery = 0) {
  const rows = [];
  const inFlight = new Set();
  const lateness = [];
  const started = performance.now();
  const interval = 1000 / rps;
  const maxLate = Math.max(1.25, 0.75 * interval);
  let lastDispatch = -Infinity;
  let peakInFlight = 0;
  let dispatched = 0;
  let firstBurstDispatch = null;
  let lastBurstDispatch = null;
  let lastBurstCompletion = null;
  const lead = burstWidth ? Math.floor((samples - burstWidth) / 2) : samples;
  const slots = Array.from({ length: lead }, () => ({ phase: 'baseline', count: 1 }));
  if (burstWidth) {
    slots.push({ phase: 'burst', count: burstWidth });
    slots.push(...Array.from({ length: samples - lead - burstWidth },
      () => ({ phase: 'recovery', count: 1 })));
  }
  const phases = {};
  for (const [index, { phase, count }] of slots.entries()) {
    const summary = (phases[phase] ??= {
      scheduled: 0, generatorMisses: 0, capacityMisses: 0,
      inFlightAtStart: inFlight.size, peakInFlight: inFlight.size,
    });
    summary.scheduled += count;
    const slot = started + index * interval;
    let now = performance.now();
    while (now < slot) {
      await delay(Math.max(1, Math.ceil(slot - now)));
      now = performance.now();
    }
    const late = now - slot;
    if (late > maxLate || now - lastDispatch < 0.25 * interval) {
      summary.generatorMisses += count;
      continue;
    }
    for (let j = 0; j < count; j++) {
      if (inFlight.size >= concurrency) {
        summary.capacityMisses += count - j;
        break;
      }
      const dispatchAt = performance.now();
      lateness.push(dispatchAt - slot);
      lastDispatch = now;
      if (phase === 'burst') {
        firstBurstDispatch ??= dispatchAt;
        lastBurstDispatch = dispatchAt;
      }
      const selectedForFault = phase === 'burst' && faultEvery > 0 && j % faultEvery === 0;
      const pending = request(endpoint, keyFor(key, dispatched++), 'healthy', deadlineMs, selectedForFault).then((row) => {
        rows.push({ ...row, phase, selectedForFault });
        if (phase === 'burst') lastBurstCompletion = performance.now();
      });
      inFlight.add(pending);
      peakInFlight = Math.max(peakInFlight, inFlight.size);
      summary.peakInFlight = Math.max(summary.peakInFlight, inFlight.size);
      void pending.finally(() => inFlight.delete(pending));
    }
  }
  await Promise.all(inFlight);
  const elapsed = Math.max(performance.now() - started, 0.01);
  const data = await fetch(`${origin}/events`, { redirect: 'error', signal: AbortSignal.timeout(2_000) });
  assert(data.ok, 'Fixture event log unavailable');
  const events = await data.json();
  const outcomes = summarize('healthy', rows, events);
  const byPhase = Object.fromEntries(Object.entries(phases).map(([phase, summary]) => [phase, {
    ...summarize('healthy', rows.filter((row) => row.phase === phase), events), ...summary,
  }]));
  if (faultEvery) {
    const selected = rows.filter((row) => row.selectedForFault);
    const overloaded = selected.filter((row) => events[row.id]?.injectedOverloads);
    byPhase.burst.overload = {
      scheduled: Math.ceil(burstWidth / faultEvery),
      dispatched: selected.length,
      exercised: overloaded.length,
      responses503: overloaded.reduce((sum, row) => sum + events[row.id].injectedOverloads, 0),
      recovered: summarize('healthy', overloaded, events).complete,
      uninjectedFailures: summarize('healthy',
        rows.filter((row) => row.phase === 'burst' && !row.selectedForFault), events).userVisibleErrors,
    };
  }
  if (burstWidth && firstBurstDispatch != null) {
    byPhase.burst.dispatchSpreadMs = Math.round(lastBurstDispatch - firstBurstDispatch);
    byPhase.burst.drainMs = byPhase.burst.requests === burstWidth
      ? Math.round(lastBurstCompletion - firstBurstDispatch) : null;
  }
  const total = (field) => Object.values(phases).reduce((sum, phase) => sum + phase[field], 0);
  return {
    ...outcomes, scheduled: samples, offeredRps: rps, burstWidth, elapsedMs: Math.round(elapsed),
    generatorMisses: total('generatorMisses'), capacityMisses: total('capacityMisses'),
    peakInFlight, p99DispatchLagMs: percentile(lateness, 0.99),
    ...(burstWidth ? { phases: byPhase } : {}),
    completionsPerSecond: Math.round(outcomes.complete * 1000 / elapsed),
  };
}

// Alternate which measured run goes first, and never score a faster failure
// as a win. Cold-start and fault behavior belong to a different report.
async function pairedHealthy(targets, origin, {
  rounds, warmup, samples, concurrency, deadlineMs, socket = false, builds = false, offeredRps = null, burstWidth = 0, faultEvery = 0,
}) {
  const [candidate, baseline] = targets;
  assert(candidate[1] && baseline[1] && !targets[2]?.[1],
    'Paired healthy mode requires exactly two configured gateways');
  assert.notEqual(localUrl(candidate[1]), localUrl(baseline[1]), 'Use separate gateway endpoints');
  assert(rounds >= 4 && rounds % 2 === 0, 'Paired runs need at least four rounds and an even round count');
  assert(samples >= 100 && samples >= concurrency
    && warmup >= (offeredRps ? Math.min(32, concurrency) : concurrency),
  'Use enough measured and warmup requests for the selected arrival mode');
  assert(2 * rounds * (warmup + samples) <= 50_000, 'Use fewer measured or warmup runs per fixture');
  assert(!burstWidth || (offeredRps && burstWidth <= concurrency && samples - burstWidth >= 20),
    'Burst mode needs a fixed rate, enough in-flight slots and at least 20 baseline/recovery requests');
  assert(!faultEvery || (burstWidth && faultEvery >= 2 && faultEvery <= burstWidth),
    'Burst overload injection requires a cadence from 2 through the wave width');
  const sample = async (endpoint, key, count, burst = 0) => offeredRps
    ? runPaced(localUrl(endpoint), key, origin, count, concurrency, deadlineMs,
      offeredRps, burst, burst ? faultEvery : 0)
    : (await run(localUrl(endpoint), key, origin, count, concurrency, deadlineMs, ['healthy'])).healthy;
  const perRound = [];
  for (let i = 0; i < rounds; i++) {
    const order = i % 2 === 0 ? [candidate, baseline] : [baseline, candidate];
    const reports = {};
    for (const [label, endpoint, key] of order) {
      const warm = await sample(endpoint, key, warmup);
      assert.equal(warm.fixtureObserved, warm.requests, `${label}: invalid warmup fixture coverage`);
      assert(warm.requests > 0 && warm.complete === warm.requests, `${label}: warmup not healthy`);
      reports[label] = await sample(endpoint, key, samples, burstWidth);
      if (!offeredRps) {
        assert.equal(reports[label].fixtureObserved, samples, `${label}: incomplete fixture coverage`);
      }
    }
    perRound.push({ order: order.map(([label]) => label), reports });
  }
  const better = (field, direction) => perRound.filter(({ reports }) =>
    (reports[candidate[0]][field] - reports[baseline[0]][field]) * direction > 0).length;
  const qualified = (item, count) => !!item
    && item.complete === count && item.fixtureObserved === count && item.requests === count
    && !item.generatorMisses && !item.capacityMisses && item.extraDispatches === 0
    && !item.duplicateOutput && !item.userVisibleErrors && !item.silentIncomplete;
  const allHealthy = perRound.every(({ reports }) =>
    Object.values(reports).every((item) => qualified(item, samples)));
  const phaseComparisons = {};
  if (burstWidth) {
    for (const phase of ['baseline', 'burst', 'recovery']) {
      const valid = perRound.map(({ reports }) => [
        reports[candidate[0]].phases[phase], reports[baseline[0]].phases[phase],
      ]).filter((items) => items.every((item) => item && qualified(item, item.scheduled))
        && (phase !== 'burst' || !faultEvery || items.every((item) =>
          item.overload?.exercised === item.overload?.scheduled)));
      const wins = (key) => valid.filter(([left, right]) => left[key] < right[key]).length;
      phaseComparisons[phase] = {
        qualifiedPairs: valid.length,
        wins: valid.length ? {
          p99First: wins('p99FirstContentMs'), p99Done: wins('p99TerminalMs'),
          ...(phase === 'burst' ? { drain: wins('drainMs') } : {}),
        } : null,
      };
    }
  }
  return {
    mode: builds ? 'paired-aigx-builds' : socket ? 'paired-same-build-socket' : 'paired-warm-healthy',
    arrivalMode: burstWidth ? 'fixed-rate-with-burst' : offeredRps ? 'fixed-rate' : 'fixed-concurrency',
    offeredRps, burstWidth, faultEvery, samplesPerGateway: samples * rounds, concurrency, warmupPerRound: warmup,
    rounds: perRound, healthGatePassed: allHealthy,
    ...(burstWidth ? { phaseComparisons } : {}),
    [builds ? 'candidateWins' : socket ? 'nodelayWins' : 'aigxWins']: allHealthy && !faultEvery ? {
      p95: better('p95FirstContentMs', -1),
      p99: better('p99FirstContentMs', -1),
      p95Tail: better('p95LastContentToTerminalMs', -1),
      p95Done: better('p95TerminalMs', -1),
      ...(offeredRps ? {} : { throughput: better('completionsPerSecond', 1) }),
    } : null,
  };
}

if (process.argv[2] === '--explicit-pools') {
  const endpoint = localUrl(process.env.AIGX_BENCH_URL);
  const origin = localUrl(process.env.FAILOVER_FIXTURE_URL);
  assert.notEqual(new URL(endpoint).origin, new URL(origin).origin, 'Use a separate gateway and fixture');
  const health = new URL('/livez', endpoint).href;
  const key = benchmarkKeys(process.env.AIGX_BENCH_KEYS, process.env.AIGX_BENCH_KEY);
  const width = bounded(process.env.FAILOVER_BURST_WIDTH, 512, 1024);
  const rounds = bounded(process.env.FAILOVER_ROUNDS, 6, 24);
  const deadlineMs = bounded(process.env.FAILOVER_DEADLINE_MS, 8000, 120000);
  assert(rounds >= 4 && rounds % 2 === 0, 'Use even paired rounds');
  const pairs = [];
  for (let i = 0; i < rounds; i++) {
    const order = i % 2 ? ['pre-established', 'fresh'] : ['fresh', 'pre-established'];
    const reports = {};
    for (const arm of order) {
      try {
        reports[arm] = await poolWave({ endpoint, key, origin, width, arm, health, deadlineMs,
          request, summarize, keyFor, percentile });
      } catch {
        reports[arm] = { valid: false, failure: 'pool-wave-setup-or-fixture' };
      }
    }
    pairs.push({ order, reports, qualified: Object.values(reports).every(r => r.valid) });
  }
  process.stdout.write(JSON.stringify({ mode: 'explicit-http1-pools', rounds: pairs,
    qualifiedPairs: pairs.filter(pair => pair.qualified).length }, null, 2) + '\n');
  if (pairs.some(pair => !pair.qualified)) process.exitCode = 1;
} else if (process.argv[2] === '--self-test-pools') {
  const { origin, server } = await fixture();
  try {
    const url = origin + '/primary/v1';
    const health = origin + '/pool-health';
    for (const arm of ['fresh', 'pre-established']) {
      const run = await poolWave({ endpoint: url, key: '', origin, width: 8, arm, health, deadlineMs: 2000,
        request, summarize, keyFor, percentile });
      assert(run.valid, JSON.stringify(run));
      assert.equal(run.matchedPrewarm, arm === 'fresh' ? 0 : 8);
      assert.equal(run.newHandshakes, arm === 'fresh' ? 8 : 0);
    }
    console.log('PASS: explicit eight distinct fresh and eight exact reused HTTP/1 sockets');
  } finally {
    server.closeAllConnections();
    server.close();
  }
} else if (process.argv[2] === '--fixture') {
  const port = process.argv[3] == null ? 0 : bounded(process.argv[3], 0, 65535);
  const usage = process.env.FAILOVER_FIXTURE_USAGE ?? 'omitted';
  assert(['omitted', 'reported'].includes(usage), 'Fixture usage must be omitted or reported');
  const { origin } = await fixture(port, usage === 'reported');
  process.stdout.write(JSON.stringify({ fixture: origin, primary: `${origin}/primary/v1`, backup: `${origin}/backup/v1` }) + '\n');
} else if (process.argv[2] === '--self-test') {
  const { server, origin } = await fixture();
  try {
    const healthy = await request(`${origin}/primary/v1`, '', 'healthy', 2000);
    assert(healthy.done && healthy.content.join('') === payloadTexts.join(''));
    const bad = await request(`${origin}/primary/v1`, '', 'reject', 2000);
    assert(bad.status === 503 && !bad.done);
    const injected = await request(`${origin}/primary/v1`, '', 'healthy', 2000, true);
    assert(injected.status === 503 && !injected.done);

    const slow = await request(`${origin}/primary/v1`, '', 'slow', 200);
    assert(slow.firstMs === null && slow.transportFailure === 'client-deadline');
    const disrupted = await request(`${origin}/primary/v1`, '', 'midstream', 2000);
    assert(disrupted.content.join('') === payloadTexts[0] && !disrupted.done && disrupted.transportError);
    const events = await (await fetch(`${origin}/events`)).json();
    assert.equal(summarize('midstream', [disrupted], events).validContinuations, 1);
    assert.equal(events[injected.id]?.injectedOverloads, 1);
    const healthySummary = summarize('healthy', [healthy], events);
    assert.equal(healthySummary.fixtureObserved, 1);
    assert(healthy.headersMs <= healthy.firstMs && healthy.firstMs <= healthy.lastContentMs
      && healthy.lastContentMs <= healthy.terminalMs);
    assert(healthySummary.p95TerminalMs >= healthySummary.p95FirstContentMs);
    for (const invalid of [{ ...healthy, terminals: 2 }, { ...healthy, contentAfterTerminal: true }]) {
      const summary = summarize('healthy', [invalid], events);
      assert.equal(summary.complete, 0);
      assert.equal(summary.silentIncomplete, 1);
      assert.equal(summary.p95TerminalMs, null);
    }
    assert(confirmLoopbackOnly());
    assert.equal(keyFor(benchmarkKeys('["fixture-a","fixture-b"]'), 3), 'fixture-b');
    assert.throws(() => benchmarkKeys('["fixture-a","fixture-a"]'), /distinct/);
    assert.throws(() => benchmarkKeys('{"secret":"do-not-print"}'), /key pool/);

    const paired = await pairedHealthy([
      ['AIGX', `${origin}/primary/v1`, ''], ['Agent2API', `${origin}/backup/v1`, ''],
    ], origin, { rounds: 4, warmup: 2, samples: 100, concurrency: 2, deadlineMs: 2000 });
    assert.equal(paired.healthGatePassed, true);
    assert.equal(paired.samplesPerGateway, 400);
    assert.deepEqual(paired.rounds.map(({ order }) => order[0]), ['AIGX', 'Agent2API', 'AIGX', 'Agent2API']);
    const socket = await pairedHealthy([
      ['TCP_NODELAY=1', `${origin}/primary/v1`, ''], ['TCP_NODELAY=0', `${origin}/backup/v1`, ''],
    ], origin, { rounds: 4, warmup: 2, samples: 100, concurrency: 2, deadlineMs: 2000, socket: true });
    assert.equal(socket.mode, 'paired-same-build-socket');
    assert(socket.healthGatePassed && socket.nodelayWins && !socket.aigxWins);
    const paced = await pairedHealthy([
      ['TCP_NODELAY=1', `${origin}/primary/v1`, ''], ['TCP_NODELAY=0', `${origin}/backup/v1`, ''],
    ], origin, { rounds: 4, warmup: 4, samples: 100, concurrency: 4, deadlineMs: 2000,
      socket: true, offeredRps: 100 });
    assert.equal(paced.arrivalMode, 'fixed-rate');
    assert.equal(paced.offeredRps, 100);
    const pacedReports = paced.rounds.flatMap(({ reports }) => Object.values(reports));
    assert(pacedReports.every((report) => report.scheduled
      === report.requests + report.generatorMisses + report.capacityMisses));
    assert.equal(paced.healthGatePassed, pacedReports.every((report) =>
      report.complete === report.scheduled && report.fixtureObserved === report.scheduled));
    if (paced.healthGatePassed) {
      assert(!('throughput' in paced.nodelayWins));
    } else {
      assert.equal(paced.nodelayWins, null);
    }
    const burst = await runPaced(`${origin}/primary/v1`, '', origin, 28, 16, 2000, 100, 8);
    assert.equal(burst.phases.burst.scheduled, 8);
    assert.equal(burst.phases.recovery.scheduled, 10);
    if (burst.phases.burst.complete === 8) {
      assert(burst.phases.burst.drainMs >= burst.phases.burst.dispatchSpreadMs);
    }

    assert.equal(burst.requests + burst.capacityMisses + burst.generatorMisses, 28);
    const limited = await runPaced(`${origin}/primary/v1`, '', origin, 40, 1, 2000, 1000);
    assert.equal(limited.requests + limited.capacityMisses + limited.generatorMisses, limited.scheduled);

    assert.deepEqual(socket.rounds.map(({ order }) => order[0]),
      ['TCP_NODELAY=1', 'TCP_NODELAY=0', 'TCP_NODELAY=1', 'TCP_NODELAY=0']);

    await assert.rejects(pairedHealthy([
      ['AIGX', `${origin}/primary/v1`, ''], ['Agent2API', `${origin}/primary/v1`, ''],
    ], origin, { rounds: 4, warmup: 2, samples: 100, concurrency: 2, deadlineMs: 2000 }), /separate gateway/);
    process.stdout.write('PASS: deterministic fixture, SSE timing, incomplete response and loopback restriction\n');
  } finally {
    server.closeAllConnections();
    server.close();
  }
} else {
  const origin = localUrl(process.env.FAILOVER_FIXTURE_URL);
  const socket = process.argv[2] === '--paired-socket';
  const builds = process.argv[2] === '--paired-aigx-builds';
  const paired = socket || builds || process.argv[2] === '--paired-healthy';
  const offeredRps = bounded(process.env.FAILOVER_OFFERED_RPS, null, 1000);
  assert(paired || !offeredRps, 'Fixed-rate mode requires a paired benchmark');
  const burstWidth = bounded(process.env.FAILOVER_BURST_WIDTH, 0, 1024);
  const faultEvery = bounded(process.env.FAILOVER_BURST_OVERLOAD_EVERY, 0, 1024);
  assert(!faultEvery || burstWidth, 'Overload injection requires a burst');
  assert(!burstWidth || (paired && offeredRps), 'Burst mode requires a paired fixed-rate benchmark');
  const samples = bounded(process.env.FAILOVER_SAMPLES, paired ? 200 : 30, 10_000);
  const concurrency = bounded(process.env.FAILOVER_CONCURRENCY, 4, burstWidth ? 1152 : 64);
  const deadlineMs = bounded(process.env.FAILOVER_DEADLINE_MS, 10_000, 120_000);
  const targets = [
    ['AIGX', process.env.AIGX_BENCH_URL, benchmarkKeys(process.env.AIGX_BENCH_KEYS, process.env.AIGX_BENCH_KEY)],
    ['Agent2API', process.env.A2A_BENCH_URL, process.env.A2A_BENCH_KEY],
    ['AIGX → Agent2API', process.env.AIGX_A2A_BENCH_URL, process.env.AIGX_A2A_BENCH_KEY],
  ];
  if (paired) {
    const comparison = socket || builds ? [
      [builds ? 'AIGX candidate' : 'TCP_NODELAY=1', process.env.AIGX_BENCH_URL, targets[0][2]],
      [builds ? 'AIGX baseline' : 'TCP_NODELAY=0', process.env.AIGX_BASELINE_BENCH_URL,
        benchmarkKeys(process.env.AIGX_BASELINE_BENCH_KEYS, process.env.AIGX_BASELINE_BENCH_KEY)],
    ] : targets;
    const report = await pairedHealthy(comparison, origin, {
      samples, concurrency, deadlineMs, socket, builds, offeredRps, burstWidth, faultEvery,
      rounds: bounded(process.env.FAILOVER_ROUNDS, 6, 40),
      warmup: bounded(process.env.FAILOVER_WARMUP, 30, 1000),
    });
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    if (!report.healthGatePassed) process.exitCode = 1;
  } else {
    const reports = {};
    for (const [label, endpoint, key] of targets) {
      if (endpoint) reports[label] = await run(localUrl(endpoint), key, origin, samples, concurrency, deadlineMs);
    }
    if (process.argv[2] === '--single-aigx') {
      assert(reports.AIGX && !reports.Agent2API && !reports['AIGX → Agent2API'],
        'A single-gateway result must not be presented as a comparison');
    } else {
      assert(reports.AIGX && reports.Agent2API, 'Set both gateway URLs for a valid comparison');
    }
    for (const [label, report] of Object.entries(reports)) {
      for (const [name, result] of Object.entries(report)) {
        assert.equal(result.fixtureObserved, result.requests, `${label} / ${name}: missing fixture hits; do not compare`);
      }
    }
    process.stdout.write(JSON.stringify({ samples, concurrency, deadlineMs, reports }, null, 2) + '\n');
  }
}

function confirmLoopbackOnly() {
  return ['https://127.0.0.1', 'http://example.org', 'http://key@127.0.0.1'].every((url) => {
    try { localUrl(url); return false; } catch { return true; }
  });
}
