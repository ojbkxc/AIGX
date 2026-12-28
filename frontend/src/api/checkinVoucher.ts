import { authHeaders, handleUnauthorized } from './auth-session';

// Checkin Center voucher campaign card (A2A v3.7.5 checkin-voucher-card.tsx).
// Backend proxy: GET /api/plugins/checkins/vouchers/active, POST .../claim (admin Bearer auth).
const BASE = '/api/plugins/checkins/vouchers';

export type VoucherCampaign = {
  id: string;
  sponsorName: string;
  headline: string;
  description: string;
  inviteUrl: string;
  imageUrl: string;
  imageDarkUrl: string;
  revision: number;
};

export type ClaimedVoucherRecord = {
  code: string;
  inviteUrl: string;
  claimedAt: number;
};

export type VoucherHistoryItem = {
  campaignId: string;
  code: string;
  inviteUrl: string;
  claimedAt: number;
};

export type ActiveVoucherData = {
  active?: boolean;
  campaign?: VoucherCampaign;
  claimed?: ClaimedVoucherRecord | null;
  history?: VoucherHistoryItem[];
};

/** 宽容解析已领兑换码历史：缺省/非数组回退 []，逐项丢弃结构非法项并清洗 inviteUrl。 */
export function parseVoucherHistory(raw: unknown): VoucherHistoryItem[] {
  if (!Array.isArray(raw)) return [];
  const items: VoucherHistoryItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const code = typeof obj.code === 'string' ? obj.code.trim() : '';
    if (!code) continue;
    const campaignId = typeof obj.campaignId === 'string' ? obj.campaignId : '';
    const claimedAt = typeof obj.claimedAt === 'number' && Number.isFinite(obj.claimedAt) ? obj.claimedAt : 0;
    const inviteUrl = typeof obj.inviteUrl === 'string' && /^https:\/\//i.test(obj.inviteUrl.trim())
      ? obj.inviteUrl.trim()
      : '';
    items.push({ campaignId, code, inviteUrl, claimedAt });
  }
  return items;
}

export type ClaimVoucherData = {
  claimed?: boolean;
  alreadyClaimed?: boolean;
  soldOut?: boolean;
  code?: string;
  campaignId?: string;
  inviteUrl?: string;
  message?: string;
};

async function requestData<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: init?.body
      ? { ...authHeaders(), 'Content-Type': 'application/json' }
      : authHeaders(),
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
  });
  if (response.status === 401) handleUnauthorized();
  const payload: unknown = await response.json().catch(() => null);
  const envelope = payload !== null && typeof payload === 'object'
    ? (payload as Record<string, unknown>)
    : null;
  if (!response.ok || envelope?.success !== true) {
    const message = typeof envelope?.error === 'string' ? envelope.error : 'Checkin voucher request failed';
    throw Object.assign(new Error(message), { status: response.status });
  }
  return envelope.data as T;
}

export async function getActiveCheckinVoucher(): Promise<ActiveVoucherData> {
  const data = await requestData<ActiveVoucherData>(`${BASE}/active`);
  const base: ActiveVoucherData = data && typeof data === 'object' ? data : {};
  return { ...base, history: parseVoucherHistory(base.history) };
}

export function claimCheckinVoucher(campaignId: string): Promise<ClaimVoucherData> {
  return requestData<ClaimVoucherData>(`${BASE}/claim`, {
    method: 'POST',
    body: JSON.stringify({ campaignId }),
  });
}
