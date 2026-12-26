/**
 * 添加账号弹窗「模型列表」纯逻辑（对齐 A2A v3.7.5 `add-account-models-pane.tsx` 导出助手）。
 */
export function normalizeModelKey(id: string): string {
  return id.trim().toLowerCase();
}

export function mergeUniqueModelIds(existing: readonly string[], incoming: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...existing, ...incoming]) {
    const id = String(raw ?? '').trim();
    const key = normalizeModelKey(id);
    if (!id || seen.has(key)) continue;
    seen.add(key);
    out.push(id);
  }
  return out;
}

export function splitModelIdsText(text: string): string[] {
  return text.split(/[\n,，]+/).map(item => item.trim()).filter(Boolean);
}

export function effectiveModelEnabled(
  model: { id: string; enabled: boolean },
  changes: Readonly<Record<string, boolean>>,
): boolean {
  return Object.prototype.hasOwnProperty.call(changes, model.id) ? changes[model.id] : model.enabled;
}

/** 计算勾选后新的暂存变更表：与后端真实状态一致的项不存进变更表。 */
export function toggleModelChange(
  prev: Readonly<Record<string, boolean>>,
  model: { id: string; enabled: boolean },
  nextEnabled: boolean,
): Record<string, boolean> {
  const next: Record<string, boolean> = { ...prev };
  if (nextEnabled === model.enabled) delete next[model.id];
  else next[model.id] = nextEnabled;
  return next;
}
