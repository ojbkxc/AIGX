import type { ChannelItem } from '../types';

export interface ChannelPage {
  rows: ChannelItem[];
  total: number;
  allTotal: number;
}

export function parseChannelPage(raw: unknown, page: number, size: number): ChannelPage | null {
  if (!raw || typeof raw !== 'object') return null;
  const result = raw as Record<string, unknown>;
  const { data, total, all_total: allTotal } = result;
  if (result.success !== true || result.view !== 'page' || result.page !== page ||
      result.page_size !== size || !Array.isArray(data) ||
      typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0 ||
      typeof allTotal !== 'number' || !Number.isSafeInteger(allTotal) || allTotal < total ||
      data.length !== Math.min(size, Math.max(0, total - (page - 1) * size)) ||
      data.some((row) => typeof row?.id !== 'string' || !row.id || typeof row.name !== 'string') ||
      new Set(data.map((row) => row.id)).size !== data.length) return null;
  return { rows: data, total, allTotal };
}

export type ChannelSelectionScope = 'filtered' | 'testable';

export function parseChannelSelection(raw: unknown, scope: ChannelSelectionScope): string[] | null {
  if (!raw || typeof raw !== 'object') return null;
  const envelope = raw as Record<string, unknown>;
  const { ids, total } = envelope;
  if (envelope.success !== true || envelope.view !== 'selection' || envelope.scope !== scope ||
      envelope.complete !== true || !Array.isArray(ids) || !Number.isSafeInteger(total) ||
      ids.length !== total || ids.length > 2_000 || new Set(ids).size !== ids.length ||
      ids.some((id) => typeof id !== 'string' || id.length === 0)) return null;
  return ids;
}
