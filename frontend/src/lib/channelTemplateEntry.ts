import { PRESET_PROVIDERS } from './channelPresets';

/** 预置供应渠道模板（供「添加账号」向导的原生入口与分段计数使用）。 */
export { PRESET_PROVIDERS };
// Navigation only: the native channel editor owns protocol settings and credentials.
export const NATIVE_CHANNEL_LIST = '/channels?tab=providers';
export const NATIVE_CHANNEL_TEMPLATE = NATIVE_CHANNEL_LIST + '&intent=choose-template';

export function opensChannelTemplate(params: URLSearchParams): boolean {
  // Never interpret a channel id, arbitrary preset, secret or action from the URL.
  return params.getAll('tab').length === 1 && params.get('tab') === 'providers' &&
    params.getAll('intent').length === 1 && params.get('intent') === 'choose-template' &&
    (params.getAll('preset').length === 0 ||
      (params.getAll('preset').length === 1 && PRESET_PROVIDERS.some(p => p.key === params.get('preset')))) &&
    [...params.keys()].every(key => key === 'tab' || key === 'intent' || key === 'preset');
}

export function channelTemplatePreset(params: URLSearchParams) {
  return opensChannelTemplate(params) ? PRESET_PROVIDERS.find(p => p.key === params.get('preset')) : undefined;
}
