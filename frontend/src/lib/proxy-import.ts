/**
 * 代理批量导入解析（对齐 Agent2API v3.7.4 `ui-shared/proxy-import.ts`）。
 *
 * 纯函数、无 DOM 依赖，便于单测；解析结果交给后端 `POST /api/proxy-pool/import`
 * 落库，后端再做同一口径的校验与去重（不在前端假装保存成功）。
 */
export interface ProxyImportDraft {
  name: string;
  protocol: string;
  host: string;
  port: number;
  username: string;
  password: string;
  enabled: boolean;
}

export interface ProxyImportIssue {
  line: number;
  error: string;
}

export const PROXY_IMPORT_LIMIT = 500;

type Translate = (key: string, values?: Record<string, string | number>) => string;

const defaultT: Translate = (key) => key;

/** 去括号显示地址（IPv6 补 `[]`），如 `http://[::1]:7890` */
export function proxyAddress(proxy: Pick<ProxyImportDraft, 'protocol' | 'host' | 'port'>): string {
  const host = proxy.host.includes(':') && !proxy.host.startsWith('[') ? `[${proxy.host}]` : proxy.host;
  return `${proxy.protocol}://${host}:${proxy.port}`;
}

/** 判重键（与 A2A `proxyIdentity` 同口径）：协议 + 主机（小写）+ 端口 + 认证 */
export function proxyIdentity(proxy: Pick<ProxyImportDraft, 'protocol' | 'host' | 'port' | 'username' | 'password'>): string {
  return JSON.stringify([
    proxy.protocol.toLowerCase(),
    proxy.host.toLowerCase(),
    proxy.port,
    proxy.username,
    proxy.password,
  ]);
}

export function proxyHost(value: string, t: Translate = defaultT): string {
  const host = value.trim();
  if (!host) throw new Error(t('请填写代理主机地址'));
  const badChars = ' /@?#\\%';
  const hasBadChar = [...host].some((ch) => ch.charCodeAt(0) < 32 || badChars.includes(ch));
  if (hasBadChar || host.length > 255) {
    throw new Error(t('代理主机只能填写域名或 IP 地址，不能包含协议、端口或路径'));
  }
  const formatted = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  try {
    const parsed = new URL(`http://${formatted}:1`);
    if (!parsed.hostname || parsed.port !== '1' || parsed.username || parsed.password) throw new Error();
    return parsed.hostname.replace(/^\[|\]$/g, '');
  } catch {
    throw new Error(t('代理主机地址无效'));
  }
}

function decodePart(text: string, t: Translate): string {
  try {
    return decodeURIComponent(text);
  } catch {
    throw new Error(t('代理账号或密码的 URL 编码无效'));
  }
}

function parseLine(raw: string, t: Translate): ProxyImportDraft {
  let line = raw.trim();
  let name = '';
  const remark = /\{([^{}]*)\}$/.exec(line);
  if (remark) {
    name = remark[1].trim();
    line = line.slice(0, remark.index).trim();
  }
  // 刷新链接不是代理地址的一部分；导入时忽略，不自动访问
  line = line.replace(/\[https?:\/\/[^\]]*\]$/i, '').trim();
  const scheme = /^([a-z][a-z\d+.-]*):\/\//i.exec(line);
  const protocol = scheme ? scheme[1].toLowerCase() : 'http';
  if (protocol !== 'http' && protocol !== 'https' && protocol !== 'socks5' && protocol !== 'socks5h') {
    throw new Error(t('代理协议只支持 http / https / socks5 / socks5h'));
  }
  if (scheme) line = line.slice(scheme[0].length);
  let username = '';
  let password = '';
  // 兼容 `host:port:user:pass` 旧格式
  const legacy = /^(\[[^\]]+\]|[^:@]+):(\d+):([^:]*):(.*)$/.exec(line);
  if (legacy) {
    username = legacy[3];
    password = legacy[4];
    line = `${legacy[1]}:${legacy[2]}`;
  }
  const at = legacy ? -1 : line.lastIndexOf('@');
  if (at !== -1) {
    const auth = line.slice(0, at);
    const colon = auth.indexOf(':');
    username = decodePart(colon === -1 ? auth : auth.slice(0, colon), t);
    password = colon === -1 ? '' : decodePart(auth.slice(colon + 1), t);
    line = line.slice(at + 1);
  }
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)\/?$/.exec(line);
  if (!match) throw new Error(t('代理格式无效，请按示例填写'));
  const host = proxyHost(match[1], t);
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(t('代理端口必须是 1-65535 的整数'));
  }
  if ([...username].length > 200 || [...password].length > 200) {
    throw new Error(t('代理账号和密码不能超过 200 个字符'));
  }
  if (protocol.startsWith('socks5')
    && (new TextEncoder().encode(username).length > 255 || new TextEncoder().encode(password).length > 255)) {
    throw new Error(t('SOCKS5 用户名和密码不能超过 255 字节'));
  }
  if ([...name].length > 60) throw new Error(t('代理名称不能超过 60 个字符'));
  const draft: ProxyImportDraft = { name, protocol, host, port, username, password, enabled: true };
  if (!name) draft.name = [...proxyAddress(draft)].slice(0, 60).join('');
  return draft;
}

export interface ParsedProxyBatch {
  items: ProxyImportDraft[];
  issues: ProxyImportIssue[];
  /** 解析失败、留在输入框里待修正的原始行 */
  remaining: string;
  /** 因与既有条目/本批内重复而跳过的条数 */
  duplicates: number;
}

/**
 * 逐行解析批量代理文本：空行忽略；合法行入 `items`（与 `existing` 或本批已解析
 * 项重复则计 duplicates 跳过）；非法行入 `issues` 并保留在 `remaining`。
 */
export function parseProxyList(
  text: string,
  existing: readonly ProxyImportDraft[],
  t: Translate = defaultT,
): ParsedProxyBatch {
  const items: ProxyImportDraft[] = [];
  const issues: ProxyImportIssue[] = [];
  const remaining: string[] = [];
  const seen = new Set(existing.map((item) => proxyIdentity(item)));
  let duplicates = 0;
  text.split(/\r?\n/).forEach((raw, index) => {
    if (!raw.trim()) return;
    try {
      const proxy = parseLine(raw, t);
      const key = proxyIdentity(proxy);
      if (seen.has(key)) {
        duplicates += 1;
        return;
      }
      if (existing.length + items.length >= PROXY_IMPORT_LIMIT) {
        throw new Error(t('每次最多添加 {{n}} 条代理', { n: PROXY_IMPORT_LIMIT }));
      }
      seen.add(key);
      items.push(proxy);
    } catch (error) {
      remaining.push(raw);
      issues.push({ line: index + 1, error: error instanceof Error ? error.message : String(error) });
    }
  });
  return { items, issues, remaining: remaining.join('\n'), duplicates };
}
