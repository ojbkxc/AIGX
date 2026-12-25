/**
 * 凭证文件解析（纯函数，无 DOM / 网络依赖）。
 *
 * 支持的输入格式（覆盖 A2A `add-account-file.ts`、客户端 auth.json 与 AIGX 自家导出文件）：
 * 1. AIGX 单账号导出记录：`{ provider, credential }`（`credential` 为字符串时映射到主凭证字段，
 *    为对象时展开），或批量导出包装 `{ format: 'aigx-provider-accounts/v1', accounts: [...] }`（取单账号时仅接受恰好 1 条）；
 * 2. A2A 单账号导出：`{ format: 'agent2api-account', provider, ... }`（含 `account` 嵌套时展开）；
 * 3. 客户端原生 JSON：平铺字段、`{ codearts_provider_credential: {...} }`、
 *    Cookie 编辑器数组 `[{ name, value }]`、`{ cookies: [...] }`；
 * 4. 非 JSON 文本：整段 Cookie 头（`BDUSS=…; STOKEN=…`）或 `curl ... -H "Cookie: ..."`。
 */

import { builtinConfigOf, type BuiltinField } from './builtinFormConfigs';

export type ParsedCredentialFile = {
  fields: Record<string, string>;
  /** 解析出的原始键名列表（用于界面展示「解析出的字段」）。 */
  keys: string[];
  /** 文件里声明的 provider（若有），供界面展示核对结果。 */
  fileProvider?: string;
  /** 非敏感摘要说明（例如「识别为 Cookie 字符串」「识别为 CodeArts 凭据 JSON」）。 */
  formatLabel: string;
};

export type ParseCredentialFileResult =
  | { ok: true; value: ParsedCredentialFile }
  | { ok: false; error: string };

const MAX_FILE_BYTES = 16 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function safeKey(key: string): boolean {
  return key !== '__proto__' && key !== 'constructor' && key !== 'prototype' && key.length > 0 && key.length <= 128;
}

function toTextValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() ? value : undefined;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

/** 把 JSON 对象摊平为 Record<string,string>；嵌套对象（如 oauth_context）保留 JSON 字符串值。 */
export function flattenCredentialRecord(source: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (obj: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(obj)) {
      if (!safeKey(key) || value === null || value === undefined) continue;
      if (isRecord(value)) {
        // 凭证嵌套包装继续下钻（codearts_provider_credential / credential / account / credentials）
        if (key === 'codearts_provider_credential' || key === 'credential' || key === 'credentials'
          || key === 'account' || key === 'auth' || key === 'tokens') {
          visit(value);
          continue;
        }
        // 其它嵌套对象（oauth_context 等）以紧凑 JSON 字符串保留
        out[key] = JSON.stringify(value);
        continue;
      }
      if (Array.isArray(value)) {
        // Cookie 数组：形如 [{ name, value }]，转成 `name=value; name2=value2` 写入 cookie
        if (key === 'cookies' && value.every(item => isRecord(item) && typeof item.name === 'string')) {
          out.cookie = value.map(item => `${String(item.name)}=${String(item.value ?? '')}`).join('; ');
          continue;
        }
        continue;
      }
      const text = toTextValue(value);
      if (text !== undefined) out[key] = text;
    }
  };
  visit(source);
  return out;
}

function parseCookiePairs(text: string): Record<string, string> {
  let body = text.trim();
  const curlCookie = /-H\s+['"]Cookie:\s*([^'"]+)['"]/i.exec(body);
  if (curlCookie) body = curlCookie[1];
  else {
    const headerMatch = /(?:^|\n)Cookie:\s*(.+)/i.exec(body);
    if (headerMatch) body = headerMatch[1];
  }
  const pairs: Record<string, string> = {};
  for (const part of body.split(/;\s*/)) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (safeKey(k) && v) pairs[k] = v;
  }
  return pairs;
}

