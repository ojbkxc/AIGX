import { describe, expect, it } from 'vitest';
import { readSettings, updateCheckinSettings } from './checkinSettings';

function reply(data: unknown, status = 200) {
  return new Response(JSON.stringify({ success: status < 400, data }), {
    status, headers: { 'Content-Type': 'application/json' },
  });
}

describe('checkin settings contract', () => {
  it('reads only a strict boolean auto_enabled and non-negative integer updated_utc_ms', () => {
    expect(readSettings({ auto_enabled: true, updated_utc_ms: 0 })).toEqual({ auto_enabled: true, updated_utc_ms: 0 });
    expect(readSettings({ auto_enabled: false, updated_utc_ms: 5 })).toEqual({ auto_enabled: false, updated_utc_ms: 5 });
    // A string like "false" must never be coerced into a truthy switch.
    expect(readSettings({ auto_enabled: 'false', updated_utc_ms: 0 })).toBeNull();
    expect(readSettings({ auto_enabled: 1, updated_utc_ms: 0 })).toBeNull();
    expect(readSettings({ auto_enabled: true })).toBeNull();
    expect(readSettings({ auto_enabled: true, updated_utc_ms: -1 })).toBeNull();
    expect(readSettings({ auto_enabled: true, updated_utc_ms: 1.5 })).toBeNull();
    expect(readSettings(null)).toBeNull();
  });

  it('PUTs a strict boolean and returns the persisted switch', async () => {
    let body: unknown;
    const fetchImpl = (async (_path: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return reply({ mode: 'admin_upstream_checkin_settings', settings: { auto_enabled: false, updated_utc_ms: 9 } });
    }) as unknown as typeof fetch;
    const original = globalThis.fetch;
    globalThis.fetch = fetchImpl;
    try {
      const saved = await updateCheckinSettings(new AbortController().signal, false);
      expect(body).toEqual({ auto_enabled: false });
      expect(saved).toEqual({ auto_enabled: false, updated_utc_ms: 9 });
    } finally {
      globalThis.fetch = original;
    }
  });

  it('surfaces a server error instead of pretending the switch changed', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ success: false, error: 'denied' }), {
      status: 403, headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch;
    try {
      await expect(updateCheckinSettings(new AbortController().signal, true)).rejects.toMatchObject({ status: 403 });
    } finally {
      globalThis.fetch = original;
    }
  });
});
