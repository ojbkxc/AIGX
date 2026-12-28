import { clampPercent, formatNumber, isRecord, num, toMillis, type CellsT } from './utils';

export type WindowReading = {
  id: string;
  label: string;
  windowCode: string;
  group: string;
  used: number | undefined;
  limit: number | undefined;
  remaining: number | undefined;
  remainingPercent: number | undefined;
  usedPercent: number | undefined;
  percentRemainingForBar: number | undefined;
  summary: string;
  detailLine: string;
  resetAtMs: number | undefined;
  expiresAtMs: number | undefined;
  unlimited: boolean;
  unit: string;
  windowSeconds?: number;
  countdownActive?: boolean;
};

export type ModelQuotaReading = {
  id: string;
  name: string;
  used: number | undefined;
  limit: number | undefined;
  remaining: number | undefined;
  remainingPercent: number | undefined;
  percentRemainingForBar: number | undefined;
  summary: string;
  limited: boolean;
  limitReason: string;
  resetAtMs: number | undefined;
  windowLabel: string;
  unit: string;
};

export type CreditItem = {
  id: string;
  index: number;
  name: string;
  unit: string;
  total: number | undefined;
  used: number | undefined;
  remain: number | undefined;
  unlimited: boolean;
  grantAtMs: number | undefined;
  startAtMs: number | undefined;
  expireAtMs: number | undefined;
  resetAtMs: number | undefined;
  daily: boolean;
  rolling: boolean;
  snapshot: boolean;
  record: boolean;
  amount: number | undefined;
  atMs: number | undefined;
  remark: string;
  reason: string;
  remainingPercent: number | undefined;
  spent: boolean;
  expired: boolean;
  soon: boolean;
};

export const WINDOW_CODE_LABELS: Record<string, string> = {
  '5h': '5 小时',
  five_hour: '5 小时',
  fivehour: '5 小时',
  session: '5 小时',
  daily: '每日',
  day: '每日',
  '24h': '每日',
  weekly: '每周',
  week: '每周',
  '7d': '每周',
  monthly: '每月',
  month: '每月',
  '30d': '每月',
};

export function windowCodeLabel(code: string, t: CellsT): string {
  const key = WINDOW_CODE_LABELS[code.trim().toLowerCase()];
  return key ? t(key) : code.trim();
}

export function unitLabel(unit: string, t: CellsT): string {
  if (unit === '积分' || unit.toLowerCase() === 'credits') return t('积分');
  if (unit === '额度') return t('额度');
  return unit;
}

function pickTime(obj: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const ms = toMillis(obj[key]);
    if (ms !== undefined) return ms;
  }
  return undefined;
}

function pickNum(obj: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const n = num(obj[key]);
    if (n !== undefined) return n;
  }
  return undefined;
}

