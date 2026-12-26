import { CONFIG_INDEX, ROUTING_BASE_STRATEGY_PATH } from './config-index';
import { MAINTENANCE_SECTION } from './settings-navigation';

/**
 * AIGX · 设置页页内搜索索引与跳转工具。
 *
 * 背景（对齐 A2A settings-search）：设置项分布在多个分类里，管理员按
 * 记忆去「系统设置」找某一项，往往先落到一个不含它的 Tab。这里维护一张
 * 「区块 id + 标题 + 描述 + 所属 Tab」的本地表，并在 Settings.tsx 的渲染处
 * 给对应区块打上 id 锚点——搜索框据此过滤、点击据此切 Tab 并滚动高亮。
 *
 * 索引不是另一份与 UI 脱节的清单：每条的 titleKey 就是该区块在 Settings.tsx
 * （或其挂载的 Panel）里 `<h2>` 的原文，id 与渲染处一一对应。
 */

/** 设置区块的搜索条目（title/description 为中文原文 key，经 t() 翻译后展示） */
export interface SettingsSection {
  /** 渲染处锚点 id（Settings.tsx 对应区块根节点） */
  id: string;
  /** 所属分类 Tab（点击结果时先切到该 Tab 再滚动） */
  tab: string;
  /** 区块标题（对应区块 `<h2>` 文案） */
  titleKey: string;
  /** 可选补充描述 / 关键词（用于提高命中率） */
  descKey?: string;
  /** Previous labels remain searchable without appearing as current UI labels. */
  aliases?: readonly string[];
  /** Direct destinations are outside Settings; internal entries use the anchor above. */
  path?: string;
}

/**
 * 设置区块索引表。
 *
 * 顺序按分类在左栏出现的顺序排列；同一分类内按页面自上而下的渲染顺序。
 * 新增区块时同步在 Settings.tsx 的渲染处补 `id`。
 */
