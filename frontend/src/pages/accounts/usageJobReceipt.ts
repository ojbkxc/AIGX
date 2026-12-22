import { UUID, object } from './types';
export type UsagePin = { id: string; revision: number; generation: number };
const phases = ['running','cancel_requested','completed','stopped','interrupted'] as const;
const states = ['queued','running','succeeded','unsupported','failed','skipped','unknown'] as const;
export type UsageJob = {id: string; revision: number; phase: typeof phases[number]; created_at_ms: number; deadline_ms: number;
  items: (UsagePin & {status: typeof states[number]; balance: number | null; unit: string | null})[]};
const positive = (x:unknown):x is number => typeof x==='number' && Number.isSafeInteger(x) && x>0;
export const activeJob = (job: UsageJob) => job.phase==='running' || job.phase==='cancel_requested';
export function readUsageJob(raw: unknown, id: string, pins: readonly UsagePin[]): UsageJob {
  const v=object(raw);
  const bad=():never=>{ throw new Error('Invalid or stale usage-job receipt'); };
  if (!v || !UUID.test(id) || v.id!==id || !positive(v.revision) ||
    !phases.includes(v.phase as UsageJob['phase']) || !positive(v.created_at_ms) || !positive(v.deadline_ms) ||
    v.deadline_ms<v.created_at_ms || !Array.isArray(v.items) || pins.length===0 || pins.length>32 || v.items.length!==pins.length) return bad();
  const wanted=new Map(pins.map(p=>[p.id,p]));
  if (wanted.size!==pins.length) return bad();
  const items:UsageJob['items']=v.items.map(row=>{
    const r=object(row), key=r?.id;
    if (!r || typeof key!=='string' || !UUID.test(key)) return bad();
    const pin=wanted.get(key);
    if (!pin || !positive(pin.generation) || !positive(pin.revision) || r.revision!==pin.revision || r.generation!==pin.generation ||
       !states.includes(r.status as UsageJob['items'][number]['status']) ||
       !(r.balance===null || (typeof r.balance==='number' && Number.isFinite(r.balance))) ||
       !(r.unit===null || typeof r.unit==='string') || !(r.reason===null || typeof r.reason==='string')) return bad();
    wanted.delete(key);
    // Never render arbitrary reason text or provider-defined unit strings.
    const safeUnits=['USD','CNY','EUR','JPY','HKD','GBP','points','credits','tokens','requests','积分','次','元','%'];
    return {...pin,status:r.status as UsageJob['items'][number]['status'],balance:r.status==='succeeded'?r.balance:null,
      unit:r.status==='succeeded' && typeof r.unit==='string' && safeUnits.includes(r.unit)?r.unit:null};
  });
  if (wanted.size || (!['running','cancel_requested'].includes(String(v.phase)) && items.some(i=>i.status==='running'||i.status==='queued'))) return bad();
  return {id,revision:v.revision,phase:v.phase as UsageJob['phase'],created_at_ms:v.created_at_ms,deadline_ms:v.deadline_ms,items};
}
