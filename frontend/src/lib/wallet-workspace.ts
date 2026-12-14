export const WALLET_SECTIONS = ['overview', 'topup', 'subscriptions', 'bills', 'referrals'] as const;
export type WalletSection = (typeof WALLET_SECTIONS)[number];

function isWalletSection(value: string | null): value is WalletSection {
  return value !== null && (WALLET_SECTIONS as readonly string[]).includes(value);
}

export function walletSectionAt(search: string, hash: string): WalletSection {
  const params = new URLSearchParams(search);
  const tab = params.get('tab');
  if (isWalletSection(tab)) return tab;
  if (hash === '#wallet-topup') return 'topup';
  if (hash === '#wallet-orders' || params.has('pay')) return 'bills';
  return 'overview';
}

export function walletSectionHref(section: WalletSection, search = ''): string {
  const params = new URLSearchParams(search);
  params.delete('pay');
  if (section === 'overview') params.delete('tab');
  else params.set('tab', section);
  return '/wallet' + (params.size ? '?' + params.toString() : '');
}

export function walletOverflowPolicy(allowed: unknown): string {
  if (allowed === true) return '本套餐允许在配额不足时使用钱包额度，实际扣费仍取决于账户与订阅规则。';
  if (allowed === false) return '本套餐不允许用钱包额度补足套餐用量。';
  return '未取得本套餐的钱包兜底设置，请先向管理员确认。';
}