function normalizeWindow(row: Record<string, unknown>, fallbackCode: string, index: number, t: CellsT): WindowReading | null {
  const windowCode = String(row.window ?? row.code ?? row.type ?? row.key ?? fallbackCode ?? '').trim();
  const codeLower = windowCode.toLowerCase();
  const explicitLabel = typeof row.label === 'string' ? row.label.trim() : '';
  const codeLabel = WINDOW_CODE_LABELS[codeLower] ? t(WINDOW_CODE_LABELS[codeLower]) : '';
  const label = explicitLabel || codeLabel || windowCode || t('额度窗口');
  const group = typeof row.group === 'string' ? row.group.trim() : '';
  const used = pickNum(row, ['used', 'consumed', 'usage']);
  const limit = pickNum(row, ['limit', 'total', 'quota', 'max']);
  const remaining = pickNum(row, ['remaining', 'remain', 'left', 'balance', 'totalLeft', 'available']);
  let remainingPercent = pickNum(row, ['remainingPercent', 'remaining_percent', 'percentRemaining']);
  if (remainingPercent === undefined && remaining !== undefined && limit !== undefined && limit > 0) {
    remainingPercent = (remaining / limit) * 100;
  }
  if (remainingPercent !== undefined) remainingPercent = clampPercent(remainingPercent);
  const usedPercentRaw = pickNum(row, ['usedPercent', 'used_percent', 'percentUsed']);
  const usedPercent = usedPercentRaw !== undefined
    ? clampPercent(usedPercentRaw)
    : remainingPercent !== undefined
      ? 100 - remainingPercent
      : (used !== undefined && limit !== undefined && limit > 0 ? clampPercent((used / limit) * 100) : undefined);
  const percentRemainingForBar = remainingPercent !== undefined
    ? remainingPercent
    : usedPercent !== undefined ? 100 - usedPercent : undefined;
  const unlimited = row.unlimited === true;
  const unit = typeof row.unit === 'string' ? row.unit.trim() : '';
  const uLabel = unit ? unitLabel(unit, t) : '';
  const withUnit = (s: string) => (uLabel && s !== t('不限') && s !== '—' ? `${s} ${uLabel}` : s);

  const parts: string[] = [];
  if (unlimited) parts.push(t('不限'));
  else if (used !== undefined && limit !== undefined) parts.push(t('已用 {{used}} / 共 {{total}}', { used: formatNumber(used), total: formatNumber(limit) }));
  else if (used !== undefined) parts.push(t('已用 {{used}}', { used: formatNumber(used) }));
  if (remaining !== undefined) {
    parts.push(limit !== undefined && limit > 0 && !unlimited
      ? t('剩余 {{remaining}} / {{total}}', { remaining: formatNumber(remaining), total: formatNumber(limit) })
      : t('剩余 {{remaining}}', { remaining: formatNumber(remaining) }));
  }
  if (!parts.length && remainingPercent !== undefined) parts.push(t('剩余 {{percent}}%', { percent: formatNumber(Math.round(remainingPercent * 10) / 10) }));

  const summary = parts.join(' · ') || (typeof row.view === 'string' && row.view.trim() ? row.view.trim() : t('未返回可用额度'));
  const resetAtMs = pickTime(row, ['resetAt', 'reset_at', 'resetsAt', 'resets_at']);
  const expiresAtMs = pickTime(row, ['expiresAt', 'expires_at', 'expireAt', 'expire_at']);
  if (!windowCode && !explicitLabel && used === undefined && remaining === undefined && limit === undefined && remainingPercent === undefined) {
    return null;
  }
  return {
    id: `${group || 'g'}-${windowCode || label}-${index}`,
    label,
    windowCode: codeLower,
    group,
    used,
    limit,
    remaining,
    remainingPercent,
    usedPercent,
    percentRemainingForBar,
    summary: unlimited ? t('不限') : withUnit(summary),
    detailLine: used !== undefined && limit !== undefined ? `${formatNumber(used)} / ${formatNumber(limit)}` : '',
    resetAtMs,
    expiresAtMs,
    unlimited,
    unit: uLabel,
    windowSeconds: ((): number | undefined => {
      const ws = pickNum(row, ['windowSeconds', 'window_seconds']);
      return ws !== undefined && ws > 0 ? ws : undefined;
    })(),
    countdownActive: row.countdownActive === true || undefined,
  };
}

/** 解析用量窗口：支持 windows[] / windows map，以及顶层 5h / daily / weekly / monthly 等字段。 */
export function parseUsageWindows(usage: Record<string, unknown> | undefined, t: CellsT): WindowReading[] {
  if (!usage || !isRecord(usage)) return [];
  const out: WindowReading[] = [];
  const seen = new Set<string>();
  const pushEntry = (row: Record<string, unknown>, fallbackCode: string, index: number) => {
    const parsed = normalizeWindow(row, fallbackCode, index, t);
    if (!parsed) return;
    const dedupeKey = parsed.windowCode || parsed.label;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    out.push(parsed);
  };
  const raw = usage.windows;
  if (Array.isArray(raw)) {
    raw.forEach((entry, index) => { if (isRecord(entry)) pushEntry(entry, '', index); });
  } else if (isRecord(raw)) {
    Object.entries(raw).forEach(([key, value], index) => {
      if (isRecord(value)) pushEntry(value, key, index);
      else {
        const n = num(value);
        if (n !== undefined) pushEntry({ remainingPercent: n }, key, index);
      }
    });
  }
  const topKeys = ['5h', 'five_hour', 'daily', 'weekly', 'monthly'];
  topKeys.forEach((key, index) => {
    const value = usage[key];
    if (isRecord(value)) pushEntry(value, key, 100 + index);
  });
  return out;
}

