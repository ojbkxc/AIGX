/**
 * 用量限额编辑器（对齐 Agent2API v3.6.1 `keys-usage-limit.tsx`）。
 *
 * 功能：为单把网关 Key 设置「Token 用量」或「请求次数」上限，支持
 * 每日 / 每周 / 每月 / 累计四档。数量输入支持「个 / 万 / 亿」单位后缀
 * （业主明确要求：大额上限不该让用户数零）。四项全空 = 不限制。
 *
 * 本组件只负责「编辑态」，提交由父组件决定（创建弹窗里随表单提交，
 * 列表行内即时 PATCH）。表单值用字符串保存（空串 = 该档不限制），
 * 提交前由 `usageLimitFromForm` 归一为接口对象。
 */
import { useTranslation } from 'react-i18next';
import type { TokenUsageLimit, TokenUsageMetric } from '../types';

/** 单位后缀：个 / 万 / 亿（×1 / ×10^4 / ×10^8） */
export type UsageUnit = 'one' | 'wan' | 'yi';
const UNIT_FACTORS: Record<UsageUnit, number> = { one: 1, wan: 10_000, yi: 100_000_000 };

/** 四档上限的编辑态（字符串；空串 = 该档不限制） */
export interface UsageLimitForm {
  metric: TokenUsageMetric;
  daily: string;
  weekly: string;
  monthly: string;
  total: string;
  /** 每档独立单位：一次设置里各档单位可不同（如每日 10 万、每月 1 亿） */
  dailyUnit: UsageUnit;
  weeklyUnit: UsageUnit;
  monthlyUnit: UsageUnit;
  totalUnit: UsageUnit;
}

export const EMPTY_USAGE_LIMIT_FORM: UsageLimitForm = {
  metric: 'tokens',
  daily: '',
  weekly: '',
  monthly: '',
  total: '',
  dailyUnit: 'one',
  weeklyUnit: 'one',
  monthlyUnit: 'one',
  totalUnit: 'one',
};

/** 接口对象 → 编辑态。选择最贴近数值的单位（能整除就用大单位），便于回显。 */
export function usageLimitToForm(limit: TokenUsageLimit | null | undefined): UsageLimitForm {
  if (!limit) return { ...EMPTY_USAGE_LIMIT_FORM };
  const pick = (value: number | null | undefined): { text: string; unit: UsageUnit } => {
    if (value == null || value <= 0) return { text: '', unit: 'one' };
    if (value % UNIT_FACTORS.yi === 0) return { text: String(value / UNIT_FACTORS.yi), unit: 'yi' };
    if (value % UNIT_FACTORS.wan === 0) return { text: String(value / UNIT_FACTORS.wan), unit: 'wan' };
    return { text: String(value), unit: 'one' };
  };
  const daily = pick(limit.daily);
  const weekly = pick(limit.weekly);
  const monthly = pick(limit.monthly);
  const total = pick(limit.total);
  return {
    metric: limit.metric,
    daily: daily.text,
    weekly: weekly.text,
    monthly: monthly.text,
    total: total.text,
    dailyUnit: daily.unit,
    weeklyUnit: weekly.unit,
    monthlyUnit: monthly.unit,
    totalUnit: total.unit,
  };
}

/** 编辑态 → 接口对象（四项全空返回 null = 不限制）。非法数值返回错误文案。 */
export function usageLimitFromForm(
  form: UsageLimitForm,
): { limit: TokenUsageLimit | null; error?: string } {
  const parse = (text: string, unit: UsageUnit): number | null | 'invalid' => {
    const trimmed = text.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n * UNIT_FACTORS[unit])) {
      return 'invalid';
    }
    const scaled = Math.round(n * UNIT_FACTORS[unit]);
    if (scaled <= 0) return 'invalid';
    return scaled;
  };
  const fields: Array<[keyof UsageLimitForm, string]> = [
    ['daily', 'daily'],
    ['weekly', 'weekly'],
    ['monthly', 'monthly'],
    ['total', 'total'],
  ];
  const out: TokenUsageLimit = { metric: form.metric, daily: null, weekly: null, monthly: null, total: null };
  for (const [field, label] of fields) {
    const parsed = parse(form[field] as string, form[`${field}Unit` as keyof UsageLimitForm] as UsageUnit);
    if (parsed === 'invalid') {
      return { limit: null, error: `__invalid__:${label}` };
    }
    (out as unknown as Record<string, number | null>)[field] = parsed;
  }
  const active = [out.daily, out.weekly, out.monthly, out.total].some((v) => v != null && v > 0);
  return { limit: active ? out : null };
}

