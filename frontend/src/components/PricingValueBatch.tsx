import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import type {
  BasePriceChange, BasePricePatch, ModelRatioChange, PricingBatchV2Result,
  PricingCatalogEntry, RawModelRatio,
} from '../api/endpoints/pricing';
import { Button, Modal } from './ui';

export const pricingBatchKey = (value: string) => value.trim().replace(/[A-Z]/g, char => char.toLowerCase());
type Mode = 'base' | 'ratio';
type PriceField = keyof BasePricePatch;
type Draft = Partial<Record<PriceField | 'ratio', string>> & { clear?: boolean };
type Change = BasePriceChange | ModelRatioChange;
type ResultRow = { model: string; status: string };

const FIELDS = [
  ['input_price', '输入基础价'], ['output_price', '输出基础价'], ['cache_price', '缓存基础价'],
] as const;

const outcomes = {
  applied: '已保存', unchanged: '无需变更', stale: '记录已变更', missing: '记录已不存在',
  ambiguous: '同名记录冲突', invalid_existing_price: '现有价格无效', unsafe_zero_price: '不能批量改为零基础价',
  storage_unknown: '持久化结果未知', not_attempted: '未尝试',
} as const;
const totals = {
  complete: '本批已完成', partial: '部分项目已保存，不会自动回滚',
  not_applied: '本批没有确认写入', storage_unknown: '持久化结果未知，请核实后再操作',
} as const;

function decimal(value: string, max: number): number | undefined {
  const text = value.trim();
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(text)) return;
  const parsed = Number(text);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > max || (parsed === 0 && /[1-9]/.test(text))) return;
  return parsed;
}

export function indexRawModelRatios(entries?: RawModelRatio[]): Map<string, number | null> {
  const raw = new Map<string, number | null>();
  const seen = new Set<string>();
  for (const item of Array.isArray(entries) ? entries : []) {
    if (!item || typeof item.model_name !== 'string') continue;
    const key = pricingBatchKey(item.model_name);
    if (!key) continue;
    if (seen.has(key)) {
      raw.delete(key);
      continue;
    }
    seen.add(key);
    if (item.state === 'absent' && !Object.prototype.hasOwnProperty.call(item, 'value')) raw.set(key, null);
    if (item.state === 'configured' && typeof item.value === 'number' && Number.isFinite(item.value) && item.value >= 0) {
      raw.set(key, item.value);
    }
  }
  return raw;
}

function planBase(record: PricingCatalogEntry, draft: Draft): BasePriceChange | undefined {
  if (record.price_type !== 'count' && record.price_type !== 'token') return;
  const patch: BasePricePatch = {};
  for (const [field] of record.price_type === 'count' ? FIELDS.slice(0, 1) : FIELDS) {
    const text = draft[field]?.trim();
    if (field === 'cache_price' && draft.clear) {
      if (record.cache_price !== null) patch.cache_price = null;
    } else if (text) {
      const value = decimal(text, 1_000_000_000);
      if (value === undefined) return;
      if (record[field] !== value) patch[field] = value;
    }
  }
  if (!Object.keys(patch).length) return;
  const result = { ...record, ...patch };
  const positive = (entry: PricingCatalogEntry) => entry.input_price > 0
    || (entry.price_type === 'token' && (entry.output_price > 0 || (entry.cache_price ?? 0) > 0));
  if (positive(record) && !positive(result)) return;
  return { model: record.model_name, expected: record, patch };
}

function planRatio(record: PricingCatalogEntry, draft: Draft, expected: number | null): ModelRatioChange | undefined {
  const value = draft.clear ? null : decimal(draft.ratio ?? '', Number.MAX_VALUE);
  if (value === undefined || value === 0 || value === expected) return;
  return { model: record.model_name, expected, value };
}

function readOutcome(payload: PricingBatchV2Result | undefined, requested: Change[]): {
  status: string; rows: ResultRow[]; locked: boolean;
} {
  const unknown = { status: totals.storage_unknown,
    rows: requested.map(change => ({ model: change.model, status: '结果未核实' })), locked: true };
  if (payload?.capability_version !== 2 || !Array.isArray(payload.rows)
    || payload.rows.length !== requested.length) return unknown;
  const actual = new Map(payload.rows.map(row => [pricingBatchKey(row.model), row.status]));
  if (actual.size !== requested.length || !requested.every(change => {
    const status = actual.get(pricingBatchKey(change.model));
    return status && Object.prototype.hasOwnProperty.call(outcomes, status);
  })) return unknown;
  const locked = payload.rows.some(row => row.status === 'storage_unknown');
  const allConfirmed = payload.rows.every(row => row.status === 'applied' || row.status === 'unchanged');
  const anyApplied = payload.rows.some(row => row.status === 'applied');
  const status = allConfirmed ? 'complete' : locked ? 'storage_unknown' : anyApplied ? 'partial' : 'not_applied';
  if (status !== payload.status) return unknown;
  return { status: totals[status], locked, rows: requested.map(change => ({
    model: change.model, status: outcomes[actual.get(pricingBatchKey(change.model))!],
  })) };
}

