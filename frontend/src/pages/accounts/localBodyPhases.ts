const projections = [
  ['local_native_chat_winner_bodies','openai_chat_completions_native_winner_body','OpenAI Chat Completions'],
  ['local_native_responses_winner_bodies','openai_responses_native_winner_body','OpenAI Responses'],
  ['local_native_messages_winner_bodies','anthropic_messages_native_winner_body','Anthropic Messages'],
] as const;
export type LocalBodyPhase = {protocol: typeof projections[number][2]; count: number};
/** Each protocol reports only its own downstream response body phase on the instance answering the GET. */
export function readLocalBodyPhases(data:Record<string,unknown>):LocalBodyPhase[] {
  return projections.flatMap(([key,scope,protocol])=>{
    const wire=data[key];
    if (!wire || typeof wire!=='object' || Array.isArray(wire)) return [];
    const p=wire as Record<string,unknown>;
    return p.scope===scope && p.local_instance_only===true && typeof p.count==='number' && Number.isSafeInteger(p.count) && p.count>=0
      ? [{protocol,count:p.count}] : [];
  });
}
