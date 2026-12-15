/** Format raw quota, not token counts or a currency conversion. */
export type QuotaValue = number | string | null | undefined;

const zhScales = [
  [10_000_000_000_000_000n, '京', '京'],
  [1_000_000_000_000n, '万亿', '萬億'],
  [100_000_000n, '亿', '億'],
  [10_000_000n, '千万', '千萬'],
  [1_000_000n, '百万', '百萬'],
  [10_000n, '万', '萬'],
  [1_000n, '千', '千'],
] as const;
const enScales = [
  [1_000_000_000_000n, 'T'],
  [1_000_000_000n, 'B'],
  [1_000_000n, 'M'],
  [1_000n, 'K'],
] as const;

function parse(value: QuotaValue): bigint | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  // Wallet ledger balances are exact signed i64 decimal strings, not JS numbers.
  if (typeof value === 'string' && /^-?\d{1,20}$/.test(value)) return BigInt(value);
  return null;
}

const formatters = {
  'zh-CN': new Intl.NumberFormat('zh-CN'),
  'zh-TW': new Intl.NumberFormat('zh-TW'),
  'en-US': new Intl.NumberFormat('en-US'),
};

export interface QuotaDisplay {
  compact: string;
  exact: string;
}

export function quotaDisplay(value: QuotaValue, language = 'zh', signed = false): QuotaDisplay {
  const quota = parse(value);
  if (quota === null) return { compact: '—', exact: '—' };
  const lang = language.toLowerCase();
  const zh = lang.startsWith('zh');
  const traditional = /^zh[-_](hant|tw|hk|mo)(?:[-_]|$)/.test(lang);
  const locale = zh ? (traditional ? 'zh-TW' : 'zh-CN') : 'en-US';
  const grouped = formatters[locale];
  const abs = quota < 0n ? -quota : quota;
  const sign = quota < 0n ? '-' : signed && quota > 0n ? '+' : '';
  const exact = sign + grouped.format(abs);
  const unit = (zh ? zhScales : enScales).find(([scale]) => abs >= scale);
  if (!unit) return { compact: exact, exact };
  const [divisor, standard, alternate] = unit;
  // Deliberately truncate, not round up: 999,999 must not appear as 1 million.
  const hundredths = abs * 100n / divisor;
  const whole = grouped.format(hundredths / 100n);
  const fraction = String(hundredths % 100n).padStart(2, '0').replace(/0+$/, '');
  return {
    compact: `${sign}${whole}${fraction ? `.${fraction}` : ''}${traditional ? alternate ?? standard : standard}`,
    exact,
  };
}
