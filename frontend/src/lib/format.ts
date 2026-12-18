import { getQuotaPerYuan } from './quotaRate';
import { DASHBOARD } from './storage-keys';
import { getJSON, getString, setJSON, setString } from './storage';

// 仪表盘统一读数出口（Agent2API units.js / report-charts.ts 的 A2A 口径移植）。
//
// 口径约定（阶段 4 定案，修「两套成本显示」bug）：
// - cost 是**后端配额单位「额度」**（1 元 = ? 额度，由后台「兑换倍率」决定，
//   pricing.calculate_cost 产出的 i64 已按额度计）。展示时统一
//   除以当前倍率折成元，再固定两位小数 + 千分位，与
//   Logs 页 `¥{cost}`、钱包/套餐等金额出口同口径可对账。
// - Token 用量使用独立显示单位；请求数、额度和原始用量不变。
// - 百分比统一 1 位小数；请求数千分位（量级缩写反而看不出量级差）。

/** 与 zh 语言判定共用的窄类型（避免 lib 层依赖 i18n 实例） */
type Lang = 'zh' | 'en' | string;

const isZh = (lang?: Lang): boolean => (lang ?? 'zh').startsWith('zh');

const NUMBER_LOCALES: Record<string, string> = {
  zh: 'zh-CN',
  en: 'en-US',
};

/** 千分位整数（请求数这类整数计数走它，不用量级缩写） */
export function fmtInt(value: number | null | undefined, lang?: Lang): string {
  const n = Number(value) || 0;
  return n.toLocaleString(NUMBER_LOCALES[isZh(lang) ? 'zh' : 'en'] ?? 'en-US');
}

/** 语言 → Intl locale（与 fmtInt 同口径） */
const localeOf = (lang?: Lang): string => NUMBER_LOCALES[isZh(lang) ? 'zh' : 'en'] ?? 'en-US';

/**
 * 通用数字读数（千分位）。null/undefined → —。
 * 页面里的裸 `toLocaleString()` 一律走这里，保证 zh/en 千分位口径一致。
 */
export function formatNumber(
  value: number | null | undefined,
  lang?: Lang,
  options?: Intl.NumberFormatOptions,
): string {
  if (value == null) return '—';
  const n = Number(value) || 0;
  return n.toLocaleString(localeOf(lang), options);
}

/** 币种 → 符号（与 fmtCost 的 `¥` 口径一致：英文档也不写成 CN¥） */
const CURRENCY_SYMBOLS: Record<string, string> = {
  CNY: '¥',
  USD: '$',
  EUR: '€',
};

/**
 * 金额读数：`币种符号 + 千分位 + 两位小数`，负号在币号外（-¥1.50）。
 * 与 fmtCost 的展示口径一致，但入参是**元**（已折算），币种可配。
 * 页面里写死 `¥${...}` / `toLocaleString('zh-CN')` 的金额一律走这里。
 */