/** 解析模型配额：支持 modelQuotas / models / model_quotas（数组或 map）。 */
export function parseModelQuotas(usage: Record<string, unknown> | undefined, t: CellsT): ModelQuotaReading[] {
  if (!usage || !isRecord(usage)) return [];
  const raw = usage.modelQuotas ?? usage.models ?? usage.model_quotas;
  const rows: Array<{ key: string; row: Record<string, unknown> }> = [];
  if (Array.isArray(raw)) {
    for (const item of raw) if (isRecord(item)) rows.push({ key: '', row: item });
  } else if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (isRecord(value)) rows.push({ key, row: value });
      else if (num(value) !== undefined) rows.push({ key, row: { remainingPercent: num(value) } });
    }
  }
  const out: ModelQuotaReading[] = [];
  rows.forEach(({ key, row }, index) => {
    const id = String(row.id ?? row.model ?? key).trim();
    const name = String(row.name ?? row.model ?? row.modelName ?? row.label ?? key).trim();
    if (!name && !id) return;
    const used = pickNum(row, ['used', 'consumed', 'usage']);
    const limit = pickNum(row, ['limit', 'total', 'quota', 'max']);
    const remaining = pickNum(row, ['remaining', 'remain', 'left', 'balance']);
    let remainingPercent = pickNum(row, ['remainingPercent', 'remaining_percent']);
    if (remainingPercent === undefined && remaining !== undefined && limit !== undefined && limit > 0) {
      remainingPercent = (remaining / limit) * 100;
    }
    if (remainingPercent !== undefined) remainingPercent = clampPercent(remainingPercent);
    const percentRemainingForBar = remainingPercent !== undefined
      ? remainingPercent
      : used !== undefined && limit !== undefined && limit > 0 ? clampPercent(100 - (used / limit) * 100) : undefined;
    const status = typeof row.status === 'string' ? row.status.toLowerCase() : '';
    const limited = row.limited === true || row.rateLimited === true || row.rate_limited === true || row.throttled === true || status === 'limited' || status === 'rate_limited';
    const limitReason = typeof row.reason === 'string' ? row.reason : typeof row.message === 'string' ? row.message : '';
    const unit = typeof row.unit === 'string' ? unitLabel(row.unit.trim(), t) : '';
    let summary = typeof row.view === 'string' && row.view.trim() ? row.view.trim() : '';
    if (!summary) {
      if (row.unlimited === true) summary = t('不限');
      else if (remaining !== undefined && limit !== undefined) summary = t('剩余 {{remaining}} / {{total}}', { remaining: formatNumber(remaining), total: formatNumber(limit) });
      else if (remainingPercent !== undefined) summary = t('剩余 {{percent}}%', { percent: formatNumber(Math.round(remainingPercent)) });
      else if (used !== undefined) summary = t('已用 {{used}}', { used: formatNumber(used) });
      else summary = '—';
    }
    if (unit && summary !== '—' && summary !== t('不限') && !summary.includes(unit)) summary = `${summary} ${unit}`;
    const winCode = String(row.window ?? row.windowCode ?? '').trim();
    out.push({
      id: `${id || name}-${index}`,
      name: name || id,
      used,
      limit,
      remaining,
      remainingPercent,
      percentRemainingForBar,
      summary,
      limited,
      limitReason,
      resetAtMs: pickTime(row, ['resetAt', 'reset_at', 'resetsAt', 'resets_at']),
      windowLabel: winCode ? windowCodeLabel(winCode, t) : '',
      unit,
    });
  });
  return out;
}

