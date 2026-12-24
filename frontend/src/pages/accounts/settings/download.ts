/** 触发浏览器下载 JSON 文件（与账号页导出文件同一形态）。 */
export function downloadJson(filename: string, data: unknown): void {
  if (typeof URL.createObjectURL !== 'function') throw new Error('Browser does not support file download');
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}