export function formatCurrency(
  yuan: number | null | undefined,
  lang?: Lang,
  currency: string = 'CNY',
): string {
  if (yuan == null) return '—';
  const n = Number(yuan) || 0;
  const abs = Math.abs(n).toLocaleString(localeOf(lang), {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${n < 0 ? '-' : ''}${CURRENCY_SYMBOLS[currency] ?? currency}${abs}`;
}

/**
 * 时间读数：接受 unix 秒或毫秒（<1e11 视为秒），按 locale 格式化。
 * 空值/非法值 → —。页面里的裸 `new Date(ts*1000).toLocaleString()` 走这里。
 */
export function formatDateTime(
  value: number | null | undefined,
  lang?: Lang,
  options?: Intl.DateTimeFormatOptions,
): string {
  if (value == null) return '—';
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '—';
  // 秒级时间戳（10 位）与毫秒级（13 位）兼容：后端多数接口下发秒
  const ms = n < 1e11 ? n * 1000 : n;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(localeOf(lang), options);
}

/** 四舍五入到 digits 位并去掉尾随零（2.40 → 2.4、1.00 → 1） */
function fix(value: number, digits: number): string {
  return String(Number(value.toFixed(digits)));
}

const ZH_TOKEN_UNITS = [
  [1e12, '万亿', '萬億', 2],
  [1e8, '亿', '億', 2],
  [1e6, '百万', '百萬', 2],
  [1e4, '万', '萬', 1],
] as const;
const EN_TOKEN_UNITS = [
  [1e12, 'T', 2],
  [1e9, 'B', 2],
  [1e6, 'M', 2],
  [1e3, 'k', 1],
] as const;

// Keep the original figures available; only the summary label is abbreviated.
export function fmtTokenExact(value: number | null | undefined, lang?: Lang): string {
  return typeof value === 'number' && Number.isFinite(value) ? fmtInt(value, lang) : '—';
}

function localTokens(num: number, lang?: Lang): string {
  const index = ZH_TOKEN_UNITS.findIndex(([scale]) => Math.abs(num) >= scale);
  if (index < 0) return fmtInt(num, lang);
  const [scale, , , digits] = ZH_TOKEN_UNITS[index];
  const rounded = Number(fix(Math.abs(num) / scale, digits));
  const next = ZH_TOKEN_UNITS[index - 1];
  const [unitScale, simplified, traditional, unitDigits] =
    next && rounded * scale >= next[0] ? next : ZH_TOKEN_UNITS[index];
  const useTraditional = /^zh[-_](hant|tw|hk|mo)(?:[-_]|$)/i.test(lang ?? '');
  return `${fix(num / unitScale, unitDigits)}${useTraditional ? traditional : simplified}`;
}

function englishTokens(num: number, scaleBy: number = Math.abs(num)): string {
  if (scaleBy < 10_000) return Number.isInteger(num) ? fmtInt(num, 'en') : fix(num, 1);
  const [scale, suffix, digits] = EN_TOKEN_UNITS.find(([unit]) => scaleBy >= unit) ?? EN_TOKEN_UNITS[3];
  return `${fix(num / scale, digits)}${suffix}`;
}

/** Token 读数：概览、图表和用量日志共用。只改变展示单位。 */
export function fmtTokens(value: number | null | undefined, lang?: Lang): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return isZh(lang) ? localTokens(value, lang) : englishTokens(value);
}

/** 英文图表使用统一轴单位，中文刻度各用最易读的单位。 */
export function fmtAxis(value: number, max: number, lang?: Lang): string {
  if (!Number.isFinite(value)) return '—';
  return isZh(lang) ? localTokens(value, lang) : englishTokens(value, max);
}

/** 百分比统一 1 位小数（rate 已是 0~100 数值；null → —） */
export function fmtPct(rate: number | null | undefined): string {
  if (rate == null) return '—';
  return `${(Number(rate) || 0).toFixed(1)}%`;
}

/**
 * 成本读数：¥ + 「额度 → 元」折算。倍率未确认时不显示推测金额。
 * 全仪表盘唯一出口——旧 fmtMoney 与未折算两套并存是 bug。
 * 货币金额统一两位小数 + 千分位；负数写成 `-¥1.00`（负号在币号外）。
 */
export function fmtCost(value: number | null | undefined, lang?: Lang): string {
  const rate = getQuotaPerYuan();
  if (value == null || rate == null) return '—';
  const n = Number(value) || 0;
  const yuan = Number((n / rate).toFixed(2));
  const abs = Math.abs(yuan).toLocaleString(
    NUMBER_LOCALES[isZh(lang) ? 'zh' : 'en'] ?? 'en-US',
    { minimumFractionDigits: 2, maximumFractionDigits: 2 },
  );
  return `${yuan < 0 ? '-' : ''}¥${abs}`;
}

// ── 图表几何（A2A report-charts.ts 移植，纯计算便于单测） ──────────

/** 每格步长的「好读」档位（A2A STEP_LADDER 逐字一致） */
const STEP_LADDER = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];

function niceStep(value: number): number {
  if (!(value > 0)) return 1;
  const pow = 10 ** Math.floor(Math.log10(value));
  const norm = value / pow;
  const step = STEP_LADDER.find((item) => item >= norm - 1e-9) ?? 10;
  return step * pow;
}

/** 纵轴上限 = 好读步长 × 4 段（刻度线固定 5 条） */
export function axisMax(peak: number): number {
  return niceStep(peak / 4) * 4;
}

/** 坐标保留 1 位小数 */
export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** 标注文字宽度粗估（CJK 满格、数字半格；给避让算法用，差几像素无妨） */
export function textWidth(text: string): number {
  return [...text].reduce((sum, ch) => sum + (/[\u2e80-\u9fff]/.test(ch) ? 9.7 : 5.4), 0);
}

/** 热力图分档步长的向下取整档位（A2A HEAT_STEPS） */
const HEAT_STEPS = [1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];

function heatStepFloor(value: number): number {
  if (!(value > 0)) return 1;
  const pow = 10 ** Math.floor(Math.log10(value));
  const norm = value / pow;
  let best = 1;
  for (const item of HEAT_STEPS) if (item <= norm + 1e-9) best = item;
  return best * pow;
}

/** 5 档阈值（0/step/2step/3step/∞）随窗口峰值现算——固定阈值在量大时
 *  会把全部格子压进最深一档失去信息量（A2A 旧 bug 的修法）。 */
export function heatLevelsFor(peak: number): number[] {
  const top = Number(peak) || 0;
  if (top <= 0) return [0, 1, 2, 3, Infinity];
  const step = Math.max(1, heatStepFloor(top / 4));
  return [0, step, step * 2, step * 3, Infinity];
}

/** 每档图例文字（`≤6000万` / `6000万–1.2亿` / `>2.4亿`） */
export function heatLevelText(level: number, thresholds: number[], lang?: Lang): string {
  if (level === 0) return '0';
  const lower = thresholds[level - 1];
  const upper = thresholds[level];
  if (!Number.isFinite(upper)) return `>${fmtTokens(lower, lang)}`;
  return lower === 0
    ? `≤${fmtTokens(upper, lang)}`
    : `${fmtTokens(lower, lang)}–${fmtTokens(upper, lang)}`;
}

/**
 * 环形图色板（与 A2A SLICE_COLORS 逐字一致：前 6 优先色按用量排名分配，
 * 后 10 补充色已校验色相/明度间距）。旧 PieChart 色板前两项重复
 * （'#7ca4f5' 出现两次）是 bug，这里一并消灭。
 */
const SLICE_COLORS: readonly string[] = [
  '#f73b00', '#f7bb07', '#4aaa4d', '#1872cb', '#3444a3', '#13c2c2',
  '#722ed1', '#eb2f96', '#a0d911', '#34d399', '#d946ef', '#ff85c0',
  '#b37feb', '#9d174d', '#ffa39e', '#69b1ff',
];

/**
 * 名字 → 颜色 的映射：环形图扇区、图例与趋势 tooltip 的模型色点共用一份。
 * 两处各取各的下标迟早错位（一边过滤了零值一边没过滤，颜色整体串位还不
 * 报错）——按「列表原序、全零组不占号、同名只分配一次」统一分配。
 */
export function nameColorMap<T>(
  list: T[],
  nameOf: (item: T) => string,
  valueOf: (item: T) => number,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const item of list) {
    const key = (nameOf(item) || '').trim();
    if (!key || map.has(key)) continue;
    if (!((valueOf(item) || 0) > 0)) continue;
    map.set(key, SLICE_COLORS[map.size % SLICE_COLORS.length]);
  }
  return map;
}

const rad = (angle: number): number => ((angle - 90) * Math.PI) / 180;

/** 环形扇区路径（12 点起顺时针；整圆特判两段半圆拼，配 evenodd 挖空中心） */
export function donutSlicePath(
  cx: number,
  cy: number,
  outer: number,
  inner: number,
  startAngle: number,
  endAngle: number,
): string {
  const point = (radius: number, angle: number): [number, number] => [
    round1(cx + radius * Math.cos(rad(angle))),
    round1(cy + radius * Math.sin(rad(angle))),
  ];
  const sweep = endAngle - startAngle;
  if (sweep >= 359.999) {
    const [ox1, oy1] = point(outer, 0);
    const [ox2, oy2] = point(outer, 180);
    const [ix1, iy1] = point(inner, 0);
    const [ix2, iy2] = point(inner, 180);
    return (
      `M ${ox1} ${oy1} A ${outer} ${outer} 0 1 1 ${ox2} ${oy2}` +
      ` A ${outer} ${outer} 0 1 1 ${ox1} ${oy1} Z` +
      ` M ${ix1} ${iy1} A ${inner} ${inner} 0 1 0 ${ix2} ${iy2}` +
      ` A ${inner} ${inner} 0 1 0 ${ix1} ${iy1} Z`
    );
  }
  const [ox1, oy1] = point(outer, startAngle);
  const [ox2, oy2] = point(outer, endAngle);
  const [ix2, iy2] = point(inner, endAngle);
  const [ix1, iy1] = point(inner, startAngle);
  const large = sweep > 180 ? 1 : 0;
  return (
    `M ${ox1} ${oy1} A ${outer} ${outer} 0 ${large} 1 ${ox2} ${oy2}` +
    ` L ${ix2} ${iy2} A ${inner} ${inner} 0 ${large} 0 ${ix1} ${iy1} Z`
  );
}

/** 环形图几何参数（内 62% / 外 88%，与 A2A DONUT 同值） */
export const DONUT = { size: 220, inner: 0.62, outer: 0.88, padAngle: 2 };

/** tooltip 里最多列几个模型（超出归并「…还有 N 个模型」） */
export const TIP_MODEL_LIMIT = 8;

// ── 时间范围（A2A 六档含 custom；localStorage 持久化） ────────────

/** YYYY-MM-DD 本地日期键（不用 toISOString：那是 UTC，东八区会差一天） */
export function dayKey(date: Date): string {
  const pad = (v: number): string => String(v).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export type CustomRange = { start: string; end: string };

export const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function readRange(saved: string, allowed: readonly string[]): string {
  const v = getString(DASHBOARD.RANGE);
  return v !== null && allowed.includes(v) ? v : saved;
}

export function saveRange(value: string): void {
  setString(DASHBOARD.RANGE, value);
}

function defaultCustomRange(): CustomRange {
  const end = new Date();
  return {
    start: dayKey(new Date(end.getFullYear(), end.getMonth(), end.getDate() - 6)),
    end: dayKey(end),
  };
}

/** 只认「两个都是 YYYY-MM-DD 且 start ≤ end」；其余回落默认（含今天近 7 天） */
export function readCustomRange(): CustomRange {
  const parsed = getJSON<Partial<CustomRange> | null>(DASHBOARD.CUSTOM_RANGE, null);
  const start = typeof parsed?.start === 'string' ? parsed.start : '';
  const end = typeof parsed?.end === 'string' ? parsed.end : '';
  if (DAY_KEY_RE.test(start) && DAY_KEY_RE.test(end) && start <= end) {
    return { start, end };
  }
  return defaultCustomRange();
}

export function saveCustomRange(range: CustomRange): void {
  setJSON(DASHBOARD.CUSTOM_RANGE, range);
}

// ── CSV 导出（报表区共用） ────────────────────────────────────────

/** 下载一份文本（BOM 前缀让 Excel 认 UTF-8） */
export function downloadText(filename: string, content: string): void {
  // BOM 显式写成 `\uFEFF`：Excel/WPS 认它才按 UTF-8 解码，否则中文表头乱码。
  // （原先是不可见字符字面量，读代码的人无法确认那是 BOM。）
  const blob = new Blob(['\uFEFF' + content], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  // 必须挂进文档再 click：老 Firefox 对游离节点的 click() 不触发下载
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  // revoke 延后：部分浏览器在 click 返回后才真正开始读 blob，
  // 同步 revoke 会让下载变成 0 字节或直接失败
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 数组 → CSV（表头取键序；null 空值；引号转义照 RFC 4180） */
export function toCsv(rows: Array<Record<string, unknown>>): string {
  if (!rows.length) return '';
  const heads = Object.keys(rows[0]);
  const esc = (v: unknown): string => {
    const s = v == null ? '' : String(v);
    // `\r` 必须一起进引号分支：单元格里带裸 CR（或 Windows 的 CRLF）时不加引号，
    // Excel/解析器会把一行拆成两行，列数随之错位。RFC 4180 要求 CR 也算特殊字符。
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [heads.join(','), ...rows.map((r) => heads.map((h) => esc(r[h])).join(','))].join('\n');
}

/** 模型徽章颜色：对名称做稳定字符串哈希后映射到 hsl 色相。 */
export function modelBadgeColor(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  const hue = hash % 360;
  return `hsl(${hue} 65% 45%)`;
}

/** 附件大小（B/KB/MB，一位小数且省去 .0）。 */
export function formatSize(bytes: number): string {
  const value = Math.max(0, Math.round(Number(bytes) || 0));
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
  return `${(value / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
}
