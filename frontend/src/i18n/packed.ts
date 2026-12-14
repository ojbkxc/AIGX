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
