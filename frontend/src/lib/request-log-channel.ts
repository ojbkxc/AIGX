/** Interpret recorded routing evidence without promoting a hint or attempt to a final route. */
export interface LoggedChannelEvidence {
  channel_id?: string;
  channel_name?: string;
  provider?: string;
  selected_channel?: string;
  status_code?: number;
  cache_hit?: boolean;
  attempt_details_truncated?: number;
  attempt_details?: ReadonlyArray<{
    channelId?: string;
    channelName?: string;
    provider?: string;
    status?: number | null;
    error?: string | null;
  }>;
}

const value = (s: string | undefined) => s?.trim() || undefined;
const isSuccess = (code?: number | null) => typeof code === 'number' && code >= 200 && code < 300;

export function loggedChannelAttribution(log: LoggedChannelEvidence) {
  const recorded = {
    id: value(log.channel_id),
    name: value(log.channel_name),
    provider: value(log.provider),
  };
  if (log.cache_hit === true) return { kind: 'cache' as const, channel: undefined };
  const selected = value(log.selected_channel);
  const attempts = Array.isArray(log.attempt_details) ? log.attempt_details : [];
  const last = attempts[attempts.length - 1];
  if (selected && isSuccess(log.status_code) && !(log.attempt_details_truncated ?? 0)) {
    const confirmed = last && value(last.channelId) === selected && isSuccess(last.status) ? last : undefined;
    if (confirmed || (attempts.length === 0 && recorded.id === selected)) {
      return {
        kind: 'final' as const,
        channel: recorded.id === selected ? recorded : {
          id: selected, name: value(confirmed?.channelName), provider: value(confirmed?.provider),
        },
      };
    }
  }
  const lastId = value(last?.channelId);
  if (lastId && ((typeof last?.status === 'number' && last.status >= 400) || last?.error?.trim())) {
    return {
      kind: 'failed_attempt' as const,
      channel: { id: lastId, name: value(last?.channelName) ?? (recorded.id === lastId ? recorded.name : undefined),
        provider: value(last?.provider) ?? (recorded.id === lastId ? recorded.provider : undefined) },
    };
  }
  if (recorded.id || recorded.name || recorded.provider || selected) {
    return { kind: 'unconfirmed' as const, channel: recorded };
  }
  return { kind: 'empty' as const, channel: undefined };
}