export const SETTINGS_SECTIONS: SettingsSection[] = [
  // 账户 / 通知
  { id: 'settings-sec-account', tab: 'general', titleKey: '个人中心', descKey: '账户资料、密码与登录态在「个人中心」管理。', path: '/profile' },
  { id: 'settings-sec-providers', tab: 'gateway', titleKey: '供应渠道', descKey: '渠道、密钥和模型映射都在「供应渠道」管理。', aliases: ['供应商', '提供商', '供应商渠道', 'Provider', 'Upstream'], path: '/channels' },
  { id: 'settings-link-routing-breaker', tab: 'gateway', titleKey: '断路器', descKey: '基础策略', path: ROUTING_BASE_STRATEGY_PATH },
  { id: 'settings-sec-proxy-pool', tab: 'gateway', titleKey: '网络代理', descKey: '在「路由网络」管理网络代理与代理池。', path: '/routing?tab=proxy' },

  // 通用
  { id: 'settings-sec-overview', tab: 'general', titleKey: '配置总览' },
  { id: 'settings-sec-limits', tab: 'general', titleKey: '使用限额' },
  { id: 'settings-sec-fx', tab: 'general', titleKey: '汇率与计价' },
  { id: 'settings-sec-branding', tab: 'general', titleKey: '品牌' },
  { id: 'settings-sec-legal', tab: 'general', titleKey: '公开条款和隐私政策' },
  { id: 'settings-sec-checkin', tab: 'general', titleKey: '每日签到' },
  { id: 'settings-sec-notify', tab: 'general', titleKey: '通知' },

  // 显示
  { id: 'settings-sec-theme', tab: 'display', titleKey: '主题' },
  { id: 'settings-sec-language', tab: 'display', titleKey: '语言' },

  // 网关
  { id: 'settings-sec-gateway', tab: 'gateway', titleKey: '网关' },
  { id: 'settings-sec-usage-schedule', tab: 'gateway', titleKey: '余额查询调度', descKey: '全局控制各账号余额自动查询的节奏：活跃补查、空闲降频、禁用策略与同出口错峰。' },
  { id: 'settings-sec-network', tab: 'gateway', titleKey: '网络层' },
  { id: 'settings-sec-sanitize', tab: 'gateway', titleKey: '指纹脱敏' },
  { id: 'settings-sec-clientid', tab: 'gateway', titleKey: '客户端识别' },
  { id: 'settings-sec-guardrail', tab: 'gateway', titleKey: '内容护栏' },
  { id: 'settings-sec-prompt', tab: 'gateway', titleKey: '系统提示词' },
  { id: 'settings-sec-prompt-rules', tab: 'gateway', titleKey: '系统提示词规则' },
  { id: 'settings-sec-webtools', tab: 'gateway', titleKey: '网页工具调用' },
  { id: 'settings-sec-debug', tab: 'gateway', titleKey: '调试模式（上游原始报文）' },
  { id: 'settings-sec-clientcompat', tab: 'gateway', titleKey: '客户端兼容' },
  { id: 'settings-sec-queue', tab: 'gateway', titleKey: '排队等待' },
  { id: 'settings-sec-imagecompress', tab: 'gateway', titleKey: '图片压缩' },
  { id: 'settings-sec-modelmeta', tab: 'gateway', titleKey: 'models.dev 模型元数据' },
  { id: 'settings-sec-bodylimit', tab: 'gateway', titleKey: '请求体大小上限' },

  // 请求与流量
  { id: 'settings-sec-timeout', tab: 'gateway', titleKey: '请求超时' },
  { id: 'settings-sec-limit', tab: 'gateway', titleKey: '限流配置' },

  // 安全
  { id: 'settings-sec-security-policy', tab: 'security', titleKey: '安全策略' },
  { id: 'settings-sec-admin-account', tab: 'security', titleKey: '管理员账号', descKey: '查看或修改管理员账号名；修改账号名需校验当前密码，成功后其他设备会话失效、当前会话保留' },
  { id: 'settings-sec-ip-blacklist', tab: 'security', titleKey: 'IP 黑名单与防爆破', descKey: '连续登录失败自动封禁来源 IP（支持递增封禁、拦截范围与手动封禁/解封）' },
  { id: 'settings-sec-security-monitor', tab: 'security', titleKey: '安全监控' },
  { id: 'settings-sec-ip', tab: 'security', titleKey: 'IP 管理' },
  { id: 'settings-sec-quota-api', tab: 'security', titleKey: '额度快照只读接口', descKey: '允许持有有效网关 API Key 的外部客户端只读查询本地缓存的提供商剩余额度（GET /v1/quota）' },

  // OAuth / 易支付
  { id: 'settings-sec-oauth', tab: 'security', titleKey: 'OAuth 登录' },
  { id: 'settings-sec-email-wl', tab: 'security', titleKey: '邮箱白名单' },
  { id: 'settings-sec-epay', tab: 'epay', titleKey: '易支付' },
  { id: 'settings-link-ratios', tab: 'epay', titleKey: '定价倍率', descKey: '批量调整倍率', path: '/products?tab=billing&section=ratios' },

  // 数据
  { id: 'settings-sec-data-mgmt', tab: 'data', titleKey: '数据管理' },
  { id: 'settings-sec-cloudsync', tab: 'data', titleKey: '云同步设置' },
  { id: 'settings-sec-logretention', tab: 'data', titleKey: '日志保留' },

  // 正则 / 反馈 / 版本 / 更新
  { id: 'settings-sec-regex', tab: 'gateway', titleKey: '正则预设' },
  { id: 'settings-sec-feedback', tab: 'about', titleKey: '反馈与需求' },
  { id: 'settings-sec-system', tab: 'about', titleKey: '系统信息' },
  { id: 'settings-sec-update', tab: 'about', titleKey: '更新' },
  { id: MAINTENANCE_SECTION, tab: 'about', titleKey: '自动维护', descKey: '定时任务与执行记录' },
];

