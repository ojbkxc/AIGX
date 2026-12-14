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
  { id: 'settings-sec-security-monitor', tab: 'security', titleKey: '安全监控' },
  { id: 'settings-sec-ip', tab: 'security', titleKey: 'IP 管理' },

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
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const results: SettingsSearchResult[] = [];
  for (const sec of sections) {
    const title = t(sec.titleKey);
    const description = sec.descKey ? t(sec.descKey) : '';
    const category = categoryLabel(sec.tab);
    const hay = `${title} ${sec.titleKey} ${description} ${sec.descKey ?? ''} ${category} ${sec.aliases?.join(' ') ?? ''}`.toLowerCase();
    if (tokens.every((tok) => hay.includes(tok))) {
      results.push({ id: sec.id, tab: sec.tab, title, description, category, ...(sec.path && { path: sec.path }) });
    }
  }
  return results;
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
