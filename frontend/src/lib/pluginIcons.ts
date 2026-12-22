import { providerIconUrl } from './providerIcons';

// Exact identities in the pinned A2A v3.7.4 native and Magpie catalogs.
// Never infer a brand from a display name, URL, or a substring (e.g. "not-gemini").
const catalogProviders = new Map<string, string>([
  ['agent2api-collector-antigravity', 'antigravity'],
  ['agent2api-collector-cline', 'cline'],
  ['agent2api-collector-codex', 'codex-subscription'],
  ['agent2api-collector-gemini-cli', 'gemini-cli'],
  ['agent2api-collector-kimi-cli', 'kimi'],
  // OpenCode Go and Zen bundle the identical, unlabelled OpenCode mark.
  ['agent2api-collector-opencode', 'opencode-go'],
  ['agent2api-task-newapi-login-checkin', 'newapi'],
  ['@magpie-community/opencode-atomcode-auth', 'atomcode'],
  ['@magpie-community/opencode-gemini-web-auth', 'gemini-color'],
  ['@magpie-community/opencode-kiro-auth', 'kiro'],
  ['@magpie-community/opencode-raccoon-auth', 'raccoon'],
  ['@magpie-community/opencode-workbuddy-auth', 'workbuddy'],
  ['magpie-gemini-app', 'gemini-color'],
  ['magpie-deepseekweb2api', 'deepseek-web'],
  ['gemini', 'gemini-color'],
  ['gemini-app', 'gemini-color'],
  ['gemini-web', 'gemini-color'],
]);

function exactUrl(pluginId: string): string | null {
  const id = pluginId.trim().toLowerCase();
  if (id === 'agent2api-collector-claude-code' || id === 'claude-code' || id === 'claude') {
    return '/model-icons/claude.svg';
  }
  return providerIconUrl(catalogProviders.get(id) ?? id);
}

/** A catalog may declare providers; never pick one arbitrarily from a multi-brand package. */
export function pluginIconUrl(pluginId: string, providerIds?: readonly string[] | null): string | null {
  const direct = exactUrl(pluginId);
  if (direct || !providerIds?.length) return direct;
  const first = exactUrl(providerIds[0]);
  return first && providerIds.every((id) => exactUrl(id) === first) ? first : null;
}
