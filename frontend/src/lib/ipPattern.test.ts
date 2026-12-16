import { describe, expect, it } from 'vitest';
import { isValidIpPattern } from './ipPattern';

describe('isValidIpPattern', () => {
  it('accepts IPv4 and IPv6 addresses with optional CIDR prefix', () => {
    for (const valid of [
      '192.168.1.1',
      '192.168.0.0/24',
      '0.0.0.0/0',
      '::1',
      '2001:0db8::1',
      '2001:db8::/32',
      '::/0',
      'fe80::/10',
    ]) {
      expect(isValidIpPattern(valid), valid).toBe(true);
    }
  });

  it('rejects malformed or unsupported patterns', () => {
    for (const invalid of [
      '',
      '   ',
      'not-an-ip',
      '256.0.0.1',
      '192.168.001.1',
      '192.168.0.0/33',
      '2001:db8::/129',
      '2001:db8::/abc',
      '1.2.3.4/24/8',
      'foo:bar',
    ]) {
      expect(isValidIpPattern(invalid), invalid).toBe(false);
    }
  });
});
