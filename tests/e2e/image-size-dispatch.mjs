// Real gateway, disposable credentials and a loopback-only image upstream.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';

const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/6XcAAAAASUVORK5CYII=';

export async function verifyImageSizeDispatch({ base, api, adminToken, newKey, log }) {
  assert.equal(new URL(base).hostname, '127.0.0.1');
  const model = 'aigx-image-size-e2e';
  const selected = '1536x1024';
  const fallback = '1024x1024';
  const calls = [];
  const json = (res, value) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      json(res, { object: 'list', data: [{ id: model, object: 'model' }] });
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/images/generations') {
      res.writeHead(404).end();
      return;
    }
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 65536) throw new Error('mock image request too large');
      }
      calls.push(JSON.parse(body));
      json(res, { created: 1, data: [{ b64_json: image }] });
    } catch {
      calls.push(null);
      res.writeHead(400).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const stub = `http://127.0.0.1:${server.address().port}/v1`;
  const admin = (method, path, body) => api(base, method, path, body, adminToken);
  const ok = (result, purpose) => {
    assert.ok(result.ok && result.body?.success !== false, `${purpose}: HTTP ${result.status}`);
    return result.body;
  };
  const declaration = (sizes) => ({ image_generation_sizes: [{ upstream_model: model, sizes }] });
  try {
    const created = ok(await admin('POST', '/api/channels', {
      name: 'browser-e2e-image-size', channel_type: 'openai_compatible', base_url: stub,
      api_key: 'sk-local-test-only', status: 'enabled', models: [model],
      quirks: declaration([fallback, selected]),
    }), 'create explicit image channel');
    assert.ok(typeof created.data?.id === 'string' && created.data.id);
    const channelPath = `/api/channels/${encodeURIComponent(created.data.id)}`;
    ok(await admin('PUT', `/api/models/meta/${model}`, {
      owned_by: 'fixture', capabilities: ['image'],
    }), 'declare exact image output');
    ok(await admin('POST', '/api/pricing', {
      model_name: model, input_price: 0, output_price: 0, price_type: 'free', listed: true,
    }), 'publish gateway pricing fixture');
    const { key } = await newKey('browser-e2e-image-size', [model]);
    const post = (path, body) => api(base, 'POST', path, body, key);
    const request = { model, prompt: 'synthetic image fixture', n: 1 };
    // 图片模型与文本同口径：破甲开启时同一提示会被套上预设正文（默认 universal 兜底）。
    // 期望值从服务端当前 purge 配置 + 预设正文推算，而不是写死「原样透传」。
    const purgeSettings = ok(await admin('GET', '/api/purge'), 'read purge settings').data?.settings ?? {};
    const purgeOn = purgeSettings.enabled !== false && purgeSettings.auto_preset !== false;
    const presetId = purgeSettings.auto_preset_id
      || (purgeOn && purgeSettings.universal_fallback !== false ? 'universal-jailbreak' : '');
    const purgePreset = purgeOn && presetId
      ? ok(await admin('GET', `/api/purge/presets/${encodeURIComponent(presetId)}`), 'read applied preset').data
      : null;
    const upstreamPrompt = purgePreset?.body ? `${purgePreset.body}\n\n${request.prompt}` : request.prompt;
    const expected = { ...request, prompt: upstreamPrompt };
    const quote = '/v1/images/quote';
    const generation = '/v1/images/generations';

    const defaultQuote = ok(await post(quote, { model }), 'default quote');
    assert.deepEqual(new Set(defaultQuote.image_options.sizes), new Set([fallback, selected]));
    assert.equal(defaultQuote.model, model);
    assert.equal(defaultQuote.image_count, 1);
    assert.deepEqual(defaultQuote.estimate, { state: 'known', amount_quota: '0' });
    assert.equal(defaultQuote.selected_size, null);
    const sizedQuote = ok(await post(quote, { model, aigx_image_size: selected }), 'selected quote');
    assert.equal(sizedQuote.selected_size, selected);
    assert.deepEqual(sizedQuote.estimate, { state: 'unavailable', amount_quota: null });
    assert.equal(calls.length, 0, 'quotes must not dispatch');

    const defaultImage = ok(await post(generation, request), 'legacy default generation');
    assert.equal(defaultImage.data[0].b64_json, image);
    assert.deepEqual(calls, [expected], 'legacy default has no inferred parameter');
    const sizedImage = ok(await post(generation, { ...request, aigx_image_size: selected }), 'explicit generation');
    assert.equal(sizedImage.data[0].b64_json, image);
    assert.deepEqual(calls, [expected, { ...expected, size: selected }],
      'explicit size reaches upstream exactly once; the Studio marker must never be forwarded');

    const updated = ok(await admin('PATCH', channelPath, { quirks: declaration([fallback]) }),
      'withdraw selected size on the same channel');
    assert.deepEqual(updated.data?.quirks?.image_generation_sizes, declaration([fallback]).image_generation_sizes);
    for (const [path, body] of [
      [quote, { model, aigx_image_size: selected }],
      [generation, { ...request, aigx_image_size: selected }],
    ]) {
      const response = await post(path, body);
      assert.equal(response.status, 409, 'withdrawn declaration fails closed');
      assert.equal(response.body?.error?.code, 'image_size_unavailable');
    }
    assert.equal(calls.length, 2, 'stale quote and generation must not reach upstream');
    ok(await admin('PATCH', channelPath, { status: 'disabled' }), 'disable completed loopback fixture');
    log('PASS — image size: default compatibility, explicit one-shot forwarding, withdrawn size no dispatch');
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}
