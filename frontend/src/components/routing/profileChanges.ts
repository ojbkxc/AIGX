import { PROFILE_FIELDS, type RoutingGroup, type RoutingProfiles } from '../../types/routing-profile';

const groupFields = ['name', 'model', 'strategy', 'sticky', 'priority', 'members'] as const;

type Change = {
  scope: 'global' | 'model' | 'group' | 'balance';
  name: string;
  id: string;
  kind: 'added' | 'removed' | 'updated';
  fields: string[];
  returnsToInheritance: boolean;
};

// JSON object order is not a change; array order (especially group members) may matter.
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, val]) => val != null);
    return Object.fromEntries(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, val]) => [key, normalize(val)]));
  }
  return value ?? null;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

export function profileChanges(before: RoutingProfiles, after: RoutingProfiles) {
  const rows: Change[] = [];
  function add<K extends string>(
    scope: Change['scope'], name: string, id: string,
    left: Partial<Record<K, unknown>> | undefined,
    right: Partial<Record<K, unknown>> | undefined, keys: readonly K[],
  ) {
    const fields = keys.filter((key) => !same(left?.[key], right?.[key]));
    if (left && right && !fields.length) return;
    rows.push({
      scope, name, id,
      kind: !left ? 'added' : !right ? 'removed' : 'updated',
      fields,
      returnsToInheritance: Boolean(left && right && keys.some((key) => left[key] != null && right[key] == null)),
    });
  }
  add('global', '', '', before.global, after.global, PROFILE_FIELDS);
  add('balance', '', '', { provider_balance_order: before.provider_balance_order },
    { provider_balance_order: after.provider_balance_order }, ['provider_balance_order']);
  for (const id of new Set([...Object.keys(before.models), ...Object.keys(after.models)])) {
    const model = (models: RoutingProfiles['models']) => Object.prototype.hasOwnProperty.call(models, id) ? models[id] : undefined;
    add('model', id, id, model(before.models), model(after.models), PROFILE_FIELDS);
  }
  const groups = (items: RoutingGroup[]) => new Map(items.map((group) => [group.id, group]));
  const oldGroups = groups(before.groups);
  const newGroups = groups(after.groups);
  for (const id of new Set([...oldGroups.keys(), ...newGroups.keys()])) {
    add('group', newGroups.get(id)?.name || oldGroups.get(id)?.name || id, id, oldGroups.get(id), newGroups.get(id), groupFields);
  }
  const global = rows.some((row) => row.scope === 'global' || row.scope === 'balance');
  const removedGroups = rows.filter((row) => row.scope === 'group' && row.kind === 'removed').length;
  const groupBinding = rows.some((row) => row.scope === 'model' && row.fields.includes('default_group')
    && Boolean(before.models[row.id]?.default_group || after.models[row.id]?.default_group));
  const inheritance = groupBinding || rows.some((row) => row.returnsToInheritance
    || (row.scope === 'model' && row.kind === 'removed' && row.fields.length > 0));
  // The editor doesn't reorder groups, but a prior revision can differ only in order.
  const groupOrder = !same(before.groups.map((g) => g.id).filter((id) => newGroups.has(id)),
    after.groups.map((g) => g.id).filter((id) => oldGroups.has(id)));
  return { rows, global, removedGroups, inheritance, groupOrder, needsConfirm: global || removedGroups > 0 || inheritance || groupOrder };
}

export function sameRoutingProfiles(before: RoutingProfiles | null, after: RoutingProfiles | undefined): boolean {
  return Boolean(before && after && same(before, after));
}
