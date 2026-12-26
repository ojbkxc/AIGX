import type { ProviderUsageItem } from './api';
import type { Account } from './types';
import {readQuotaWindows} from './readQuotaWindows';

const knownUnits = new Set(['USD','CNY','EUR','JPY','HKD','GBP','points','credits','tokens','requests','$','¥','积分','次','元','%']);
const reasons = new Set(['account_not_active','runner_unavailable','provider_usage_query_unsupported','unsupported','timeout']);
export const usageReason = (reason?: string): string => reason && reasons.has(reason) ? reason : 'unsupported';
const finite = (v: unknown): number | undefined => {
  if (typeof v === 'string' && v.length <= 32 && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v)) v = Number(v);
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
};
export function usageSummary(row: ProviderUsageItem, t:(key:string)=>string): string {
  if (!row.supported) return t('暂不支持')+' · '+usageReason(row.reason);
  const u=row.usage ?? {};
  const parts:string[]=[];
  if (u.unlimited === true) parts.push(t('不限'));
  for (const [key,v] of [['余额',u.balance],['剩余',u.remaining ?? u.totalLeft ?? u.available],['已用',u.used],['总额',u.limit]] as const) {
    const n=finite(v); if (n !== undefined) parts.push(t(key)+': '+n);
  }
  if (parts.length && typeof u.unit === 'string' && knownUnits.has(u.unit)) parts.push(u.unit);
  const reset=u.reset_at;
  if (typeof reset==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(reset) && Number.isFinite(Date.parse(reset))) {
    parts.push(t('重置')+': '+reset);
  }
  const windows = readQuotaWindows(u.windows);
  if (windows.length) parts.push(t('用量窗口')+': '+windows.length);
  return parts.join(' · ') || t('暂未返回可用额度');
}
/** Never attribute a duplicate, foreign account, or mismatched provider response to a row. */
export function matchedUsage(accounts:readonly Pick<Account,'id'|'provider'>[], rows: readonly ProviderUsageItem[]): ProviderUsageItem[] {
  const providers=new Map<string,string>();
  const duplicateAccounts=new Set<string>();
  for (const a of accounts) { if(providers.has(a.id)) duplicateAccounts.add(a.id); providers.set(a.id,a.provider); }
  const seen=new Set<string>(), ambiguous=new Set<string>();
  for (const r of rows) { if(seen.has(r.account_id)) ambiguous.add(r.account_id); seen.add(r.account_id); }
  return rows.filter(r=>!ambiguous.has(r.account_id) && !duplicateAccounts.has(r.account_id) && !!r.account_id && !!r.provider && r.provider===providers.get(r.account_id));
}

export type SavedUsageSnapshot = {generation:number; started_at_ms:number; checked_at_ms:number;
  supported:boolean; reason:string|null; balance:number|null; unit:string|null};
export function readUsageSnapshot(value:unknown, generation:number):SavedUsageSnapshot|null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v=value as Record<string,unknown>;
  const isTime=(x:unknown):x is number=>typeof x==='number' && Number.isSafeInteger(x) && x>0 && x<=8640000000000000;
  if (!Number.isSafeInteger(generation) || v.generation!==generation || typeof v.supported!=='boolean'
      || !isTime(v.started_at_ms) || !isTime(v.checked_at_ms) || v.started_at_ms>v.checked_at_ms
      || (v.balance!=null && (typeof v.balance!=='number' || !Number.isFinite(v.balance)))) return null;
  return {generation,started_at_ms:v.started_at_ms,checked_at_ms:v.checked_at_ms,supported:v.supported,
    reason:typeof v.reason==='string'?usageReason(v.reason):null,
    balance:v.supported && typeof v.balance==='number'?v.balance:null,
    unit:typeof v.unit==='string' && knownUnits.has(v.unit)?v.unit:null};
}
