import { describe, expect, it } from 'vitest';
import { parseProxyList, proxyAddress, proxyIdentity, proxyHost, PROXY_IMPORT_LIMIT } from './proxy-import';

const t = (key: string, values?: Record<string, string | number>): string =>
  values ? `${key}:${JSON.stringify(values)}` : key;

describe('proxy-import 批量代理解析（对齐 A2A parseProxyList）', () => {
  it('parses protocol, auth, IPv6, {name} remark and host:port:user:pass legacy form', () => {
    const text = [
      'http://user:secret1@example.com:8080 {香港节点}',
      'socks5://127.0.0.1:1080',
      '[http://[2001:db8::1]:3128] 备注 [https://sub.example.com]',
      'legacy.example:1080:alice:s3cr3t99',
    ].join('\n');
    // 注意第 3 行带前导 [ 与后缀 [刷新链接]，按 A2A 口径前导 [ 不是合法地址
    const res = parseProxyList(text, [], t);
    expect(res.items).toHaveLength(3);
    expect(res.items[0]).toMatchObject({ name: '香港节点', protocol: 'http', host: 'example.com', port: 8080, username: 'user', password: 'secret1' });
    expect(res.items[1]).toMatchObject({ protocol: 'socks5', host: '127.0.0.1', port: 1080 });
    expect(res.items[2]).toMatchObject({ host: 'legacy.example', port: 1080, username: 'alice', password: 's3cr3t99' });
    expect(res.issues).toHaveLength(1);
    expect(res.issues[0].line).toBe(3);
    expect(res.remaining).toBe('[http://[2001:db8::1]:3128] 备注 [https://sub.example.com]');
  });

  it('deduplicates against existing and within batch by identity', () => {
    const existing = [{ name: 'a', protocol: 'http', host: '1.2.3.4', port: 8080, username: '', password: '', enabled: true }];
    const res = parseProxyList('1.2.3.4:8080\n1.2.3.4:8080\n1.2.3.4:8081', existing, t);
    expect(res.duplicates).toBe(2);
    expect(res.items).toHaveLength(1);
    expect(res.items[0].port).toBe(8081);
  });

  it('rejects bad ports, unsupported protocols, bad hosts and overlong names; keeps remaining lines', () => {
    const text = [
      'ftp://1.2.3.4:21',
      'http://1.2.3.4:99999',
      'http://bad host:8080',
      `{${'n'.repeat(61)}} http://1.2.3.4:8080`,
      'http://1.2.3.4:8080 {有效}',
    ].join('\n');
    const res = parseProxyList(text, [], t);
    expect(res.items).toHaveLength(1);
    expect(res.issues).toHaveLength(4);
    expect(res.issues.map((i) => i.line)).toEqual([1, 2, 3, 4]);
    expect(res.remaining.split('\n')).toHaveLength(4);
  });

  it('enforces PROXY_IMPORT_LIMIT = 500', () => {
    const lines = Array.from({ length: PROXY_IMPORT_LIMIT + 1 }, (_, i) => `http://10.0.0.${i % 250}:80${i}`).join('\n');
    const res = parseProxyList(lines, [], t);
    expect(res.items.length).toBeLessThanOrEqual(PROXY_IMPORT_LIMIT);
  });

  it('formats addresses and identities consistently (IPv6 brackets, case-insensitive host)', () => {
    expect(proxyAddress({ protocol: 'http', host: '::1', port: 7890 })).toBe('http://[::1]:7890');
    expect(proxyIdentity({ protocol: 'HTTP', host: 'A.COM', port: 80, username: 'u', password: 'p' }))
      .toBe(proxyIdentity({ protocol: 'http', host: 'a.com', port: 80, username: 'u', password: 'p' }));
    expect(() => proxyHost('bad/host:80', t)).toThrow();
    expect(proxyHost('example.com')).toBe('example.com');
  });
});
