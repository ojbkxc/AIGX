import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import enDict from './i18n-en.json';
import zhDict from './i18n-zh.json';

export type CellsTOptions = Record<string, string | number>;
export type CellsT = (key: string, options?: CellsTOptions) => string;

const zhMap: Record<string, string> = zhDict;
const enMap: Record<string, string> = enDict;

/** 本地兜底插值：全局 i18n 尚未加载/尚未合并 cells 词条时，仍保证 {{var}} 被替换。 */
export function interpolate(template: string, options?: CellsTOptions): string {
  if (!options) return template;
  return template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (raw, name: string) =>
    Object.prototype.hasOwnProperty.call(options, name) ? String(options[name]) : raw);
}

/**
 * 单元格统一文案入口：全部以 t('中文') 形式调用。
 * 全局词典已有该 key 时交给 i18next（与页面其它部分同一语言与插值规则）；
 * 全局尚未合并本地词典时，按当前语言使用 cells/i18n-*.json 兜底。
 */
export function useCellsT(): CellsT {
  const { t, i18n } = useTranslation();
  const lang = i18n?.resolvedLanguage || i18n?.language || 'zh';
  const isEn = lang.toLowerCase().startsWith('en');
  return useCallback((key: string, options?: CellsTOptions): string => {
    if (i18n && i18n.isInitialized && typeof i18n.exists === 'function' && i18n.exists(key)) {
      return String(t(key, options as never));
    }
    const dict = isEn ? enMap : zhMap;
    const template = dict[key] ?? (isEn ? zhMap[key] ?? key : key);
    return interpolate(template, options);
  }, [i18n, t, isEn]);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 宽松数值解析（支持数字与纯数字字符串；null/空串/布尔不算数，不伪造 0）。 */
export function num(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const trimmed = value.trim();
    if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : undefined;
    }
  }
  return undefined;
}

/**
 * 时间值归一到毫秒（对齐 A2A expiryMillis：1e11 以下视为秒）。
 * 支持秒/毫秒数字、数字字符串与 ISO 时间字符串；无效返回 undefined。
 */
export function toMillis(value: unknown): number | undefined {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value.trim())) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  const n = num(value);
  if (n === undefined || n <= 0) return undefined;
  return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
}

export function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

/** 数字展示：去掉浮点尾巴（如 39.430000335 → 39.43），保留有符号金额语义。 */
export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '—';
  if (Number.isInteger(value)) return String(value);
  return String(Math.round(value * 10000) / 10000);
}

const pad2 = (part: number): string => String(part).padStart(2, '0');

/** 明细时间 YYYY-MM-DD HH:mm（本地时区，对齐 A2A detailTime）。 */
export function formatMinute(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** 完整时间格式（悬停/详情用，跟随当前语言环境）。 */
export function formatFullTime(ms: number | undefined, locale?: string): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return '';
  try {
    return new Date(ms).toLocaleString(locale || undefined);
  } catch {
    return new Date(ms).toISOString();
  }
}

/** 从 unknown 异常提取可读原因（含 HTTP 状态与 blockers，用于失败提示）。 */
export function errorReason(error: unknown): string {
  if (!isRecord(error)) return String(error ?? '');
  const parts: string[] = [];
  const status = num(error.status);
  if (status !== undefined) parts.push(`HTTP ${status}`);
  if (Array.isArray(error.blockers)) {
    const blockers = error.blockers.filter((b): b is string => typeof b === 'string' && b.length > 0);
    if (blockers.length) parts.push(blockers.join(', '));
  }
  if (typeof error.message === 'string' && error.message && error.message !== 'Provider account request failed') {
    parts.push(error.message);
  } else if (!parts.length && typeof error.message === 'string') {
    parts.push(error.message);
  }
  return parts.join(' · ') || 'unknown';
}

/** 秒窗口格式化。 */
export function formatWindowSeconds(seconds: number, t: CellsT): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return t('无固定窗口');
  if (seconds % 3600 === 0) return t('{{n}} 小时', { n: seconds / 3600 });
  if (seconds % 60 === 0) return t('{{n}} 分钟', { n: seconds / 60 });
  return t('{{n}} 秒', { n: seconds });
}
