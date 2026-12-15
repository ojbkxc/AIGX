import { expect, it } from 'vitest';
import { MAINTENANCE_SETTINGS_PATH, resolveSettingsLocation, SETTINGS_TABS } from './settings-navigation';
import { searchSettings, SETTINGS_SECTIONS } from './settings-search';

const resolve = (query: string) => resolveSettingsLocation(new URLSearchParams(query));

it('preserves old bookmarks for moved panels without phantom primary categories', () => {
  for (const [old, tab, section] of [
    ['notifications', 'general', 'notify'],
    ['timeout', 'gateway', 'timeout'],
    ['network-layer', 'gateway', 'network'],
    ['limit', 'gateway', 'limit'],
    ['regex', 'gateway', 'regex'],
    ['oauth', 'security', 'oauth'],
    ['system', 'about', 'system'],
    ['update', 'about', 'update'],
    ['feedback', 'about', 'feedback'],
  ]) {
    expect(SETTINGS_TABS).not.toContain(old);
    expect(resolve(`tab=${old}`)).toEqual({ tab, section: `settings-sec-${section}` });
  }
  expect(resolve('tab=general&section=settings-sec-email-wl')).toEqual({ tab: 'security', section: 'settings-sec-email-wl' });
});

it('directs former placeholder categories to their actual pages', () => {
  expect(resolve('tab=account').destination).toBe('/profile');
  expect(resolve('tab=providers').destination).toBe('/channels');
  expect(resolve('tab=proxy-pool').destination).toBe('/routing?tab=proxy');
  expect(resolve('tab=scheduled').destination).toBe(MAINTENANCE_SETTINGS_PATH);
  expect(resolve('tab=toString').normalize).toBe(true);
});

it('indexes real destinations and does not offer Cline or ZCode placeholders', () => {
  const search = (q: string) => searchSettings(SETTINGS_SECTIONS, q, (key) => key, (key) => key);
  expect(search('Cline')).toEqual([]);
  expect(search('ZCode')).toEqual([]);
  expect(search('网络代理')[0]?.path).toBe('/routing?tab=proxy');
  expect(search('个人中心')[0]?.path).toBe('/profile');
  expect(search('每日签到')[0]?.id).toBe('settings-sec-checkin');
  expect(search('定时任务')[0]?.id).toBe('settings-sec-maintenance');
  for (const entry of SETTINGS_SECTIONS.filter((e) => !e.path)) expect(SETTINGS_TABS).toContain(entry.tab);
});

it('searches individual control names, product aliases and the moved breaker in both languages', () => {
  const search = (q: string) => searchSettings(SETTINGS_SECTIONS, q, (key) => key, (key) => key);
  for (const q of ['Ｇｏｏｇｌｅ', 'client   secret', '第三方登录', 'OAuth 回调地址']) {
    expect(search(q)[0]?.id).toBe('settings-sec-oauth');
  }
  for (const q of ['支付宝', '微信支付', 'epay 商户']) expect(search(q)[0]?.id).toBe('settings-sec-epay');
  for (const q of ['运营方所在地', 'Singapore', '隐私政策']) expect(search(q)[0]?.id).toBe('settings-sec-legal');
  expect(search('签到次数')[0]?.id).toBe('settings-sec-checkin');
  for (const q of ['熔断', '断路器', 'circuit breaker']) expect(search(q)[0]?.path).toBe('/routing#routing-base-strategy');
  expect(search('客户端识别')[0]?.id).toBe('settings-sec-clientid');
  expect(search('private-credential-that-is-not-a-field')).toEqual([]);
});
