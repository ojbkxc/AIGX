/**
 * 账号页 i18n 补键（一次性工具，可入库）。
 *
 * AIGX 用「中文原文当 key」的约定（key === 中文文案）。本脚本只补账号页用的键：
 *   1. 扫 frontend/src/pages/accounts/**（非测试）的 t('…') 字面量 + 组件层共享键；
 *   2. 缺键时向 src/i18n/{zh,en,zh-Hant}.json 追加：
 *        zh      = 键本身
 *        en      = Agent2API v3.7.4 词典或 extra-en.json 的英文；没有则回落键本身
 *        zh-Hant = scripts/a2a-accounts-i18n/zh-Hant/*.json；缺失回落键本身
 *   3. 既有键不覆盖（幂等）。
 *
 * 用法：node scripts/i18n-accounts-merge.ts [--check]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const i18nDir = path.join(root, 'src', 'i18n');
const accountsDir = path.join(root, 'src', 'pages', 'accounts');
const refDir = path.join(__dirname, 'a2a-accounts-i18n');

type Dict = Record<string, string>;
const readDict = (file: string): Dict => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as Dict; } catch { return {}; }
};

const zhPath = path.join(i18nDir, 'zh.json');
const enPath = path.join(i18nDir, 'en.json');
const hantPath = path.join(i18nDir, 'zh-Hant.json');
const zh = readDict(zhPath);
const en = readDict(enPath);
const hant = readDict(hantPath);
const refEn: Dict = {
  ...readDict(path.join(refDir, 'en', 'accounts.json')),
  ...readDict(path.join(refDir, 'en', 'add-account.json')),
  ...readDict(path.join(refDir, 'extra-en.json')),
};
const refHant: Dict = {
  ...readDict(path.join(refDir, 'zh-Hant', 'accounts.json')),
  ...readDict(path.join(refDir, 'zh-Hant', 'add-account.json')),
  ...readDict(path.join(refDir, 'zh-Hant', 'extra-zh-Hant.json')),
};

/** 共享列设置面板给账号页用的键（不在 accounts/** 内）。 */
const SHARED_KEYS = ['列设置', '列名', '显示', '对齐', '锁定', '左', '中', '右', '恢复默认',
  '拖动手柄调整顺序；双击表头把手还原列宽', '拖动调整顺序（或聚焦后按上下方向键）', '拖动调整顺序', '不可用'];

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

const KEY_PATTERN = /\bt\(\s*(['"])((?:\\.|(?!\1).)*)\1/g;
const keys = new Set<string>(SHARED_KEYS);
for (const file of sourceFiles(accountsDir)) {
  for (const match of fs.readFileSync(file, 'utf8').matchAll(KEY_PATTERN)) keys.add(match[2]);
}

const enValueOf = (key: string): string => {
  const value = refEn[key];
  if (value === '——') return '——';
  return value && !value.startsWith('[TODO en]') && value !== '' ? value : key;
};

const missingZh = [...keys].filter(key => !(key in zh)).sort();
const missingEn = [...keys].filter(key => !(key in en)).sort();
const missingHant = [...keys].filter(key => !(key in hant)).sort();
console.log(JSON.stringify({ scanned: keys.size, missingZh: missingZh.length, missingEn: missingEn.length, missingHant: missingHant.length }, null, 2));

if (process.argv.includes('--check')) process.exit(missingZh.length + missingEn.length + missingHant.length ? 1 : 0);

for (const key of [...new Set([...missingZh, ...missingEn])]) zh[key] = key;
for (const key of missingEn) en[key] = enValueOf(key);
for (const key of missingHant) hant[key] = refHant[key] || key;
// 之前回落成简体原文的 zh-Hant 值（hant[key] === key）：若 extra-zh-Hant 有繁体译文就补上。
const hantExtra = readDict(path.join(refDir, 'zh-Hant', 'extra-zh-Hant.json'));
for (const key of Object.keys(hantExtra)) {
  if (hant[key] === undefined || hant[key] === key) hant[key] = hantExtra[key];
}

fs.writeFileSync(zhPath, `${JSON.stringify(zh, null, 2)}\n`, 'utf8');
fs.writeFileSync(enPath, `${JSON.stringify(en, null, 2)}\n`, 'utf8');
fs.writeFileSync(hantPath, `${JSON.stringify(hant, null, 2)}\n`, 'utf8');
console.log('written: src/i18n/{zh,en,zh-Hant}.json');
