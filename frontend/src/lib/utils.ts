/**
 * AIGX 前端共享工具
 * clsx + tailwind-merge 组合，参照 new-api / ds-free-api 的 cn() 惯例
 */

import { getQuotaPerYuan } from './quotaRate';
import { clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';
import { getString } from './storage';
import { STORAGE_KEYS } from './storage-keys';
import { fmtTokens } from './format';

const { AUTH } = STORAGE_KEYS;

/**
 * 合并 className：clsx 处理条件类名，twMerge 解决 Tailwind 冲突
 * @param inputs - 任意 className 组合
 * @returns {string} 合并后的 className
 */
export function cn(...inputs: (string | boolean | undefined | null)[]): string {
  return twMerge(clsx(inputs));
}

/**
 * 格式化大数字，供统计卡片与额度展示使用。
 * 口径统一收敛到 `format.ts` 的 `fmtTokens`：中文「万/亿」⇄ 英文 k/M 随界面语言联动
 * （此前硬编码 万/亿 + zh-CN，英文界面会显示「12.8万」，见 UI-AUDIT-3 S-03）。
 * @param val - 数值
 * @param lang - 界面语言（缺省中文；调用方传 i18n.language）
 * @returns 格式化结果，null/非法值显示 —
 */
export function fmtCompact(val: number | null | undefined, lang?: string): string {
  if (val == null) return '—';
  const n = Number(val);
  if (!Number.isFinite(n)) return '—';
  return fmtTokens(n, lang);
}

/**
 * 额度展示（缺省按 0）：后端配额单位是「额度」，统一除以当前兑换倍率（默认 200）折成元后固定两位小数 +
 * 千分位。与仪表盘 fmtCost、钱包/套餐/兑换码等金额出口同一「额度 → 元」口径。
 */
export function fmtQuota(val: number | null | undefined): string {
  const n = Number(val ?? 0);
  if (!Number.isFinite(n)) return '0.00';
  return (n / getQuotaPerYuan()).toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/**
 * 判断当前用户是否管理员（读 AUTH.ROLE，经 Phase 1 storage 封装——
 * 存储不可用时按缺失处理，即非管理员）
 * 后端角色字段以 /api/users/me 返回为准，此处仅做展示层过滤，
 * 真正的权限校验必须由后端执行。
 * @returns {boolean}
 */
export function isAdmin(): boolean {
  return getString(AUTH.ROLE) === 'admin';
}

/**
 * 把异常转成可展示文案（UI-AUDIT-3 A-11）：原始 JS 运行时异常
 * （TypeError 的「Cannot read properties…」「is not a function」等）
 * 不直接渲染给用户，统一回落友好文案；业务/网络错误保留原文。
 */
export function friendlyErrorMessage(err: unknown, fallback: string): string {
  const raw = (err instanceof Error ? err.message : String(err ?? '')).trim();
  if (!raw) return fallback;
  if (/Cannot read propert|Cannot set propert|is not a function|undefined is not an object|reading '[^']*'/.test(raw)) {
    return fallback;
  }
  return raw;
}

/**
 * P2-5：数组形状归一 + 开发态告警。
 *
 * `Array.isArray(x) ? x : []` 会把「后端信封/裸形状变更」变成静默空白页，
 * 排障时没有任何线索。开发构建下对「非空但非数组」的对象输入打 console.error
 * （生产行为保持纯回退，不改变线上语义）。
 */
export function asArray<T>(value: unknown, label: string): T[] {
  if (Array.isArray(value)) return value as T[];
  if (
    value != null
    && typeof value === 'object'
    && typeof console !== 'undefined'
    && (import.meta as { env?: { DEV?: boolean } }).env?.DEV
  ) {
    console.error(`[AIGX] ${label}: 期望数组，实际收到对象（响应形状可能变更）`, value);
  }
  return [];
}
