export type LanguageResources = Record<string, string>;
export type PackedLanguageResources = [identityKeys: string[], translatedEntries: [string, string][]];

/** Exact encoding: no inference from call sites or assumptions about keys. */
export function packLanguageResources(bundle: LanguageResources): PackedLanguageResources {
  const identityKeys: string[] = [];
  const translatedEntries: [string, string][] = [];
  for (const [key, value] of Object.entries(bundle)) {
    if (key === value) identityKeys.push(key);
    else translatedEntries.push([key, value]);
  }
  return [identityKeys, translatedEntries];
}

export function unpackLanguageResources([identityKeys, translatedEntries]: PackedLanguageResources): LanguageResources {
  const bundle: LanguageResources = Object.create(null);
  for (const key of identityKeys) bundle[key] = key;
  for (const [key, value] of translatedEntries) bundle[key] = value;
  return bundle;
}

export type ColumnLanguageResources = [
  identityKeys: string[],
  translatedKeys: string[],
  translatedValues: string[],
];

/**
 * Keep the exact same dictionary in one lazy chunk. Keeping the source keys
 * together and their English values together lets compression reuse more
 * text within its sliding window than alternating both languages.
 */
export function packLanguageColumns(bundle: LanguageResources): ColumnLanguageResources {
  const identityKeys: string[] = [];
  const translatedKeys: string[] = [];
  const translatedValues: string[] = [];
  for (const [key, value] of Object.entries(bundle)) {
    if (key === value) identityKeys.push(key);
    else {
      translatedKeys.push(key);
      translatedValues.push(value);
    }
  }
  return [identityKeys, translatedKeys, translatedValues];
}

export function unpackLanguageColumns(
  [identityKeys, translatedKeys, translatedValues]: ColumnLanguageResources,
): LanguageResources {
  const bundle: LanguageResources = Object.create(null);
  for (const key of identityKeys) bundle[key] = key;
  for (let i = 0; i < translatedKeys.length; i += 1) bundle[translatedKeys[i]] = translatedValues[i];
  return bundle;
}
