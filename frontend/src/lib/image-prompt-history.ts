export const IMAGE_PROMPT_LIMIT = 4000;
export const MAX_SAVED_IMAGE_PROMPTS = 8;
const MAX_STORED_CHARS = MAX_SAVED_IMAGE_PROMPTS * IMAGE_PROMPT_LIMIT * 6 + 1024;
const STORAGE_PREFIX = 'aigx:image-prompts:v1:';

function storageKey(owner: string): string {
  return STORAGE_PREFIX + encodeURIComponent(owner);
}

export function readImagePrompts(storage: Storage, owner: string): string[] {
  try {
    const raw = storage.getItem(storageKey(owner));
    if (!raw || raw.length > MAX_STORED_CHARS) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter(isSavableImagePrompt))].slice(0, MAX_SAVED_IMAGE_PROMPTS);
  } catch {
    return [];
  }
}

export function isSavableImagePrompt(value: unknown): value is string {
  return typeof value === 'string' && value.length <= IMAGE_PROMPT_LIMIT && Boolean(value.trim());
}

export function writeImagePrompts(storage: Storage, owner: string, prompts: readonly string[]): void {
  const key = storageKey(owner);
  const bounded = [...new Set(prompts.filter(isSavableImagePrompt))].slice(0, MAX_SAVED_IMAGE_PROMPTS);
  if (bounded.length) storage.setItem(key, JSON.stringify(bounded));
  else storage.removeItem(key);
}
