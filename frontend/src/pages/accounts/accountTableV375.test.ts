import { describe, expect, it, vi } from 'vitest';
import {
  accountColumnMinWidth, hasActiveFlexColumn, resolvedColumnWidths,
  syncTableLayoutToDom, tableLayoutStyle, tableMinWidthOf,
} from './accountTableLayout';
import { hasActiveWindowCountdown } from './usageWindowCountdown';
import { createConnectionCoalescer, sameConnectionCounts } from './connectionSync';
import {
  effectiveModelEnabled, mergeUniqueModelIds, normalizeModelKey, splitModelIdsText, toggleModelChange,
} from './modelPaneLogic';
import { sanitizeColumnItems } from './AccountTable';

describe('accountTableLayout (A2A v3.7.5 #1092)', () => {
  const defaults: Record<string, number | undefined> = { pick: 44, account: undefined, usage: 150, actions: 176 };
  const keys = ['pick', 'account', 'usage', 'actions'];

  it('keeps account flexible until overridden and gives per-column floors', () => {
    expect(accountColumnMinWidth('actions')).toBe(104);
    expect(accountColumnMinWidth('pick')).toBe(44);
    expect(accountColumnMinWidth('usage')).toBe(56);
    expect(hasActiveFlexColumn(keys, {})).toBe(true);
    expect(hasActiveFlexColumn(keys, { account: 240 })).toBe(false);
    const flexWidths = resolvedColumnWidths(keys, {}, defaults, 1200);
    expect(flexWidths.account).toBeUndefined();
    expect(flexWidths.usage).toBe(150);
    expect(tableLayoutStyle(keys, {}, defaults, 1200).width).toBeUndefined();
    expect(tableMinWidthOf(keys, {}, defaults)).toBe(44 + 220 + 150 + 176);
  });

  it('fills container surplus into usage without bloating actions, and avoids last-dragged rebound', () => {
    const allFixed: Record<string, number> = { pick: 44, account: 200, usage: 150, actions: 176 };
    const total = 200 + 150 + 176 + 44; // 570
    const widths = resolvedColumnWidths(keys, allFixed, defaults, 1000);
    expect(widths.usage).toBe(150 + (1000 - total));
    expect(widths.actions).toBe(176);
    expect(tableLayoutStyle(keys, allFixed, defaults, 1000)).toEqual({ minWidth: '1000px', width: '1000px' });

    // Dragging usage narrower must not hand the surplus straight back to usage (rebound).
    const draggedNarrow = { ...allFixed, usage: 80 };
    const noRebound = resolvedColumnWidths(keys, draggedNarrow, defaults, 1000, 'usage');
    expect(noRebound.usage).toBe(80);
    expect(noRebound.account).toBe(200 + (1000 - (44 + 200 + 80 + 176)));
  });

  it('syncs live layout into DOM cols and restores flex width on double-click reset', () => {
    const table = document.createElement('table');
    table.innerHTML = `<colgroup>${keys.map(k => `<col data-col="${k}">`).join('')}</colgroup>`;
    document.body.appendChild(table);
    try {
      const overrides = { account: 120, usage: 150, actions: 176, pick: 44 };
      syncTableLayoutToDom(table, keys, overrides, defaults, 1000);
      expect(table.querySelector<HTMLElement>('col[data-col="account"]')!.style.width).toBe('120px');
      expect(table.style.width).toBe('1000px');
      syncTableLayoutToDom(table, keys, {}, defaults, 1000);
      expect(table.querySelector<HTMLElement>('col[data-col="account"]')!.style.width).toBe('');
      expect(table.style.width).toBe('');
      expect(table.style.minWidth).toBe(`${tableMinWidthOf(keys, {}, defaults)}px`);
    } finally {
      table.remove();
    }
  });
});

