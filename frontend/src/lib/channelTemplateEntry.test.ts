import { expect, it } from 'vitest';
import { NATIVE_CHANNEL_LIST, NATIVE_CHANNEL_TEMPLATE, opensChannelTemplate } from './channelTemplateEntry';

it('launches only the empty editor for the dedicated providers/template entry', () => {
  const parse = (path: string) => new URL(path,'https://aigx.invalid').searchParams;
  expect(opensChannelTemplate(parse(NATIVE_CHANNEL_TEMPLATE))).toBe(true);
  for (const path of [NATIVE_CHANNEL_LIST, NATIVE_CHANNEL_TEMPLATE+'&channel_id=foo',
    NATIVE_CHANNEL_TEMPLATE+'&intent=choose-template',NATIVE_CHANNEL_TEMPLATE+'&api_key=example',
    NATIVE_CHANNEL_TEMPLATE+'&tab=health',NATIVE_CHANNEL_TEMPLATE.replace('providers','provider-accounts')])
    expect(opensChannelTemplate(parse(path))).toBe(false);
});
