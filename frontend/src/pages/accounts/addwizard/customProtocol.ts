import type { CustomProviderDraft } from './builtinSubmit';

export type A2AProtocolId =
  | 'chat_completions'
  | 'responses'
  | 'anthropic'
  | 'gemini'
  | 'images'
  | 'images_edits'
  | 'embeddings'
  | 'rerank'
  | 'decisions'
  | 'systemone'
  | 'tts'
  | 'gemini_tts';

export type ProtocolSpec = {
  id: A2AProtocolId;
  label: string;
  channelType: CustomProviderDraft['channelType'];
  endpointSuffix: string;
};

export const A2A_PROTOCOLS: ProtocolSpec[] = [
  { id: 'chat_completions', label: 'OpenAI Chat Completions', channelType: 'openai_compatible', endpointSuffix: '/chat/completions' },
  { id: 'responses', label: 'OpenAI Responses', channelType: 'openai_compatible', endpointSuffix: '/responses' },
  { id: 'anthropic', label: 'Anthropic Messages', channelType: 'anthropic', endpointSuffix: '/v1/messages' },
  { id: 'gemini', label: 'Google Gemini', channelType: 'gemini', endpointSuffix: '/models/{model}:generateContent' },
  { id: 'images', label: 'Images Generations', channelType: 'openai_compatible', endpointSuffix: '/images/generations' },
  { id: 'images_edits', label: 'Images Edits', channelType: 'openai_compatible', endpointSuffix: '/images/edits' },
  { id: 'embeddings', label: 'Embeddings', channelType: 'openai_compatible', endpointSuffix: '/embeddings' },
  { id: 'rerank', label: 'Rerank', channelType: 'openai_compatible', endpointSuffix: '/rerank' },
  { id: 'decisions', label: 'Decisions', channelType: 'openai_compatible', endpointSuffix: '/decisions' },
  { id: 'systemone', label: 'System One', channelType: 'openai_compatible', endpointSuffix: '/systemone' },
  { id: 'tts', label: 'Speech (TTS)', channelType: 'openai_compatible', endpointSuffix: '/audio/speech' },
  { id: 'gemini_tts', label: 'Gemini Speech (TTS)', channelType: 'gemini', endpointSuffix: '/models/{model}:generateContent' },
];

export function protocolSpecOf(id: string | undefined): ProtocolSpec {
  return A2A_PROTOCOLS.find(p => p.id === id) ?? A2A_PROTOCOLS[0];
}

export function defaultProtocolForChannelType(type: CustomProviderDraft['channelType']): A2AProtocolId {
  if (type === 'anthropic') return 'anthropic';
  if (type === 'gemini') return 'gemini';
  return 'chat_completions';
}

const TRAILING_PATTERNS = [
  /\/v1\/chat\/completions\/?$/i,
  /\/chat\/completions\/?$/i,
  /\/v1\/responses\/?$/i,
  /\/responses\/?$/i,
  /\/v1\/messages\/?$/i,
  /\/messages\/?$/i,
  /\/v1beta\/models\/?$/i,
  /\/v1\/models\/?$/i,
  /\/images\/generations\/?$/i,
  /\/images\/edits\/?$/i,
  /\/embeddings\/?$/i,
  /\/rerank\/?$/i,
  /\/audio\/speech\/?$/i,
];

export function detectTrailingEndpoint(baseUrl: string): string | null {
  const trimmed = baseUrl.trim();
  for (const pat of TRAILING_PATTERNS) {
    const m = pat.exec(trimmed);
    if (m) return m[0];
  }
  return null;
}

export function stripTrailingEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  for (const pat of TRAILING_PATTERNS) {
    if (pat.test(trimmed)) return trimmed.replace(pat, '').replace(/\/+$/, '');
  }
  return trimmed.replace(/\/+$/, '');
}

export function previewCustomEndpointUrl(baseUrl: string, protocol: A2AProtocolId): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (!clean) return '';
  const spec = protocolSpecOf(protocol);
  if (spec.id === 'anthropic' && clean.endsWith('/v1')) {
    return `${clean}/messages`;
  }
  return `${clean}${spec.endpointSuffix}`;
}