/** Public control names and everyday phrases, never user-entered setting values. */
const FIELD_TERMS: Record<string, readonly string[]> = {
  'settings-sec-account': ['改密码', '账户资料', '密码', 'password', 'profile', '头像', '昵称', '头像上传', 'avatar'],
  'settings-sec-providers': ['渠道商', '上游', '供应商', 'api key', 'apikey', '秘钥', '密钥', 'upstream'],
  'settings-link-routing-breaker': ['熔断', '熔断器', '失败重试', 'circuit breaker', 'breaker'],
  'settings-sec-proxy-pool': ['代理池', '代理地址', 'proxy pool', 'SOCKS5', 'HTTP proxy', 'proxy', '出站代理', '代理出口'],
  'settings-sec-branding': ['站点名称', '站点图标', 'Logo', 'Favicon', '品牌名称', 'site name'],
  'settings-sec-legal': ['使用条款', '隐私政策', '运营方所在地', '新加坡', 'terms of use', 'privacy policy', 'operator location', 'Singapore', '用户协议', '服务协议'],
  'settings-sec-checkin': ['签到次数', '签到奖励', '成功调用', '每日签到条件', 'daily check-in', 'check-in rewards', 'checkin'],
  'settings-sec-notify': ['SMTP', '邮件通知', 'Webhook', '邮箱通知', 'email notifications', '提醒', '消息通知'],
  'settings-sec-theme': ['深色模式', '浅色模式', '跟随系统', 'dark mode', 'light mode', '暗色', '黑夜', '外观', '外貌', '皮肤'],
  'settings-sec-language': ['简体中文', 'English', '语言切换', 'locale', 'i18n', '界面语言'],
  'settings-sec-network': ['连接池', 'DNS', '出站代理', 'HTTP 2', 'connection pool', 'http2', 'http/2'],
  'settings-sec-limit': ['RPM', 'TPM', '每分钟请求', '并发数', '速率限制', 'rate limit'],
  'settings-sec-timeout': ['响应头超时', '首包超时', 'TTFT', 'stream timeout', '首字等待'],
  'settings-sec-security-policy': ['验证码', '人机校验', 'ALTCHA', '登录尝试', 'CAPTCHA', '两步验证', '2FA', 'TOTP', '二次验证', '双因素', '两因素'],
  'settings-sec-admin-account': ['改账号', '修改账号', '修改用户名', '用户名', 'username', 'rename', 'account name'],
  'settings-sec-ip-blacklist': ['ip', '黑名单', '防爆破', '封禁', '解封', 'ban', 'unban', 'fail2ban', 'blacklist'],
  'settings-sec-quota-api': ['额度', '配额', 'quota', '/v1/quota', '余额', '只读', 'quota api'],
  'settings-sec-oauth': ['Client ID', 'Client Secret', 'OAuth 回调地址', 'redirect uri', 'redirect URL', 'google', 'github', '第三方登录'],
  'settings-sec-logretention': ['日志清理', '日志天数', '保留天数', 'retention days', '日志保留', 'retention'],
  'settings-sec-cloudsync': ['备份同步', '同步配置', '远程备份', 'WebDAV', 'cloud sync'],
  'settings-sec-update': ['自动更新', '下载更新', '升级', 'auto update', 'check for updates'],
  'settings-sec-guardrail': ['护栏', '敏感内容', 'guardrail', '内容审核'],
  'settings-sec-prompt': ['提示词', 'system prompt', 'prompt'],
  'settings-sec-prompt-rules': ['提示词规则', 'prompt rules', '系统提示词规则'],
  'settings-sec-webtools': ['联网', '搜索工具', '工具调用', 'web tools', 'function calling'],
  'settings-sec-debug': ['debug', '原始报文', '调试模式'],
  'settings-sec-clientid': ['client id', 'clientid', '客户端标识'],
  'settings-sec-clientcompat': ['compat', '客户端兼容'],
  'settings-sec-queue': ['queue', '排队', '并发排队', '等待队列'],
  'settings-sec-imagecompress': ['压缩', '图片压缩', 'image'],
  'settings-sec-modelmeta': ['模型元数据', 'modelmeta', 'models.dev'],
  'settings-sec-bodylimit': ['请求体', '上传大小', 'body limit', 'bodylimit', 'max body'],
  'settings-sec-sanitize': ['脱敏', 'sanitize', '指纹脱敏'],
  'settings-sec-gateway': ['gateway', '网关参数'],
  'settings-sec-ip': ['ip', '白名单', '黑名单', 'ip 白名单', 'ip 黑名单'],
  'settings-sec-security-monitor': ['监控', '告警', '异常告警', 'security monitor'],
  'settings-sec-email-wl': ['邮箱白名单', '域名白名单', '注册限制', '邮箱后缀', '邮箱域名'],
  'settings-sec-epay': ['支付', 'epay', '易支付接口', '支付通道'],
  'settings-sec-fx': ['汇率', 'cny', 'usd', '计价汇率'],
  'settings-sec-limits': ['配额', 'quota', '用户额度', '使用限额'],
  'settings-sec-overview': ['总览', '配置总览', 'overview'],
  'settings-sec-data-mgmt': ['数据', '清空数据', '导出数据'],
  'settings-sec-regex': ['正则', 'regex', '正则表达式'],
  'settings-sec-feedback': ['反馈', '需求', 'issue', 'feedback'],
  'settings-sec-system': ['版本', '系统信息', 'about'],
  'settings-link-ratios': ['倍率', '定价倍率', '价格', '定价'],
  // `cron` 走整词匹配（见 SUBSTRING_UNSAFE_ALIASES），所以必须留在这里当别名。
  [MAINTENANCE_SECTION]: ['维护', '定时任务', 'cron', '自动维护任务'],
};

