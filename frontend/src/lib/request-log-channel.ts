/** Interpret recorded routing evidence without promoting a hint or attempt to a final route. */
export interface AdminRouteAttribution {
  status?: string;
  final_channel_id?: string;
  final_channel_name?: string;
  final_provider?: string;
  logged_channel_id?: string;
  logged_channel_name?: string;
  logged_provider?: string;
}

export interface LoggedChannelEvidence {
  route_attribution?: AdminRouteAttribution | null;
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
  const evidence = log.route_attribution;
  const recorded = {
    id: value(evidence?.logged_channel_id ?? log.channel_id),
    name: value(evidence?.logged_channel_name ?? log.channel_name),
    provider: value(evidence?.logged_provider ?? log.provider),
  };
  if (log.cache_hit === true || evidence?.status === 'local_cache') {
    return { kind: 'cache' as const, channel: undefined };
  }
  const finalId = value(evidence?.final_channel_id);
  if (evidence?.status === 'confirmed' && finalId) {
    return { kind: 'final' as const, channel: {
      id: finalId, name: value(evidence.final_channel_name), provider: value(evidence.final_provider),
    } };
  }
  const selected = value(log.selected_channel);
  const attempts = Array.isArray(log.attempt_details) ? log.attempt_details : [];
  const last = attempts[attempts.length - 1];
  if (!evidence && selected && isSuccess(log.status_code) && !(log.attempt_details_truncated ?? 0)) {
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
  if (evidence?.status === 'attempted_only') {
    return { kind: 'attempted' as const, channel: recorded };
  }
  if (recorded.id || recorded.name || recorded.provider || selected) {
    return { kind: 'unconfirmed' as const, channel: recorded };
  }
  return { kind: 'empty' as const, channel: undefined };
}