/** 解析积分包/积分明细（credits[]），并标注 spent（已用光/已过期）与 soon（可过期提醒）。 */
export function parseCredits(usage: Record<string, unknown> | undefined, now = Date.now()): CreditItem[] {
  if (!usage || !isRecord(usage) || !Array.isArray(usage.credits)) return [];
  const out: CreditItem[] = [];
  usage.credits.forEach((entry, index) => {
    if (!isRecord(entry)) return;
    const total = pickNum(entry, ['total', 'limit', 'faceValue', 'face_value', 'amountTotal']);
    const used = pickNum(entry, ['used', 'consumed']);
    const remain = pickNum(entry, ['remain', 'remaining', 'balance', 'left']);
    const unlimited = entry.unlimited === true;
    const daily = entry.daily === true;
    const rolling = entry.rolling === true;
    const snapshot = entry.snapshot === true;
    const record = entry.record === true;
    const expireAtMs = pickTime(entry, ['expireAt', 'expire_at', 'expiresAt', 'expires_at', 'endTime', 'end_time']);
    const grantAtMs = pickTime(entry, ['grantAt', 'grant_at', 'claimedAt', 'claimed_at']);
    const startAtMs = pickTime(entry, ['startAt', 'start_at', 'effectiveAt']);
    const resetAtMs = pickTime(entry, ['resetAt', 'reset_at']);
    const atMs = pickTime(entry, ['at', 'time', 'createdAt']);
    const amount = pickNum(entry, ['amount']);
    const declaredPercent = pickNum(entry, ['remainingPercent', 'remaining_percent']);
    const exhausted = (remain !== undefined && remain <= 0)
      || (remain === undefined && used !== undefined && total !== undefined && total > 0 && used >= total);
    const expired = expireAtMs !== undefined && expireAtMs <= now;
    const spent = !unlimited && !daily && !rolling && !snapshot && !record && (exhausted || expired);
    const eligibleForExpiry = !snapshot && !record && !daily && !unlimited && !spent && expireAtMs !== undefined && expireAtMs > now;
    out.push({
      id: String(entry.id ?? entry.key ?? `credit-${index}`),
      index,
      name: String(entry.name ?? entry.label ?? entry.title ?? '').trim() || '积分包',
      unit: typeof entry.unit === 'string' ? entry.unit.trim() : '',
      total,
      used,
      remain,
      unlimited,
      grantAtMs,
      startAtMs,
      expireAtMs,
      resetAtMs,
      daily,
      rolling,
      snapshot,
      record,
      amount,
      atMs,
      remark: typeof entry.remark === 'string' ? entry.remark : '',
      reason: typeof entry.grantReason === 'string' ? entry.grantReason : '',
      remainingPercent: declaredPercent !== undefined ? clampPercent(declaredPercent) : undefined,
      spent,
      expired,
      soon: Boolean(eligibleForExpiry),
    });
  });
  return out;
}

/** 紧凑读数摘要：优先复用 safeUsageReadings.usageSummary 的平铺口径；纯窗口/积分包结构时补窗口摘要。 */
export function compactUsageSummary(item: { supported: boolean; reason?: string; message?: string; usage?: Record<string, unknown> }, usageSummaryText: string, t: CellsT): string {
  const u = item.usage;
  if (u && typeof u.availableView === 'string' && u.availableView.trim()) return u.availableView.trim();
  if (usageSummaryText && !usageSummaryText.includes(t('暂未返回可用额度'))) return usageSummaryText;
  const windows = parseUsageWindows(u, t);
  if (windows.length) {
    const first = windows[0]!;
    return `${first.label}: ${first.summary}`;
  }
  if (u && Array.isArray(u.credits) && u.credits.length > 0) {
    return t('{{n}} 份积分包', { n: u.credits.length });
  }
  return usageSummaryText || t('暂未返回可用额度');
}