/** 把解析出的任意字段集合映射到该内置 provider 表单认识的字段名上。 */
export function mapFieldsToConfig(
  providerId: string,
  rawFields: Record<string, string>,
): Record<string, string> {
  const config = builtinConfigOf(providerId);
  const allowed = new Map<string, BuiltinField>();
  for (const f of config?.fields ?? []) allowed.set(f.key, f);
  // 同时允许通用凭证键（即使某些 provider 配置里没写，但插件声明了同名 prompt）
  const generalAliases: Record<string, string[]> = {
    token: ['token', 'access_token', 'auth_token'],
    accessToken: ['accessToken', 'access_token', 'token', 'pat'],
    refreshToken: ['refreshToken', 'refresh_token'],
    cookie: ['cookie', 'cookies'],
    apiKey: ['apiKey', 'api_key'],
    session: ['session', 'sessionid'],
    pat: ['pat'],
    jwt: ['jwt'],
  };
  const out: Record<string, string> = {};
  const put = (key: string, value: string) => {
    if (value && !Object.prototype.hasOwnProperty.call(out, key)) out[key] = value;
  };

  // 1) 精确命中配置字段名
  for (const [k, v] of Object.entries(rawFields)) {
    if (allowed.has(k)) put(k, v);
  }
  // 2) 别名映射（access_token → accessToken / token 等），只映射到该 provider 配置里存在的字段
  for (const [target, sources] of Object.entries(generalAliases)) {
    if (config && !allowed.has(target)) continue;
    for (const source of sources) {
      if (rawFields[source]) { put(target, rawFields[source]); break; }
    }
  }
  // 3) 如果完全没映射上且只有零散字段，但配置里只有一个主要凭证字段且文件里有 cookie/token 字符串
  if (Object.keys(out).length === 0 && config && config.fields.length > 0) {
    const primary = config.fields[0];
    const candidate = rawFields.token || rawFields.access_token || rawFields.value;
    if (candidate) put(primary.key, candidate);
  }
  // 3.5) jsonExpand 型配置（如 CodeArts 凭据 JSON）：同时把整份字段打包进该 JSON 框键，供表单回填
  const jsonExpandField = config?.fields.find(item => item.jsonExpand);
  if (jsonExpandField && !out[jsonExpandField.key] && Object.keys(rawFields).length > 0) {
    out[jsonExpandField.key] = JSON.stringify(rawFields);
    // 同时保留展开后的平铺键，提交给插件 manual import 时能直接匹配插件声明的 prompts
    for (const [k, v] of Object.entries(rawFields)) put(k, v);
  }
  // 4) 配置表没命中该 provider（未知 provider）：保留原始平铺字段供插件 prompts 匹配
  if (!config) {
    for (const [k, v] of Object.entries(rawFields)) put(k, v);
  }
  return out;
}

export function parseCredentialFileText(providerId: string, text: string): ParseCredentialFileResult {
  if (!text.trim()) return { ok: false, error: '文件内容为空，请选择包含凭证的文件' };
  if (new Blob([text]).size > MAX_FILE_BYTES) {
    return { ok: false, error: '凭证文件过大（超过 16 MB），请确认选择的是凭证 JSON 文件' };
  }
  const expectedProvider = providerId.trim();
  const expectedConfig = builtinConfigOf(expectedProvider);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 非 JSON：尝试 Cookie 头 / cURL
    const cookiePairs = parseCookiePairs(text);
    const hasCookie = Object.keys(cookiePairs).length > 0 || /cookie\s*=/i.test(text) || /=\S{8,}/.test(text);
    if (!hasCookie) {
      return { ok: false, error: '文件不是有效的 JSON，也无法识别为 Cookie 凭证文本' };
    }
    const rawFields: Record<string, string> = { cookie: text.trim(), ...cookiePairs };
    const fields = mapFieldsToConfig(expectedProvider, rawFields);
    if (Object.keys(fields).length === 0) {
      return { ok: false, error: expectedConfig
        ? `文本内容无法映射到「${expectedConfig.label}」的凭证字段`
        : '文本内容未能识别出可提交的凭证字段' };
    }
    return {
      ok: true,
      value: { fields, keys: Object.keys(fields), formatLabel: 'Cookie 凭证文本' },
    };
  }

  // Cookie 编辑器数组 [{ name, value }]
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) return { ok: false, error: 'JSON 数组为空，没有可导入的凭证条目' };
    // AIGX 批量导出下载的是 records 数组 [{ id, provider, credential, exported_at_ms }]
    if (parsed.every(item => isRecord(item) && 'credential' in item)) {
      if (parsed.length !== 1) {
        return { ok: false, error: '该导出文件包含多个账号，请拆分为单账号文件后导入（或在表单里逐个粘贴）' };
      }
      return parseRecordObject(expectedProvider, parsed[0] as Record<string, unknown>);
    }
    if (parsed.every(item => isRecord(item) && typeof item.name === 'string' && 'value' in item)) {
      const cookie = parsed.map(item => `${String(item.name)}=${String(item.value ?? '')}`).join('; ');
      const fields = mapFieldsToConfig(expectedProvider, { cookie, ...parseCookiePairs(cookie) });
      return { ok: true, value: { fields, keys: Object.keys(fields), formatLabel: 'Cookie 编辑器 JSON 数组' } };
    }
    return { ok: false, error: '无法识别的 JSON 数组格式（支持 Cookie 编辑器数组或单账号导出记录）' };
  }

  if (!isRecord(parsed)) {
    return { ok: false, error: 'JSON 顶层不是对象，无法提取凭证字段' };
  }
  return parseRecordObject(expectedProvider, parsed);
}

