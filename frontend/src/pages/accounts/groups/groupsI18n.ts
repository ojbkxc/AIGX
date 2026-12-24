/**
 * 把 groups/ 目录自带的词条合并进全局 i18next（zh / en）。
 * 不改动三语大 JSON；全局 i18n 未初始化时挂 initialized 监听。
 */
import i18n from 'i18next';
import zh from './i18n-zh.json';
import en from './i18n-en.json';

let registered = false;

function mergeBundles(): void {
  i18n.addResourceBundle('zh', 'translation', zh, true, true);
  i18n.addResourceBundle('en', 'translation', en, true, true);
}

export function ensureGroupsI18n(): void {
  if (registered) return;
  registered = true;
  if (i18n.isInitialized) mergeBundles();
  else i18n.on('initialized', mergeBundles);
}
