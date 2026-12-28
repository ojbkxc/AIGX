// 自定义 MCP 粘贴 JSON 解析器（对照 A2A tools-mcp-json-parse.ts 移植为纯函数）。
// 兼容 Claude/Cursor mcpServers、Codex mcp_servers、OpenCode mcp、VS Code servers、
// 裸键值映射与单条配置；输出 AIGX custom-mcps 保存载荷。

import type { CustomMcpPayload, ToolCustomTransport, ToolKvInput } from '../../types/a2a';

export interface ParsedMcpCandidate {
  server_name: string;
  payload: CustomMcpPayload;
  selected: boolean;
}

type TFn = (key: string) => string;
const identityT: TFn = (key) => key;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function toKvList(value: unknown): ToolKvInput[] {
  const obj = asRecord(value);
  if (!obj) return [];
  const items: ToolKvInput[] = [];
  for (const [rawKey, rawVal] of Object.entries(obj)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (typeof rawVal === 'string' || typeof rawVal === 'number' || typeof rawVal === 'boolean') {
      items.push({ key, value: String(rawVal) });
    }
  }
  return items;
}

export function sanitizeServerName(raw: string): string {
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function looksLikeSingleServer(obj: Record<string, unknown>): boolean {
  return 'command' in obj || 'url' in obj || 'httpUrl' in obj || 'serverUrl' in obj || 'transport' in obj;
}

function parseSingleEntry(serverName: string, raw: Record<string, unknown>): ParsedMcpCandidate | null {
  const rawType = asString(raw.type || raw.transport).toLowerCase();
  const url = asString(raw.httpUrl || raw.url || raw.serverUrl);
  const rawCommand = raw.command;

  let transport: ToolCustomTransport;
  let command = '';
  let args: string[] = [];
  const cwd = asString(raw.cwd);
  let headers: ToolKvInput[] = [];
  let env: ToolKvInput[] = [];

  if (Array.isArray(rawCommand)) {
    const parts = rawCommand.filter((item): item is string => typeof item === 'string' && item.length > 0);
    if (!parts.length) return null;
    transport = 'stdio';
    command = parts[0];
    args = parts.slice(1);
    env = toKvList(raw.environment || raw.env);
  } else if (typeof rawCommand === 'string' && rawCommand.trim()) {
    transport = 'stdio';
    command = rawCommand.trim();
    args = Array.isArray(raw.args) ? raw.args.filter((item): item is string => typeof item === 'string') : [];
    env = toKvList(raw.env || raw.environment);
  } else if (url) {
    if (rawType === 'sse') {
      transport = 'sse';
    } else if (rawType === 'http' || rawType === 'streamable-http' || rawType === 'streamablehttp' || rawType === 'remote' || !rawType) {
      transport = 'http';
    } else {
      transport = 'http';
    }
    headers = toKvList(raw.headers || raw.http_headers);
  } else {
    return null;
  }

  let timeoutSeconds = 60;
  if (typeof raw.tool_timeout_sec === 'number' && raw.tool_timeout_sec >= 5 && raw.tool_timeout_sec <= 600) {
    timeoutSeconds = Math.round(raw.tool_timeout_sec);
  } else if (typeof raw.timeoutMs === 'number' && raw.timeoutMs >= 5000) {
    timeoutSeconds = Math.min(600, Math.max(5, Math.round(raw.timeoutMs / 1000)));
  } else if (typeof raw.toolCallTimeoutMs === 'number' && raw.toolCallTimeoutMs >= 5000) {
    timeoutSeconds = Math.min(600, Math.max(5, Math.round(raw.toolCallTimeoutMs / 1000)));
  } else if (typeof raw.timeout === 'number' && raw.timeout >= 5000) {
    timeoutSeconds = Math.min(600, Math.max(5, Math.round(raw.timeout / 1000)));
  }

  const cleanName = sanitizeServerName(serverName || asString(raw.serverName) || asString(raw.name)) || 'mcp';
  const givenName = asString(raw.name);
  if (!cleanName) return null;
  return {
    server_name: cleanName,
    selected: true,
    payload: {
      server_name: cleanName,
      name: givenName || cleanName,
      description: asString(raw.description),
      transport,
      url: transport === 'stdio' ? '' : url,
      headers: transport === 'stdio' ? [] : headers,
      command: transport === 'stdio' ? command : '',
      args: transport === 'stdio' ? args : [],
      env: transport === 'stdio' ? env : [],
      cwd: transport === 'stdio' ? cwd : '',
      timeout_seconds: timeoutSeconds,
      enabled: raw.disabled === true ? false : true,
    },
  };
}

export function parseMcpJsonSnippet(
  rawText: string,
  t: TFn = identityT,
): { items: ParsedMcpCandidate[]; error?: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { items: [], error: t('请先粘贴 JSON 配置') };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    try {
      parsed = JSON.parse(`{${trimmed.replace(/,\s*$/, '')}}`);
    } catch {
      return { items: [], error: t('JSON 格式无法解析，请检查引号、逗号和括号是否完整') };
    }
  }

  const root = asRecord(parsed);
  if (!root) return { items: [], error: t('请粘贴 JSON 对象格式的配置') };

  const collectEntries = (map: Record<string, unknown>): ParsedMcpCandidate[] => {
    const items: ParsedMcpCandidate[] = [];
    const seen = new Set<string>();
    let idx = 1;
    for (const [key, value] of Object.entries(map)) {
      const entry = asRecord(value);
      if (!entry) continue;
      const candidate = parseSingleEntry(key, entry);
      if (!candidate) continue;
      let name = candidate.server_name || `mcp-${idx}`;
      while (seen.has(name.toLowerCase())) {
        idx += 1;
        name = `${candidate.server_name || 'mcp'}-${idx}`;
      }
      seen.add(name.toLowerCase());
      candidate.server_name = name;
      candidate.payload.server_name = name;
      items.push(candidate);
      idx += 1;
    }
    return items;
  };

  const wrapped = asRecord(root.mcpServers) || asRecord(root.mcp) || asRecord(root.servers) || asRecord(root.mcp_servers);
  if (wrapped) {
    const items = collectEntries(wrapped);
    if (!items.length) return { items: [], error: t('未在配置里找到有效的 MCP 服务（需要 command 或 url）') };
    return { items };
  }

  if (looksLikeSingleServer(root)) {
    const candidate = parseSingleEntry('', root);
    if (!candidate) return { items: [], error: t('缺少启动命令（command）或服务地址（url）') };
    return { items: [candidate] };
  }

  const items = collectEntries(root);
  if (!items.length) return { items: [], error: t('未识别到有效的 MCP 配置，请确认包含 command 或 url 字段') };
  return { items };
}

/** 客户端表单保存前预检（服务端仍做权威校验与加密）。 */
export function validateCustomMcpPayload(payload: CustomMcpPayload, t: TFn): string | null {
  const name = payload.server_name.trim();
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
    return t('服务标识需为 1～64 位字母、数字、连字符或下划线');
  }
  if (payload.transport === 'stdio') {
    if (!payload.command?.trim()) return t('本地命令 MCP 必须填写启动命令');
  } else {
    const url = payload.url?.trim() || '';
    if (!/^https?:\/\//i.test(url)) return t('远程 MCP 地址必须以 http:// 或 https:// 开头');
  }
  return null;
}