function parseRecordObject(providerId: string, record: Record<string, unknown>): ParseCredentialFileResult {
  const expected = builtinConfigOf(providerId)?.provider ?? providerId.trim();

  // AIGX 批量导出包装 { format: 'aigx-provider-accounts/v1', accounts: [...] }
  if (record.format === 'aigx-provider-accounts/v1' || Array.isArray(record.accounts)) {
    const list = Array.isArray(record.accounts) ? record.accounts : [];
    if (list.length !== 1 || !isRecord(list[0])) {
      return { ok: false, error: '导出文件中的账号数量不是 1 个，请使用单账号凭证文件' };
    }
    return parseRecordObject(providerId, list[0] as Record<string, unknown>);
  }

  const fileProvider = typeof record.provider === 'string' ? record.provider : undefined;
  if (fileProvider) {
    const fileNorm = builtinConfigOf(fileProvider)?.provider ?? fileProvider;
    const wantNorm = builtinConfigOf(providerId)?.provider ?? expected;
    if (fileNorm !== wantNorm) {
      return { ok: false, error: `账号文件的提供商（${fileProvider}）与当前选择不一致，请选择对应的提供商后再导入` };
    }
  }

  const isA2aExport = record.format === 'agent2api-account';
  const isAigxRecord = 'credential' in record && ('id' in record || 'exported_at_ms' in record);
  if (record.format !== undefined && !isA2aExport && !isAigxRecord) {
    return { ok: false, error: `不支持的凭证文件格式标识（${String(record.format)}）` };
  }

  const rawFields: Record<string, string> = {};
  if (isA2aExport && isRecord(record.account)) {
    Object.assign(rawFields, flattenCredentialRecord(record.account));
  }
  if (isAigxRecord) {
    const cred = record.credential;
    if (typeof cred === 'string' && cred.trim()) {
      // 字符串 credential 可能是整段 Cookie / JWT / JSON 字符串
      const trimmed = cred.trim();
      if (trimmed.startsWith('{')) {
        try {
          const inner = JSON.parse(trimmed);
          if (isRecord(inner)) Object.assign(rawFields, flattenCredentialRecord(inner));
        } catch { rawFields.token = trimmed; }
      } else if (/=/.test(trimmed) && /;\s*/.test(trimmed)) {
        Object.assign(rawFields, parseCookiePairs(trimmed));
        rawFields.cookie = trimmed;
      } else {
        rawFields.token = trimmed;
      }
    } else if (isRecord(cred)) {
      Object.assign(rawFields, flattenCredentialRecord(cred));
    }
  }
  // 合并顶层平铺字段（不覆盖已提取的 credential 字段优先级：顶层显式键也收）
  for (const [k, v] of Object.entries(flattenCredentialRecord(record))) {
    if (k === 'provider' || k === 'format' || k === 'id' || k === 'exported_at_ms') continue;
    if (isAigxRecord && k === 'credential') continue;
    rawFields[k] = v;
  }

  const fields = mapFieldsToConfig(providerId, rawFields);
  if (Object.keys(fields).length === 0) {
    return { ok: false, error: '未能从文件中解析出可用的凭证字段（如 token / accessToken / cookie）' };
  }
  return {
    ok: true,
    value: {
      fields,
      keys: Object.keys(fields),
      ...(fileProvider ? { fileProvider } : {}),
      formatLabel: isA2aExport ? 'A2A 账号导出 JSON' : isAigxRecord ? 'AIGX 账号导出 JSON' : '凭证 JSON 对象',
    },
  };
}

