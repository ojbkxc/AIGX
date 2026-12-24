import type { AccountLimiterRule } from '../configTypes';

export const TOKEN_PERIOD_MIN_SECONDS = 1_800;
export const TOKEN_PERIOD_MAX_SECONDS = 86_400;
export const REQUEST_PERIOD_MIN_SECONDS = 30;

export type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

export function formatNumber(value: number): string {
  return Number.isFinite(value) ? value.toLocaleString('en-US') : String(value);
}

export function formatDuration(seconds: number, t: TranslateFn): string {
  if (seconds > 0 && seconds % 86_400 === 0) return `${seconds / 86_400} ${t('天')}`;
  if (seconds > 0 && seconds % 3_600 === 0) return `${seconds / 3_600} ${t('小时')}`;
  if (seconds > 0 && seconds % 60 === 0) return `${seconds / 60} ${t('分钟')}`;
  return `${seconds} ${t('秒')}`;
}

export function kindLabel(kind: AccountLimiterRule['kind'], t: TranslateFn): string {
  if (kind === 'token') return t('Token 窗口');
  if (kind === 'request') return t('请求次数');
  return t('低余额停用');
}

/** 把 model:xxx / provider:yyy / group:zzz 拼成的条件翻成可读文字，其余片段原样展示。 */
export function humanizeCondition(condition: string, t: TranslateFn): string {
  const parts = condition.split(/\s*(&&|\|\||且|或)\s*/).filter(Boolean);
  const out: string[] = [];
  for (const raw of parts) {
    const token = raw.trim();
    if (token === '&&' || token === '且') out.push(t('且'));
    else if (token === '||' || token === '或') out.push(t('或'));
    else if (token.startsWith('model:') && token.slice(6).trim()) out.push(`${t('模型包含')} ${token.slice(6).trim()}`);
    else if (token.startsWith('provider:') && token.slice(9).trim()) out.push(`${t('来源为')} ${token.slice(9).trim()}`);
    else if (token.startsWith('group:') && token.slice(6).trim()) out.push(`${t('分组为')} ${token.slice(6).trim()}`);
    else out.push(token);
  }
  return out.join(' ');
}

export function ruleConditionSummary(rule: Pick<AccountLimiterRule, 'condition'>, t: TranslateFn): string {
  const text = rule.condition?.trim();
  return text ? humanizeCondition(text, t) : t('无附加条件（对全部请求生效）');
}

export function ruleMetricSummary(rule: Pick<AccountLimiterRule, 'kind' | 'threshold' | 'window_seconds'>, t: TranslateFn): string {
  if (rule.kind === 'low_balance') {
    return `${t('余额低于')} ${formatNumber(rule.threshold)}`;
  }
  const unit = rule.kind === 'token' ? 'tokens' : 'requests';
  return `${formatNumber(rule.threshold)} ${unit} / ${formatDuration(rule.window_seconds, t)}`;
}

export function rulePreviewText(
  kind: AccountLimiterRule['kind'],
  threshold: number,
  windowSeconds: number,
  condition: string,
  t: TranslateFn,
): string {
  const cond = condition.trim() ? humanizeCondition(condition.trim(), t) : '';
  const when = t('当');
  const and = t('且');
  if (kind === 'low_balance') {
    const tail = `${t('余额低于')} ${formatNumber(threshold)} ${t('时停用账号')}`;
    return `${when}${cond ? `${cond}${and}` : ''}${tail}`;
  }
  const duration = formatDuration(windowSeconds, t);
  if (kind === 'token') {
    const tail = `${duration}${t('Token 超过')}${formatNumber(threshold)} ${t('时触发')}`;
    return `${when}${cond ? `${cond}${and}` : ''}${tail}`;
  }
  const tail = `${duration}${t('请求超过')}${formatNumber(threshold)} ${t('次时触发')}`;
  return `${when}${cond ? `${cond}${and}` : ''}${tail}`;
}
