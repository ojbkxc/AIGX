import { afterEach, expect, it, vi } from 'vitest';
import { generateOneImage, imageModelIds, loadImageModels, readImageResult } from './image-studio';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRXsAAAAASUVORK5CYII=';

afterEach(() => { vi.unstubAllGlobals(); });

it('lists output generation only, not models that merely accept images', () => {
  expect(imageModelIds({ data: [
    { id: 'vision-only', supports_images: true, input_modalities: ['image'], capabilities: ['vision'] },
    { id: 'model-b', output_modalities: ['image'] },
    { id: 'model-a', capabilities: ['image'] },
    { id: 'model-a', capabilities: ['image'] },
    { id: 'untyped' },
  ] })).toEqual(['model-a', 'model-b']);
  expect(() => imageModelIds({})).toThrow('models');
});

it('allows raster bytes and passive HTTPS links, never SVG or unsafe URLs', () => {
  const data = (result: object) => ({ data: [result] });
  const result = readImageResult(data({ b64_json: png, url: 'https://images.example.invalid/a.png' }));
  expect(result).toMatchObject({ kind: 'raster', extension: 'png', blob: { type: 'image/png' } });
  expect(readImageResult(data({ url: 'https://images.example.invalid/a.png' })))
    .toMatchObject({ kind: 'external', host: 'images.example.invalid' });
  for (const url of ['javascript:alert(1)', 'http://bad.invalid', '/v1/images/assets/img-x.png', 'https://user:pass@example.invalid/a']) {
    expect(() => readImageResult(data({ url }))).toThrow('noImage');
  }
  expect(() => readImageResult(data({ b64_json: btoa('<svg onload="alert(1)"/>') }))).toThrow('noImage');
});

it('sends the explicit gateway key only to fixed first-party paths; one image, no retry', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'image-model', capabilities: ['image'] }] }))
    .mockResolvedValueOnce(Response.json({}, { status: 504 }));
  vi.stubGlobal('fetch', fetcher);
  const signal = new AbortController().signal;
  await expect(loadImageModels('fixture-key', signal)).resolves.toEqual(['image-model']);
  await expect(generateOneImage('fixture-key', 'image-model', 'rainy bookstore', signal)).rejects.toMatchObject({ kind: 'uncertain' });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher).toHaveBeenNthCalledWith(1, '/v1/models', {
    headers: { Authorization: 'Bearer fixture-key' }, signal, cache: 'no-store', redirect: 'error', credentials: 'omit',
  });
  expect(fetcher).toHaveBeenNthCalledWith(2, '/v1/images/generations', {
    method: 'POST', headers: { Authorization: 'Bearer fixture-key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'image-model', prompt: 'rainy bookstore', n: 1 }),
    signal, cache: 'no-store', redirect: 'error', credentials: 'omit',
  });
});

it('turns a successful one-image response into a downloadable blob', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: [{ b64_json: png }] })));
  const result = await generateOneImage('fixture-key', 'image-model', 'prompt', new AbortController().signal);
  expect(result).toMatchObject({ kind: 'raster', extension: 'png' });
});
