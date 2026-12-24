/**
 * 账号表的列声明 —— 照 A2A v3.7.4 `accounts-columns.ts` 的列集合与列宽预算
 * （ui-islands/src/islands/accounts-columns.ts），外加 AIGX 自己的「模型目录」列。
 *
 * A2A 的列：选择 / 顺序 / 账号 / 代理 / 连接数 / 状态 / 限流 / 有效期 / 余额 /
 * 今日消耗（默认隐藏）/ 操作。AIGX 后端（accounts-api 契约）能真实提供的：
 *   选择、顺序、账号、状态、有效期、余额（查询余额 / usage snapshot）、操作、模型目录；
 * 其余列（代理 / 连接数 / 限流 / 今日消耗）后端明确未实现 —— 列照样渲染，
 * 单元格显示「—」并在 title 写明原因（不显示假 0）。
 */
import type { TableColumnDef } from '../../lib/tableColumns';

export type AccountColumnKey =
  | 'pick' | 'order' | 'account' | 'proxy' | 'connections' | 'status'
  | 'limits' | 'expiry' | 'catalog' | 'usage' | 'dailyburn' | 'actions';

/** 有真实后端数据的列 */
export const AVAILABLE_COLUMN_KEYS: ReadonlySet<AccountColumnKey> = new Set<AccountColumnKey>([
  'pick', 'order', 'account', 'status', 'expiry', 'catalog', 'usage', 'actions',
]);

/** 后端未实现、单元格显示「—」+ 原因的列（列设置面板里也标注「不可用」）。 */
export const UNAVAILABLE_COLUMNS: Partial<Record<AccountColumnKey, { reasonKey: string }>> = {
  proxy: { reasonKey: '当前后端不支持账号级代理设置（PATCH 返回 501）；可在「网络代理」页查看全局代理池' },
  connections: { reasonKey: '当前后端没有账号级活跃连接数接口（A2A: /api/panel/events 推送）' },
  limits: { reasonKey: '当前后端没有账号级限流快照；按账号的 RPM 策略在设置 → 提供商页' },
  dailyburn: { reasonKey: '今日消耗需要历史余额序列，当前后端只保存单条余额回执，暂不支持' },
};

/**
 * 列声明。key 同时是 CSS 类名后缀（`cell-<key>`）。
 * 默认对齐照 A2A：操作列居右，其余居中。列宽照 A2A DEFAULTS
 * （pick 47 / order 84 / proxy 186 / connections 56 / status 80 / limits 148 /
 * expiry 132 / usage 308 / actions 200），账号为弹性列（不写宽）。
 * 今日消耗列默认隐藏（照 A2A `visible: false`）。
 */
export const ACCOUNT_TABLE_DEFS: TableColumnDef[] = [
  { key: 'pick', label: '选择', align: 'center', width: 47, locked: true },
  { key: 'order', label: '顺序', align: 'center', width: 84, locked: true },
  { key: 'account', label: '账号', align: 'left', locked: true },
  { key: 'proxy', label: '代理', align: 'center', width: 186 },
  { key: 'connections', label: '连接数', align: 'center', width: 56 },
  { key: 'status', label: '状态', align: 'center', width: 132, locked: true },
  { key: 'limits', label: '限流', align: 'center', width: 148 },
  { key: 'expiry', label: '有效期', align: 'center', width: 132 },
  { key: 'catalog', label: '模型目录', align: 'center', width: 110 },
  { key: 'usage', label: '余额', align: 'center', width: 308 },
  { key: 'dailyburn', label: '今日消耗', align: 'center', width: 150, visible: false },
  { key: 'actions', label: '操作', align: 'right', width: 260, locked: true },
];

export function isAvailableColumn(key: string): boolean {
  return AVAILABLE_COLUMN_KEYS.has(key as AccountColumnKey);
}

export function unavailableReasonKey(key: string): string | undefined {
  return UNAVAILABLE_COLUMNS[key as AccountColumnKey]?.reasonKey;
}
