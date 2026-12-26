import type { ProviderUsageItem } from './api';
import type { Account } from './types';

export type DailyUsage = {account_id:string;tenant_id:string;provider:string;generation:number;
  started_at_ms:number;checked_at_ms:number;resets_at_ms:number;used:number;unit:string};
const units = new Set(['USD','CNY','EUR','credits','points','tokens','requests','积分']);
const timestamp = (v:unknown): v is number => typeof v==='number' && Number.isSafeInteger(v) && v>0 && v<=8640000000000000;
export function parseDailyUsage(raw:unknown):DailyUsage|undefined {
  if (!raw || typeof raw!=='object' || Array.isArray(raw)) return;
  const r=raw as Record<string,unknown>;
  if(typeof r.account_id!=='string' || typeof r.tenant_id!=='string' || typeof r.provider!=='string' ||
    typeof r.generation!=='number' || !Number.isSafeInteger(r.generation) || r.generation<1 ||
    !timestamp(r.started_at_ms) || !timestamp(r.checked_at_ms) || !timestamp(r.resets_at_ms) ||
    r.started_at_ms>r.checked_at_ms || r.resets_at_ms<=r.checked_at_ms ||
    typeof r.used!=='number' || !Number.isFinite(r.used) || r.used<0 || r.used>Number.MAX_SAFE_INTEGER ||
    typeof r.unit!=='string' || !units.has(r.unit)) return;
  return {account_id:r.account_id,tenant_id:r.tenant_id,provider:r.provider,generation:r.generation,
    started_at_ms:r.started_at_ms,checked_at_ms:r.checked_at_ms,resets_at_ms:r.resets_at_ms,used:r.used,unit:r.unit};
}
export type DailyUsageProps = {account: Account;row?:ProviderUsageItem};
export function dailyReading({account,row}:DailyUsageProps, now:number) {
  const r=parseDailyUsage(row?.dailyUsage);
  if(!r || !row?.supported || account.status!=='active' || !account.credential.present ||
    row.account_id!==account.id || row.provider!==account.provider || r.account_id!==account.id ||
    r.provider!==account.provider || r.tenant_id!==account.tenant_id || r.generation!==account.generation) return;
  // A provider's rolling 24h period or different timezone is not "today".
  // Local midnight, not +24h, also handles daylight savings transitions.
  const day=new Date(now); day.setHours(0,0,0,0);
  if(r.started_at_ms<day.getTime() || r.checked_at_ms>now) return;
  day.setDate(day.getDate()+1);
  if(r.resets_at_ms!==day.getTime()) return;
  return r;
}
