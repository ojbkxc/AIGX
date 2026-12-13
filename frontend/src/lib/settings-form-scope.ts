export interface NumberRule<K extends string> {
  field: K;
  min: number;
  max?: number;
  integer?: boolean;
  divisor?: number;
}

/** Build an isolated patch from a verified baseline. An empty edited field is never silently sent as zero. */
export function scopedSettingsPatch<K extends string>(
  values: Record<K, string>,
  baseline: Record<K, string>,
  rules: readonly NumberRule<K>[],
): { ok: true; data: Record<string, number> } | { ok: false; field: K } {
  const data: Record<string, number> = {};
  for (const rule of rules) {
    const raw = values[rule.field].trim();
    if (raw === baseline[rule.field].trim()) continue;
    const n = Number(raw);
    if (!raw || !Number.isFinite(n) || (rule.integer && !Number.isSafeInteger(n))
      || n < rule.min || (rule.max != null && n > rule.max)) {
      return { ok: false, field: rule.field };
    }
    data[rule.field] = n / (rule.divisor ?? 1);
  }
  return { ok: true, data };
}
