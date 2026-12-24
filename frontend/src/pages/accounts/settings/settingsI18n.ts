/**
 * 把 settings/ 目录自带的词条合并进全局 i18next（zh / en），不改动三语大 JSON。
 * 与 shared/sharedI18n.ts 同一模式：未初始化时等 initialized 事件再合并，
 * 避免预初始化 addResourceBundle 被 init 重建 ResourceStore 清空。
 */
import i18n from 'i18next';
import zh from './i18n-zh.json';
import en from './i18n-en.json';

function fillTemplate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match);
}

let registered = false;

function mergeBundles(): void {
  i18n.addResourceBundle('zh', 'translation', zh, true, true);
  i18n.addResourceBundle('en', 'translation', en, true, true);
}

export function ensureSettingsI18n(): void {
  if (registered) return;
  registered = true;
  if (i18n.isInitialized) {
    mergeBundles();
  } else {
    i18n.on('initialized', mergeBundles);
  }
}

export function translateWithVars(
  t: (key: string, options?: Record<string, unknown>) => string,
  key: string,
  vars?: Record<string, string | number>,
): string {
  const raw = t(key, vars);
  return vars ? fillTemplate(raw, vars) : raw;
}
