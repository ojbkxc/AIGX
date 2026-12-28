import { useState, useEffect, useLayoutEffect, useMemo, useRef, lazy, Suspense, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { SUPPORTED_LANGS, setLanguage } from '../i18n';
import {
  Monitor, Sun, Moon,
  SlidersHorizontal, Network, ShieldCheck, Info, Database, CreditCard, Search, ChevronDown,
} from 'lucide-react';
import { api } from '../api';
import { useToast } from '../components/Toast';
import { SkeletonList, Switch } from '../components/ui';
import ConfirmDialog from '../components/ConfirmDialog';
import PageHeader from '../components/PageHeader';
import SettingsMobileSaveBar, { type MobileSaveAction } from '../components/SettingsMobileSaveBar';
import CheckinSettingsCard from '../components/CheckinSettingsCard';
import { useThemeMode, applyTheme, type ThemeMode } from '../lib/theme';
import { getZoom, applyZoom, ZOOM_LEVELS } from '../lib/zoom';
import BrandingSettingsPanel from '../components/BrandingSettingsPanel';
import LegalSettingsPanel from '../components/LegalSettingsPanel';
import {
  SETTINGS_SECTIONS,
  searchSettings,
  jumpToSettingSection,
  type SettingsSearchResult,
} from '../lib/settings-search';
import { MAINTENANCE_SECTION, resolveSettingsLocation, type SettingsTab } from '../lib/settings-navigation';
import { scopedSettingsPatch, type NumberRule } from '../lib/settings-form-scope';
import './Settings.css';
import BalanceQuerySchedulePanel from '../components/BalanceQuerySchedulePanel';

const Maintenance = lazy(() => import('./Maintenance'));
const Security = lazy(() => import('./Security'));
const IpManagement = lazy(() => import('./IpManagement'));
const NetworkLayer = lazy(() => import('./NetworkLayer'));
const LogRetention = lazy(() => import('./LogRetention'));
const Notify = lazy(() => import('./Notify'));
const LimitPage = lazy(() => import('./LimitPage'));
const Epay = lazy(() => import('./Epay'));
const UpdatePanel = lazy(() => import('../components/UpdatePanel'));
const GatewayPanel = lazy(() => import('../components/GatewayPanel'));
const SafeguardsSettingsCard = lazy(() => import('../components/SafeguardsSettingsCard'));
const SanitizePanel = lazy(() => import('../components/SanitizePanel'));
const ClientIdPanel = lazy(() => import('../components/ClientIdPanel'));
const GuardrailPanel = lazy(() => import('../components/GuardrailPanel'));
const SecurityPolicyPanel = lazy(() => import('../components/SecurityPolicyPanel'));
const PanelUsernamePanel = lazy(() => import('../components/PanelUsernamePanel'));
const IpBlacklistPanel = lazy(() => import('../components/IpBlacklistPanel'));
const QuotaApiPanel = lazy(() => import('../components/QuotaApiPanel'));
const PromptPanel = lazy(() => import('../components/PromptPanel'));
const PromptRulesPanel = lazy(() => import('../components/PromptRulesPanel'));
const WebToolsPanel = lazy(() => import('../components/WebToolsPanel'));
const DebugTrafficPanel = lazy(() => import('../components/DebugTrafficPanel'));
const ClientCompatPanel = lazy(() => import('../components/ClientCompatPanel'));
const QueuePanel = lazy(() => import('../components/QueuePanel'));
const ModelMetadataPanel = lazy(() => import('../components/ModelMetadataPanel'));
const SystemInfoPanel = lazy(() => import('../components/SystemInfoPanel'));
const DataManagement = lazy(() => import('../components/DataManagement'));
const CloudSyncPanel = lazy(() => import('../components/CloudSyncPanel'));
const ImageCompressPanel = lazy(() => import('../components/ImageCompressPanel'));
const OAuthConfigPanel = lazy(() => import('../components/OAuthConfigPanel'));
const RegexPresetPanel = lazy(() => import('../components/RegexPresetPanel'));
const SettingsOverview = lazy(() => import('../components/SettingsOverview'));

interface LimitsForm {
  daily_limit: string;
  monthly_limit: string;
  threshold: string;
  max_request_body_mb: string;
}

interface DataResponse<T> {
  data?: T;
  success?: boolean;
}

type LimitScope = 'quota' | 'body';

/**
 * 「超时」分类的四个字段（A2A v3.5.1 TIMEOUT_FIELDS 逐项对齐：连接中 / 等待响应 /
 * 流式空闲 / 非流式响应体）。
 *
 * 取值范围跟 **AIGX 后端**走：`settings.rs::handle_update_limits` 对
 * connect 钳在 1..=300、其余三项 1..=600（A2A 是统一 1..=3600）。这里按后端区间
 * 校验并在提示里写明真实上限——写 3600 会被后端静默钳到 600，界面若声称 3600
 * 就是撒谎。
 */
const TIMEOUT_FIELDS: Array<{ field: TimeoutField; labelKey: string; hintKey: string; max: number }> = [
  {
    field: 'connect_timeout_secs',
    labelKey: '连接中超时',
    hintKey: '建立上游 TCP/TLS 连接或代理隧道的最大等待时间（秒），范围 1~300。',
    max: 300,
  },
  {
    field: 'headers_timeout_secs',
    labelKey: '等待响应超时',
    hintKey: '请求发出后等待上游响应头的最大时间（秒），范围 1~600。',
    max: 600,
  },
  {
    field: 'stream_idle_secs',
    labelKey: '流式响应空闲超时',
    hintKey: '流式响应相邻数据之间允许的最大空闲时间（秒），收到新数据后重新计时，范围 1~600。',
    max: 600,
  },
  {
    field: 'body_timeout_secs',
    labelKey: '非流式响应超时',
    hintKey: '读取完整非流式响应体允许的最大时间（秒），范围 1~600。',
    max: 600,
  },
];

type TimeoutField =
  | 'connect_timeout_secs'
  | 'headers_timeout_secs'
  | 'stream_idle_secs'
  | 'body_timeout_secs';

/**
 * 汇率（`GET/PUT /api/pricing/exchange-rates`，扁平对象 `{USD, CNY, ...}`）。
 *
 * A2A v3.5.1 在「设置 → 通用 → 计量单位」里加了计价货币与汇率刷新；AIGX 的
 * 汇率编辑随计费页迁出后**没有任何调用方**（`getExchangeRates` 全库零消费），
 * 等于停在一个配不出来的状态。这里按可落地的子集接回来：USD 是基准（后端
 * 显式忽略写入），只编辑 CNY，写前按后端口径要求正数。
 */
interface ExchangeRatesShape {
  USD?: number;
  CNY?: number;
  [key: string]: unknown;
}

/**
 * 人民币汇率缺省值（1 USD = 7.3 CNY）。
 *
 * 后端对未配置币种回 0；此处仅在**展示层**用 7.3 兜底，让管理员一进来就看到
 * 一个可用默认值、直接保存即可写回，不必先查汇率。`fxSaved` 仍保持空串，
 * 于是保存按钮可点（fxDirty=true），提示仍显示「尚未配置」直到真正保存。
 */
const DEFAULT_FX_RATE_CNY = 7.3;

const THEME_OPTIONS: Array<{ mode: ThemeMode; labelKey: string; hintKey: string; icon: typeof Sun }> = [
  { mode: 'light', labelKey: '浅色模式', hintKey: 'settingsThemeLightHint', icon: Sun },
  { mode: 'dark', labelKey: '深色模式', hintKey: 'settingsThemeDarkHint', icon: Moon },
  { mode: 'system', labelKey: '跟随系统', hintKey: 'settingsThemeSystemHint', icon: Monitor },
];

const LIMIT_FIELDS: Array<{ field: 'daily_limit' | 'monthly_limit' | 'threshold'; labelKey: string; hintKey: string; min?: number; max?: number }> = [
  { field: 'daily_limit', labelKey: '每日 Token 限额', hintKey: '每天允许的最大 Token 数。输入 0 表示不限。', min: 0 },
  { field: 'monthly_limit', labelKey: '每月 Token 限额', hintKey: '每月允许的最大 Token 数。输入 0 表示不限。', min: 0 },
  { field: 'threshold', labelKey: '告警阈值 (%)', hintKey: '触发告警的限额使用百分比（0-100）。', min: 0, max: 100 },
];

/** 设置分类：左栏导航，对齐 Agent2API v3.5.1 settings-model 的 CATEGORIES（顺序逐项一致）。 */
const QUOTA_RULES: readonly NumberRule<keyof LimitsForm>[] = [
  { field: 'daily_limit', min: 0, integer: true },
  { field: 'monthly_limit', min: 0, integer: true },
  { field: 'threshold', min: 0, max: 100, divisor: 100 },
];
const BODY_RULES: readonly NumberRule<keyof LimitsForm>[] = [
  { field: 'max_request_body_mb', min: 1, integer: true },
];
const LIMIT_RULES = { quota: QUOTA_RULES, body: BODY_RULES };

const SETTINGS_CATEGORIES: Array<{ key: SettingsTab; label: string; icon: typeof Sun }> = [
  { key: 'general', label: '通用', icon: SlidersHorizontal },
  { key: 'display', label: '显示', icon: Monitor },
  { key: 'gateway', label: '网关', icon: Network },
  { key: 'security', label: '安全', icon: ShieldCheck },
  { key: 'epay', label: '易支付', icon: CreditCard },
  { key: 'data', label: '数据', icon: Database },
  { key: 'about', label: '关于与更新', icon: Info },
];

/** Deep links open before focus moves. Manual close keeps drafts and loaded data. */
function SettingsDisclosure({ title, focusSection, keepMounted = true, children }: {
  title: string;
  focusSection?: string;
  keepMounted?: boolean;
  children: ReactNode;
}): JSX.Element {
  const disclosure = useRef<HTMLDetailsElement>(null);
  const [visited, setVisited] = useState(Boolean(focusSection));
  useLayoutEffect(() => {
    if (focusSection && disclosure.current) {
      disclosure.current.open = true;
      setVisited(true);
    }
  }, [focusSection]);
  return (
    <details ref={disclosure} className="settings-disclosure" onToggle={(event) => {
      if (event.currentTarget.open || !keepMounted) setVisited(event.currentTarget.open);
    }}>
      <summary><span>{title}</span><ChevronDown size={16} aria-hidden="true" /></summary>
      {visited && <div className="settings-disclosure-body">{children}</div>}
    </details>
  );
}

// Keep typing local so filtering never re-renders the active configuration form.
function SettingsSearch({ onSelect }: { onSelect: (result: SettingsSearchResult) => void }) {
  const { t } = useTranslation();
  // ── 页内搜索（对齐 A2A settings-search）：按标题/描述/分类过滤设置区块，
  //    点击结果切到对应 Tab 并滚动高亮。索引见 lib/settings-search.ts。 ──
  const [searchQuery, setSearchQuery] = useState('');
  const searchResults = useMemo(() => searchSettings(SETTINGS_SECTIONS, searchQuery, t, (tab) => {
    const cat = SETTINGS_CATEGORIES.find((category) => category.key === tab);
    return cat ? t(cat.label) : tab;
  }), [searchQuery, t]);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchResultsRef = useRef<HTMLDivElement>(null);

  const container = useRef<HTMLDivElement>(null);
  const hasQuery = Boolean(searchQuery.trim());

  useEffect(() => {
    if (!hasQuery) return;
    const dismissOutside = (event: Event): void => {
      if (event.target instanceof Node && !container.current?.contains(event.target)) setSearchQuery('');
    };
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('focusin', dismissOutside);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('focusin', dismissOutside);
    };
  }, [hasQuery]);

  const select = (result: SettingsSearchResult): void => {
    setSearchQuery('');
    searchInputRef.current?.blur();
    onSelect(result);
  };

  return (
    <div className="settings-search" ref={container}>
      <div className="settings-search-box">
        <Search size={17} aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="search"
          role="searchbox"
          aria-label={t('搜索设置项')}
          placeholder={t('搜索设置项')}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || !searchQuery.trim()) return;
            if (e.key === 'Escape') {
              e.preventDefault();
              setSearchQuery('');
            } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              const results = searchResultsRef.current?.querySelectorAll<HTMLButtonElement>('button');
              if (!results?.length) return;
              e.preventDefault();
              results[e.key === 'ArrowDown' ? 0 : results.length - 1].focus();
            } else if (e.key === 'Enter' && searchResults[0]) {
              e.preventDefault();
              select(searchResults[0]);
            }
          }}
          autoComplete="off"
          spellCheck={false}
        />
        {searchQuery && (
          <button
            type="button"
            className="settings-search-clear"
            aria-label={t('清除搜索')}
            onClick={() => { setSearchQuery(''); searchInputRef.current?.focus(); }}
          >
            ×
          </button>
        )}
      </div>
      {hasQuery && (
        <div
          ref={searchResultsRef}
          className="settings-search-results"
          role="group"
          aria-label={t('设置项')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              setSearchQuery('');
              searchInputRef.current?.focus();
              return;
            }
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            const items = Array.from(event.currentTarget.querySelectorAll('button'));
            const current = items.findIndex((item) => item === event.target);
            if (current === -1) return;
            event.preventDefault();
            if (event.key === 'ArrowDown') items[(current + 1) % items.length].focus();
            else if (current === 0) searchInputRef.current?.focus();
            else items[current - 1].focus();
          }}
        >
          {searchResults.length === 0 ? (
            <div className="settings-search-empty" role="status">{t('无匹配设置项')}</div>
          ) : (
            <>
              <div className="settings-search-count" role="status">{searchResults.length} {t('个设置项')}</div>
              {searchResults.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  className="settings-search-item"
                  onClick={() => select(r)}
                >
                  <span className="settings-search-item-title">{r.title}</span>
                  <span className="settings-search-item-cat">{r.category}</span>
                  {r.description && (
                    <span className="settings-search-item-desc">{r.description}</span>
                  )}
                </button>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export default function Settings() {
  const [limits, setLimits] = useState<LimitsForm>({
    daily_limit: '',
    monthly_limit: '',
    threshold: '',
    max_request_body_mb: '',
  });
  const [loading, setLoading] = useState(true);
  const [savingScope, setSavingScope] = useState<LimitScope | null>(null);
  const sharedSaving = useRef(false);
  const readSeq = useRef(0);
  const [loadLimitsError, setLoadLimitsError] = useState(false);
  const [savedLimits, setSavedLimits] = useState<LimitsForm | null>(null);
  const [limitMessages, setLimitMessages] = useState<Partial<Record<LimitScope, { text: string; bad: boolean }>>>({});
  const [error, setError] = useState('');
  // 超时四字段（独立保存：改超时不该顺带重提交每日/每月限额）
  const [timeouts, setTimeoutValues] = useState<Record<TimeoutField, string>>({
    connect_timeout_secs: '',
    headers_timeout_secs: '',
    stream_idle_secs: '',
    body_timeout_secs: '',
  });
  const [timeoutSaving, setTimeoutSaving] = useState(false);
  const [timeoutError, setTimeoutError] = useState('');
  const [timeoutSuccess, setTimeoutSuccess] = useState(false);
  const [savedTimeouts, setSavedTimeouts] = useState<Record<TimeoutField, string> | null>(null);
  const addToast = useToast();
  const { t, i18n } = useTranslation();

  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const location = resolveSettingsLocation(searchParams);
  const { tab: activeTab, destination, normalize } = location;
  useEffect(() => {
    if (destination) {
      navigate(destination, { replace: true });
    } else if (normalize) {
      const next = new URLSearchParams(searchParams);
      next.set('tab', 'general');
      setSearchParams(next, { replace: true });
    }
  }, [destination, normalize, searchParams, navigate, setSearchParams]);

  const section = SETTINGS_SECTIONS.find((entry) => !entry.path && entry.tab === activeTab && entry.id === location.section);

  const [jumpTick, setJumpTick] = useState(0);

  const selectSettingsTab = (key: SettingsTab): void => {
    const next = new URLSearchParams(searchParams);
    next.set('tab', key);
    next.delete('section');
    setSearchParams(next, { replace: true });
  };

  const handleSelectSearchResult = (result: SettingsSearchResult): void => {
    if (result.path) {
      navigate(result.path);
      return;
    }
    const next = new URLSearchParams(searchParams);
    next.set('tab', result.tab);
    next.set('section', result.id);
    if (next.toString() !== searchParams.toString()) setSearchParams(next);
    else setJumpTick((n) => n + 1);
  };

  useEffect(() => {
    if (!section || loading) return;
    const frame = window.requestAnimationFrame(() => jumpToSettingSection(section.id));
    return () => window.cancelAnimationFrame(frame);
  }, [section, loading, jumpTick]);

  const openFor = (...ids: string[]): string | undefined =>
    section && ids.includes(section.id) ? `${section.id}:${jumpTick}` : undefined;

  // 界面分区：主题三态（system/light/dark），与登录页/侧边栏切换共享同一份持久化
  const theme = useThemeMode();
  const categoryNav = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = categoryNav.current;
    const item = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!nav || !item) return;
    // 仅滚动分类栏，保留搜索定位后的正文位置。
    const box = nav.getBoundingClientRect();
    const rect = item.getBoundingClientRect();
    if (rect.left < box.left || rect.right > box.right) {
      nav.scrollLeft += rect.left - box.left - (box.width - rect.width) / 2;
    }
    if (rect.top < box.top || rect.bottom > box.bottom) {
      nav.scrollTop += rect.top - box.top - (box.height - rect.height) / 2;
    }
  }, [activeTab, loading, i18n.language]);

  // 界面缩放（80%–130%，localStorage 持久化；对照 Agent2API「设置 → 显示」）
  const [zoom, setZoom] = useState<number>(() => getZoom());

  // ── 邮箱白名单（注册限制：仅允许指定域名后缀的邮箱注册；随 /limits 读写）──
  // 编辑形态是**一个逗号分隔的字符串**（「用 , 隔开代表下一个」），提交时才拆成数组；
  // 逐行增删的编辑器对几个域名来说太啰嗦。
  const [emailWlEnabled, setEmailWlEnabled] = useState(false);
  const [emailWlText, setEmailWlText] = useState('');
  const [emailWlSaved, setEmailWlSaved] = useState<{ enabled: boolean; text: string } | null>(null);
  const [emailWlLoading, setEmailWlLoading] = useState(false);
  const [emailWlSaving, setEmailWlSaving] = useState(false);

  // ── 汇率（USD 基准，CNY 可编辑）──
  const [fxRate, setFxRate] = useState('');
  const [fxSaved, setFxSaved] = useState('');
  const [fxTouched, setFxTouched] = useState(false);
  const [fxLoading, setFxLoading] = useState(false);
  const [fxSaving, setFxSaving] = useState(false);
  const [fxError, setFxError] = useState('');
  // 是否已持久化（后端顶层 configured.CNY；旧后端缺失 → undefined，按值降级判断）。
  const [fxConfigured, setFxConfigured] = useState<boolean | undefined>(undefined);
  // 保存 1:1 汇率的二次确认（USD 视图会与 CNY 同值，需显式确认）。
  const [fxConfirmOne, setFxConfirmOne] = useState(false);

  const selectZoom = (scale: number) => {
    setZoom(scale);
    applyZoom(scale);
  };

  /** 仓库地址（反馈入口跳 GitHub issue 模板用）。 */
  const REPO_URL = 'https://github.com/ojbkxc/AIGX';

  useEffect(() => {
    void loadLimits();
    void loadEmailWhitelist();
    void loadExchangeRate();
    return () => { readSeq.current += 1; };
  }, []);

  /** 读汇率：后端 `data.CNY` 未配置时仍回 7.3 兜底（旧契约），
   *  是否已持久化看顶层 `configured.CNY`（本波后端新增；旧后端缺失按值降级）。 */
  const loadExchangeRate = async (): Promise<void> => {
    setFxLoading(true);
    setFxError('');
    try {
      const res = await api.getExchangeRates();
      const rates = (res?.data ?? {}) as ExchangeRatesShape;
      const configuredMap = (res as { configured?: Record<string, boolean> } | undefined)
        ?.configured;
      const configured =
        configuredMap?.CNY ?? (typeof rates.CNY === 'number' && rates.CNY > 0);
      setFxConfigured(configured);
      // 已配置 → 用真实值；未配置 → 展示后端兜底的 7.3，但 fxSaved 留空串
      // （提示「尚未配置」；保存按钮仍可点，保存即写回后端）。
      const shown =
        typeof rates.CNY === 'number' && rates.CNY > 0
          ? String(rates.CNY)
          : String(DEFAULT_FX_RATE_CNY);
      setFxRate(shown);
      setFxSaved(configured ? shown : '');
      setFxTouched(false);
    } catch (err) {
      setFxError(err instanceof Error ? err.message : String(err));
    } finally {
      setFxLoading(false);
    }
  };

  /** 存汇率：USD 是基准（后端忽略），只提交 CNY；<=0 后端会 400，前端先挡。
   *  1:1 需二次确认（USD 视图会与 CNY 同值，容易误以为汇率没生效）。 */
  const handleSaveExchangeRate = async (): Promise<void> => {
    const raw = fxRate.trim();
    if (raw !== '' && (Number.isNaN(Number(raw)) || Number(raw) <= 0)) {
      setFxError(t('汇率必须是大于 0 的数字'));
      return;
    }
    if (raw !== '' && Number(raw) === 1) {
      setFxConfirmOne(true);
      return;
    }
    await doSaveExchangeRate(raw);
  };

  const doSaveExchangeRate = async (raw: string): Promise<void> => {
    setFxSaving(true);
    setFxError('');
    try {
      await api.updateExchangeRates(raw === '' ? {} : { CNY: Number(raw) });
      // PUT 只回 { data: null }，不携带汇率与 configured —— 回读 GET 拿到
      // canonical 值（含「已持久化 / 兜底」标记），避免保存后提示错状态。
      await loadExchangeRate();
      addToast(t('汇率已保存'));
    } catch (err) {
      setFxError(err instanceof Error ? err.message : String(err));
    } finally {
      setFxSaving(false);
    }
  };
  const fxDirty = fxRate.trim() !== fxSaved.trim();

  // （限流 / 缓存 / 价格同步 / 汇率 的加载与保存已随 顶级「限流」页 与「套餐与兑换码」计费 Tab 迁出，v1.0.93）

  // ── 邮箱白名单（读：email_whitelist_enable + email_whitelist_suffix，随 /limits）──
  // 数组按 `,` / `，` / 换行 / 空白 连成一行展示，用户看到的即「逗号分隔」。
  const loadEmailWhitelist = async () => {
    setEmailWlLoading(true);
    try {
      const res = await api.getLimits();
      const d = res?.data as Record<string, unknown> | undefined;
      const suffix = Array.isArray(d?.email_whitelist_suffix)
        ? (d.email_whitelist_suffix as string[]).map((s) => String(s).trim()).filter((s) => s !== '')
        : [];
      const enabled = Boolean(d?.email_whitelist_enable);
      const text = suffix.join(',');
      setEmailWlEnabled(enabled);
      setEmailWlText(text);
      setEmailWlSaved({ enabled, text });
    } catch {
      // 邮箱白名单未启用或加载失败，静默处理（区块照常渲染，默认关闭）
    } finally {
      setEmailWlLoading(false);
    }
  };

  // 保存：把逗号分隔文本拆成数组（`,` `，` 空白 换行都算分隔符），去空/去重/小写。
  // 域名大小写不敏感，统一小写后再提交，避免 user@163.COM 与白名单对不上。
  const handleEmailWhitelistSave = async () => {
    const seen = new Set<string>();
    const domains: string[] = [];
    for (const raw of emailWlText.split(/[,，\s]+/)) {
      const d = raw.trim().toLowerCase();
      // 容忍用户按习惯写 `@163.com`，去掉前导 @
      const norm = d.replace(/^@+/, '');
      if (norm === '' || seen.has(norm)) continue;
      seen.add(norm);
      domains.push(norm);
    }
    setEmailWlSaving(true);
    setError('');
    try {
      await api.updateLimits({
        email_whitelist_enable: emailWlEnabled,
        email_whitelist_suffix: domains,
      });
      // 回填规范化后的文本，让用户看到最终生效的形态（去重、去 @、小写）
      setEmailWlText(domains.join(','));
      setEmailWlSaved({ enabled: emailWlEnabled, text: domains.join(',') });
      addToast(t('邮箱白名单已保存，下一个注册立即生效'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setEmailWlSaving(false);
    }
  };

  const loadLimits = async () => {
    const seq = ++readSeq.current;
    setLoading(true);
    setLoadLimitsError(false);
    try {
      const res = (await api.getLimits()) as DataResponse<Partial<LimitsForm> & { threshold?: number }>;
      if (seq !== readSeq.current) return;
      const raw = (res?.data ?? res) as Record<string, unknown> | null;
      if (!raw || res?.success === false
        || !['daily_limit', 'monthly_limit', 'threshold'].every((key) => {
          const current = raw[key];
          return typeof current === 'number' && Number.isFinite(current);
        })) {
        throw new Error('Missing limits configuration');
      }
      const value = (key: string): string => raw[key] == null ? '' : String(raw[key]);
      const form = {
        daily_limit: value('daily_limit'),
        monthly_limit: value('monthly_limit'),
        threshold: String(Number((Number(raw.threshold) * 100).toFixed(8))),
        max_request_body_mb: value('max_request_body_mb'),
      };
      const nextTimeouts = Object.fromEntries(TIMEOUT_FIELDS.map(({ field }) => {
        const current = raw[field];
        return [field, typeof current === 'number' && current > 0 ? String(current) : ''];
      })) as Record<TimeoutField, string>;
      setLimits(form);
      setSavedLimits(form);
      setTimeoutValues(nextTimeouts);
      setSavedTimeouts(nextTimeouts);
    } catch {
      if (seq === readSeq.current) setLoadLimitsError(true);
    } finally {
      if (seq === readSeq.current) setLoading(false);
    }
  };

  const saveTimeouts = async (): Promise<void> => {
    if (sharedSaving.current || !savedTimeouts || loadLimitsError) return;
    const submitted = timeouts;
    const result = scopedSettingsPatch(submitted, savedTimeouts,
      TIMEOUT_FIELDS.map(({ field, max }) => ({ field, min: 1, max, integer: true })));
    setTimeoutSuccess(false);
    if (!result.ok) {
      const field = TIMEOUT_FIELDS.find(({ field }) => field === result.field);
      setTimeoutError(t('{{label}}需在 1~{{max}} 秒之间', { label: t(field?.labelKey ?? ''), max: field?.max ?? 600 }));
      return;
    }
    if (!Object.keys(result.data).length) return;
    sharedSaving.current = true;
    setTimeoutSaving(true);
    setTimeoutError('');
    try {
      const res = await api.updateLimits(result.data);
      if (res?.success !== true) throw new Error(t('保存失败，草稿已保留'));
      setSavedTimeouts(submitted);
      setTimeoutSuccess(true);
    } catch {
      setTimeoutError(t('保存失败，草稿已保留'));
    } finally {
      sharedSaving.current = false;
      setTimeoutSaving(false);
    }
  };

  const handleChange = (field: keyof LimitsForm, value: string) => {
    const scope = field === 'max_request_body_mb' ? 'body' : 'quota';
    setLimits((previous) => ({ ...previous, [field]: value }));
    setLimitMessages((previous) => ({ ...previous, [scope]: undefined }));
  };

  const saveLimits = async (scope: LimitScope): Promise<void> => {
    if (sharedSaving.current || !savedLimits || loadLimitsError) return;
    const values = limits;
    const result = scopedSettingsPatch(values, savedLimits, LIMIT_RULES[scope]);
    const message = (text: string, bad: boolean) =>
      setLimitMessages((previous) => ({ ...previous, [scope]: { text, bad } }));
    if (!result.ok) {
      message(t('请填写有效值。限额必须为非负整数，阈值为 0–100%，请求体上限为正整数。'), true);
      return;
    }
    if (!Object.keys(result.data).length) return;
    sharedSaving.current = true;
    setSavingScope(scope);
    setLimitMessages((previous) => ({ ...previous, [scope]: undefined }));
    try {
      const res = await api.updateLimits(result.data);
      if (res?.success !== true) throw new Error(t('保存失败，草稿已保留'));
      setSavedLimits((previous) => previous && {
        ...previous,
        ...Object.fromEntries(LIMIT_RULES[scope].map(({ field }) => [field, values[field]])),
      });
      message(t('设置更新成功'), false);
    } catch {
      message(t('保存失败，草稿已保留'), true);
    } finally {
      sharedSaving.current = false;
      setSavingScope(null);
    }
  };

  const limitsReady = savedLimits !== null && !loadLimitsError;
  const limitActions = (scope: LimitScope) => {
    const dirty = savedLimits !== null && LIMIT_RULES[scope]
      .some(({ field }) => limits[field].trim() !== savedLimits[field].trim());
    const message = limitMessages[scope];
    return (
      <div className="settings-actions settings-save-feedback">
        <button type="button" className="btn btn-primary" onClick={() => void saveLimits(scope)}
          disabled={!limitsReady || !dirty || savingScope !== null || timeoutSaving}>
          {savingScope === scope ? t('保存中...') : t('保存更改')}
        </button>
        {dirty && <span className="form-hint">{t('有未保存的改动')}</span>}
        {message && <span role={message.bad ? 'alert' : 'status'}
          className={message.bad ? 'error-message' : 'form-hint'}>{message.text}</span>}
      </div>
    );
  };

  if (loading || destination) return <SkeletonList rows={6} />;

  // 移动端底部保存栏：仅列出当前确有未保存改动、且按钮本身可保存的项。
  // 不改动任何保存/校验路径，只是把页面上已有的保存按钮镜像到底部固定栏。
  const scopeDirty = (scope: LimitScope): boolean =>
    limitsReady && LIMIT_RULES[scope].some(({ field }) => limits[field].trim() !== savedLimits![field].trim());
  const timeoutDirty = limitsReady && savedTimeouts !== null
    && TIMEOUT_FIELDS.some(({ field }) => timeouts[field].trim() !== savedTimeouts[field].trim());
  const fxMobileDirty = fxTouched && fxDirty;
  const emailWlDirty = emailWlSaved !== null
    && (emailWlEnabled !== emailWlSaved.enabled || emailWlText.trim() !== emailWlSaved.text);
  const mobileSaveActions: MobileSaveAction[] = [];
  if (scopeDirty('quota')) {
    mobileSaveActions.push({
      key: 'quota',
      label: t('保存使用限额'),
      onSave: () => void saveLimits('quota'),
      busy: savingScope === 'quota',
      disabled: !limitsReady || savingScope !== null || timeoutSaving,
    });
  }
  if (timeoutDirty) {
    mobileSaveActions.push({
      key: 'timeout',
      label: t('保存超时'),
      onSave: () => void saveTimeouts(),
      busy: timeoutSaving,
      disabled: !limitsReady || timeoutSaving || savingScope !== null,
    });
  }
  if (scopeDirty('body')) {
    mobileSaveActions.push({
      key: 'body',
      label: t('保存请求体上限'),
      onSave: () => void saveLimits('body'),
      busy: savingScope === 'body',
      disabled: !limitsReady || savingScope !== null || timeoutSaving,
    });
  }
  if (fxMobileDirty) {
    mobileSaveActions.push({
      key: 'fx',
      label: t('保存汇率'),
      onSave: () => void handleSaveExchangeRate(),
      busy: fxSaving,
      disabled: fxSaving || fxLoading || !fxDirty,
    });
  }
  if (emailWlDirty) {
    mobileSaveActions.push({
      key: 'email-whitelist',
      label: t('保存邮箱白名单'),
      onSave: () => void handleEmailWhitelistSave(),
      busy: emailWlSaving,
      disabled: emailWlSaving,
    });
  }

  return (
    <div className={mobileSaveActions.length ? 'settings-page settings-page--dirty' : 'settings-page'}>
      <PageHeader
        title={t('系统设置')}
        subtitle={t('管理站点、网关和安全配置。也可以直接搜索设置项。')}
      />

      {error && <div className="error-message">{error}</div>}
      {loadLimitsError && ['general', 'gateway'].includes(activeTab) && (
        <div className="error-message" role="alert">
          <p>{t('读取配置失败。重新读取前无法保存限额、请求体上限和超时设置。')}</p>
          <button type="button" className="btn btn-outline btn-sm" onClick={() => void loadLimits()}>
            {t('重新读取')}
          </button>
        </div>
      )}

      <SettingsSearch onSelect={handleSelectSearchResult} />

      <div className="settings-layout">
        {/* Seven primary categories; rarely used panels sit behind contextual disclosures. */}
        <nav ref={categoryNav} className="settings-nav" aria-label={t('设置分区')}>
          {SETTINGS_CATEGORIES.map((c) => {
            const Icon = c.icon;
            const active = c.key === activeTab;
            return (
              <button
                key={c.key}
                type="button"
                className={`settings-nav-item ${active ? 'active' : ''}`}
                aria-current={active ? 'page' : undefined}
                onClick={() => selectSettingsTab(c.key)}
              >
                <Icon size={15} />
                <span>{t(c.label)}</span>
              </button>
            );
          })}
        </nav>

        <div className="settings-pane">
      <Suspense fallback={<SkeletonList rows={3} />}>
      {activeTab === 'general' && (
        <>
          <div id="settings-sec-branding"><BrandingSettingsPanel /></div>
          <div id="settings-sec-legal"><LegalSettingsPanel /></div>
          <div id="settings-sec-checkin"><CheckinSettingsCard /></div>
          <SettingsDisclosure title={t('通知')} focusSection={openFor('settings-sec-notify')}>
            <div id="settings-sec-notify"><Notify /></div>
          </SettingsDisclosure>
            <div className="card" id="settings-sec-limits" style={{ marginTop: 16 }}>
              <div className="card-header">
                <h2>{t('使用限额')}</h2>
                <p className="card-subtitle">{t('settingsGeneralHint')}</p>
              </div>
              <div className="card-body">
                <div className="settings-form">
                  {LIMIT_FIELDS.map((f) => (
                    <div key={f.field} className="form-group">
                      <label htmlFor={`settings-${f.field}`}>{t(f.labelKey)}</label>
                      <input
                        className="form-input"
                        type="number"
                        id={`settings-${f.field}`}
                          disabled={!limitsReady}
                        min={f.min}
                        max={f.max}
                        placeholder={t('settingsPlaceholderThreshold')}
                        value={limits[f.field]}
                        onChange={(e) => handleChange(f.field, e.target.value)}
                      />
                      <span className="form-hint">{t(f.hintKey)}</span>
                    </div>
                  ))}
                  {limitActions('quota')}
                </div>
              </div>
            </div>

            {/* 汇率：A2A v3.5.1 的「计量单位」面板里带计价货币与汇率刷新；
                AIGX 侧等价物是 USD→CNY 汇率（后端 USD 为基准、写入忽略 USD）。 */}
          <SettingsDisclosure title={t('汇率与计价')} focusSection={openFor('settings-sec-fx')}>
            <div className="card" id="settings-sec-fx" style={{ marginTop: 16 }}>
              <div className="card-header">
                <h2>{t('汇率与计价')}</h2>
                <p className="card-subtitle">
                  {t('模型价格以人民币（CNY）为基准；这里配置 1 USD 折算多少 CNY，仅用于 USD 视图的展示换算，不参与计费与结算。')}
                </p>
              </div>
              <div className="card-body">
                <div className="settings-form">
                  <div className="form-group" style={{ maxWidth: 320 }}>
                    <label htmlFor="fxCnyRate">{t('人民币汇率（1 USD = ? CNY）')}</label>
                    <input
                      id="fxCnyRate"
                      className="form-input"
                      type="number"
                      min="0"
                      step="0.0001"
                      placeholder={t('未配置')}
                      value={fxRate}
                      disabled={fxLoading || fxSaving}
                      onChange={(e) => { setFxRate(e.target.value); setFxTouched(true); }}
                    />
                    <span className="form-hint">
                      {fxSaved
                        ? fxSaved === '1'
                          ? t('当前为 1:1：USD 视图数值与 CNY 相同（仅展示换算，不影响计费）。')
                          : t('当前生效：1 USD ≈ ¥{{rate}}', { rate: fxSaved })
                        : fxConfigured === false
                          ? t('尚未配置，输入框展示的是默认兜底 7.3；点击保存后生效。')
                          : t('尚未配置，已预填默认 7.3；点击保存后生效。')}
                    </span>
                  </div>
                  {fxError ? (
                    <div className="form-group">
                      <span className="form-hint" style={{ color: 'var(--danger-color, #dc2626)' }}>
                        {fxError}
                      </span>
                    </div>
                  ) : null}
                  <div className="settings-actions">
                    <button
                      className="btn btn-primary"
                      onClick={() => void handleSaveExchangeRate()}
                      disabled={fxSaving || fxLoading || !fxDirty}
                    >
                      {fxSaving ? t('保存中...') : t('保存更改')}
                    </button>
                    <button
                      className="btn btn-secondary"
                      style={{ marginLeft: 8 }}
                      onClick={() => void loadExchangeRate()}
                      disabled={fxLoading || fxSaving}
                    >
                      {t('刷新汇率')}
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* 邮箱白名单（注册限制：仅允许指定域名后缀的邮箱注册；保存后下一个注册立即生效） */}
          </SettingsDisclosure>
          <SettingsDisclosure title={t('配置总览')} focusSection={openFor('settings-sec-overview')}>
            <div id="settings-sec-overview"><SettingsOverview /></div>
          </SettingsDisclosure>
        </>
      )}

      {/* 显示 = 主题 / 缩放 / 语言（纯前端偏好；对照 Agent2API「设置 → 显示」） */}
      {activeTab === 'display' && (
        <>
          <div className="card" id="settings-sec-theme">
            <div className="card-header">
              <h2>{t('界面主题')}</h2>
              <p className="card-subtitle">{t('settingsThemeSubtitle')}</p>
            </div>
            <div className="card-body">
              <div className="theme-options" role="radiogroup" aria-label={t('界面主题')}>
                {THEME_OPTIONS.map((opt) => {
                  const Icon = opt.icon;
                  const active = theme === opt.mode;
                  return (
                    <button
                      key={opt.mode}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={`theme-option ${active ? 'active' : ''}`}
                      onClick={() => applyTheme(opt.mode)}
                    >
                      <span className={`theme-preview theme-preview-${opt.mode}`} aria-hidden="true" />
                      <span className="theme-option-label"><Icon size={16} className="theme-option-icon" />{t(opt.labelKey)}</span>
                      <span className="theme-option-hint">{t(opt.hintKey)}</span>
                    </button>
                  );
                })}
              </div>
              <div className="form-group" style={{ marginTop: 16, maxWidth: 280 }}>
                <label>{t('界面缩放')}</label>
                <select
                  className="form-input"
                  value={String(zoom)}
                  onChange={(e) => selectZoom(Number(e.target.value))}
                >
                  {ZOOM_LEVELS.map((level) => (
                    <option key={level} value={String(level)}>
                      {Math.round(level * 100)}%
                      {level === 1 ? t('（默认）') : ''}
                    </option>
                  ))}
                </select>
                <span className="form-hint">{t('整页等比缩放，保存在本机浏览器。')}</span>
              </div>
            </div>
          </div>

          {/* 语言（A2A 显示分类里的语言设置；侧栏底部切换保留为快捷入口） */}
          <div className="card" id="settings-sec-language" style={{ marginTop: 16 }}>
            <div className="card-header">
              <h2>{t('语言')}</h2>
              <p className="card-subtitle">{t('界面语言，切换后立即生效并保存在本机。')}</p>
            </div>
            <div className="card-body">
              <div className="form-group" style={{ maxWidth: 280 }}>
                <select
                  className="form-input"
                  value={i18n.language || 'zh'}
                  onChange={(e) => setLanguage(e.target.value as (typeof SUPPORTED_LANGS)[number]['code'])}
                >
                  {SUPPORTED_LANGS.map((l) => (
                    <option key={l.code} value={l.code}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>
        </>
      )}

      {/* 反馈与需求（对照 Agent2API「设置 → 反馈与需求」：issue 表单入口 + 工单通道） */}
      {activeTab === 'gateway' && (
        <>
          {/* 网关 = 监听/CORS + 网络层 + 请求侧伪装与兼容开关（原 ops 子标签合流） */}
          <div id="settings-sec-gateway">
            <GatewayPanel />
          </div>
          <div id="settings-sec-safeguards" style={{ marginTop: 16 }}>
            <SafeguardsSettingsCard />
          </div>
          <div id="settings-sec-usage-schedule" style={{ marginTop: 16 }}>
            {/* 余额自动查询全局调度（对照 Agent2API 设置内 usage-schedule 面板） */}
            <BalanceQuerySchedulePanel />
          </div>
          <div id="settings-sec-network" style={{ marginTop: 16 }}>
            <NetworkLayer />
          </div>
          <SettingsDisclosure title={t('请求与流量')} focusSection={openFor('settings-sec-timeout', 'settings-sec-limit', 'settings-sec-queue', 'settings-sec-bodylimit')}>
            <div className="card" id="settings-sec-timeout">
              <div className="card-header">
                <h2>{t('请求超时')}</h2>
                <p className="card-subtitle">
                  {t('数据面转发到上游时的各阶段等待上限。未配置时使用默认值，修改时请输入秒数。')}
                </p>
              </div>
              <div className="card-body">
                <div className="settings-form">
                  {TIMEOUT_FIELDS.map((item) => (
                    <div key={item.field} className="form-group">
                      <label htmlFor={`timeout-${item.field}`}>{t(item.labelKey)}</label>
                      <input
                        id={`timeout-${item.field}`}
                        className="form-input"
                        type="number"
                        disabled={!limitsReady}
                        min={1}
                        max={item.max}
                        placeholder={t('跟随默认')}
                        value={timeouts[item.field]}
                        onChange={(e) => {
                          setTimeoutValues((prev) => ({ ...prev, [item.field]: e.target.value }));
                          setTimeoutError('');
                          setTimeoutSuccess(false);
                        }}
                      />
                      <span className="form-hint">{t(item.hintKey)}</span>
                    </div>
                  ))}
                  {timeoutError ? (
                    <div className="form-group">
                      <span className="form-hint" style={{ color: 'var(--danger-color, #dc2626)' }}>
                        <span role="alert">{timeoutError}</span>
                      </span>
                    </div>
                  ) : null}
                  <div className="settings-actions">
                    <button
                      className="btn btn-primary"
                      onClick={() => void saveTimeouts()}
                      disabled={!limitsReady || timeoutSaving || savingScope !== null || !savedTimeouts || !TIMEOUT_FIELDS.some(({ field }) => timeouts[field].trim() !== savedTimeouts[field].trim())}
                    >
                      {timeoutSaving ? t('保存中...') : t('保存更改')}
                    </button>
                    {timeoutSuccess && <span className="form-hint" role="status">{t('超时设置已保存')}</span>}
                  </div>
                </div>
              </div>
            </div>
            <div id="settings-sec-limit"><LimitPage /></div>
            <div id="settings-sec-queue" style={{ marginTop: 16 }}>
                <QueuePanel />
              </div>
            <div className="card" id="settings-sec-bodylimit" style={{ marginTop: 16 }}>
                <div className="card-header">
                  <h2>{t('请求体大小上限')}</h2>
                  <p className="card-subtitle">{t('数据面入站请求的硬上限，超出直接拒绝，防止超大请求打爆内存。')}</p>
                </div>
                <div className="card-body">
                  <div className="settings-form">
                    <div className="form-group">
                      <label htmlFor="settings-body-limit">{t('请求体大小上限 (MB)')}</label>
                      <input className="form-input" type="number" min="1" id="settings-body-limit" disabled={!limitsReady} placeholder="25" value={limits.max_request_body_mb} onChange={(e) => handleChange('max_request_body_mb', e.target.value)} />
                      <span className="form-hint">{t('数据面接口单次请求体最大大小（含音频上传），超出返回 413，防止超大请求打爆内存。默认 25MB。')}</span>
                    </div>
                    {limitActions('body')}
                  </div>
                </div>
              </div>
          </SettingsDisclosure>
          <SettingsDisclosure title={t('兼容与调试')} focusSection={openFor(
            'settings-sec-sanitize', 'settings-sec-clientid', 'settings-sec-debug', 'settings-sec-clientcompat',
            'settings-sec-imagecompress', 'settings-sec-modelmeta',
          )}>
            <div id="settings-sec-sanitize" style={{ marginTop: 16 }}>
              <SanitizePanel />
            </div>
            <div id="settings-sec-clientid" style={{ marginTop: 16 }}>
              {/* 客户端识别（对照 Agent2API；规则保存后下一个请求生效） */}
              <ClientIdPanel />
            </div>
            <div id="settings-sec-debug" style={{ marginTop: 16 }}>
              <DebugTrafficPanel />
            </div>
            <div id="settings-sec-clientcompat" style={{ marginTop: 16 }}>
              <ClientCompatPanel />
            </div>
            <div id="settings-sec-imagecompress" style={{ marginTop: 16 }}>
              {/* 转发前压缩对话内嵌大图（开关 + 长边/质量/阈值；真正的压缩在后端） */}
              <ImageCompressPanel />
            </div>
            <div id="settings-sec-modelmeta" style={{ marginTop: 16 }}>
              <ModelMetadataPanel />
            </div>

          </SettingsDisclosure>
          <SettingsDisclosure title={t('内容与工具')} focusSection={openFor(
            'settings-sec-guardrail', 'settings-sec-prompt', 'settings-sec-prompt-rules', 'settings-sec-webtools', 'settings-sec-regex',
          )}>
            <div id="settings-sec-guardrail" style={{ marginTop: 16 }}>
              {/* 内容护栏（输入/输出黑名单 + 200 假答复门控；保存即热生效） */}
              <GuardrailPanel />
            </div>
            <div id="settings-sec-prompt" style={{ marginTop: 16 }}>
              <PromptPanel />
            </div>
            <div id="settings-sec-prompt-rules" style={{ marginTop: 16 }}>
              {/* 系统提示词规则引擎（beta.2：按规则匹配决定 system 的处理方式；后端 /api/prompt/rules 未就绪时降级） */}
              <PromptRulesPanel />
            </div>
            <div id="settings-sec-webtools" style={{ marginTop: 16 }}>
              {/* 网页工具调用模拟（beta.2：为声明支持的网页模型转换工具调用；后端 /api/web-tool-emulation 未就绪时降级） */}
              <WebToolsPanel />
            </div>
            <div id="settings-sec-regex"><RegexPresetPanel /></div>
          </SettingsDisclosure>
        </>
      )}


      {/* AI 助手 → 助手页自带设置抽屉（v1.0.93 迁出）；聊天 → /chat 页；报表 → 仪表盘 Tab；
          图片兼容（ImageCompatPanel）→ 路由「特殊请求路由 → 图片兼容」 */}

      {activeTab === 'epay' && (
        <div id="settings-sec-epay"><Epay /></div>
      )}

      {activeTab === 'data' && (
        <>
          {/* 数据 = 存储/备份 + 云同步 + 日志保留（原 ops 的 data / logs 子标签） */}
          <div id="settings-sec-data-mgmt"><DataManagement /></div>
          <div id="settings-sec-cloudsync" style={{ marginTop: 16 }}>
            <CloudSyncPanel />
          </div>
          <div id="settings-sec-logretention" style={{ marginTop: 16 }}>
            <LogRetention />
          </div>
        </>
      )}

      {activeTab === 'about' && (
        <>
          <div id="settings-sec-system"><SystemInfoPanel /></div>
          <div id="settings-sec-update"><UpdatePanel /></div>
          <SettingsDisclosure title={t('自动维护')} focusSection={openFor(MAINTENANCE_SECTION)} keepMounted={false}>
            <div id={MAINTENANCE_SECTION}>
              <Suspense fallback={<SkeletonList rows={3} />}>
                <Maintenance />
              </Suspense>
            </div>
          </SettingsDisclosure>
          <SettingsDisclosure title={t('反馈与需求')} focusSection={openFor('settings-sec-feedback')}>
            <div className="card" id="settings-sec-feedback">
              <div className="card-header">
                <h2>{t('反馈与需求')}</h2>
                <p className="card-subtitle">
                  {t('问题反馈、功能建议与提供商/模型支持请求都走 GitHub issue，便于跟踪进度。')}
                </p>
              </div>
              <div className="card-body">
                <div className="settings-actions" style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                  <a
                    className="btn btn-secondary"
                    href={`${REPO_URL}/issues/new?template=bug_report.yml`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t('问题反馈')}
                  </a>
                  <a
                    className="btn btn-secondary"
                    href={`${REPO_URL}/issues/new?template=feature_request.yml`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t('功能建议')}
                  </a>
                  <a
                    className="btn btn-secondary"
                    href={`${REPO_URL}/issues/new?template=provider_request.yml`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t('请求提供商/模型支持')}
                  </a>
                  <a
                    className="btn btn-secondary"
                    href={`${REPO_URL}/issues`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t('查看已有 issue')}
                  </a>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => navigate('/tickets')}
                  >
                    {t('提交工单（站内通道）')}
                  </button>
                </div>
              </div>
            </div>
          </SettingsDisclosure>
        </>
      )}

      {activeTab === 'security' && (
        <>
          {/* 安全 = 安全策略（可配门槛）+ 安全监控 + IP 管理 */}
          <div id="settings-sec-security-policy"><SecurityPolicyPanel /></div>
          <div id="settings-sec-admin-account" style={{ marginTop: 16 }}><PanelUsernamePanel /></div>
          <div id="settings-sec-ip-blacklist" style={{ marginTop: 16 }}><IpBlacklistPanel /></div>
          <div id="settings-sec-security-monitor" style={{ marginTop: 16 }}><Security /></div>
          <div id="settings-sec-ip" style={{ marginTop: 16 }}><IpManagement /></div>
          <div id="settings-sec-quota-api" style={{ marginTop: 16 }}><QuotaApiPanel /></div>
          <SettingsDisclosure title={t('登录与注册')} focusSection={openFor('settings-sec-email-wl', 'settings-sec-oauth')}>
            <div className="card" id="settings-sec-email-wl" style={{ marginTop: 16 }}>
              <div className="card-header">
                <h2>{t('邮箱白名单')}</h2>
                <p className="card-subtitle">{t('settingsEmailWhitelistHint')}</p>
              </div>
              <div className="card-body">
                {emailWlLoading ? (
                  <SkeletonList rows={3} />
                ) : (
                  <div className="settings-form">
                    <div className="form-group">
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <Switch
                          checked={emailWlEnabled}
                          onChange={setEmailWlEnabled}
                        />
                        {t('启用邮箱白名单')}
                      </label>
                      <span className="form-hint">{t('settingsEmailWhitelistEnableHint')}</span>
                    </div>

                    <div className="form-group">
                      <label htmlFor="emailWhitelistDomains">{t('允许的邮箱域名')}</label>
                      <input
                        id="emailWhitelistDomains"
                        className="form-input"
                        value={emailWlText}
                        placeholder="qq.com,163.com,gmail.com"
                        onChange={(e) => setEmailWlText(e.target.value)}
                        spellCheck={false}
                        autoComplete="off"
                      />
                      <span className="form-hint">{t('settingsEmailWhitelistDomainsHint')}</span>
                    </div>

                    <div className="settings-actions">
                      <button
                        className="btn btn-primary"
                        onClick={handleEmailWhitelistSave}
                        disabled={emailWlSaving}
                      >
                        {emailWlSaving ? t('保存中...') : t('保存更改')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
            <div id="settings-sec-oauth"><OAuthConfigPanel /></div>
          </SettingsDisclosure>
        </>
      )}
      </Suspense>

      {/* 汇率 1:1 二次确认（USD 视图会与 CNY 同值，避免误以为汇率没生效） */}
      <ConfirmDialog
        state={
          fxConfirmOne
            ? {
                title: t('确认保存 1:1 汇率？'),
                message: t(
                  '汇率设为 1:1 后，USD 视图的数值将与 CNY 完全相同（仅换货币符号）。确认保存？',
                ),
                confirmText: t('确认保存'),
                onConfirm: async () => {
                  setFxConfirmOne(false);
                  await doSaveExchangeRate('1');
                },
              }
            : null
        }
        onClose={() => setFxConfirmOne(false)}
      />

        </div>
      </div>
      <SettingsMobileSaveBar actions={mobileSaveActions} />
    </div>
  );
}
