/**
 * 解析带 `[AGENT2API_MODEL_UPSTREAM_RESPONSE_V1]` 证据尾块的拉取模型错误（纯函数，不调 t()）。
 * 对照 Agent2API v3.7.6 `models-fetch-error.tsx` 的 parseModelFetchError。
 */
export const MODEL_RESPONSE_MARKER = '\n\n[AGENT2API_MODEL_UPSTREAM_RESPONSE_V1]:';

export interface UpstreamFetchEvidence {
  status: number;
  contentType: string;
  body: string;
  bodyBytes: number;
  truncated: boolean;
  complete: boolean;
}

export type ModelFetchBodyKind = 'upstream' | 'request' | 'summary';

export interface ModelFetchErrorDetails {
  message: string;
  status?: string;
  upstream?: UpstreamFetchEvidence;
  body: string;
  bodyKind: ModelFetchBodyKind;
}

export function parseModelFetchError(message: string): ModelFetchErrorDetails {
  const markerAt = message.lastIndexOf(MODEL_RESPONSE_MARKER);
  let summary = message;
  let upstream: UpstreamFetchEvidence | undefined;
  if (markerAt >= 0) {
    try {
      const parsed: unknown = JSON.parse(message.slice(markerAt + MODEL_RESPONSE_MARKER.length));
      if (parsed && typeof parsed === 'object' && typeof (parsed as { body?: unknown }).body === 'string') {
        const record = parsed as Partial<UpstreamFetchEvidence> & { body: string };
        upstream = {
          status: Number(record.status) || 0,
          contentType: typeof record.contentType === 'string' ? record.contentType : '',
          body: record.body,
          bodyBytes: Number(record.bodyBytes) || 0,
          truncated: record.truncated === true,
          complete: record.complete !== false,
        };
        summary = message.slice(0, markerAt).trimEnd();
      }
    } catch {
      // 损坏的尾块不当结构化证据，整串仍按纯文本可读展示
    }
  }
  const upstreamSummary = /^上游返回\s+([1-5]\d{2})[:：]\s?/.exec(summary);
  const httpStatus = /HTTP\s+([1-5]\d{2})/i.exec(summary)?.[1];
  const status = upstream?.status ? String(upstream.status) : upstreamSummary?.[1] || httpStatus;
  const bodyKind: ModelFetchBodyKind = upstream
    ? 'upstream'
    : /(?:请求失败|连接超时|timeout|timed out|network error|failed to fetch|Request failed)/i.test(summary)
      ? 'request'
      : 'summary';
  const oldUpstream = upstreamSummary ? summary.slice(upstreamSummary[0].length).trim() : '';
  return {
    message: summary,
    ...(status ? { status } : {}),
    ...(upstream ? { upstream } : {}),
    body: upstream?.body ?? (oldUpstream || summary),
    bodyKind,
  };
}
