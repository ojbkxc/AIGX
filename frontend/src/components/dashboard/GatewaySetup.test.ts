import { describe, expect, it } from 'vitest';
import { deriveGatewaySetup } from './GatewaySetup';

const channel = { id: 'channel', name: 'Example', status: 'enabled', test_time: 1 };
const model = { id: 'example' };
const key = { id: 'key', name: 'Test key', status: 'active' };
const request = {
  id: 'log-1', key_id: 'key', channel_id: 'channel', model: 'example',
  request_id: 'request-1', status_code: 200, latency_ms: 25, output_tokens: 12,
};
const ready = { channels: [channel], models: [model], tokens: [key], logs: [] };

describe('gateway setup evidence', () => {
  it('walks from an empty server to a candidate API key', () => {
    expect(deriveGatewaySetup({ ...ready, channels: [] })).toEqual({ step: 0 });
    expect(deriveGatewaySetup({ ...ready, channels: [{ ...channel, last_error: 'failed' }] })).toEqual({ step: 0 });
    expect(deriveGatewaySetup({ ...ready, models: [] })).toEqual({ step: 1 });
    expect(deriveGatewaySetup({ ...ready, tokens: [] })).toEqual({ step: 2 });
    expect(deriveGatewaySetup(ready)).toEqual({ step: 3 });
  });

  it('does not accept an expired, disabled, exhausted, or incompatible key', () => {
    for (const extra of [
      { expires_at: 10 }, { is_active: false }, { status: 'disabled' }, { status: 'expired' },
      { quota_limit: 5, used_quota: 5 }, { allowed_models: ['other'] },
    ]) {
      expect(deriveGatewaySetup({ ...ready, tokens: [{ ...key, ...extra }], logs: [request] }, 11))
        .toEqual({ step: 2 });
    }
  });

  it('does not mistake admin chat, another key or an errored stream for verified traffic', () => {
    expect(deriveGatewaySetup({ ...ready, logs: [
      { ...request, key_id: null }, { ...request, key_id: 'other' },
      { ...request, output_tokens: 0 }, { ...request, error_msg: 'Stream error' }, { ...request, status_code: 429 },
    ] })).toEqual({ step: 3 });
  });

  it('uses the exact logged request, even when no channel test was recorded', () => {
    expect(deriveGatewaySetup({ ...ready, channels: [{ ...channel, test_time: null }], logs: [request] }))
      .toEqual({ step: 3, verified: { id: 'log-1', requestId: 'request-1', model: 'example', duration: 25 } });
  });
});
