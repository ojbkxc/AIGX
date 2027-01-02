import { describe, expect, it } from 'vitest';
import { parseScriptRuntime } from './scriptRuntime';

describe('parseScriptRuntime', () => {
  it('keeps unsupported status honest while exposing probe facts', () => {
    const state = parseScriptRuntime({
      supported: false, host: 'bun', reason: 'script_host_not_wired',
      message: 'm', bunMode: 'custom', customPath: '/opt/bun/bin/bun',
      detectedSystemPath: '/usr/bin/bun', path: '/opt/bun/bin/bun', version: '1.2.3',
      minVersion: '1.2.0', managedInstalled: false,
      capabilities: { bun_runtime_configure: true, runtime_probe: true, script_install: false },
    });
    expect(state.supported).toBe(false);
    expect(state.bunMode).toBe('custom');
    expect(state.version).toBe('1.2.3');
    expect(state.capabilities.script_install).toBe(false);
  });

  it('falls back safely for unknown or malformed fields', () => {
    const state = parseScriptRuntime({
      supported: false, host: 'none', reason: 'no_bun_host', bunMode: 'managed',
      capabilities: { probe: 'yes' },
    });
    expect(state.bunMode).toBe('managed');
    expect(state.customPath).toBe('');
    expect(state.detectedSystemPath).toBeNull();
    expect(state.capabilities).toEqual({});
  });
});
