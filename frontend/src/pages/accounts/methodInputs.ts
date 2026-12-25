import type { LoginMethodInfo, LoginMethodPrompt, LoginPromptValues } from './types';

export function promptValue(prompt: LoginMethodPrompt, values: LoginPromptValues): string {
  if (Object.prototype.hasOwnProperty.call(values, prompt.key)) return values[prompt.key] ?? '';
  if (prompt.secret) return '';
  return prompt.default ?? (!prompt.optional ? prompt.options?.[0]?.value : undefined) ?? '';
}

/** Only active controllers can reveal children; unresolved/cyclic conditions never reveal fields. */
export function visiblePrompts(method: LoginMethodInfo, values: LoginPromptValues): LoginMethodPrompt[] {
  const prompts = method.prompts ?? [];
  const declared = new Map(prompts.map(prompt => [prompt.key, prompt]));
  const memo = new Map<string, boolean>();
  const visible = (prompt: LoginMethodPrompt, visiting: Set<string>): boolean => {
    const cached = memo.get(prompt.key);
    if (cached !== undefined) return cached;
    if (visiting.has(prompt.key)) return false;
    const condition = prompt.when;
    if (!condition) return true;
    const control = declared.get(condition.key);
    visiting.add(prompt.key);
    const active = !!control && visible(control, visiting) && (
      condition.op === 'eq'
        ? promptValue(control, values) === condition.value
        : condition.op === 'neq'
          ? promptValue(control, values) !== condition.value
          : false
    );
    visiting.delete(prompt.key);
    memo.set(prompt.key, active);
    return active;
  };
  return prompts.filter(prompt => visible(prompt, new Set()));
}

export function changePrompt(method: LoginMethodInfo, values: LoginPromptValues, key: string, value: string): LoginPromptValues {
  const next = { ...values, [key]: value };
  const active = new Set(visiblePrompts(method, next).map(prompt => prompt.key));
  return Object.fromEntries(Object.entries(next).filter(([name]) => active.has(name)));
}

/** Reflect only the declared inputs; Rust uses UTF-8 byte lengths, not JS string length. */
export function methodInputs(method: LoginMethodInfo, values: LoginPromptValues): LoginPromptValues | null {
  const payload: [string, string][] = [];
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const prompt of visiblePrompts(method, values)) {
    const value = promptValue(prompt, values);
    if (!value) {
      if (!prompt.optional) return null;
      continue;
    }
    const length = encoder.encode(value).byteLength;
    bytes += length;
    if (length > 8192 || bytes > 16384 || value.includes('\0')) return null;
    if (prompt.options?.length && !prompt.options.some(option => option.value === value)) return null;
    payload.push([prompt.key, value]);
  }
  return Object.fromEntries(payload);
}
