/** Do not conflate a failed model request with an account with no configured models. */
export function chatModelIssue(loading: boolean, failed: boolean, count: number): 'empty' | 'failed' | null {
  if (loading || count > 0) return null;
  return failed ? 'failed' : 'empty';
}

/** A suggestion is editable and never overwrites or sends an existing draft. */
export function insertSuggestion(draft: string, text: string): string {
  if (!text.trim() || draft === text || draft.endsWith('\n\n' + text)) return draft;
  return draft.trim() ? draft + '\n\n' + text : text;
}
