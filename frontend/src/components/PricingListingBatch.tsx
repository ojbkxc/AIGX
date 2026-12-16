import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import type { ListingChange, ListingOutcome, PricingCatalogEntry } from '../api/endpoints/pricing';
import { Button, Modal } from './ui';

const MAX_BATCH = 50;
const normalize = (name: string) => name.trim().replace(/[A-Z]/g, letter => letter.toLowerCase());

export function isCompleteListingRecord(row: PricingCatalogEntry): boolean {
  const price = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const fields = [
    'model_name', 'input_price', 'output_price', 'cache_price', 'count_price', 'price_type',
    'official_input_price', 'official_output_price', 'official_cache_price', 'listed',
    'created_at', 'updated_at',
  ] as const;
  return Object.keys(row).length === fields.length
    && fields.every(field => Object.prototype.hasOwnProperty.call(row, field))
    && typeof row.model_name === 'string' && !!normalize(row.model_name)
    && new TextEncoder().encode(row.model_name.trim()).length <= 256
    && ['token', 'count', 'free'].includes(row.price_type ?? '')
    && typeof row.listed === 'boolean' && Number.isSafeInteger(row.created_at)
    && Number.isSafeInteger(row.updated_at)
    && price(row.input_price) && price(row.output_price)
    && [row.cache_price, row.count_price, row.official_input_price,
      row.official_output_price, row.official_cache_price].every(value => value === null || price(value));
}

const outcomes = {
  applied: '已保存',
  unchanged: '无需变更',
  stale: '记录已变更',
  missing: '记录已不存在',
  ambiguous: '同名记录冲突',
  invalid_existing_price: '现有价格无效',
  storage_unknown: '持久化结果未知',
  not_attempted: '未尝试',
} as const satisfies Record<ListingOutcome, string>;

const batchLabels = {
  complete: '本批已完成',
  partial: '部分项目已保存，不会自动回滚',
  not_applied: '本批没有确认写入',
  storage_unknown: '持久化结果未知，请核实后再操作',
} as const;

