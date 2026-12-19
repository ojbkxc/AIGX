// Batch contract: src/api/admin/plugin_catalog/checkin.rs (MAX_BATCH).
export const CHECKIN_BATCH_LIMIT = 16;
export type Selection = { account_id: string; excluded: boolean; fence?: Fence };
type Fence = { account_id: string; account_revision: number; account_generation: number; authority_revision: number;
  plan_revision: number; package_digest: string; occurrence_day: string };
export type Review = { account_id: string; outcome: string; fence?: Fence };
export type Receipt = { account_id: string; outcome: string; checked: boolean };
const invalid = () => new Error('Invalid check-in batch response');
function obj(v: unknown): Record<string,unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw invalid();
  return v as Record<string,unknown>;
}
function rows(data: Record<string,unknown>, mode: string, selection: Selection[]) {
  if (data.mode !== mode || !Array.isArray(data.results) || data.results.length !== selection.length) throw invalid();
  return data.results.map((value, i) => {
    const row = obj(value);
    if (row.account_id !== selection[i].account_id || typeof row.outcome !== 'string') throw invalid();
    return {row, account_id: selection[i].account_id, outcome: row.outcome};
  });
}
function revision(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalid();
  return value;
}
export function readReview(data: Record<string, unknown>, selection: Selection[]): Review[] {
  return rows(data,'manual_preview',selection).map(({row,account_id,outcome}) => {
    if (outcome !== 'eligible') {
      if (row.fence !== null) throw invalid();
      return {account_id,outcome};
    }
    const f = obj(row.fence);
    if (Object.keys(f).length !== 7 || f.account_id !== account_id || typeof f.package_digest !== 'string' ||
      !/^[a-fA-F0-9]{64}$/.test(f.package_digest) ||
      typeof f.occurrence_day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(f.occurrence_day)) throw invalid();
    return {account_id,outcome,fence:{account_id, account_revision:revision(f.account_revision),
      account_generation:revision(f.account_generation), authority_revision:revision(f.authority_revision),
      plan_revision:revision(f.plan_revision), package_digest:f.package_digest, occurrence_day:f.occurrence_day}};
  });
}
export function readReceipts(data: Record<string,unknown>, selection: Selection[]): Receipt[] {
  return rows(data,'manual_run',selection).map(({row,account_id,outcome},i) => {
    if (selection[i].excluded && outcome !== 'excluded') throw invalid();
    return {account_id,outcome,checked:row.checked_in === true};
  });
}
