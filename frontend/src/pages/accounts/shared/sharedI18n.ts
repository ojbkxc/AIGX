/**
 * 把 shared/ 目录自带的词条合并进全局 i18next（zh / en）。
 *
 * 约束：不能改动三语大 JSON，词条放在同目录 i18n-zh.json / i18n-en.json。
 * 全局 i18n 未初始化（例如组件先被渲染、或测试环境）时先挂 initialized 监听，
 * 避免预初始化 addResourceBundle 在 init 重建 ResourceStore 时被清空。
 */
import i18n from 'i18next';
import zh from './i18n-zh.json';
import en from './i18n-en.json';

let registered = false;

function mergeBundles(): void {
  i18n.addResourceBundle('zh', 'translation', zh, true, true);
  i18n.addResourceBundle('en', 'translation', en, true, true);
}

export function ensureSharedI18n(): void {
  if (registered) return;
  registered = true;
  if (i18n.isInitialized) {
    mergeBundles();
  } else {
    i18n.on('initialized', mergeBundles);
  }
}
