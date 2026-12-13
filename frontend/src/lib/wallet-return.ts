export type PaymentReturn = 'returned' | 'unconfirmed';

/** A redirect is only a hint: without a matching authenticated order it cannot prove payment. */
export function readPaymentReturn(search: string): PaymentReturn | null {
  const value = new URLSearchParams(search).get('pay');
  if (value === 'success' || value === 'pending') return 'returned';
  return value === 'fail' ? 'unconfirmed' : null;
}

export function walletPathWithoutReturn(pathname: string, search: string, hash: string): string {
  const params = new URLSearchParams(search);
  params.delete('pay');
  return pathname + (params.size > 0 ? '?' + params.toString() : '') + hash;
}

/** Preserve terminal states and never translate unknown as awaiting payment. */
export function walletOrderStatus(status?: string): string {
  switch (status) {
    case 'paid': return '已支付';
    case 'pending': return '待支付';
    case 'expired': return '已过期';
    case 'failed': return '支付失败';
    case 'cancelled':
    case 'canceled': return '已取消';
    default: return '状态未知';
  }
}
