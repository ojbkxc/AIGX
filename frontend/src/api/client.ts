/**
 * API 传输层（design 1.4：`api/index.ts` 按域拆分的第 1 块）。
 *
 * 统一 base、鉴权头、查询串与 fetch 封装：401 登出跳转（单点在
 * `auth-session.ts` 的 handleUnauthorized）、204 空响应、JSON/文本解析、
 * 错误壳提取（`error` / `message` 两键并存的兼容）。
 */

import { authHeaders, handleUnauthorized, getToken } from './auth-session';

export const API_BASE = '/api';

// getToken 统一从 auth-session 取（走 storage 封装，无 AUTH 键字面量）。
export { authHeaders, getToken };

/** 把分页/筛选参数安全转成查询串（数字自动字符串化） */
export function buildQuery(params: Record<string, string | number>): string {
  const entries = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => [k, String(v)] as [string, string]);
  return new URLSearchParams(entries).toString();
}

/** 报表窗口参数（与后端 resolve_window 契约一致）：days 缺省 30；
 *  start/end 合法时后端优先生效（自定义区间档传这两个，不传 days） */
export type ReportWindow = { days?: number; start?: string; end?: string };

export function reportWindowQs(q: ReportWindow): string {
  if (q.start && q.end) {
    return new URLSearchParams({ start: q.start, end: q.end }).toString();
  }
  return `days=${q.days ?? 30}`;
}

export async function request<T = unknown>(
  method: string,
  path: string,
  body: unknown = null,
  opts: { skipAuthRedirect?: boolean; signal?: AbortSignal; cache?: RequestCache } = {},
): Promise<T> {
  const headers: Record<string, string> = { ...authHeaders() };
  const options: RequestInit = { method, headers, signal: opts.signal, cache: opts.cache };
  if (body instanceof FormData) {
    // multipart：不设 Content-Type，交给浏览器自动带 boundary
    options.body = body;
  } else {
    headers['Content-Type'] = 'application/json';
    if (body !== null) {
      options.body = JSON.stringify(body);
    }
  }
  let res: Response;
  try {
    res = await fetch(path, options);
  } catch (networkErr) {
    // 请求层 L1：网络中断/DNS 失败 → 统一可读错误（不上抛 TypeError 到页面组件）
    if (networkErr instanceof DOMException && networkErr.name === 'AbortError') {
      throw networkErr;
    }
    throw new Error('网络连接失败，请检查网络后重试');
  }
  // 仅真实登录态失效才清除会话并跳转登录页；避免「已登录但访问
  // 无权限页面」时被误踢（后端对越权访问返回 403，而非 401）。
  //
  // `skipAuthRedirect`：登录 / 二次验证 / 改密这类**以 401 表达业务错误**
  // 的接口（如 TOTP 密码错误也返回 401）不参与登出逻辑 —— 否则用户在
  // 安全设置里输错一次密码就会被强制登出。这类调用方自己处理错误文案。
  if (res.status === 401 && !opts.skipAuthRedirect) {
    // 401 登出 + 跳登录页收敛到 auth-session 单点；必抛 Error('Unauthorized')，
    // 分支内无需再写 throw。
    handleUnauthorized();
  }
  if (res.status === 204) {
    return null as T;
  }
  let text: string;
  try {
    text = await res.text();
  } catch (error) {
    if (opts.signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) throw error;
    throw Object.assign(new Error('响应读取中断，请稍后重试'), { status: res.status });
  }
  let data: unknown = null;
  if (text) {
    const contentType = res.headers.get('Content-Type') || '';
    if (/\bapplication\/(?:[\w.-]+\+)?json\b/i.test(contentType)) {
      try {
        data = JSON.parse(text) as unknown;
      } catch {
        if (res.ok) throw Object.assign(new Error('服务器返回了无效的 JSON'), { status: res.status });
      }
    } else if (res.ok) {
      data = text;
    }
  }
  if (!res.ok) {
    // 兼容嵌套错误，避免将代理的整页 HTML 塞进提示框。
    const envelope = data as { error?: unknown; message?: unknown } | null;
    const detail = envelope?.error;
    const nested = typeof detail === 'object' && detail !== null
      ? (detail as { message?: unknown }).message : detail;
    const message = [nested, envelope?.message, /^\s*</.test(text) ? '' : text]
      .find((value): value is string => typeof value === 'string' && !!value.trim());
    // 机器可读错误码（例如插件中心的 unsigned_acknowledgement_required）随错误一起抛出，
    // 供调用方区分拒绝原因；缺失时为 undefined，不影响既有行为。
    const code = typeof detail === 'object' && detail !== null
      && typeof (detail as { code?: unknown }).code === 'string'
      ? (detail as { code: string }).code
      : undefined;
    throw Object.assign(
      new Error(message || `Request failed with status ${res.status}`),
      { status: res.status, ...(code ? { code } : {}) },
    );
  }
  return data as T;
}