function readNestedText(record: Record<string, unknown>, keys: string[], nestedKey: string): string {
  const sources: Array<Record<string, unknown>> = [];
  if (nestedKey) {
    const nested = record[nestedKey];
    if (isRecord(nested)) sources.push(nested);
  }
  sources.push(record);
  for (const source of sources) {
    for (const key of keys) {
      const value = source[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return '';
}

/** 校验 WorkBuddy `.info` / wb2api JSON 是否具备 accessToken 与 uid。 */
export function extractWorkbuddyCredentialCheck(record: Record<string, unknown>): { accessToken: string; uid: string } {
  return {
    accessToken: readNestedText(record, ['accessToken', 'token', 'access_token'], 'auth'),
    uid: readNestedText(record, ['uid'], 'account'),
  };
}

/**
 * 从 WorkBuddy `.info` / JSON 内容或文件名识别国内版 / 国际版（对齐 A2A `editionFromFile`）。
 * 优先级：export provider/edition → `auth.domain`/`domain` → `realm`/`region`/`edition`/`provider` → 文件名。
 */
export function detectWorkbuddyEdition(fileName: string, text?: string): 'cn' | 'intl' | null {
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) {
        const providerRaw = readNestedText(parsed, ['provider'], '').toLowerCase();
        if (providerRaw === 'workbuddy-intl' || providerRaw === 'workbuddy-ai') return 'intl';
        if (providerRaw === 'workbuddy' || providerRaw === 'workbuddy-cn') return 'cn';

        const domain = readNestedText(parsed, ['domain'], 'auth');
        if (/workbuddy\.ai|codebuddy\.ai/i.test(domain)) return 'intl';
        if (/workbuddy\.cn|codebuddy\.cn|copilot\.tencent\.com/i.test(domain)) return 'cn';

        const realm = readNestedText(parsed, ['realm', 'region', 'edition', 'provider'], '').toLowerCase();
        if (['intl', 'international', 'global', 'ai', 'workbuddy-ai', 'workbuddyai', 'en', 'workbuddy-intl'].includes(realm)) {
          return 'intl';
        }
        if (['cn', 'china', 'mainland', 'workbuddy', 'zh', 'cn-intl', 'workbuddy-cn'].includes(realm)) {
          return 'cn';
        }
      }
    } catch {
      /* ignore non-JSON */
    }
  }
  const lower = fileName.trim().toLowerCase();
  if (lower.includes('workbuddy-desktop-ai')) return 'intl';
  if (lower.includes('workbuddy-desktop.info') || lower.includes('workbuddy-cn')) return 'cn';
  return null;
}

/** 检测文本是否为 zcode-switch `.zsb` 口令加密包。 */
export function isZsbSealedBundleText(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return false;
    if (parsed.format === 'zsw-accounts-bundle') return true;
    const cipher = parsed.cipher;
    return isRecord(parsed.kdf) && isRecord(cipher) && cipher.algo === 'aes-256-gcm';
  } catch {
    return false;
  }
}

export type BatchParseResult = {
  items: ParsedCredentialFile[];
  otherProviderSkipped: number;
  sealedBundle: boolean;
  errors: string[];
};

/** 解析单账号或多账号 JSON 导出包（解除 1 条限制，供批量导入使用）。 */
export function parseCredentialBatchText(providerId: string, text: string): BatchParseResult {
  if (isZsbSealedBundleText(text)) {
    return { items: [], otherProviderSkipped: 0, sealedBundle: true, errors: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const single = parseCredentialFileText(providerId, text);
    return single.ok
      ? { items: [single.value], otherProviderSkipped: 0, sealedBundle: false, errors: [] }
      : { items: [], otherProviderSkipped: 0, sealedBundle: false, errors: [single.error] };
  }
  const expected = builtinConfigOf(providerId)?.provider ?? providerId.trim();
  const candidates: unknown[] = Array.isArray(parsed)
    ? parsed
    : (isRecord(parsed) && Array.isArray(parsed.accounts))
      ? parsed.accounts
      : [parsed];
  const items: ParsedCredentialFile[] = [];
  const errors: string[] = [];
  let otherProviderSkipped = 0;

  for (const entry of candidates) {
    if (!isRecord(entry)) {
      errors.push('跳过无法识别的非对象条目');
      continue;
    }
    const fp = typeof entry.provider === 'string' ? entry.provider.trim() : '';
    if (fp) {
      const fileNorm = builtinConfigOf(fp)?.provider ?? fp;
      if (fileNorm !== expected) {
        otherProviderSkipped += 1;
        continue;
      }
    }
    const res = parseRecordObject(providerId, entry);
    if (res.ok) items.push(res.value);
    else errors.push(res.error);
  }
  return { items, otherProviderSkipped, sealedBundle: false, errors };
}

