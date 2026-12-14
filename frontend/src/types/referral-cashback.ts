export interface ReferralCashback {
  rate_percent: number;
  total_quota: number;
  count: number;
  items: Array<{
    created_at: number;
    invitee: string;
    paid_cents: number;
    cashback_quota: number;
  }>;
}
