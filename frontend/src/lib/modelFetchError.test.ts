import { describe, expect, it } from 'vitest';
import { MODEL_RESPONSE_MARKER, parseModelFetchError } from './modelFetchError';

describe('parseModelFetchError', () => {
  it('splits summary from credential-redacted upstream evidence envelope', () => {
    const message = `Upstream returned HTTP 401${MODEL_RESPONSE_MARKER}${JSON.stringify({
      status: 401,
      contentType: 'application/json',
      body: '{"error":{"message":"invalid [已脱敏] key"}}',
      bodyBytes: 44,
      truncated: false,
      complete: true,
    })}`;
    const parsed = parseModelFetchError(message);
    expect(parsed.message).toBe('Upstream returned HTTP 401');
    expect(parsed.status).toBe('401');
    expect(parsed.bodyKind).toBe('upstream');
    expect(parsed.body).toContain('[已脱敏]');
    expect(parsed.upstream?.contentType).toBe('application/json');
    expect(parsed.upstream?.complete).toBe(true);
    expect(parsed.upstream?.truncated).toBe(false);
  });

  it('preserves incomplete and truncated flags and falls back on damaged marker', () => {
    const incomplete = parseModelFetchError(`Upstream returned HTTP 502${MODEL_RESPONSE_MARKER}${JSON.stringify({
      status: 502, contentType: 'text/html', body: 'partial', bodyBytes: 100, truncated: false, complete: false,
    })}`);
    expect(incomplete.upstream?.complete).toBe(false);

    const truncated = parseModelFetchError(`Upstream returned HTTP 500${MODEL_RESPONSE_MARKER}${JSON.stringify({
      status: 500, body: 'abc', truncated: true,
    })}`);
    expect(truncated.upstream?.truncated).toBe(true);
    expect(truncated.upstream?.complete).toBe(true);

    const damaged = parseModelFetchError(`Upstream returned HTTP 503${MODEL_RESPONSE_MARKER}{not-json`);
    expect(damaged.upstream).toBeUndefined();
    expect(damaged.message).toContain('Upstream returned HTTP 503');
  });

  it('classifies request-level failures without upstream response and extracts status fallback', () => {
    const req = parseModelFetchError('Request failed: connect timeout');
    expect(req.bodyKind).toBe('request');
    expect(req.status).toBeUndefined();
    const statusOnly = parseModelFetchError('上游返回 404: model missing');
    expect(statusOnly.status).toBe('404');
    expect(statusOnly.body).toBe('model missing');
    expect(statusOnly.bodyKind).toBe('summary');
  });
});
