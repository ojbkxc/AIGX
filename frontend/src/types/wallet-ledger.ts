export interface WalletLedgerEntry {
  id: string;
  kind: string;
  delta_quota: string;
  balance_before_quota: string;
  balance_after_quota: string;
  created_at: number;
  reference?: string;
}

export interface WalletLedgerPage {
  entries: WalletLedgerEntry[];
  next_cursor: string | null;
  available_quota: string;
  reserved_quota: string;
  book_balance_quota: string;
  coverage: 'recorded_only';
  truncated?: boolean;
  reconciliation: 'matched' | 'gap' | 'unavailable';
}
