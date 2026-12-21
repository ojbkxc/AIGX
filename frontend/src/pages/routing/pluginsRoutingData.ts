/**
 * 插件路由视图（/routing?tab=plugins）的纯数据层 —— 只做聚合，不发请求、不编造。
 *
 * 输入是 `api/pluginRouteNetwork.ts` 的 `RouteNetwork`（`/api/plugins/route-network`
 * 的真实响应）与账号标签（`pre-enrollments` 派生的 `account_id → 插件@版本 · 尾号`）。
 * 本模块只回答两个问题：
 *   1. 每个统一别名下，**谁可参与路由、谁被排除、排除原因是什么**（按原因归组计数）；
 *   2. 哪些模型已经**一条可用线路都不剩**（发布快照里候选全被排除）。
 *
 * 口径：
 *   - `reason` 原文照后端；翻译交给调用方 `routeReasonText`。
 *   - 排除原因按后端给的字符串分组，**未知原因原样保留**（不并进「其他」再丢掉）。
 *   - 没有任何候选的模型不算「失去全部线路」——那是「没有已审核候选」，
 *     两者在视图里分开说，避免把「从未发布」误报成「全部掉线」。
 */
import type { RouteNetwork } from '../../api/pluginRouteNetwork';

type NetworkModel = RouteNetwork['models'][number];
type NetworkCandidate = NetworkModel['candidates'][number];

export type ReasonBucket = {
  /** 后端原因码原文 */
  reason: string;
  /** 该原因下的候选数 */
  count: number;
  /** 涉及的账号（去重，按出现顺序） */
  accountIds: string[];
};

export type ModelRoutingSummary = {
  publicModel: string;
  /** 可参与路由的候选数 */
  eligibleCount: number;
  /** 被排除的候选数 */
  excludedCount: number;
  /** 候选总数（eligible + excluded） */
  total: number;
  /** 被排除原因分组（按 count 降序、同数按首次出现稳定） */
  reasons: ReasonBucket[];
  /** 有候选但一条可用线路都不剩 */
  lostAll: boolean;
  /** 完全没有任何候选（从未发布 / 未绑定） */
  noCandidates: boolean;
};

/** 汇总单个模型的候选与排除原因。 */
export function summarizeModel(model: NetworkModel): ModelRoutingSummary {
  const candidates: NetworkCandidate[] = model.candidates ?? [];
  const eligibleCount = candidates.filter((c) => c.eligible).length;
  const excluded = candidates.filter((c) => !c.eligible);
  const byReason = new Map<string, ReasonBucket>();
  for (const c of excluded) {
    const bucket = byReason.get(c.reason) ?? { reason: c.reason, count: 0, accountIds: [] };
    bucket.count += 1;
    if (!bucket.accountIds.includes(c.account_id)) bucket.accountIds.push(c.account_id);
    byReason.set(c.reason, bucket);
  }
  const reasons = [...byReason.values()].sort((a, b) => b.count - a.count);
  return {
    publicModel: model.public_model,
    eligibleCount,
    excludedCount: excluded.length,
    total: candidates.length,
    reasons,
    lostAll: candidates.length > 0 && eligibleCount === 0,
    noCandidates: candidates.length === 0,
  };
}

/** 整张网络的汇总（逐模型 + 全局计数）。 */
export type NetworkSummary = {
  models: ModelRoutingSummary[];
  /** 至少一条可用线路的模型数 */
  routableModels: number;
  /** 有候选但全被排除的模型数 */
  lostModels: number;
  /** 零候选的模型数 */
  emptyModels: number;
};

export function summarizeNetwork(network: RouteNetwork): NetworkSummary {
  const models = (network.models ?? []).map(summarizeModel);
  return {
    models,
    routableModels: models.filter((m) => m.eligibleCount > 0).length,
    lostModels: models.filter((m) => m.lostAll).length,
    emptyModels: models.filter((m) => m.noCandidates).length,
  };
}

/** 按模型名过滤（大小写不敏感；空串返回全部）。 */
export function filterModels(models: ModelRoutingSummary[], query: string): ModelRoutingSummary[] {
  const q = query.trim().toLowerCase();
  if (!q) return models;
  return models.filter((m) => m.publicModel.toLowerCase().includes(q));
}

/** 账号标签查询：没有标签时回落原始 id（与 PluginRouting 的 labels 口径一致）。 */
export function accountLabel(labels: ReadonlyMap<string, string>, id: string): string {
  return labels.get(id) ?? id;
}
