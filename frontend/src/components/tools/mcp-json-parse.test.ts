import { describe, expect, it } from 'vitest';
import { parseMcpJsonSnippet, validateCustomMcpPayload } from './mcp-json-parse';

describe('parseMcpJsonSnippet', () => {
  it('parses mcpServers with stdio and http entries and dedupes names', () => {
    const { items, error } = parseMcpJsonSnippet(JSON.stringify({
      mcpServers: {
        context7: { command: 'npx', args: ['-y', 'ctx'], env: { API_KEY: 'secret' } },
        docs: { type: 'streamable-http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer x' }, timeoutMs: 30000 },
      },
    }));
    expect(error).toBeUndefined();
    expect(items).toHaveLength(2);
    expect(items[0].payload).toMatchObject({ transport: 'stdio', command: 'npx', args: ['-y', 'ctx'] });
    expect(items[0].payload.env).toEqual([{ key: 'API_KEY', value: 'secret' }]);
    expect(items[1].payload).toMatchObject({ transport: 'http', url: 'https://mcp.example.com/mcp', timeout_seconds: 30 });
    expect(items[1].payload.headers).toEqual([{ key: 'Authorization', value: 'Bearer x' }]);
  });

  it('supports codex mcp_servers and bare command-array snippets and rejects garbage', () => {
    const codex = parseMcpJsonSnippet('{"mcp_servers": {"fs": {"command": "node", "args": ["server.js"]}}}');
    expect(codex.items[0].server_name).toBe('fs');

    const single = parseMcpJsonSnippet('{"command": ["node", "index.js"]}');
    expect(single.items[0].payload.transport).toBe('stdio');
    expect(single.items[0].payload.command).toBe('node');
    expect(single.items[0].payload.args).toEqual(['index.js']);

    expect(parseMcpJsonSnippet('{broken').error).toBeTruthy();
    expect(parseMcpJsonSnippet('{"foo": 1}').error).toBeTruthy();
  });

  it('validates payloads client-side', () => {
    expect(validateCustomMcpPayload({ server_name: 'bad name', transport: 'stdio', command: 'npx' }, (k) => k)).toBeTruthy();
    expect(validateCustomMcpPayload({ server_name: 'ok-mcp', transport: 'http', url: 'ftp://x' }, (k) => k)).toBeTruthy();
    expect(validateCustomMcpPayload({ server_name: 'ok-mcp', transport: 'http', url: 'https://x/mcp' }, (k) => k)).toBeNull();
  });
});
