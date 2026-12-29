import { useEffect, useState } from 'react';
import type { BatchMonitor } from '../../api/checkinBatch';
import { fetchCheckinIndex } from '../../components/PluginAccountCheckin';
import type { RegistryCheckinAccount } from '../../api/checkinRegistry';
import { deriveDailyCheckinStatus } from '../../lib/checkinAccountStatus';

export type CheckinIndex = Awaited<ReturnType<typeof fetchCheckinIndex>>;
export type CheckinAccount = CheckinIndex['accounts'][number];
export type CheckinSettings = CheckinIndex['settings'];

/** Scheduler master switch; absent in older snapshots means on. */
export function readMasterEnabled(index: CheckinIndex | null): boolean {
  const settings = index?.settings;
  return settings ? settings.auto_enabled : true;
}

/** Participation preference; absent on older backends means participating. */
export function participates(row: CheckinAccount): boolean {
  return row.checkin_enabled !== false;
}

export type CheckinTabKey = 'center' | 'schedule' | 'makeup' | 'records';
export const CHECKIN_TABS: readonly CheckinTabKey[] = ['center', 'schedule', 'makeup', 'records'];

export type ProviderGroup = { id: string; label: string; accounts: CheckinAccount[]; doneCount: number; totalCount: number; registryCount?: number };

/** 按插件（provider）分组，照 A2A daily.providers 口径；空组排在最后。 */
export function groupAccounts(accounts: readonly CheckinAccount[], registry?: readonly RegistryCheckinAccount[]): ProviderGroup[] {
  const map = new Map<string, CheckinAccount[]>();
  for (const row of accounts) {
    const list = map.get(row.plugin_id);
    if (list) list.push(row);
    else map.set(row.plugin_id, [row]);
  }
  const counts = new Map<string, number>();
  for (const row of registry ?? []) {
    if (!map.has(row.plugin_id)) map.set(row.plugin_id, []);
    counts.set(row.plugin_id, (counts.get(row.plugin_id) ?? 0) + 1);
  }
  return [...map.entries()]
    .map(([id, rows]) => ({
      id,
      label: id,
      accounts: rows,
      doneCount: rows.filter(row => deriveDailyCheckinStatus(row) === 'done').length,
      totalCount: rows.length,
      ...(registry ? { registryCount: counts.get(id) ?? 0 } : {}),
    }))
    .sort((a, b) => a.label.localeCompare(b.label))
    .sort((a, b) => Number(a.totalCount === 0) - Number(b.totalCount === 0));
}

/** 拉签到中心索引（一次拉全，四 tab 共用；照 A2A 聚合快照取向）。 */
export function useCheckinIndex() {
  const [index, setIndex] = useState<CheckinIndex | null>(null);
  const [failed, setFailed] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [refreshSeq, setRefreshSeq] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    fetchCheckinIndex(controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setIndex(current => current && current.settings.updated_utc_ms > value.settings.updated_utc_ms
        ? { ...value, settings: current.settings } : value);
    }).catch(() => { if (!controller.signal.aborted) { setIndex(null); setFailed(true); } });
    return () => controller.abort();
  }, [generation, refreshSeq]);
  // 后台定时/批次执行期间页面状态自动对齐（仅页面可见时 15s 轻轮询，走 refreshSeq 不重挂详情、不清提示）。
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') setRefreshSeq(n => n + 1);
    }, 15_000);
    return () => clearInterval(timer);
  }, []);
  return {
    index,
    failed,
    reload: () => setGeneration(n => n + 1),
    reloadIndexOnly: (saved?: CheckinSettings) => {
      if (saved) {
        setIndex(current => current && saved.updated_utc_ms >= current.settings.updated_utc_ms
          ? { ...current, settings: saved } : current);
      }
      setRefreshSeq(n => n + 1);
    },
    generation,
  };
}

export type { BatchMonitor };
