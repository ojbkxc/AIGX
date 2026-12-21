/** Alias comparison matches the router's ASCII case-insensitive lookup.
 * Never normalize upstream model IDs, which are scoped to their source. */
export function routingAliasKey(value: string): string {
  return value.replace(/[A-Z]/g, letter => letter.toLowerCase());
}

export function uniqueRoutingAlias<T>(rows: readonly T[], alias: string, name: (row: T) => string): T | undefined {
  if (!alias) return undefined;
  const key = routingAliasKey(alias);
  let result: T | undefined;
  for (const row of rows) {
    if (routingAliasKey(name(row)) !== key) continue;
    if (result !== undefined) return undefined;
    result = row;
  }
  return result;
}

export function readRoutingAliasParam(params: URLSearchParams): { alias: string; ambiguous: boolean } {
  const values = params.getAll('model');
  if (!values.length) return { alias: '', ambiguous: false };
  const value = values[0] ?? '';
  if (values.length !== 1 || !value || value.length > 256 || value.trim() !== value ||
      [...value].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) {
    return { alias: '', ambiguous: true };
  }
  return { alias: value, ambiguous: false };
}
