// The authenticated model list describes the selected gateway model, not a
// similarly named model in a provider catalog. Missing data means no override.
const CHAT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export function chatReasoningLevels(model: string, declaration: unknown): string[] {
  if (!Array.isArray(declaration)) return [];
  return CHAT_LEVELS.filter((level) =>
    (level !== 'xhigh' && level !== 'max' || model === 'gpt-6.3-astra') && declaration.includes(level),
  );
}

export function chatReasoningValue(levels: readonly string[] | undefined, selected: string | null): string | null {
  return selected && levels?.includes(selected) ? selected : null;
}
