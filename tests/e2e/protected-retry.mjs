// Exercises the real gateway, not the mocked frontend or a live supplier.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export async function verifyProtectedRetry({ gateway, upstream, admin, newKey, password }) {
  for (const [caseName, stream, exhausted, managed = false] of [
    ['json', false, false], ['stream', true, false], ['exhausted', false, true],
    ['managed-json-exhausted', false, true, true],
    ['managed-stream-exhausted', true, true, true],
  ]) {
    const model = `e2e-protected-retry-${caseName}`;
    const price = await admin('POST', '/api/pricing', {
      model_name: model, input_price: 5000, output_price: 10000, price_type: 'token',
    });
    assert.ok(price.ok, `${model}: fixture tariff`);
    const createRoute = async (route) => {
      const isPrimary = route === 'primary';
      const result = await admin('POST', '/api/channels', {
        name: `${model}-${route}`, channel_type: 'openai_compatible',
        base_url: `${upstream}/v1`, models: [model], status: 'enabled',
        priority: isPrimary ? 200 : 100, weight: 100,
        api_key: `sk-fixture-protected-${route}`,
        ...(isPrimary ? { failure_policy: managed ? 'upstream_managed' : 'request_only' } : {}),
      });
      assert.ok(result.ok && result.body?.data?.id, `${model}: configure ${route}`);
      if (isPrimary && managed) {
        assert.equal(result.body.data.failure_policy, 'upstream_managed', `${model}: policy round-trip`);
      }
      return result.body.data.id;
    };
    const primary = await createRoute('primary');
    const backup = await createRoute('backup');
    const key = await newKey(model, [model]);
    const response = await fetch(`${gateway}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key.key}` },
      body: JSON.stringify({
        model, stream, max_tokens: 64, messages: [{ role: 'user', content: `protected retry ${caseName}` }],
        ...(stream ? { stream_options: { include_usage: true } } : {}),
      }),
      signal: AbortSignal.timeout(12_000),
    });
    const body = await response.text();
    const attemptResponse = await fetch(`${upstream}/test/protected-retry-counts`, {
      signal: AbortSignal.timeout(5_000),
    });
    assert.ok(attemptResponse.ok);
    const attempts = await attemptResponse.json();
    const primaryTimes = attempts[`${model}:primary`] ?? [];
    assert.equal(primaryTimes.length, managed ? 1 : 2, `${model}: expected attempts (HTTP ${response.status})`);
    if (!managed) {
      assert.ok(primaryTimes[1] - primaryTimes[0] >= 950, `${model}: respect the upstream's one-second Retry-After`);
    }
    assert.equal((attempts[`${model}:backup`] ?? []).length, 0, `${model}: never use the eligible backup`);

    if (exhausted) {
      assert.ok(!response.ok, `${model}: exhaustion must not return success`);
    } else if (stream) {
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
      const data = body.split(/\r?\n/).filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim());
      assert.deepEqual(data.filter((value) => value === '[DONE]'), ['[DONE]']);
      const events = data.filter((value) => value !== '[DONE]').map((value) => JSON.parse(value));
      assert.ok(events.every((event) => !event.error));
      const chunks = events.flatMap((event) => event.choices?.map((choice) => choice.delta?.content) ?? [])
        .filter(Boolean);
      assert.deepEqual(chunks, Array(4).fill('你好，我是 AIGX 测试回复。'));
    } else {
      assert.equal(response.status, 200);
      assert.equal(JSON.parse(body).choices[0].message.content, '你好，我是 AIGX 测试回复。');
    }

    let entries = [];
    let charged;
    const expectedCost = exhausted ? 0 : 50; // 10 / 20 tokens, fixture 200 quota/CNY.
    for (let i = 0; i < 30; i++) {
      const logs = await admin('GET', `/api/logs/requests?model=${model}&size=10`);
      const keys = await admin('GET', '/api/tokens?all=1');
      assert.ok(logs.ok && keys.ok, `${model}: billing readback`);
      entries = (logs.body?.data ?? []).filter((row) => row.key_id === key.id);
      charged = keys.body?.data?.find((row) => row.id === key.id)?.used_quota;
      if (entries.length === 1 && charged === expectedCost) break;
      await delay(250);
    }
    assert.equal(entries.length, 1, `${model}: one customer request log`);
    assert.equal(entries[0].channel_id, primary, `${model}: log attributed to protected channel`);
    assert.equal(entries[0].cost, expectedCost, `${model}: final logged cost`);
    assert.equal(charged, expectedCost, `${model}: quota actually charged`);
    assert.equal(entries[0].status_code === 200, !exhausted);
    for (const id of [primary, backup]) {
      assert.ok((await admin('DELETE', `/api/channels/${id}`, { password })).ok, `${model}: remove fixture route`);
    }
  }
}

