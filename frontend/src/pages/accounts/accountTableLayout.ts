import type { CSSProperties } from 'react';

/**
 * 账号表列宽与布局（对齐 A2A v3.7.5 `accounts-columns.ts` 的增量逻辑，适配 AIGX 列设置模型）。
 *
 * A2A 语义：
 * - 通用下限 56px，操作列下限 104px（选择列按自身默认 44px 锁底），并允许按行内实际按钮宽兜底；
 * - 仍有未覆盖的弹性列时保持弹性，只给 table minWidth；所有可见列均为定宽且合计窄于容器时，
 *   把富余宽度交给内容列（余额 → 账号 → 其他非操作/非勾选列）铺满容器，避免右侧空白或操作列大片留白；
 * - 弹性列被拖动后即视为定宽覆盖，双击把手删覆盖即恢复弹性。
 */

export const GENERIC_COLUMN_MIN_WIDTH = 56;
export const FLEX_FALLBACK_WIDTH = 220;

export const ACCOUNT_COLUMN_MIN_WIDTHS: Record<string, number> = {
  pick: 44,
  actions: 104,
};

export function accountColumnMinWidth(key: string): number {
  return ACCOUNT_COLUMN_MIN_WIDTHS[key] ?? GENERIC_COLUMN_MIN_WIDTH;
}

export function hasActiveFlexColumn(
  visibleKeys: readonly string[],
  overrides: Record<string, number>,
  flexKeys: ReadonlySet<string> = new Set(['account']),
): boolean {
  return visibleKeys.some(key => flexKeys.has(key) && overrides[key] === undefined);
}

function pickFillerKey(visibleKeys: readonly string[], lastDraggedKey = ''): string {
  if (!visibleKeys.length) return '';
  if (visibleKeys.includes('usage') && lastDraggedKey !== 'usage') return 'usage';
  if (visibleKeys.includes('account') && lastDraggedKey !== 'account') return 'account';
  for (let i = visibleKeys.length - 1; i >= 0; i--) {
    const key = visibleKeys[i];
    if (key !== 'actions' && key !== 'pick' && key !== lastDraggedKey) return key;
  }
  for (let i = visibleKeys.length - 1; i >= 0; i--) {
    const key = visibleKeys[i];
    if (key !== 'actions' && key !== 'pick') return key;
  }
  return visibleKeys[visibleKeys.length - 1];
}

export function tableMinWidthOf(
  visibleKeys: readonly string[],
  overrides: Record<string, number>,
  defaultWidths: Record<string, number | undefined>,
): number {
  let total = 0;
  for (const key of visibleKeys) {
    const w = overrides[key] ?? defaultWidths[key];
    total += w !== undefined ? Math.max(accountColumnMinWidth(key), w) : FLEX_FALLBACK_WIDTH;
  }
  return total;
}

/**
 * 计算落到 `<col>` 上的像素宽：弹性列未被覆盖且容器富余时不给 `account` 定宽（返回 undefined）；
 * 所有可见列定宽时把富余空间补给内容列。
 */
export function resolvedColumnWidths(
  visibleKeys: readonly string[],
  overrides: Record<string, number>,
  defaultWidths: Record<string, number | undefined>,
  containerWidth = 0,
  lastDraggedKey = '',
  flexKeys: ReadonlySet<string> = new Set(['account']),
): Record<string, number | undefined> {
  const widths: Record<string, number | undefined> = {};
  for (const key of visibleKeys) {
    const w = overrides[key] ?? defaultWidths[key];
    widths[key] = w !== undefined ? Math.max(accountColumnMinWidth(key), w) : undefined;
  }
  if (hasActiveFlexColumn(visibleKeys, overrides, flexKeys) || !visibleKeys.length || containerWidth <= 0) {
    return widths;
  }
  let sum = 0;
  for (const key of visibleKeys) sum += widths[key] ?? FLEX_FALLBACK_WIDTH;
  const extra = Math.round(containerWidth) - sum;
  if (extra <= 0) return widths;
  const filler = pickFillerKey(visibleKeys, lastDraggedKey);
  widths[filler] = (widths[filler] ?? accountColumnMinWidth(filler)) + extra;
  return widths;
}

export function tableLayoutStyle(
  visibleKeys: readonly string[],
  overrides: Record<string, number>,
  defaultWidths: Record<string, number | undefined>,
  containerWidth = 0,
  flexKeys: ReadonlySet<string> = new Set(['account']),
): CSSProperties {
  const min = tableMinWidthOf(visibleKeys, overrides, defaultWidths);
  const viewport = Math.round(containerWidth || 0);
  if (hasActiveFlexColumn(visibleKeys, overrides, flexKeys)) {
    return { minWidth: `${min}px` } as CSSProperties;
  }
  const target = Math.max(min, viewport);
  return { minWidth: `${target}px`, width: `${target}px` } as CSSProperties;
}

/** 直接按当前 overrides 写 DOM（拖动中调用，避免 React 状态写入延迟导致的跳变）。 */
export function syncTableLayoutToDom(
  table: HTMLTableElement | null,
  visibleKeys: readonly string[],
  overrides: Record<string, number>,
  defaultWidths: Record<string, number | undefined>,
  containerWidth = 0,
  lastDraggedKey = '',
): void {
  if (!table) return;
  const widths = resolvedColumnWidths(visibleKeys, overrides, defaultWidths, containerWidth, lastDraggedKey);
  for (const key of visibleKeys) {
    const col = table.querySelector<HTMLElement>(`colgroup col[data-col="${key}"]`);
    if (!col) continue;
    if (widths[key] !== undefined) col.style.width = `${widths[key]}px`;
    else col.style.removeProperty('width');
  }
  const layout = tableLayoutStyle(visibleKeys, overrides, defaultWidths, containerWidth);
  table.style.minWidth = String(layout.minWidth ?? '');
  if (layout.width) table.style.width = String(layout.width);
  else table.style.removeProperty('width');
}

/** 操作列按当前行内按钮实测宽度+间距+内边距算下限，避免把撑满的格宽当最小宽导致拖不窄。 */
export function measuredActionsMinWidth(table: Element | null): number {
  const floor = accountColumnMinWidth('actions');
  if (!table) return floor;
  let maxNeeded = floor;
  const cells = table.querySelectorAll('tbody td.cell-actions');
  const limit = Math.min(cells.length, 30);
  for (let i = 0; i < limit; i++) {
    const td = cells[i] as HTMLElement;
    const actions = (td.querySelector('.pa-row-actions') ?? td.firstElementChild) as HTMLElement | null;
    if (!actions) continue;
    const children = Array.from(actions.children) as HTMLElement[];
    if (!children.length) continue;
    const actionsStyle = typeof getComputedStyle === 'function' ? getComputedStyle(actions) : null;
    const gap = actionsStyle ? (parseFloat(actionsStyle.columnGap || actionsStyle.gap) || 4) : 4;
    let buttonsWidth = 0;
    for (const child of children) {
      buttonsWidth += Math.max(child.getBoundingClientRect().width, child.scrollWidth || 0);
    }
    if (buttonsWidth <= 0) continue;
    const tdStyle = typeof getComputedStyle === 'function' ? getComputedStyle(td) : null;
    const pad = tdStyle ? (parseFloat(tdStyle.paddingLeft) || 0) + (parseFloat(tdStyle.paddingRight) || 0) : 16;
    maxNeeded = Math.max(maxNeeded, Math.ceil(buttonsWidth + Math.max(0, children.length - 1) * gap + pad + 2));
  }
  return maxNeeded;
}
