import { parseRequestId } from './request-id';

const MAX_IMAGE_ERROR = 8 * 1024;
const MAX_IMAGE_BASE64 = 24 * 1024 * 1024;
const MAX_IMAGE_RESPONSE = MAX_IMAGE_BASE64 + 128 * 1024;

type Asset = { kind: 'raster'; blob: Blob; extension: string } | { kind: 'external'; url: string; host: string };
type Failure = 'key' | 'models' | 'rejected' | 'uncertain' | 'noImage';

export class ImageStudioError extends Error {
  constructor(readonly kind: Failure, readonly requestId: string | null = null) {
    super(kind);
  }
}

const object = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

export function imageModelIds(payload: unknown): string[] {
  const list = object(payload).data;
  if (!Array.isArray(list)) throw new ImageStudioError('models');
  const ids = new Set<string>();
  for (const entry of list) {
    const { id, capabilities, output_modalities: output } = object(entry);
    // When present, the output declaration wins, including an explicit
    // empty list. An invalid declaration is unknown, not a promotion from
    // the legacy tag. Older gateways omit this field and retain tag support.
    const imageOutput = output === undefined
      ? Array.isArray(capabilities) && capabilities.includes('image')
      : Array.isArray(output) && output.every((value) => typeof value === 'string') && output.includes('image');
    if (typeof id === 'string' && id.trim() === id && id.length > 0 && id.length <= 255 && imageOutput) ids.add(id);
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}

function raster(base64: string): Asset | null {
  if (!base64 || base64.length > MAX_IMAGE_BASE64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
  try {
    const prefix = atob(base64.slice(0, 16));
    const kind = prefix.startsWith('\x89PNG\r\n\x1a\n')
      ? { mime: 'image/png', extension: 'png' }
      : prefix.startsWith('\xff\xd8\xff')
        ? { mime: 'image/jpeg', extension: 'jpg' }
        : prefix.startsWith('RIFF') && prefix.slice(8, 12) === 'WEBP'
          ? { mime: 'image/webp', extension: 'webp' }
          : null;
    if (!kind) return null;
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    return { kind: 'raster', blob: new Blob([bytes], { type: kind.mime }), extension: kind.extension };
  } catch {
    return null;
  }
}

export function readImageResult(payload: unknown): Asset {
  const data = object(payload).data;
  const result = Array.isArray(data) ? object(data[0]) : {};
  const image = typeof result.b64_json === 'string' ? raster(result.b64_json) : null;
  if (image) return image;
  if (typeof result.url === 'string' && result.url.length <= 16_384) {
    try {
      const url = new URL(result.url);
      if (url.protocol === 'https:' && !url.username && !url.password &&
          url.origin !== globalThis.location?.origin) {
        return { kind: 'external', url: url.href, host: url.host };
      }
    } catch { /* not a usable external result */ }
  }
  throw new ImageStudioError('noImage');
}

const gatewayHeaders = (key: string) => ({ Authorization: `Bearer ${key}` });

export async function loadImageModels(key: string, signal: AbortSignal): Promise<string[]> {
  const res = await fetch('/v1/models', {
    headers: gatewayHeaders(key), signal, cache: 'no-store', redirect: 'error', credentials: 'omit',
  });
  if (!res.ok) throw new ImageStudioError(res.status === 401 || res.status === 403 ? 'key' : 'models');
  return imageModelIds(await res.json());
}

/** Read-only, explicitly requested estimate for one image with default settings. */
export async function loadDefaultImageQuote(key: string, model: string, signal: AbortSignal): Promise<string | null> {
  const response = await fetch('/v1/images/quote', {
    method: 'POST',
    headers: { ...gatewayHeaders(key), 'Content-Type': 'application/json' },
    body: JSON.stringify({ model }),
    signal, cache: 'no-store', redirect: 'error', credentials: 'omit',
  });
  if (!response.ok) return null;
  const payload = object(await readBoundedJson(response, MAX_IMAGE_ERROR));
  const amount = object(payload.estimate);
  const quota = amount.amount_quota;
  if (payload.model !== model || payload.image_count !== 1 || amount.state !== 'known'
    || typeof quota !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(quota)
    || BigInt(quota) >= 9223372036854775807n) return null;
  return quota;
}

export async function generateOneImage(key: string, model: string, prompt: string, signal: AbortSignal): Promise<Asset> {
  const response = await fetch('/v1/images/generations', {
    method: 'POST',
    headers: { ...gatewayHeaders(key), 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, prompt, n: 1 }),
    signal, cache: 'no-store', redirect: 'error', credentials: 'omit',
  });
  const headerId = parseRequestId(response.headers.get('X-AIGX-Request-ID'));
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new ImageStudioError('key');
    if (response.status >= 500 || response.status === 408) {
      let requestId = headerId;
      if (!requestId) {
        try {
          const payload = object(await readBoundedJson(response, MAX_IMAGE_ERROR));
          if (object(payload.error).code === 'image_result_uncertain') {
            requestId = parseRequestId(payload.request_id);
          }
        } catch { /* no usable first-party reference; check the full usage log */ }
      }
      throw new ImageStudioError('uncertain', requestId);
    }
    throw new ImageStudioError('rejected');
  }
  try {
    return readImageResult(await readBoundedJson(response, MAX_IMAGE_RESPONSE));
  } catch (error) {
    throw new ImageStudioError(error instanceof ImageStudioError ? error.kind : 'uncertain', headerId);
  }
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new ImageStudioError('noImage');
  const decoder = new TextDecoder();
  let length = 0;
  let content = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new ImageStudioError('noImage');
      }
      content += decoder.decode(chunk.value, { stream: true });
    }
    content += decoder.decode();
    return JSON.parse(content);
  } finally {
    reader.releaseLock();
  }
}
