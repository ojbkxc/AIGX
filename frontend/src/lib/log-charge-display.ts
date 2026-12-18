import type { TFunction } from 'i18next';

export function recordedLogQuota(value: number | undefined, unconfirmed: boolean | undefined, lang: string, t: TFunction): string {
  if (unconfirmed === true) return t('扣费待确认');
  if (value === undefined || !Number.isFinite(value)) return '—';
  return t('{{n}} 额度', { n: value.toLocaleString(lang) });
}
