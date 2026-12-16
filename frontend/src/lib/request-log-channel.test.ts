import { describe, expect, it } from 'vitest';
import { loggedChannelAttribution } from './request-log-channel';

describe('request log channel evidence', () => {
  it('labels the failed 1214-style record instead of promoting its channel', () => {
    const log = { status_code: 404, channel_id: 'runcomputer', channel_name: 'runcomputer',
      selected_channel: 'runcomputer', attempt_details: [{ channelId: 'runcomputer', status: 404 }] };
    expect(loggedChannelAttribution(log)).toMatchObject({ kind: 'failed_attempt', channel: { id: 'runcomputer' } });
    expect(loggedChannelAttribution({ ...log, attempt_details: [] }).kind).toBe('unconfirmed');
  });

  it('does not regard a recorded channel without final evidence as a success', () => {
    expect(loggedChannelAttribution({ status_code: 200, channel_id: 'hint' }).kind).toBe('unconfirmed');
    expect(loggedChannelAttribution({ status_code: 503 }).kind).toBe('empty');
  });

  it('confirms a recorded successful selection and never attaches a different channel name', () => {
    const log = { status_code: 200, selected_channel: 'actual', channel_id: 'hint', channel_name: 'misleading',
      attempt_details: [{ channelId: 'actual', channelName: 'actual-name', status: 200 }] };
    expect(loggedChannelAttribution(log)).toEqual({
      kind: 'final', channel: { id: 'actual', name: 'actual-name', provider: undefined },
    });
    expect(loggedChannelAttribution({ status_code: 201, selected_channel: 'actual', channel_id: 'actual' }).kind)
      .toBe('final');
  });

  it('uses the administrative export contract instead of old fields when supplied', () => {
    const legacy = { status_code: 200, channel_id: 'old', selected_channel: 'old' };
    expect(loggedChannelAttribution({ ...legacy, route_attribution: { status: 'unknown' } }).kind)
      .toBe('unconfirmed');
    expect(loggedChannelAttribution({ ...legacy, route_attribution: {
      status: 'confirmed', final_channel_id: 'actual', final_channel_name: 'final provider',
    } })).toMatchObject({ kind: 'final', channel: { id: 'actual', name: 'final provider' } });
    expect(loggedChannelAttribution({ status_code: 404, route_attribution: {
      status: 'attempted_only', logged_channel_id: 'hint',
    } })).toMatchObject({ kind: 'attempted', channel: { id: 'hint' } });
  });

  it('does not attach a historical provider to a cache hit', () => {
    expect(loggedChannelAttribution({ cache_hit: true, status_code: 200, selected_channel: 'old', channel_id: 'old' }))
      .toEqual({ kind: 'cache', channel: undefined });
  });
});
