/**
 * 路由账号组的数据层 —— 把 AIGX 的**渠道**模型映射成 A2A 路由页右侧「账号组卡片」所需的数据。
 *
 * ── 为什么要映射 ────────────────────────────────────────────────
 * A2A 的账号池在 AIGX 已整体下线（`252b057e1`「移除账号池/插件/签到」）。AIGX 里真正
 * 参与选路的实体是**供应渠道**（`ChannelItem`）：由 `channel_type` 决定供应商、带
 * 启停状态 / 优先级 / 权重 / 失败策略 / 熔断快照。A2A 的「provider 卡 → 账号行」
 * 在这里就落成「供应商卡 → 渠道行」，交互一一对应：
 *
 *   A2A 账号                 AIGX 渠道
 *   ────────────────────────  ────────────────────────────────
 *   provider（账号所属家）     channel_type（渠道类型 = 供应商家族）
 *   account.id               channel.id
 *   account.name             channel.name
 *   account.enabled          channel.status（enabled = 未停用）
 *   account priority/weight  channel.priority / channel.weight
 *   积分到期（账号级）        **不存在** → 卡片的「消耗顺序」只提供余额排序（家内轮询的
 *                            `provider_balance_order`），积分规则不渲染
 *   账号启停即时保存          `PATCH /api/channels/:id { status }`（真实接口，立即生效）
 *
 * ── 三条硬约束 ────────────────────────────────────────────────
 * 1. **不编造账号级字段**：A2A 卡片的「{selected}/{total} 个账号启用」「紧邻消耗顺序
 *    的积分/余额下拉」只渲染 AIGX 真有数据的部分；缺的整段不出现，而不是显示 0。
 * 2. **启停只落在自己家**：卡片的「启用全部 / 禁用全部」只改本供应商名下**当前可见**
 *    的渠道；不在前端伪造「全局账号表」。
 * 3. **失败策略是枚举而非开关**：`failure_policy = inherit | request_only |
 *    upstream_managed`（见 `ChannelItem`），卡片上以只读标签呈现并在「账号设置」
 *    里编辑，**不**冒充 A2A 的「参与本路由」布尔开关。
 */
import type { ChannelItem } from '../../types';

/** 账号组卡片里的一行（= 一条供应渠道）。 */
export interface RouteChannelRow {
  id: string;
  name: string;
  provider: string;
  /** 渠道是否启用（`status` 非 disabled）；等价 A2A 的 `account.enabled` */
  enabled: boolean;
  priority: number;
  weight: number;
  /** 失败策略（inherit / request_only / upstream_managed）；缺省 inherit */
  failurePolicy: 'inherit' | 'request_only' | 'upstream_managed';
  /** 余额查询展示单位（USD / CNY / % / quota …）；缺省 = 未接入 */
  balanceUnit?: string;
  /** 最近一次余额查询结果（仅展示用；缺省 = 未接入） */
  balance?: number;
  /** 原始渠道对象（「账号设置」弹窗 / 模型绑定用） */
  channel: ChannelItem;
}

/** 一个供应商组（= 同一 channel_type 下的全部渠道）。 */
export interface ProviderGroup {
  provider: string;
  /** 展示名：优先取渠道数据里出现的首个渠道类型中文名，否则 provider id */
  label: string;
  rows: RouteChannelRow[];
  enabledCount: number;
  total: number;
  /** 余额单位是否一致（不一致 → 余额排序在本组不生效，需在卡片里明说） */
  balanceUnitConsistent: boolean;
}

/** 已停用 = status 明确为 disabled（缺省 / 空串按启用处理，与渠道页同口径）。 */
export function channelEnabled(channel: ChannelItem): boolean {
  return (channel.status ?? '') !== 'disabled';
}

/** 余额单位归一：`%`/百分数按 `%`，其余原样大写；空 = 未接入。 */
function unitKey(unit: string | undefined): string {
  const u = (unit ?? '').trim();
  if (!u) return '';
  if (u === '%' || /percent/i.test(u)) return '%';
  return u.toUpperCase();
}

/** 渠道 → 账号行。 */
export function channelToRow(channel: ChannelItem): RouteChannelRow {
  const policy = channel.failure_policy;
  return {
    id: channel.id,
    name: channel.name || channel.id,
    provider: channel.channel_type || 'unknown',
    enabled: channelEnabled(channel),
    priority: typeof channel.priority === 'number' ? channel.priority : 0,
    weight: typeof channel.weight === 'number' ? channel.weight : 1,
    failurePolicy: policy === 'request_only' || policy === 'upstream_managed' ? policy : 'inherit',
    balanceUnit: unitKey(channel.balance_unit) || undefined,
    balance: typeof channel.balance === 'number' && Number.isFinite(channel.balance) ? channel.balance : undefined,    channel,
  };
}

/**
 * 渠道列表 → 供应商分组（保持后端顺序；A2A 的「分组只改展示位置，不改优先级」
 * 同样适用于这里 —— 组内顺序沿用后端返回顺序）。
 */
export function buildProviderGroups(channels: ChannelItem[]): ProviderGroup[] {
  const groups = new Map<string, RouteChannelRow[]>();
  for (const channel of channels) {
    const row = channelToRow(channel);
    const list = groups.get(row.provider) ?? [];
    list.push(row);
    groups.set(row.provider, list);
  }
  return [...groups.entries()].map(([provider, rows]) => {
    const units = new Set(rows.map((row) => row.balanceUnit).filter((unit): unit is string => Boolean(unit)));
    return {
      provider,
      label: provider,
      rows,
      enabledCount: rows.filter((row) => row.enabled).length,
      total: rows.length,
      balanceUnitConsistent: units.size <= 1,
    };
  });
}

/** 供应商组按搜索词过滤（渠道名 / 渠道 id / provider / 渠道类型）。 */
export function filterGroups(groups: ProviderGroup[], query: string): ProviderGroup[] {
  const q = query.trim().toLowerCase();
  if (!q) return groups;
  const match = (row: RouteChannelRow): boolean =>
    row.name.toLowerCase().includes(q) || row.id.toLowerCase().includes(q) || row.provider.toLowerCase().includes(q);
  const hit = (group: ProviderGroup): boolean => group.provider.toLowerCase().includes(q) || group.rows.some(match);
  return groups.filter(hit).map((group) => {
    if (group.provider.toLowerCase().includes(q)) return group;
    const rows = group.rows.filter(match);
    return {
      ...group,
      rows,
      enabledCount: rows.filter((row) => row.enabled).length,
      total: rows.length,
    };
  });
}

/** 新状态 → `PATCH /api/channels/:id` 的服务端 body（只发变了的那些）。 */
export function channelStatusPatch(enabled: boolean): { status: 'enabled' | 'disabled' } {
  return { status: enabled ? 'enabled' : 'disabled' };
}

/** 渠道优先级排序（消耗顺序下的「近/远」不适用：AIGX 没有账号积分；此处仅按 priority）。 */
export function sortRowsByPriority(rows: RouteChannelRow[]): RouteChannelRow[] {
  return [...rows].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
}
