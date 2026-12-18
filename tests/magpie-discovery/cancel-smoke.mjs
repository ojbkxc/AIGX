import assert from 'node:assert/strict';

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// The test adapter, not the provider hook, owns a late response. A caller
// can finish on cancellation, but drain must wait for that response's body.
function begin(fetchHook, url, signal, body) {
  const completion = deferred();
  const onAbort = () => completion.reject(new DOMException('Cancelled', 'AbortError'));
  assert.equal(signal.aborted, false);
  signal.addEventListener('abort', onAbort, { once: true });
  const drained = (async () => {
    try {
      const response = await fetchHook(url, {
        signal, method: 'POST', headers: { 'content-type': 'application/json' }, body,
      });
      if (signal.aborted) {
        assert(response.body, 'late response must have a body to dispose');
        await response.body.cancel();
        return;
      }
      assert.equal(response.status, 200);
      const value = await response.text();
      if (!signal.aborted) completion.resolve(value);
    } catch (err) {
      completion.reject(err);
      throw err;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  })();
  void completion.promise.catch(() => {});
  void drained.catch(() => {});
  return { completed: completion.promise, drained };
}

export async function verifyPinnedCancel(fetchHook, setTransport, dummyKey, fixtureInput) {
  const fixtureUrl = 'https://fixture.invalid/v1/chat/completions';
  const urls = [fixtureUrl + '?lane=abort', fixtureUrl + '?lane=control'];
  const callers = [new AbortController(), new AbortController()];
  const arrivals = [deferred(), deferred()];
  const headers = [deferred(), deferred()];
  const callerAbort = deferred();
  const attempts = [0, 0];
  const aborts = [0, 0];
  const disposals = [0, 0];
  setTransport(async (input, init) => {
    const request = new Request(input, init);
    const lane = urls.indexOf(request.url);
    assert(lane >= 0, 'unexpected offline URL');
    assert.equal(++attempts[lane], 1, 'offline hook must not retry');
    assert.equal(init?.signal, callers[lane].signal, 'original hook lost the per-request signal');
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.get('authorization'), `Bearer ${dummyKey}`);
    assert.equal(request.headers.get('x-api-key'), dummyKey);
    assert.equal(request.headers.get('x-litellm-source'), 'magpie');
    request.signal.addEventListener('abort', () => {
      aborts[lane] += 1;
      if (lane === 0) callerAbort.resolve();
    });
    assert.equal(request.signal.aborted, false);
    assert.deepEqual(await request.json(), fixtureInput);
    arrivals[lane].resolve();
    // Ignore cancellation at the fake transport until headers are released,
    // producing a genuine late response without contacting any host.
    await headers[lane].promise;
    return new Response(new ReadableStream({
      start(controller) {
        if (lane === 1) {
          controller.enqueue(new TextEncoder().encode('control-ok'));
          controller.close();
        }
      },
      cancel() { disposals[lane] += 1; },
    }));
  });
  let timeout;
  const phases = (async () => {
    const [bad, good] = urls.map((url, i) =>
      begin(fetchHook, url, callers[i].signal, JSON.stringify(fixtureInput)));
    await Promise.all(arrivals.map(({ promise }) => promise));
    let released = false;
    const badDrained = bad.drained.then(() => { released = true; });
    void badDrained.catch(() => {});
    const aborted = assert.rejects(bad.completed, { name: 'AbortError' });
    void aborted.catch(() => {});
    callers[0].abort();
    await Promise.all([callerAbort.promise, aborted]);
    assert.equal(released, false, 'adapter released before receiving late headers');
    headers[1].resolve();
    assert.equal(await good.completed, 'control-ok');
    await good.drained;
    assert.equal(released, false, 'control completion must not release cancelled transport');
    headers[0].resolve();
    await badDrained;
    assert.deepEqual(attempts, [1, 1]);
    assert.deepEqual(aborts, [1, 0]);
    assert.deepEqual(disposals, [1, 0]);
  })();
  try {
    await Promise.race([phases, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('offline cancel fixture timed out')), 3000);
    })]);
  } finally {
    clearTimeout(timeout);
    headers.forEach(({ resolve }) => resolve());
    setTransport(undefined);
  }
}
