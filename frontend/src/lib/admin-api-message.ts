type Translate = (key: string, values?: Record<string, number>) => string;

/** Transport status is structured; never guess it from an error's prose. */
export function adminHttpStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) return undefined;
  const status = error.status;
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
    ? status : undefined;
}

/** Preserve ordinary actionable messages, but avoid rendering response bodies,
 * stack traces and credential-looking diagnostics as admin UI copy. */
export function adminApiMessage(error: unknown, fallback: string, t: Translate): string {
  const raw = (error instanceof Error ? error.message : typeof error === 'string' ? error : '').trim();
  const status = adminHttpStatus(error);
  if (!raw || ['<', '{', '['].some((prefix) => raw.startsWith(prefix)) ||
      Array.from(raw).some((char) => char.charCodeAt(0) < 32) ||
      /(?:authorization\s*:|bearer\s+\S+|api[_-]?key\s*[:=]\s*\S+|sk-[\w-]{8,}|stack trace|panicked at)/i.test(raw) ||
      /^Request failed with status \d{3}$/.test(raw) || raw.length > 300) {
    return status ? t('操作失败（HTTP {{status}}）。', { status }) : fallback;
  }
  if (raw === '网络连接失败，请检查网络后重试') return t('网络连接失败，请检查网络后重试');
  if (raw === '响应读取中断，请稍后重试') return t('响应读取中断，请稍后重试');
  if (raw === '服务器返回了无效的 JSON') return t('服务器返回了无效的 JSON');
  return raw;
}
