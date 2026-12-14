/** Read the same device-local collection as /prompts. This never writes it. */
export interface PersonalPrompt { name: string; content: string; tags: string[] }

export function loadPersonalPrompts(): PersonalPrompt[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem('aigx_prompts') ?? '[]');
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((item: unknown) => {
      if (!item || typeof item !== 'object') return [];
      const p = item as Record<string, unknown>;
      if ((p.enabled !== true && p.enabled != null) ||
          typeof p.name !== 'string' || !p.name.trim() ||
          typeof p.content !== 'string' || !p.content.trim()) return [];
      return [{
        name: p.name.trim(), content: p.content,
        tags: Array.isArray(p.tags) ? p.tags.filter((v): v is string => typeof v === 'string') : [],
        updatedAt: typeof p.updated_at === 'number' ? p.updated_at : 0,
      }];
    }).sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}
