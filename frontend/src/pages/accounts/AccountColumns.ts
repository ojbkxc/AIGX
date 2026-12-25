/**
 * 账号表的列声明 —— 照 A2A v3.7.4 `accounts-columns.ts` 的列集合与列宽预算
 * （ui-islands/src/islands/accounts-columns.ts），外加 AIGX 自己的「模型目录」列。
 *
 * A2A 的列：选择 / 顺序 / 账号 / 代理 / 连接数 / 状态 / 限流 / 有效期 / 余额 /
 * 今日消耗（默认隐藏）/ 操作。AIGX 后端（accounts-api 契约）能真实提供的：
 *   选择、顺序、账号、状态、有效期、余额（查询余额 / usage snapshot）、操作、模型目录；
 * 其余列（代理 / 限流 / 今日消耗）后端明确未实现 —— 列照样渲染，
 * 单元格显示「—」并在 title 写明原因（不显示假 0）。
 */
import type { TableColumnDef } from '../../lib/tableColumns';

export type AccountColumnKey =
  | 'pick' | 'order' | 'account' | 'proxy' | 'connections' | 'status'
  | 'limits' | 'expiry' | 'catalog' | 'usage' | 'dailyburn' | 'actions';

/** 有真实后端数据的列 */
export const AVAILABLE_COLUMN_KEYS: ReadonlySet<AccountColumnKey> = new Set<AccountColumnKey>([
  'pick', 'order', 'account', 'proxy', 'connections', 'status', 'limits', 'expiry', 'catalog', 'usage', 'actions',
]);

/** 后端未实现、单元格显示「—」+ 原因的列（列设置面板里也标注「不可用」）。 */
export const UNAVAILABLE_COLUMNS: Partial<Record<AccountColumnKey, { reasonKey: string }>> = {
  proxy: { reasonKey: '该账号出网走的代理。点击下拉可直接切换直连 / 代理池 / 轮询 / 自定义代理；更多选项在「设置 → 网络代理」里调整' },
  limits: { reasonKey: '该账号的限制器规则与 RPM 策略。点击徽标查看限流明细、清除限制器规则' },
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
  { key: 'pick', label: '选择', align: 'center', width: 44, locked: true },
  { key: 'order', label: '顺序', align: 'center', width: 80, locked: true },
  { key: 'account', label: '账号', align: 'left', locked: true },
  { key: 'proxy', label: '代理', align: 'center', width: 126 },
  { key: 'connections', label: '连接数', align: 'center', width: 84 },
  { key: 'status', label: '状态', align: 'center', width: 124, locked: true },
  { key: 'limits', label: '限流', align: 'center', width: 108 },
  { key: 'expiry', label: '有效期', align: 'center', width: 116 },
  { key: 'catalog', label: '模型目录', align: 'center', width: 116 },
  { key: 'usage', label: '余额', align: 'center', width: 150 },
  { key: 'dailyburn', label: '今日消耗', align: 'center', width: 120, visible: false },
  { key: 'actions', label: '操作', align: 'right', width: 160, locked: true },
];

export function isAvailableColumn(key: string): boolean {
  return AVAILABLE_COLUMN_KEYS.has(key as AccountColumnKey);
}

export function unavailableReasonKey(key: string): string | undefined {
  return UNAVAILABLE_COLUMNS[key as AccountColumnKey]?.reasonKey;
}
