import type { PluginSource, TrustedKey } from '../../api/pluginCenter';

// The registry compares key IDs case-sensitively and returns 32-byte public keys in hex.
export function parseSourceKeys(input: string): TrustedKey[] | null {
  const keys: TrustedKey[] = [];
  const ids = new Set<string>();
  for (const raw of input.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const match = /^([a-zA-Z0-9._-]{1,64})(?:\s*[:=]\s*|\s+)(\S+)$/.exec(line);
    if (!match || keys.length === 8 || ids.has(match[1])) return null;
    const [, keyId, material] = match;
    let hex: string;
    if (/^[0-9a-f]{64}$/i.test(material)) {
      hex = material.toLowerCase();
    } else {
      if (!/^[a-zA-Z0-9+/]{43}=?$/.test(material)) return null;
      const bytes = atob(material);
      if (bytes.length !== 32 || btoa(bytes).replace(/=$/, '') !== material.replace(/=$/, '')) return null;
      hex = Array.from(bytes, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
    }
    keys.push({ key_id: keyId, public_key: hex });
    ids.add(keyId);
  }
  return keys;
}

export type SourcePolicy = Pick<PluginSource, 'id' | 'url' | 'signature_format' | 'trusted_keys'>;

export function sameSourcePolicy(current: PluginSource, expected: SourcePolicy): boolean {
  if (current.id !== expected.id || current.url !== expected.url
    || (current.signature_format ?? 'detached_zip_sha256') !== (expected.signature_format ?? 'detached_zip_sha256')
    || !Array.isArray(current.trusted_keys) || current.trusted_keys.length !== expected.trusted_keys.length) return false;
  const saved = new Map(current.trusted_keys.map((key) => [key.key_id, key.public_key]));
  return saved.size === expected.trusted_keys.length
    && expected.trusted_keys.every((key) => saved.get(key.key_id) === key.public_key);
}

export function matchesSourceSnapshot(result: PluginSource, source: PluginSource): boolean {
  return sameSourcePolicy(result, source) && result.revision === source.revision
    && result.snapshot?.source_revision === source.revision;
}
