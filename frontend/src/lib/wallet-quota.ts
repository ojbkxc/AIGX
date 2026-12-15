type WalletQuotaSource = {
  remaining?: number | null;
  wallet_balance?: { available_quota: string; reserved_quota: string };
};

function nonnegativeDecimal(value: unknown): string | undefined {
  return typeof value === 'string' && /^(0|[1-9]\d{0,18})$/.test(value) ? value : undefined;
}

export function readWalletQuota(account?: WalletQuotaSource): {
  available: string | number | undefined;
  reserved: string | undefined;
  estimateInput: number | undefined;
} {
  const exact = nonnegativeDecimal(account?.wallet_balance?.available_quota);
  const legacy = account?.remaining;
  const numeric = exact === undefined ? legacy : Number(exact);
  const estimateInput = typeof numeric === 'number' && Number.isSafeInteger(numeric) && numeric >= 0
    ? numeric : undefined;
  return { available: exact ?? estimateInput, reserved: nonnegativeDecimal(account?.wallet_balance?.reserved_quota), estimateInput };
}
