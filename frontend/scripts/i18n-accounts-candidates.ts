/**
 * 账号页文案的 i18n 候选清单（离线生成，可入库）。
 *
 * 为什么不直接往 src/i18n/*.json 写：工程里 en/zh 是 jsonc 格式（带注释），
 * 程序化整文件重写会把注释与既有格式一起冲掉。因此这里只产出**候选键值**，
 * 由维护者确认后按 jsonc 追加进三份词典（zh 值 = 键本身）。
 *
 * 范围：只收账号页（frontend/src/pages/accounts/**）里出现的 t() 字面量键，
 * 以及组件层给账号页用的几个新键；每个缺失键给出：
 *   - zh：键本身（工程约定）
 *   - en：优先取 Agent2API v3.7.4 词典（scripts/a2a-accounts-i18n/en/{accounts,add-account}.json），
 *         其次取 extra-en.json（AIGX 本地新增文案），都没有则回落键本身（中文）
 *   - zh-Hant：取 scripts/a2a-accounts-i18n/zh-Hant/*.json（离线翻译），缺失回落键本身
 *
 * 用法：node scripts/i18n-accounts-candidates.ts [--json]
 *   --json  输出完整候选 JSON（默认只打印统计与前 40 条）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const srcDir = path.join(root, 'src');
const i18nDir = path.join(srcDir, 'i18n');
const accountsDir = path.join(srcDir, 'pages', 'accounts');
const refDir = path.join(__dirname, 'a2a-accounts-i18n');

type Dict = Record<string, string>;

function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

/** jsonc：去掉行/块注释（字符串内的 // 与 /* 不误伤）。 */
function stripJsonc(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === '/' && next === '/') { while (i < text.length && text[i] !== '\n') i += 1; out += '\n'; continue; }
    if (ch === '/' && next === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1; i += 1; continue; }
    out += ch;
  }
  return out;
}

function readDict(file: string): Dict {
  try {
    return JSON.parse(stripJsonc(fs.readFileSync(file, 'utf8'))) as Dict;
  } catch (error) {
    console.error(`[i18n-accounts-candidates] cannot parse ${path.relative(root, file)}: ${(error as Error).message}`);
    return {};
  }
}

const zh = readDict(path.join(i18nDir, 'zh.json'));
const en = readDict(path.join(i18nDir, 'en.json'));
const hant = readDict(path.join(i18nDir, 'zh-Hant.json'));

const refEn: Dict = { ...readJson(path.join(refDir, 'en', 'accounts.json'), {}), ...readJson(path.join(refDir, 'en', 'add-account.json'), {}), ...readJson(path.join(refDir, 'extra-en.json'), {}) };
const refHant: Dict = { ...readJson(path.join(refDir, 'zh-Hant', 'accounts.json'), {}), ...readJson(path.join(refDir, 'zh-Hant', 'add-account.json'), {}), ...readJson(path.join(refDir, 'zh-Hant', 'extra-zh-Hant.json'), {}) };

const SHARED_KEYS = [
  '列设置', '列名', '显示', '对齐', '锁定', '左', '中', '右', '恢复默认',
  '拖动手柄调整顺序；双击表头把手还原列宽', '拖动调整顺序（或聚焦后按上下方向键）', '拖动调整顺序',
  '不可用', '危险操作', '取消', '关闭', '保存中…', '删除', '重命名',
];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(tsx?|ts)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

const KEY_PATTERN = /\bt\(\s*(['"])((?:\\.|(?!\1).)*)\1/g;
const keys = new Set<string>(SHARED_KEYS);
for (const file of sourceFiles(accountsDir)) {
  const text = fs.readFileSync(file, 'utf8');
  for (const match of text.matchAll(KEY_PATTERN)) {
    const key = match[2];
    keys.add(key);
  }
}

const missingZh = [...keys].filter(key => !(key in zh)).sort();
const candidates: Record<string, { zh: string; en: string; 'zh-Hant': string }> = {};
for (const key of missingZh) {
  candidates[key] = {
    zh: key,
    en: refEn[key] && !refEn[key].startsWith('[TODO en]') ? refEn[key] : key,
    'zh-Hant': refHant[key] || key,
  };
}

const missingEn = [...keys].filter(key => key in zh && !(key in en));
const missingHant = [...keys].filter(key => key in zh && !(key in hant));
const stats = {
  scanned: keys.size,
  missingZh: missingZh.length,
  missingEn: missingEn.length,
  missingHant: missingHant.length,
  refEnHits: Object.values(candidates).filter(item => item.en !== item.zh).length,
  refHantHits: Object.values(candidates).filter(item => item['zh-Hant'] !== item.zh).length,
};

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ stats, candidates }, null, 2));
} else {
  console.log(JSON.stringify(stats, null, 2));
  const preview = Object.entries(candidates).slice(0, 40);
  for (const [key, value] of preview) console.log(`${key}\t→ en: ${value.en}\t| zh-Hant: ${value['zh-Hant']}`);
  if (missingZh.length > preview.length) console.log(`… ${missingZh.length - preview.length} more (use --json)`);
}