export default function PricingValueBatch({ records, ratios, baseVisible, ratioVisible, disabled, onCompleted }: {
  records: PricingCatalogEntry[];
  ratios: Map<string, number | null>;
  baseVisible: boolean;
  ratioVisible: boolean;
  disabled: boolean;
  onCompleted: () => Promise<unknown>;
}): JSX.Element {
  const { t } = useTranslation();
  const [mode, setMode] = useState<Mode | null>(null);
  const [drafts, setDrafts] = useState<Map<string, Draft>>(() => new Map());
  const [review, setReview] = useState<Change[] | null>(null);
  const [reviewSignature, setReviewSignature] = useState('');
  const [result, setResult] = useState<ReturnType<typeof readOutcome> | null>(null);
  const unresolved = useRef<{ mode: Mode; result: ReturnType<typeof readOutcome> } | null>(null);
  const running = useRef(false);
  const [saving, setSaving] = useState(false);
  const baseRows = records.filter(row => row.price_type === 'token' || row.price_type === 'count');
  const ratioRows = records.filter(row => ratios.has(pricingBatchKey(row.model_name)));
  const eligible = mode === 'base' ? baseRows : ratioRows;
  const ready = !disabled && (mode === 'base' ? baseVisible : ratioVisible);
  const selected = Array.from(drafts.keys());
  const eligibleByName = new Map(eligible.map(row => [pricingBatchKey(row.model_name), row]));
  const planned = selected.flatMap(key => {
    const row = eligibleByName.get(key);
    const draft = drafts.get(key);
    if (!row || !draft) return [];
    const change = mode === 'base' ? planBase(row, draft) : planRatio(row, draft, ratios.get(key)!);
    return change ? [change] : [];
  });
  const current = ready && selected.length > 0 && selected.length <= 50 && planned.length === selected.length;
  // Any change to the verified sale is enough to require a fresh human review,
  // even when the ratio CAS payload only compares the raw multiplier.
  const signature = JSON.stringify(selected.map(key => [eligibleByName.get(key), drafts.get(key), ratios.get(key)]));
  const reviewCurrent = current && review !== null && signature === reviewSignature;

  function open(next: Mode): void {
    setDrafts(new Map());
    setReview(null);
    setResult(unresolved.current?.result ?? null);
    setMode(unresolved.current?.mode ?? next);
  }

  function edit(key: string, patch: Draft): void {
    setDrafts(prev => new Map(prev).set(key, { ...prev.get(key), ...patch }));
  }

  async function submit(): Promise<void> {
    if (!mode || !review || !reviewCurrent || running.current || unresolved.current) return;
    running.current = true;
    setSaving(true);
    let outcome: ReturnType<typeof readOutcome>;
    try {
      const response = await api.applyPricingBatchV2(mode === 'base'
        ? { capability_version: 2, base_price_changes: review as BasePriceChange[] }
        : { capability_version: 2, model_ratio_changes: review as ModelRatioChange[] });
      outcome = readOutcome(response?.data, review);
    } catch {
      outcome = readOutcome(undefined, review);
    }
    if (outcome.locked) unresolved.current = { mode, result: outcome };
    setResult(outcome);
    setReview(null);
    setDrafts(new Map());
    try { await onCompleted(); }
    finally { running.current = false; setSaving(false); }
  }

  const title = t(mode === 'ratio' ? '批量调模型倍率' : '批量调基础价');
  const close = () => { if (!running.current) setMode(null); };
  const controlsDisabled = disabled && !unresolved.current;
  const ratioText = (value: number | null) => value === null ? t('未覆盖') : `×${value}`;
  return (
    <>
      {baseVisible && <Button variant="outline" size="sm" disabled={controlsDisabled || (!baseRows.length && !unresolved.current)}
        onClick={() => open('base')}>{t('批量调基础价')}</Button>}
      {ratioVisible && <Button variant="outline" size="sm" disabled={controlsDisabled || (!ratioRows.length && !unresolved.current)}
        onClick={() => open('ratio')}>{t('批量调模型倍率')}</Button>}
      <Modal open={!!mode} title={title} onClose={close} closeOnOverlayClick={!saving}
        footer={<>
          <Button variant="outline" disabled={saving} onClick={close}>{t(result ? '关闭' : '取消')}</Button>
          {!result && (review ? <>
            <Button variant="outline" disabled={saving} onClick={() => setReview(null)}>{t('返回')}</Button>
            <Button variant="primary" disabled={saving || !reviewCurrent} onClick={() => void submit()}>{t('确认批量调整')}</Button>
          </> : <Button variant="primary" disabled={!current} onClick={() => { setReviewSignature(signature); setReview(planned); }}>{t('核对所选模型')}</Button>)}
        </>}>
        {result ? <div role="status"><p>{t(result.status)}</p><ul className="mpg-listing-models">
          {result.rows.map(row => <li key={row.model}>{row.model} · {t(row.status)}</li>)}
        </ul></div> : review ? <>
          {!reviewCurrent && <p role="alert">{t('目录已变动，请返回重新核对。')}</p>}
          <ul className="mpg-listing-models">{review.map(change => <li key={change.model}>
            <strong>{change.model}</strong>
            {'patch' in change ? <ul>{FIELDS.flatMap(([field, label]) => {
              const value = change.patch[field];
              return value === undefined ? [] : <li key={field}>{t(label)}：{change.expected[field] ?? '—'}
                {' → '}{value ?? t('清除')} · {t(change.expected.price_type === 'count' ? '人民币 / 次' : '人民币 / 百万 Token')}</li>;
            })}</ul> : <> · {ratioText(change.expected)} → {change.value === null ? t('清除显式覆盖，不预报最终计费倍率') : ratioText(change.value)}</>}
          </li>)}</ul>
        </> : <>
          <p>{t('仅在当前筛选结果中选择已核实的模型，每批最多 50 个。')}</p>
          <p>{t(mode === 'base' ? '留空保留原价；不能将收费基础价批量改为零。' : '仅修改所选销售名的显式倍率，不修改分组倍率。')}</p>
          {selected.length > 0 && !current && <p className="mpg-muted">{t('每个选中模型都需要一项有效变更。')}</p>}
          <ul className="mpg-listing-models mpg-value-batch-models">{eligible.map(row => {
            const key = pricingBatchKey(row.model_name);
            const draft = drafts.get(key);
            const checked = draft !== undefined;
            const expectedRatio = ratios.get(key);
            return <li key={key}>
              <label><input type="checkbox" checked={checked}
                disabled={!ready || (!checked && selected.length >= 50)}
                onChange={() => setDrafts(prev => {
                  const copy = new Map(prev);
                  if (copy.has(key)) copy.delete(key);
                  else if (copy.size < 50) copy.set(key, {});
                  return copy;
                })} />{row.model_name}</label>
              {draft && (mode === 'base' ? <fieldset>
                <legend>{t(row.price_type === 'count' ? '人民币 / 次' : '人民币 / 百万 Token')}</legend>
                {(row.price_type === 'count' ? FIELDS.slice(0, 1) : FIELDS).map(([field, label]) => (
                  <label key={field}>{t(label)} · {row[field] ?? '—'}
                    <input className="form-input" inputMode="decimal" value={draft[field] ?? ''}
                      disabled={!ready || (field === 'cache_price' && draft.clear)}
                      onChange={event => edit(key, { [field]: event.currentTarget.value })} />
                  </label>
                ))}
                {row.price_type === 'token' && row.cache_price !== null &&
                  <label><input type="checkbox" checked={draft.clear ?? false} disabled={!ready}
                    onChange={event => edit(key, { clear: event.currentTarget.checked })} />{t('清除缓存基础价')}</label>}
              </fieldset> : <fieldset>
                <legend>{t('当前显式倍率')} · {ratioText(expectedRatio ?? null)}</legend>
                <label>{t('新模型倍率')}<input className="form-input" inputMode="decimal"
                  value={draft.ratio ?? ''} disabled={!ready || draft.clear}
                  onChange={event => edit(key, { ratio: event.currentTarget.value })} /></label>
                {expectedRatio != null && <label><input type="checkbox" checked={draft.clear ?? false}
                  disabled={!ready} onChange={event => edit(key, { clear: event.currentTarget.checked })} />
                  {t('清除显式覆盖，不预报最终计费倍率')}</label>}
              </fieldset>)}
            </li>;
          })}</ul>
        </>}
      </Modal>
    </>
  );
}
