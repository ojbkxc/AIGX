import { IMAGE_PROMPT_LIMIT } from './image-prompt-history';

export const IMAGE_HISTORY_DB = 'aigx-image-history-v1';
const STORE = 'accounts';
export const MAX_HISTORY_IMAGES = 5;
export const MAX_HISTORY_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_HISTORY_TOTAL_BYTES = 12 * 1024 * 1024;

const MIME_EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' } as const;

export interface LocalImageEntry {
  id: string;
  createdAt: number;
  blob: Blob;
  prompt?: string;
}

export function historyImageExtension(blob: Blob): string | undefined {
  return Object.prototype.hasOwnProperty.call(MIME_EXTENSIONS, blob.type)
    ? MIME_EXTENSIONS[blob.type as keyof typeof MIME_EXTENSIONS]
    : undefined;
}

export function canArchiveImage(blob: Blob): boolean {
  return Boolean(historyImageExtension(blob)) && blob.size > 0 && blob.size <= MAX_HISTORY_IMAGE_BYTES;
}

/** Known credentials and URLs are never eligible, even when saving the prompt is explicit. */
export function archivableImagePrompt(prompt: string, secrets: readonly string[] = []): string | undefined {
  const value = prompt.trim();
  if (!value || value.length > IMAGE_PROMPT_LIMIT || secrets.some((secret) => secret && value.includes(secret))) return undefined;
  if (/(?:\b(?:https?:\/\/|www\.|data:|blob:|bearer\s+)|\b(?:sk|rk|pk)[_-][\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b(?:api[_ -]?key|token|password|secret|signature|x-amz-signature|sig)\s*[:=]|(?:^|\s)\/\/\S)/i.test(value)) return undefined;
  return value;
}

function localEntry(value: unknown): LocalImageEntry | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !/^[a-z0-9-]{1,80}$/i.test(row.id)
    || !Number.isSafeInteger(row.createdAt) || typeof row.createdAt !== 'number' || row.createdAt < 0 || row.createdAt > 8_640_000_000_000_000
    || !(row.blob instanceof Blob) || !canArchiveImage(row.blob)) return null;
  const prompt = typeof row.prompt === 'string' ? archivableImagePrompt(row.prompt) : undefined;
  // Whitelist fields; alternate object shapes, keys, provider links and raw responses are not written back.
  return { id: row.id, createdAt: row.createdAt, blob: row.blob, ...(prompt ? { prompt } : {}) };
}

export function limitImageHistory(value: unknown): LocalImageEntry[] {
  if (!Array.isArray(value)) return [];
  const rows: LocalImageEntry[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  for (const item of value) {
    const row = localEntry(item);
    if (!row || seen.has(row.id)) continue;
    if (rows.length >= MAX_HISTORY_IMAGES || bytes + row.blob.size > MAX_HISTORY_TOTAL_BYTES) break;
    rows.push(row);
    seen.add(row.id);
    bytes += row.blob.size;
  }
  return rows;
}

function openHistory(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(IMAGE_HISTORY_DB, 1);
    let cancelled = false;
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onerror = () => reject(new Error('Image history could not open'));
    request.onblocked = () => {
      cancelled = true;
      reject(new Error('Image history is blocked'));
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      if (cancelled) db.close();
      else resolve(db);
    };
  });
}

async function accessHistory(owner: string, isCurrent: () => boolean,
  update?: (rows: LocalImageEntry[]) => LocalImageEntry[]): Promise<LocalImageEntry[]> {
  if (!owner || !isCurrent()) throw new Error('Image history owner is unavailable');
  const db = await openHistory();
  try {
    return await new Promise((resolve, reject) => {
      let next: LocalImageEntry[] = [];
      const tx = db.transaction(STORE, update ? 'readwrite' : 'readonly');
      const store = tx.objectStore(STORE);
      const request = store.get(owner);
      tx.oncomplete = () => resolve(next);
      tx.onabort = () => reject(new Error('Image history transaction did not complete'));
      request.onsuccess = () => {
        if (!isCurrent()) { tx.abort(); return; }
        try {
          const current = limitImageHistory(request.result);
          next = update ? limitImageHistory(update(current)) : current;
          if (!update) return;
          if (next.length) store.put(next, owner);
          else store.delete(owner);
        } catch { tx.abort(); }
      };
    });
  } finally { db.close(); }
}

export function readLocalImages(owner: string, isCurrent: () => boolean): Promise<LocalImageEntry[]> {
  return accessHistory(owner, isCurrent);
}

export function addLocalImage(owner: string, entry: LocalImageEntry, isCurrent: () => boolean): Promise<LocalImageEntry[]> {
  if (!localEntry(entry)) return Promise.reject(new Error('Image is not archivable'));
  return accessHistory(owner, isCurrent, (rows) => [entry, ...rows.filter((row) => row.id !== entry.id)]);
}

export function removeLocalImage(owner: string, id: string, isCurrent: () => boolean): Promise<LocalImageEntry[]> {
  return accessHistory(owner, isCurrent, (rows) => rows.filter((row) => row.id !== id));
}

export function clearLocalImages(owner: string, isCurrent: () => boolean): Promise<LocalImageEntry[]> {
  return accessHistory(owner, isCurrent, () => []);
}