export async function verifyBackupTakeover({ gateway, upstream, admin, newKey, password }) {
  for (const [name, stream] of [['empty', true], ['503-stream', true], ['503-json', false]]) {
    const model = `e2e-backup-takeover-${name}`;
    const price = await admin('POST', '/api/pricing', {
      model_name: model, input_price: 5000, output_price: 10000, price_type: 'token',
    });
    assert.ok(price.ok, `${model}: fixture tariff`);
    const channels = [];
    for (const [route, priority] of [['primary', 200], ['backup', 100]]) {
      const result = await admin('POST', '/api/channels', {
        name: `${model}-${route}`, channel_type: 'openai_compatible', base_url: `${upstream}/v1`,
        models: [model], status: 'enabled', priority, weight: 100,
        api_key: `sk-fixture-takeover-${route}`,
      });
      assert.ok(result.ok && result.body?.data?.id, `${model}: fixture channel`);
      channels.push(result.body.data.id);
    }
    const key = await newKey(model, [model]);
    const response = await fetch(`${gateway}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key.key}` },
      body: JSON.stringify({ model, stream, max_tokens: 64, messages: [{ role: 'user', content: `backup ${name}` }] }),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    assert.equal(response.status, 200, `${model}: only the backup response is visible`);
    const marker = '你好，我是 AIGX 测试回复。';
    assert.equal(text.split(marker).length - 1, stream ? 4 : 1, `${model}: backup reply exactly once`);
    if (stream) assert.equal(text.split('data: [DONE]').length - 1, 1, `${model}: one terminal frame`);
    const countsReply = await fetch(`${upstream}/test/request-only-counts`, { signal: AbortSignal.timeout(5000) });
    assert.ok(countsReply.ok);
    const counts = await countsReply.json();
    assert.equal(counts[`${model}:primary`], 1, `${model}: do not retry the unavailable primary`);
    assert.equal(counts[`${model}:backup`], 1, `${model}: one backup attempt`);
    for (const id of channels) {
      assert.ok((await admin('DELETE', `/api/channels/${id}`, { password })).ok, `${model}: remove fixture route`);
    }
  }
}


// A successfully accepted HTTP body can still end before the SSE protocol does.
export async function verifyCommittedStreamEof({ gateway, upstream, admin, newKey, password }) {
  for (const ending of ['truncated', 'finish', 'done']) {
    const model = `e2e-stream-eof-${ending}`;
    const price = await admin('POST', '/api/pricing', {
      model_name: model, input_price: 5000, output_price: 10000, price_type: 'token',
    });
    assert.ok(price.ok, `${model}: fixture tariff`);
    const routes = [];
    for (const route of ['primary', 'backup']) {
      const result = await admin('POST', '/api/channels', {
        name: `${model}-${route}`, channel_type: 'openai_compatible',
        base_url: `${upstream}/v1`, models: [model], status: 'enabled',
        priority: route === 'primary' ? 200 : 100, weight: 100,
        api_key: `sk-fixture-eof-${route}`,
      });
      assert.ok(result.ok && result.body?.data?.id, `${model}: configure ${route}`);
      routes.push(result.body.data.id);
    }
    const key = await newKey(model, [model]);
    const res = await fetch(`${gateway}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key.key}` },
      body: JSON.stringify({
        model, stream: true, messages: [{ role: 'user', content: 'fixture' }],
      }),
      signal: AbortSignal.timeout(12_000),
    });
    assert.equal(res.status, 200, `${model}: stream was already committed`);
    const body = await res.text();
    assert.equal(body.split('unique EOF fixture reply').length - 1, 1, `${model}: one content delta`);
    const truncated = ending === 'truncated';
    assert.equal(body.split('event: error').length - 1, Number(truncated), `${model}: correct error termination`);
    assert.equal(body.split('data: [DONE]').length - 1, Number(!truncated), `${model}: correct success termination`);
    const counter = await fetch(`${upstream}/test/request-only-counts`, { signal: AbortSignal.timeout(5_000) });
    assert.ok(counter.ok);
    const counts = await counter.json();
    assert.equal(counts[`${model}:primary`], 1, `${model}: committed stream not retried`);
    assert.equal(counts[`${model}:backup`] ?? 0, 0, `${model}: committed stream not replayed`);
    let rows = [];
    let quota;
    for (let i = 0; i < 30; i++) {
      const logs = await admin('GET', `/api/logs/requests?model=${model}&size=10`);
      const keys = await admin('GET', '/api/tokens?all=1');
      assert.ok(logs.ok && keys.ok);
      rows = (logs.body?.data ?? []).filter((row) => row.key_id === key.id);
      quota = keys.body?.data?.find((row) => row.id === key.id)?.used_quota;
      if (rows.length === 1 && rows[0].cost === quota) break;
      await delay(250);
    }
    assert.equal(rows.length, 1, `${model}: one settlement log`);
    assert.equal(rows[0].status_code === 200, !truncated, `${model}: truthful log outcome`);
    assert.equal(rows[0].cost, quota, `${model}: one consistent settlement`);
    for (const id of routes) {
      assert.ok((await admin('DELETE', `/api/channels/${id}`, { password })).ok, `${model}: remove fixture route`);
    }
  }
}