describe('hasActiveWindowCountdown (A2A v3.7.5 sliding reset placeholder)', () => {
  const ref = 1_800_000_000_000;
  it('hides full-quota sliding placeholder resets but keeps real countdowns', () => {
    expect(hasActiveWindowCountdown({ unlimited: true, resetsAtMs: ref + 1000, remainingPercent: 50 }, ref)).toBe(false);
    expect(hasActiveWindowCountdown({ resetsAtMs: ref + 3600_000, remainingPercent: 40 }, ref)).toBe(true);
    // Full 100% with placeholder resetsAt == fetchedAt + 7d -> not an active countdown
    expect(hasActiveWindowCountdown({
      resetsAtMs: ref + 7 * 86_400_000, remainingPercent: 100, windowSeconds: 7 * 86400,
    }, ref)).toBe(false);
    // Full 100% but real reset sooner than full period (beyond 2min tolerance) -> active
    expect(hasActiveWindowCountdown({
      resetsAtMs: ref + 3 * 86_400_000, remainingPercent: 100, windowSeconds: 7 * 86400,
    }, ref)).toBe(true);
    expect(hasActiveWindowCountdown({
      resetsAtMs: ref + 7 * 86_400_000, remainingPercent: 100, countdownActive: true,
    }, ref)).toBe(true);
    expect(hasActiveWindowCountdown({
      resetsAtMs: ref + 2 * 3_600_000, remainingPercent: 100, windowCode: '5h',
    }, ref)).toBe(true);
  });
});

describe('connectionSync', () => {
  it('detects equal count maps and coalesces concurrent loads', async () => {
    expect(sameConnectionCounts(new Map([['a', 1]]), new Map([['a', 1]]))).toBe(true);
    expect(sameConnectionCounts(new Map([['a', 1]]), new Map([['a', 2]]))).toBe(false);
    expect(sameConnectionCounts(null, new Map())).toBe(false);

    const coalesce = createConnectionCoalescer<string>();
    let resolveLoad!: (v: string) => void;
    const load = vi.fn(() => new Promise<string>(r => { resolveLoad = r; }));
    const callerA = new AbortController();
    const p1 = coalesce(load, callerA.signal);
    const p2 = coalesce(load, new AbortController().signal);
    expect(load).toHaveBeenCalledTimes(1);

    // Cancelling one subscriber does not abort the shared request for the other
    callerA.abort();
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
    resolveLoad('ok');
    await expect(p2).resolves.toBe('ok');
  });

  it('aborts underlying load when every subscriber cancels', async () => {
    const coalesce = createConnectionCoalescer<string>();
    let underlyingSignal!: AbortSignal;
    const load = vi.fn((sig: AbortSignal) => {
      underlyingSignal = sig;
      return new Promise<string>(() => {});
    });
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = coalesce(load, c1.signal);
    const p2 = coalesce(load, c2.signal);
    c1.abort();
    c2.abort();
    expect(underlyingSignal.aborted).toBe(true);
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
    await expect(p2).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('modelPaneLogic (A2A v3.7.5 models pane helpers)', () => {
  it('merges case-insensitively and splits manual input on newlines/commas', () => {
    expect(normalizeModelKey('  GPT-4o ')).toBe('gpt-4o');
    expect(mergeUniqueModelIds(['gpt-4o'], ['GPT-4O', 'claude-3.7', ''])).toEqual(['gpt-4o', 'claude-3.7']);
    expect(splitModelIdsText(' a, b，c\n d ')).toEqual(['a', 'b', 'c', 'd']);
  });

  it('tracks staged enable/disable changes and drops no-op reverts', () => {
    const model = { id: 'm1', enabled: true };
    const staged = toggleModelChange({}, model, false);
    expect(staged).toEqual({ m1: false });
    expect(effectiveModelEnabled(model, staged)).toBe(false);
    const reverted = toggleModelChange(staged, model, true);
    expect(reverted).toEqual({});
    expect(effectiveModelEnabled(model, reverted)).toBe(true);
  });
});

describe('sanitizeColumnItems cache self-heal', () => {
  it('clamps narrow overrides to column floor and strips redundant default widths', () => {
    const items = [
      { key: 'actions', width: 80, visible: true, align: 'right' as const },
      { key: 'usage', width: 150, visible: true, align: 'center' as const },
      { key: 'account', width: 240, visible: true, align: 'left' as const },
      { key: 'proxy', visible: true, align: 'center' as const },
    ];
    const clean = sanitizeColumnItems(items);
    expect(clean[0].width).toBe(104);
    expect(clean[1].width).toBeUndefined();
    expect(clean[2].width).toBe(240);
    expect(clean[3].width).toBeUndefined();
  });
});
