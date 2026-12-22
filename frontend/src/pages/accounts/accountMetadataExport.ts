import type { Account } from './types';

// The visible list is derived from the validated, authorized list response. Never resolve
// selected IDs against another cache, and never serialize a whole account or nested object.
export function accountMetadata(visible: readonly Account[], selected: ReadonlySet<string>) {
  return visible.filter(a => selected.has(a.id)).map(a => ({
    id: a.id, label: a.label ?? null, group: a.group ?? null, provider: a.provider,
    source_plugin: a.source_lock.id, source_version: a.source_lock.version,
    source_target: a.source_lock.target, catalog_sha256: a.source_lock.catalog_sha256,
    archive_sha256: a.source_lock.archive_sha256, archive_bytes: a.source_lock.archive_bytes,
    credential_present: a.credential.present, created_at_ms: a.created_at_ms, updated_at_ms: a.updated_at_ms,
  }));
}

export function downloadAccountMetadata(visible: readonly Account[], selected: ReadonlySet<string>) {
  const accounts = accountMetadata(visible, selected);
  if (!accounts.length) return;
  const data = JSON.stringify({ format: 'aigx.account-metadata.v1', accounts }, null, 2);
  const url = URL.createObjectURL(new Blob([data], { type: 'application/json;charset=utf-8' }));
  const link = document.createElement('a');
  try {
    link.href = url;
    link.download = 'aigx-account-metadata.json';
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
