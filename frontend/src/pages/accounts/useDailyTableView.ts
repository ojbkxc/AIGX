import { useEffect, useMemo, useState } from 'react';
import type { ProviderUsageItem } from './api';
import { dailyReading } from './dailyUsage';
import type { ProviderAccountRow } from './mappers';
import type { Account } from './types';

type Override = { baseline?: ProviderUsageItem; value: ProviderUsageItem };

/** Sort only verified readings in one selected unit; never write or change dispatch order. */
export function useDailyTableView(rows: ProviderAccountRow<Account>[], usage: ReadonlyMap<string, ProviderUsageItem>, enabled: boolean) {
  const [overrides, setOverrides] = useState(() => new Map<Account, Override>());
  const [unit, setUnit] = useState('');
  const [, setTick] = useState(0);
  const now = Date.now();
  const receipt = (account: Account) => {
    const baseline = usage.get(account.id);
    const local = overrides.get(account);
    return local && local.baseline === baseline ? local.value : baseline;
  };
  // A reload, new account revision or removal must also invalidate row-local reads.
  useEffect(() => {
    const current = new Set(rows.flatMap(group => group.accounts));
    setOverrides(prev => {
      const valid = [...prev].filter(([a, local]) => current.has(a) && local.baseline === usage.get(a.id));
      return valid.length === prev.size ? prev : new Map(valid);
    });
  }, [rows, usage]);
  const view = useMemo(() => {
    const readings = new Map<Account, { unit: string; used: number }>();
    const units = new Set<string>();
    let reset = Infinity;
    if (enabled) for (const group of rows) for (const account of group.accounts) {
      const local = overrides.get(account);
      const baseline = usage.get(account.id);
      const r = dailyReading({ account, row: local && local.baseline === baseline ? local.value : baseline }, now);
      if (!r) continue;
      readings.set(account, r); units.add(r.unit); reset = Math.min(reset, r.resets_at_ms);
    }
    const activeUnit = units.has(unit) ? unit : '';
    const amount = (account: Account) => {
      const r = readings.get(account);
      return r?.unit === activeUnit ? r.used : -1; // sort missing/other units after every genuine zero
    };
    const groups = activeUnit ? rows.map(group => ({
      ...group, accounts: [...group.accounts].sort((a, b) => amount(b) - amount(a)),
    })) : rows;
    return { groups, activeUnit, units: [...units].sort(), reset };
  }, [enabled, overrides, rows, usage, unit, now]);
  useEffect(() => {
    if (!Number.isFinite(view.reset)) return;
    const timer = setTimeout(() => setTick(n => n + 1), Math.max(0, view.reset - Date.now()));
    return () => clearTimeout(timer);
  }, [view.reset]);
  useEffect(() => { if (unit && !view.activeUnit) setUnit(''); }, [unit, view.activeUnit]);
  return { ...view, setUnit, receipt, save: (account: Account, value: ProviderUsageItem) =>
    setOverrides(prev => new Map(prev).set(account, { baseline: usage.get(account.id), value })) };
}
