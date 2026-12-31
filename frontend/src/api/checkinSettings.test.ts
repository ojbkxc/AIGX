import { describe, expect, it } from 'vitest';
import { mergeCheckinSettings, readSettings, updateCheckinMakeup, updateCheckinSettings } from './checkinSettings';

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

describe('scheduled makeup settings', () => {
  const base = { auto_enabled: true, updated_utc_ms: 90 };
  const rule = { time: '09:30', gap_minutes: 10, enabled: true, revision: 2, updated_utc_ms: 20 };
  const settings = { ...base, makeup: rule, makeup_platforms: { alpha: { rule, updated_utc_ms: 20 } } };
  const edit = { enabled: true, time: '09:30', gap_minutes: 10, expected_revision: 1, confirm: true, inherit: false };
  const payload = (value: unknown) => reply({ mode: 'admin_upstream_checkin_settings', customer_checkin_separate: true, settings: value });

  it('rejects malformed rules, ambiguous capabilities and corrupt platform entries', () => {
    expect(readSettings(settings)).toEqual(settings);
    for (const fault of [{ enabled: 1 }, { revision: 0 }, { time: '9:30' }, { time: '24:00' },
      { gap_minutes: 121 }, { gap_minutes: -1 }, { updated_utc_ms: NaN }]) {
      expect(readSettings({ ...base, makeup: { ...rule, ...fault } })).toBeNull();
    }
    expect(readSettings({ ...base, makeup_platforms: {} })).toBeNull();
    expect(readSettings({ ...settings, makeup_platforms: { alpha: { rule, updated_utc_ms: 1 } } })).toBeNull();
    expect(readSettings({ ...settings, makeup_platforms: { alpha: {} } })).toBeNull();
  });

  it('merges stale polling independently of the master timestamp and drops revoked capability', () => {
    const laterMaster = { ...settings, auto_enabled: false, updated_utc_ms: 99, makeup_platforms: {}, makeup: { ...rule, revision: 1 } };
    const expected = { ...settings, auto_enabled: false, updated_utc_ms: 99 };
    expect(mergeCheckinSettings(settings, laterMaster)).toEqual(expected);
    expect(mergeCheckinSettings(laterMaster, settings)).toEqual(expected);
    expect(mergeCheckinSettings(settings, base)).toEqual(base);
  });

  it('requires an explicit opt-in and a matching saved revision, scope and configuration', async () => {
    const original = globalThis.fetch;
    const submit = (settingsEdit = edit) => updateCheckinMakeup(new AbortController().signal, settingsEdit);
    try {
      let calls = 0;
      globalThis.fetch = async () => { calls++; return payload(settings); };
      await expect(submit({ ...edit, confirm: false })).rejects.toThrow();
      await expect(submit({ ...edit, inherit: true })).rejects.toThrow();
      expect(calls).toBe(0);
      await expect(submit()).resolves.toEqual(settings);
      await expect(submit({ ...edit, expected_revision: 2 })).rejects.toThrow();
      await expect(submit({ ...edit, time: '10:05' })).rejects.toThrow();
      await expect(updateCheckinMakeup(new AbortController().signal, { ...edit, plugin: 'beta' })).rejects.toThrow();
      await expect(updateCheckinMakeup(new AbortController().signal, { ...edit, plugin: 'alpha', inherit: true })).rejects.toThrow();
      globalThis.fetch = async () => payload(base);
      await expect(submit()).rejects.toThrow();
      globalThis.fetch = async () => reply({ settings });
      await expect(submit()).rejects.toThrow();
    } finally {
      globalThis.fetch = original;
    }
  });
});
