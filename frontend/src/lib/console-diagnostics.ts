interface ConsoleDiagnosticInput {
  fetchedAt: number | null;
  uptimeSeconds: number | null | undefined;
  refreshFailed: boolean;
  hasUnsavedDraft: boolean;
  translate: (key: string) => string;
}

/** Explicit allowlist: no runtime object, request body, model, rules, or settings. */
export function buildConsoleDiagnostic({
  fetchedAt, uptimeSeconds, refreshFailed, hasUnsavedDraft, translate: t,
}: ConsoleDiagnosticInput): string {
  const modified = typeof fetchedAt === 'number' ? new Date(fetchedAt) : null;
  const known = modified !== null && Number.isFinite(modified.getTime());
  const uptime = typeof uptimeSeconds === 'number' && Number.isFinite(uptimeSeconds) && uptimeSeconds >= 0
    ? `${Math.floor(uptimeSeconds)} ${t('秒')}`
    : t('未记录');
  return [
    t('只读排障摘要'),
    `${t('最近一次读取成功')}：${known ? modified.toISOString() : t('未记录')}`,
    `${t('读取状态')}：${t(refreshFailed ? '最近一次读取失败' : known ? '已读取' : '尚未读取')}`,
    `${t('运行时长（读取时）')}：${uptime}`,
    t(hasUnsavedDraft ? '未保存的草稿已排除。' : '未包含配置、请求正文或内部地址。'),
  ].join('\n');
}
