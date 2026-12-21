/** The visible categories and their stable query values. */
export const SETTINGS_TABS = ['general', 'display', 'gateway', 'security', 'epay', 'data', 'about'] as const;
export type SettingsTab = typeof SETTINGS_TABS[number];

export const MAINTENANCE_SECTION = 'settings-sec-maintenance';
export const MAINTENANCE_SETTINGS_PATH = `/settings?tab=about&section=${MAINTENANCE_SECTION}`;

const internalAliases: Record<string, { tab: SettingsTab; section: string }> = {
  notifications: { tab: 'general', section: 'settings-sec-notify' },
  network: { tab: 'gateway', section: 'settings-sec-network' },
  'network-layer': { tab: 'gateway', section: 'settings-sec-network' },
  timeout: { tab: 'gateway', section: 'settings-sec-timeout' },
  limit: { tab: 'gateway', section: 'settings-sec-limit' },
  regex: { tab: 'gateway', section: 'settings-sec-regex' },
  oauth: { tab: 'security', section: 'settings-sec-oauth' },
  feedback: { tab: 'about', section: 'settings-sec-feedback' },
  system: { tab: 'about', section: 'settings-sec-system' },
  update: { tab: 'about', section: 'settings-sec-update' },
};

const externalAliases: Record<string, string> = {
  account: '/profile',
  providers: '/channels',
  'proxy-pool': '/routing?tab=proxy',
  billing: '/products?tab=billing',
  // 定时任务已独立成页（A2A 侧栏「诊断 → 定时任务」）；旧 ?tab=scheduled 书签随之改道
  scheduled: '/scheduled-tasks',
};

export function resolveSettingsLocation(params: URLSearchParams): {
  tab: SettingsTab;
  section: string | null;
  destination?: string;
  normalize?: boolean;
} {
  const key = params.get('tab') ?? 'general';
  const section = params.get('section');
  if (Object.prototype.hasOwnProperty.call(externalAliases, key)) {
    return { tab: 'general', section: null, destination: externalAliases[key] };
  }
  if (Object.prototype.hasOwnProperty.call(internalAliases, key)) {
    const alias = internalAliases[key];
    return { tab: alias.tab, section: section || alias.section };
  }
  if (key === 'general' && section === 'settings-sec-email-wl') return { tab: 'security', section };
  if ((SETTINGS_TABS as readonly string[]).includes(key)) return { tab: key as SettingsTab, section };
  return { tab: 'general', section, normalize: true };
}
