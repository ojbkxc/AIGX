// A capability hint is not permission; the trial route also verifies the authenticated catalog.
export function supportsChatTrial(model: string, capabilities: unknown): boolean {
  return model.length > 0 && model.length <= 256 && Array.isArray(capabilities) &&
    capabilities.includes('chat') && !capabilities.some(cap =>
      ['image', 'embedding', 'rerank', 'audio', 'speech', 'transcription'].includes(cap));
}
