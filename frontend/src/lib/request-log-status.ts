// This is a recorded flag, not an assessment of the response or output.
export const REQUEST_FLAG_NOTE = '此标记只说明日志记录了该状态，不代表请求成功或输出质量。';
export function requestFlagLabel(flag: unknown) {
  if (flag === true) return '已标记';
  if (flag === false) return '无标记';
  return '未记录';
}