/** 数值 + 单位选择的一行 */
function UnitRow(props: {
  label: string;
  value: string;
  unit: UsageUnit;
  onChange: (value: string) => void;
  onUnitChange: (unit: UsageUnit) => void;
  placeholder: string;
  unitLabels: Record<UsageUnit, string>;
}): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="usage-limit-row">
      <label className="usage-limit-row-label">{props.label}</label>
      <div className="usage-limit-row-input">
        <input
          type="number"
          min={0}
          step={1}
          inputMode="numeric"
          className="usage-limit-number"
          placeholder={props.placeholder}
          value={props.value}
          onChange={(e) => props.onChange(e.target.value)}
        />
        <select
          className="usage-limit-unit"
          value={props.unit}
          onChange={(e) => props.onUnitChange(e.target.value as UsageUnit)}
          aria-label={t('{{label}} 单位', { label: props.label })}
        >
          <option value="one">{props.unitLabels.one}</option>
          <option value="wan">{props.unitLabels.wan}</option>
          <option value="yi">{props.unitLabels.yi}</option>
        </select>
      </div>
    </div>
  );
}

/** 用量限额编辑器主体 */
export default function UsageLimitEditor(props: {
  form: UsageLimitForm;
  onChange: (next: UsageLimitForm) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const { form, onChange } = props;
  const set = (patch: Partial<UsageLimitForm>): void => onChange({ ...form, ...patch });
  const unitLabels: Record<UsageUnit, string> = {
    one: t('个'),
    wan: t('万'),
    yi: t('亿'),
  };
  const metricLabel = form.metric === 'tokens' ? t('Token 用量') : t('请求次数');
  return (
    <div className="usage-limit-editor">
      <div className="usage-limit-row">
        <label className="usage-limit-row-label">{t('限额方式')}</label>
        <select
          className="form-input"
          value={form.metric}
          onChange={(e) => set({ metric: e.target.value as TokenUsageMetric })}
          aria-label={t('限额方式')}
        >
          <option value="tokens">{t('Token 用量')}</option>
          <option value="requests">{t('请求次数')}</option>
        </select>
      </div>
      <UnitRow
        label={t('每日上限')}
        value={form.daily}
        unit={form.dailyUnit}
        onChange={(v) => set({ daily: v })}
        onUnitChange={(u) => set({ dailyUnit: u })}
        placeholder={t('留空则不限')}
        unitLabels={unitLabels}
      />
      <UnitRow
        label={t('每周上限')}
        value={form.weekly}
        unit={form.weeklyUnit}
        onChange={(v) => set({ weekly: v })}
        onUnitChange={(u) => set({ weeklyUnit: u })}
        placeholder={t('留空则不限')}
        unitLabels={unitLabels}
      />
      <UnitRow
        label={t('每月上限')}
        value={form.monthly}
        unit={form.monthlyUnit}
        onChange={(v) => set({ monthly: v })}
        onUnitChange={(u) => set({ monthlyUnit: u })}
        placeholder={t('留空则不限')}
        unitLabels={unitLabels}
      />
      <UnitRow
        label={t('累计上限')}
        value={form.total}
        unit={form.totalUnit}
        onChange={(v) => set({ total: v })}
        onUnitChange={(u) => set({ totalUnit: u })}
        placeholder={t('留空则不限')}
        unitLabels={unitLabels}
      />
      <p className="usage-limit-hint">
        {t('按{{metric}}统计：每日/每周/每月按本地时区自然周期自动重置，累计不自动重置。四项全空 = 不限制。', {
          metric: metricLabel,
        })}
      </p>
    </div>
  );
}
