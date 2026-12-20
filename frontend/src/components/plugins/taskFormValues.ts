/**
 * Pure helpers for rendering task plugin manifests as forms and for keeping
 * the secret/plain boundary aligned with the backend task job store:
 *
 * - secret/password fields never carry stored plaintext into the form;
 * - an empty secret input preserves the saved value; clearing explicit keys goes
 *   through `clearSecrets`;
 * - untouched values keep their original JSON types and unrendered keys survive.
 */
import type { TaskPluginAction, TaskPluginField } from '../../api/taskPlugins';

export type TaskFormManifest = {
  sourceKey?: string;
  fields: readonly TaskPluginField[];
  actions: readonly TaskPluginAction[];
  statusFields: readonly { key: string; label: string }[];
};

export const EMPTY_MANIFEST: TaskFormManifest = { fields: [], actions: [], statusFields: [] };

export function isSecretField(field: TaskPluginField): boolean {
  return field.secret === true || field.type === 'password';
}

export function isFieldVisible(
  field: TaskPluginField,
  values: Record<string, unknown>,
  fields: readonly TaskPluginField[],
): boolean {
  if (!field.when) return true;
  const source = fields.find(item => item.key === field.when?.key);
  const raw = values[field.when.key] ?? source?.defaultValue ?? '';
  return String(raw) === field.when.equals;
}

/** Same initial defaults as A2A `defaultValuesForPlugin`; secrets never default. */
export function fieldDefaultValues(fields: readonly TaskPluginField[]): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const field of fields) {
    if (isSecretField(field)) continue;
    if (field.defaultValue !== undefined && field.defaultValue !== null) {
      values[field.key] = field.defaultValue;
    } else if (field.type === 'switch') {
      values[field.key] = false;
    } else if (field.type === 'multiselect') {
      values[field.key] = [];
    } else if (field.type === 'segmented' && field.options?.length) {
      values[field.key] = field.options[0].value;
    }
  }
  return values;
}

/**
 * Start an edit draft from the stored job values: fill declared defaults, keep
 * every stored key (including values not rendered by the current manifest), and
 * defensively drop any stored value whose key the manifest declares secret.
 */
export function draftValuesFromJob(
  fields: readonly TaskPluginField[],
  jobValues: Record<string, unknown>,
): Record<string, unknown> {
  const values = fieldDefaultValues(fields);
  const secretKeys = new Set(fields.filter(isSecretField).map(field => field.key));
  for (const [key, value] of Object.entries(jobValues)) {
    if (secretKeys.has(key)) continue;
    values[key] = value;
  }
  return values;
}

/** Submit values without echoing empty secret drafts; non-secret and unrendered keys pass through verbatim. */
export function submittedValues(
  fields: readonly TaskPluginField[],
  draftValues: Record<string, unknown>,
): Record<string, unknown> {
  const secretKeys = new Set(fields.filter(isSecretField).map(field => field.key));
  const values: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(draftValues)) {
    if (secretKeys.has(key)) {
      if (typeof value === 'string' && value.length > 0) values[key] = value;
      continue;
    }
    values[key] = value;
  }
  return values;
}

export function submittedClearSecrets(
  fields: readonly TaskPluginField[],
  clearSecrets: readonly string[],
): string[] {
  const secretKeys = new Set(fields.filter(isSecretField).map(field => field.key));
  return clearSecrets.filter(key => secretKeys.has(key));
}

export function missingRequiredFields(
  fields: readonly TaskPluginField[],
  values: Record<string, unknown>,
  savedSecrets: Record<string, boolean>,
): TaskPluginField[] {
  return fields.filter(field => {
    if (!field.required) return false;
    if (!isFieldVisible(field, values, fields)) return false;
    const raw = values[field.key] ?? field.defaultValue;
    if (isSecretField(field)) {
      return !savedSecrets[field.key] && !(typeof raw === 'string' && raw.length > 0);
    }
    if (field.type === 'switch') return false;
    if (field.type === 'multiselect') return !(Array.isArray(raw) && raw.length > 0);
    if (typeof raw === 'string') return raw.trim() === '';
    return raw === undefined || raw === null;
  });
}

/** Apply a script-returned `patchForm` without writing secret-field values back into the form. */
export function applyFormPatch(
  fields: readonly TaskPluginField[],
  values: Record<string, unknown>,
  patchForm: Record<string, unknown> | null | undefined,
): Record<string, unknown> | undefined {
  if (!patchForm) return undefined;
  const secretKeys = new Set(fields.filter(isSecretField).map(field => field.key));
  const next = { ...values };
  let changed = false;
  for (const [key, value] of Object.entries(patchForm)) {
    if (secretKeys.has(key)) continue;
    next[key] = value;
    changed = true;
  }
  return changed ? next : undefined;
}

const SAFE_IMAGE_PREFIXES = [
  'data:image/svg+xml;base64,',
  'data:image/png;base64,',
  'data:image/jpeg;base64,',
  'data:image/webp;base64,',
  'data:image/gif;base64,',
];

/** Backend only emits safe data URLs; the view still rejects anything else before binding `src`. */
export function safeImageDataUrl(raw: string | null | undefined): string | undefined {
  if (!raw || raw.length > 2 * 1024 * 1024) return undefined;
  return SAFE_IMAGE_PREFIXES.some(prefix => raw.startsWith(prefix)) ? raw : undefined;
}
