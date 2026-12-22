// Navigation only: the native channel editor owns protocol settings and credentials.
export const NATIVE_CHANNEL_LIST = '/channels?tab=providers';
export const NATIVE_CHANNEL_TEMPLATE = NATIVE_CHANNEL_LIST + '&intent=choose-template';

export function opensChannelTemplate(params: URLSearchParams): boolean {
  // Never interpret a channel id, arbitrary preset, secret or action from the URL.
  return params.getAll('tab').length === 1 && params.get('tab') === 'providers' &&
    params.getAll('intent').length === 1 && params.get('intent') === 'choose-template' &&
    [...params.keys()].every(key => key === 'tab' || key === 'intent');
}
