import { describe, expect, it } from 'vitest';
import { parseCredentialFileText } from './builtinFileImport';

describe('parseCredentialFileText (backend manual import contract)', () => {
  it('parses flat provider JSON into configured credential fields', () => {
    const result = parseCredentialFileText('raccoon', JSON.stringify({
      access_token: 'jwt-value-1234567890', refresh_token: 'refresh-abc', user_id: 'u1',
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.fields.token).toBe('jwt-value-1234567890');
    expect(result.value.fields.refreshToken).toBe('refresh-abc');
    expect(result.value.keys).toContain('token');
  });

  it('expands nested CodeArts credential wrapper', () => {
    const result = parseCredentialFileText('codearts', JSON.stringify({
      codearts_provider_credential: {
        access_key_id: 'AK1', secret_access_key: 'SK1', security_token: 'STS1',
        oauth_context: { client_id: 'c1' },
      },
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // codearts 配置只有一个 credentialJson 主字段（jsonExpand），直接导入时保留关键凭证键
    expect(Object.keys(result.value.fields).length).toBeGreaterThan(0);
  });

  it('parses A2A exported account JSON and rejects mismatched provider', () => {
    const good = parseCredentialFileText('zcode', JSON.stringify({
      format: 'agent2api-account', provider: 'zcode',
      credential: { accessToken: 'ak.secret', jwt: 'eyJhbGciOiJIUzI1NiJ9.x.y' },
    }));
    expect(good.ok).toBe(true);
    if (good.ok) {
      expect(good.value.fields.accessToken).toBe('ak.secret');
      expect(good.value.fields.jwt).toContain('eyJ');
    }

    const bad = parseCredentialFileText('raccoon', JSON.stringify({
      format: 'agent2api-account', provider: 'codearts', token: 'abc',
    }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain('不一致');
  });

  it('parses AIGX export-files records (string credential and wrapper)', () => {
    const single = parseCredentialFileText('catpaw', JSON.stringify({
      id: 'acct-1', provider: 'catpaw', credential: 'token-catpaw-xyz', exported_at_ms: 123,
    }));
    expect(single.ok).toBe(true);
    if (single.ok) expect(single.value.fields.token).toBe('token-catpaw-xyz');

    const wrapped = parseCredentialFileText('raccoon', JSON.stringify({
      format: 'aigx-provider-accounts/v1', account_count: 1,
      accounts: [{ id: 'a', provider: 'raccoon', credential: { token: 'r-tok-123', refreshToken: 'r-ref-1' } }],
    }));
    expect(wrapped.ok).toBe(true);
    if (wrapped.ok) expect(wrapped.value.fields.token).toBe('r-tok-123');
  });

  it('parses Cookie-editor arrays and raw Cookie / curl text', () => {
    const arr = parseCredentialFileText('kuku', JSON.stringify([
      { name: 'BDUSS', value: 'bduss-123456789' }, { name: 'STOKEN', value: 'st-9999' },
    ]));
    expect(arr.ok).toBe(true);
    if (arr.ok) expect(arr.value.fields.cookie).toContain('BDUSS=bduss-123456789');

    const raw = parseCredentialFileText('doubaowork', 'sessionid=abc123456; sessionid_ss=def789012; ttwid=u1');
    expect(raw.ok).toBe(true);
    if (raw.ok) expect(raw.value.fields.cookie).toContain('sessionid=abc123456');
  });

  it('rejects invalid JSON, empty files, and non-credential content with clear errors', () => {
    for (const bad of ['{ not valid json', '', '   ', '{"foo":123}', '[1,2,3]']) {
      const result = parseCredentialFileText('raccoon', bad);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.length).toBeGreaterThan(4);
    }
  });
});