const configTerms = new Map<string, string[]>();
for (const entry of CONFIG_INDEX) {
  const fields = configTerms.get(entry.path) ?? [];
  configTerms.set(entry.path, [...fields, entry.label, ...entry.aliases]);
}

/**
 * 只按子串命中的别名：调度表达式这类拉丁缩写必须整词匹配，
 * 否则 `cron` 会命中 `micro`/`synchronize` 这类毫不相关的字段名。
 */
const SUBSTRING_UNSAFE_ALIASES = new Set(['cron']);

/** 把别名表切成整词集合（按空格与常见分隔符），供整词匹配判断。 */
const fieldTokens = (aliases: readonly string[]): Set<string> =>
  new Set(aliases.flatMap((alias) => alias.split(/[\s/._:，,、()-]+/)).filter(Boolean));

const normalizeQuery = (value: string) => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');

/** 一条可展示的搜索结果（已翻译文案 + 分类标签） */
export interface SettingsSearchResult {
  id: string;
  tab: string;
  title: string;
  description: string;
  category: string;
  path?: string;
}

/**
 * 把索引条目翻译成可展示结果，并按查询词过滤。
 *
 * - 查询按空白切 token，全部 token 都命中才算匹配（AND）；
 * - 命中范围 = 标题 + 描述 + 分类标签（都小写比较，大小写不敏感）；
 * - 空查询返回空数组（不展示「全部」下拉）。
 *
 * @param t i18next 翻译函数
 * @param categoryLabel 分类 key → 翻译后的分类标签（由调用方按 SETTINGS_CATEGORIES 提供）
 */
export function searchSettings(
  sections: SettingsSection[],
  query: string,
  t: (key: string) => string,
  categoryLabel: (tab: string) => string,
): SettingsSearchResult[] {
  const needle = normalizeQuery(query);
  if (!needle) return [];
  const tokens = needle.split(' ');
  const results: { result: SettingsSearchResult; rank: number }[] = [];
  for (const sec of sections) {
    const title = t(sec.titleKey);
    const description = sec.descKey ? t(sec.descKey) : '';
    const category = categoryLabel(sec.tab);
    const path = sec.path ?? `/settings?tab=${sec.tab}&section=${sec.id}`;
    const titles = [title, sec.titleKey].map(normalizeQuery);
    const aliases = [...(sec.aliases ?? []), ...(configTerms.get(path) ?? []), ...(FIELD_TERMS[sec.id] ?? [])]
      .map(normalizeQuery);
    const hay = [...titles, description, sec.descKey ?? '', category, ...aliases].map(normalizeQuery).join(' ');
    // 短拉丁缩写（cron 这类）必须作为独立词出现，否则会子串命中 micro/synchronize。
    if (!tokens.every((tok) => SUBSTRING_UNSAFE_ALIASES.has(tok)
      ? fieldTokens(aliases).has(tok)
      : hay.includes(tok))) continue;

    // A field alias should beat a broad category, but never an exact visible title.
    const rank = titles.includes(needle) ? 0
      : titles.some((item) => item.includes(needle)) ? 1
        : aliases.includes(needle) ? 2
          : aliases.some((item) => item.includes(needle)) ? 3 : 4;
    results.push({ rank, result: { id: sec.id, tab: sec.tab, title, description, category, ...(sec.path && { path: sec.path }) } });
  }
  return results.sort((a, b) => a.rank - b.rank).map(({ result }) => result);
}

/** 高亮态 class（Settings.css 定义；jumpToSettingSection 挂 1.6s 后移除） */
export const SETTINGS_SEARCH_FLASH_CLASS = 'settings-search-flash';

/**
 * 滚动到指定区块并短暂高亮。
 *
 * 返回是否找到目标（找不到时返回 false，调用方无需再兜底）。
 * scrollIntoView 在 jsdom 等无实现环境里可能不存在——用可选调用保护。
 */
export function jumpToSettingSection(id: string): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.getElementById(id);
  if (!el) return false;
  // The selected result disappears; move keyboard focus to the destination instead of <body>.
  if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
  el.focus({ preventScroll: true });
  if (typeof el.scrollIntoView === 'function') {
    const reduced = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' });
  }
  el.classList.add(SETTINGS_SEARCH_FLASH_CLASS);
  if (typeof window !== 'undefined') {
    window.setTimeout(() => el.classList.remove(SETTINGS_SEARCH_FLASH_CLASS), 1600);
  }
  return true;
}
