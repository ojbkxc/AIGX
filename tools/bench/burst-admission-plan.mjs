// Pure bookkeeping for a one-second synthetic burst. No network, target URL,
// real-time source, background tasks or retries. The runner supplies its clock.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const PLANNED = 10_000;
const SLOT_US = 100;
const WINDOW_US = PLANNED * SLOT_US;
const OUTCOMES = ['complete', 'gateway_busy', 'transport', 'other'];

function percentile(samples, quantile) {
  if (!samples.length) return null;
  const ordered = [...samples].sort((a, b) => a - b);
  return ordered[Math.ceil(quantile * ordered.length) - 1];
}

export function classifyTerminal({ transportError, status, error, complete }) {
  if (transportError) return 'transport';
  if (status === 503 && error?.type === 'gateway_busy' && error?.code === 'gateway_busy') return 'gateway_busy';
  return Number.isInteger(status) && status >= 200 && status < 300 && complete === true ? 'complete' : 'other';
}

export function oneSecondBurst({ maxInflight }) {
  assert(Number.isSafeInteger(maxInflight) && maxInflight >= 1 && maxInflight <= PLANNED);
  const active = new Map();
  const samples = Object.fromEntries(OUTCOMES.map(key => [key, []]));
  const admittedLateness = [];
  const successFromPlan = [];
  let timestamp = 0;
  let next = 0;
  let sent = 0;
  let missedLocal = 0;
  let overflow = 0;
  let timedOut = 0;
  let maxSeenInflight = 0;

  function monotonic(nowUs) {
    assert(Number.isSafeInteger(nowUs) && nowUs >= timestamp);
    timestamp = nowUs;
  }

  function take(nowUs) {
    monotonic(nowUs);
    if (nowUs >= WINDOW_US) {
      missedLocal += PLANNED - next;
      next = PLANNED;
      return null;
    }
    const due = 1 + Math.floor(nowUs / SLOT_US);
    if (due <= next) return null;
    // Do not turn a stalled driver into a catch-up flood. The previous slots
    // count as local misses, distinct from socket errors and gateway overload.
    missedLocal += due - next - 1;
    next = due;
    const id = due - 1;
    if (active.size >= maxInflight) {
      overflow += 1;
      return null;
    }
    const plannedUs = id * SLOT_US;
    active.set(id, { plannedUs, sentUs: nowUs });
    admittedLateness.push(nowUs - plannedUs);
    // "Sent" means handed to the runner for one dispatch attempt, not proof
    // that headers crossed the wire. Socket failures belong to transport.
    sent += 1;
    maxSeenInflight = Math.max(maxSeenInflight, active.size);
    return id;
  }

  function finish(id, nowUs, outcome) {
    monotonic(nowUs);
    assert(OUTCOMES.includes(outcome), 'unknown terminal outcome');
    const attempt = active.get(id);
    assert(attempt, 'slot was never sent or already finished');
    active.delete(id);
    samples[outcome].push(nowUs - attempt.sentUs);
    if (outcome === 'complete') successFromPlan.push(nowUs - attempt.plannedUs);
  }

  function drainExpired(nowUs) {
    assert(nowUs >= WINDOW_US, 'drain deadline cannot preempt arrival window');
    take(nowUs);
    for (const id of active.keys()) {
      finish(id, nowUs, 'transport');
      timedOut += 1;
    }
  }

  function result() {
    assert(next === PLANNED && active.size === 0, 'finish the arrival window and drain first');
    assert.equal(sent + missedLocal + overflow, PLANNED);
    assert.equal(OUTCOMES.reduce((sum, key) => sum + samples[key].length, 0), sent);
    return {
      planned: PLANNED, windowUs: WINDOW_US, sent, missedLocal, overflow, maxSeenInflight, timedOut,
      sendLatenessP99Us: percentile(admittedLateness, 0.99),
      outcome: Object.fromEntries(OUTCOMES.map(key => [key, {
        sampleCount: samples[key].length, sendToTerminalP99Us: percentile(samples[key], 0.99),
      }])),
      planToCompleteP99Us: percentile(successFromPlan, 0.99),
    };
  }

  return { take, finish, drainExpired, result };
}

function selfTest() {
  const exact = oneSecondBurst({ maxInflight: 1 });
  for (let i = 0; i < PLANNED; i++) {
    assert.equal(exact.take(i * SLOT_US), i);
    exact.finish(i, i * SLOT_US + 25, 'complete');
  }
  exact.take(WINDOW_US);
  assert.equal(exact.result().outcome.complete.sampleCount, PLANNED);
  assert.equal(exact.result().planToCompleteP99Us, 25);
  assert.equal(exact.result().missedLocal, 0);

  const lag = oneSecondBurst({ maxInflight: 1 });
  assert.equal(lag.take(0), 0);
  assert.equal(lag.take(100), null);
  lag.finish(0, 150, classifyTerminal({ status: 503, error: { code: 'gateway_busy', type: 'gateway_busy' } }));
  assert.equal(lag.take(499), 4);
  assert.equal(lag.take(499), null);
  assert.throws(() => lag.finish(0, 500, 'complete'));
  lag.drainExpired(WINDOW_US + 100);
  const report = lag.result();
  assert.equal(report.missedLocal, PLANNED - 3);
  assert.equal(report.sent, 2);
  assert.equal(report.overflow, 1);
  assert.equal(report.timedOut, 1);
  assert.equal(report.sendLatenessP99Us, 99);
  assert.equal(report.outcome.gateway_busy.sampleCount, 1);
  assert.equal(report.outcome.complete.sendToTerminalP99Us, null);
  assert.equal(classifyTerminal({ status: 503, error: { code: 'other' } }), 'other');
  assert.equal(classifyTerminal({ status: 200, complete: false }), 'other');
  console.log('10,000-slot no-network burst accounting self-test passed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== '--self-test' || process.argv.length !== 3) throw new Error('Use --self-test');
  selfTest();
}