export default function PricingListingBatch({ records, visible, disabled, onCompleted }: {
  records: PricingCatalogEntry[];
  visible: boolean;
  disabled: boolean;
  onCompleted: () => Promise<unknown>;
}): JSX.Element {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [next, setNext] = useState<'' | 'on' | 'off'>('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [review, setReview] = useState<ListingChange[] | null>(null);
  const [result, setResult] = useState<{ status: typeof batchLabels[keyof typeof batchLabels]; rows: Array<{
    model: string; status: string;
  }> } | null>(null);
  const [unknownWrite, setUnknownWrite] = useState(false);
  const inFlight = useRef(false);
  const [saving, setSaving] = useState(false);
  const eligible = records.filter(row => next && row.listed !== (next === 'on'));
  const chosen = eligible.filter(row => selected.has(normalize(row.model_name)));
  const reviewCurrent = review?.every(change => eligible.some(row =>
    normalize(row.model_name) === normalize(change.model) && JSON.stringify(row) === JSON.stringify(change.expected)));

  function close(): void {
    if (!inFlight.current) setOpen(false);
  }

  async function submit(): Promise<void> {
    if (inFlight.current || disabled || unknownWrite || !review?.length || !reviewCurrent) return;
    inFlight.current = true;
    setSaving(true);
    try {
      const response = await api.applyPriceListingChanges(review);
      // A false success flag may still carry successful individual writes. Check
      // every requested identity before interpreting a response as authoritative.
      const payload = response?.data;
      const responses = new Map(payload?.rows?.map(row => [normalize(row.model), row.status]));
      if (!payload || !Object.prototype.hasOwnProperty.call(batchLabels, payload.status)
        || responses.size !== review.length || payload.rows.length !== review.length
        || !review.every(change => {
          const status = responses.get(normalize(change.model));
          return status && Object.prototype.hasOwnProperty.call(outcomes, status);
        })) throw new Error('Unrecognized listing outcome');
      const anyUnknown = payload.rows.some(row => row.status === 'storage_unknown');
      const allConfirmed = payload.rows.every(row => row.status === 'applied' || row.status === 'unchanged');
      const anyApplied = payload.rows.some(row => row.status === 'applied');
      const observed = allConfirmed ? 'complete' : anyUnknown ? 'storage_unknown' : anyApplied ? 'partial' : 'not_applied';
      if (observed !== payload.status) throw new Error('Inconsistent listing outcome');
      setResult({ status: batchLabels[observed], rows: review.map(change => ({
        model: change.model, status: outcomes[responses.get(normalize(change.model))!],
      })) });
      if (anyUnknown) {
        setUnknownWrite(true);
      }
    } catch {
      // It is unsafe to assume no write or replay the older expected record.
      setUnknownWrite(true);
      setResult({ status: batchLabels.storage_unknown, rows: review.map(change => ({
        model: change.model, status: '结果未核实',
      })) });
    } finally {
      setReview(null);
      setSelected(new Set());
      try { await onCompleted(); }
      finally {
        inFlight.current = false;
        setSaving(false);
      }
    }
  }

  return (
    <>
      {visible && <Button type="button" size="sm" variant="outline" disabled={!result && (disabled || !records.length)}
        onClick={() => {
          if (!unknownWrite) { setNext(''); setSelected(new Set()); setReview(null); setResult(null); }
          setOpen(true);
        }}>{t('批量上下架')}</Button>}
      <Modal open={open} title={t('批量上下架')} onClose={close} closeOnOverlayClick={!saving}
        footer={
          <>
            <Button variant="outline" onClick={close} disabled={saving}>{t(result ? '关闭' : '取消')}</Button>
            {!result && (review ? (
              <>
                <Button variant="outline" disabled={saving} onClick={() => setReview(null)}>{t('返回')}</Button>
                <Button variant="primary" disabled={!reviewCurrent || saving || disabled}
                  onClick={() => void submit()}>{t('确认批量上下架')}</Button>
              </>
            ) : (
              <Button variant="primary" disabled={!chosen.length || chosen.length > MAX_BATCH || disabled}
                onClick={() => setReview(chosen.map(row => ({
                  model: row.model_name, listed: next === 'on', expected: row,
                })))}>{t('核对所选模型')}</Button>
            ))}
          </>
        }>
        {result ? (
          <div role="status">
            <p>{t(result.status)}</p>
            <ul className="mpg-listing-models">{result.rows.map(row => (
              <li key={row.model}>{row.model} · {t(row.status)}</li>
            ))}</ul>
          </div>
        ) : review ? (
          <>
            <p>{t('仅变更上下架状态，不改售价、倍率或官方价。')}</p>
            {!reviewCurrent && <p role="alert">{t('目录已变动，请返回重新核对。')}</p>}
            <ul className="mpg-listing-models">{review.map(change => (
              <li key={change.model}>{change.model} · {t(change.listed ? '已下架' : '已上架')}
                {' → '}{t(change.listed ? '上架' : '下架')}</li>
            ))}</ul>
          </>
        ) : (
          <>
            <p>{t('仅在当前筛选结果中选择已核实的模型，每批最多 50 个。')}</p>
            <label className="mpg-source-select">
              {t('目标状态')}
              <select value={next} className="form-input" onChange={event => {
                const value = event.currentTarget.value;
                setNext(value === 'on' || value === 'off' ? value : '');
                setSelected(new Set());
              }}>
                <option value="">{t('选择上下架状态')}</option>
                <option value="on">{t('上架')}</option>
                <option value="off">{t('下架')}</option>
              </select>
            </label>
            {next && (eligible.length ? (
              <ul className="mpg-listing-models">{eligible.map(row => {
                const key = normalize(row.model_name);
                return (
                  <li key={key}><label>
                    <input type="checkbox" checked={selected.has(key)}
                      disabled={!selected.has(key) && selected.size >= MAX_BATCH}
                      onChange={() => setSelected(previous => {
                        const updated = new Set(previous);
                        if (updated.has(key)) updated.delete(key);
                        else if (updated.size < MAX_BATCH) updated.add(key);
                        return updated;
                      })} />
                    {row.model_name}
                  </label></li>
                );
              })}</ul>
            ) : <p>{t('没有符合所选状态的已核实模型。')}</p>)}
          </>
        )}
      </Modal>
    </>
  );
}
