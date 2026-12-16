// This is a recorded flag, not an assessment of the response or output.
export const REQUEST_FLAG_NOTE = '此标记只说明日志记录了该状态，不代表请求成功或输出质量。';
/** Redacted user payloads omit both fields. A cached role isn't evidence of access. */
export function hasPurgeObservation(log: {
  purge_applied?: unknown;
  purge_evaluated?: unknown;
  purge_preset_id?: unknown;
  purge_match_kind?: unknown;
  purge_structured_appended?: unknown;
}): boolean {
  return typeof log.purge_applied === 'boolean'
    || typeof log.purge_evaluated === 'boolean'
    || log.purge_preset_id != null
    || log.purge_match_kind != null
    || log.purge_structured_appended != null;
}

/** A legacy false is not evidence of evaluation. Only the recorded stage distinguishes it. */
export function purgeObservationLabel(applied: unknown, evaluated: unknown) {
  if (applied === true) return '已标记应用';
  if (evaluated === false) return '处理链未运行';
  if (evaluated === true && applied === false) return '已检查，未应用';
  return '未记录';
}

export function chatSurfaceLabel(surface: unknown) {
  switch (surface) {
    case 'dreamland': return '心动梦境';
    case 'web_chat': return '网页聊天';
    case 'chat_debug': return '聊天调试';
    default: return null;
  }
}
