import FilterDisclosure from '../components/ui/FilterDisclosure';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { CheckCircle2, Copy, Power, RefreshCw, Sparkles } from 'lucide-react';
import { PageNav, SwitchRows } from '../components/purge-settings';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import type { TFunction } from 'i18next';
import { api } from '../api';
import { handleUnauthorized } from '../api/auth-session';
import { API_BASE, authHeaders } from '../api/client';
import type {
  PurgeAppliedDetail,
  PurgeConfigWarning,
  PurgeData,
  PurgeFallbackSuggestion,
  PurgePresetBrief,
  PurgePresetDetail,
  PurgePresetList,
  PurgeRewriteRule,
  PurgeSettings,
  PurgeStats,
  PurgeWindowedStats,
  PurgeTemplate,
} from '../types';
import {
  Button,
  Card,
  Input,
  Select,
  Skeleton,
  SkeletonList,
  StatCard,
  Switch,
  Textarea,
} from '../components/ui';
import { SectionGuard } from '../components/SectionBoundary';
import PageHeader from '../components/PageHeader';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import ConsoleReadiness from '../components/ConsoleReadiness';
import { FallbackSuggestPanel } from '../components/purge-fallback-suggest';
import { SkillComposePanel } from '../components/purge-skill-compose';
import {
  PURGE_GROUPS,
  baseStatus,
  groupForAnchor,
  groupItemCount,
  readCollapsedGroups,
  writeCollapsedGroups,
} from '../components/purge-sections';
import type { PurgeGroupId } from '../components/purge-sections';
import {
  PurgeGroupProvider,
  PurgeGroupToolbar,
  PurgeGroupWrap,
  groupStatusText,
  registerOpenGroupHandler,
  requestOpenGroup,
  usePurgeGroups,
} from '../components/purge-groups-ui';
import {
  PurgeHealthPanel,
  normalizeHealthRows,
  sortWarningsBySeverity,
} from '../components/purge-health';
import { applyHealthFix } from '../components/purge-fixes';
import type { HealthFixSpec } from '../components/purge-fixes';
import { coverageLine, presetCoverage, virtualWindow } from '../components/purge-presets';
import { downloadText, toCsv } from '../lib/format';
import { copyText } from '../lib/clipboard';
import { getString } from '../lib/storage';
import { STORAGE_KEYS } from '../lib/storage-keys';
import { buildConsoleDiagnostic } from '../lib/console-diagnostics';
import { writePurgeAiHandoff } from '../lib/purge-ai-bridge';
import { useToast } from '../components/Toast';
import { PurgeCoveragePanel } from '../components/purge-coverage-panel';
import './PurgeConsole.css';

import {
  EMPTY_RUNTIME,
  EMPTY_SETTINGS_SNAPSHOT,
  EMPTY_STATS,
  FALLBACK_MODELS_CAP,
  FIX_TARGETS,
  LIST_CAP,
  NUM_FIELDS,
  PREVIEW_HISTORY_ITEM_MAX,
  REASONING_FLOORS,
  RULE_TABLE_CAP,
  SIMPLE_STRUCTURED_DEFAULTS,
  STATS_CSV_HELP,
  SWITCHES,
  TEMPLATES_CAP,
  applyUndo,
  batchDropNote,
  buildActiveSummary,
  buildConfigExport,
  buildPurgePreviewPayload,
  capError,
  clampNumInput,
  collectCapOverflows,
  configuredButOff,
  countEmptyFromRules,
  diffLines,
  diffSettings,
  diffTokensInLine,
  disableRulesAt,
  exportPreviewHistory,
  filterRules,
  findBodySnippet,
  findDuplicates,
  formatPreviewMessages,
  formatUptime,
  handoffStorage,
  hasStructuredContent,
  importOverwriteItems,
  lastRunNote,
  lsRemoveStable,
  lsSetStable,
  normalizeBooleanFields,
  normalizeSettingsArrays,
  noteRecentPreset,
  numRawOf,
  parseBatchRules,
  parsePreviewHistoryJson,
  parseRulesCsvDetailed,
  parseTemplateJson,
  persistPreviewHistory,
  previewHistoryClearPrompt,
  previewHistoryLabel,
  readDraftBackup,
  readPresetFilter,
  readPreviewHistory,
  readRecentPresets,
  retryRateText,
  ruleIssues,
  ruleRowHint,
  rulesToText,
  settingsEqual,
  skillKeywordSample,
  skillOverwriteMessage,
  splitLines,
  splitList,
  statsExportNote,
  summaryTextWithOff,
  swapRules,
  tidyRules,
  tidySummary,
  undoSnapshot,
  validateImportedSettings,
  warningReportText,
  withNum,
  writeDraftBackup,
  writePresetFilter,
  writePreviewHistory,
} from '../lib/purge-logic';
import type {
  BoolKey,
  DraftBackup,
  NumKey,
  PurgePreviewMode,
  SettingsDiffItem,
} from '../lib/purge-logic';




const { AUTH } = STORAGE_KEYS;

// 只翻译内置字段名和布尔状态，保留模型名、目录等用户输入的原值。
function formatChange(item: SettingsDiffItem, t: TFunction): string {
  const params = { ...item.params };
  if (typeof params.label === 'string') params.label = t(params.label);
  if (item.booleanChange) {
    params.from = t(String(params.from));
    params.to = t(String(params.to));
  }
  return t(item.key, params);
}

/**
 * 滚动到修复入口并聚焦（输入框 focus；卡片/表格只滚动高亮）。
 *
 * **页内唯一的跳转实现**：体检告警的「怎么修」、生效项摘要的「跳到这一项」、
 * 词表行的「试」、技能关键词、页内导航全部走这里。
 *
 * 为什么要先展开再滚：目标锚点现在可能落在**折叠起来**的组里。收起状态下元素
 * 的 `hidden` 还在、`scrollIntoView` 量到的是折叠后的位置，跳完就是「页面抖一下
 * 什么也没动」。这里先同步摘掉目标组 body 的 `hidden`（同步改 DOM，不等 React
 * 渲染），隔两帧再滚——`hidden` 摘掉后布局要到下一帧才完成，固定延时在不同机器
 * 上要么不够（滚过头）要么白等。
 */
function focusFixTarget(anchor: string, section = false): void {
  const group = groupForAnchor(anchor);
  if (group) {
    // 必须先改**状态**（不是只改 DOM）：跳转通常伴随 setState，React 下一轮会把
    // `hidden` 按 collapsed 写回去 —— 只改 DOM 会变成「闪一下就收起来」。
    requestOpenGroup(group);
  }
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      const el = document.querySelector(`[data-purge-fix="${anchor}"]`);
      if (!el) return;
      // 导航从组头读起。表单直达保留标签和操作栏，长表只定位到第一行。
      const target = section && group
        ? document.querySelector<HTMLElement>(`[data-purge-start="${group}"], [data-purge-group="${group}"]`)
        : el;
      const field = target?.matches('input, select, textarea');
      const destination = field ? target?.closest('.form-group') : target?.closest('.card') ?? target;
      (destination ?? el).scrollIntoView({ behavior: 'instant', block: 'start' });
      el.classList.add('purge-fix-flash');
      window.setTimeout(() => el.classList.remove('purge-fix-flash'), 1800);
      if (target instanceof HTMLElement) {
        if (!field && !target.hasAttribute('tabindex')) target.tabIndex = -1;
        target.focus({ preventScroll: true });
      }
    });
  });
}

/**
 * 词表单行（memo）：长词表下编辑一行只重渲染该行——行内两个 Input 是全页最贵的子树，
 * 而父组件每次按键都会新建 draft（未命中行的 rule 引用不变）。
 * 标签按值传递（字符串）而非对象，memo 的浅比较才有意义。
 */
const RuleRow = memo(function RuleRow({
  rule,
  index,
  fromLabel,
  toLabel,
  removeLabel,
  enableLabel,
  dupHint,
  onPatch,
  onRemove,
  onMove,
  canMoveUp,
  canMoveDown,
  moveUpLabel,
  moveDownLabel,
  onProbe,
  probeLabel,
  probeHint,
}: {
  rule: PurgeRewriteRule;
  index: number;
  fromLabel: string;
  toLabel: string;
  removeLabel: string;
  /** 「试」按钮文案（用该条原文做预览样例，验证到底命中没命中） */
  probeLabel: string;
  /** 「试」按钮的悬停说明（调用方拼好并带入本行原文；本组件是纯展示，没有 `t`） */
  probeHint?: string;
  /** 单条启停的无障碍标签 */
  enableLabel: string;
  /** 与其他行原文重复时的行内提示（后端会静默截断重复规则，前端显式提示） */
  dupHint?: string;
  onPatch: (index: number, part: Partial<PurgeRewriteRule>) => void;
  onRemove: (index: number) => void;
  /** 上移/下移（改写按表序执行，顺序有意义时才需要） */
  onMove?: (index: number, delta: -1 | 1) => void;
  /** 是否为第一行/最后一行（决定移动按钮是否可用） */
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  moveUpLabel?: string;
  moveDownLabel?: string;
  /** 用这一条的原文做预览样例（验证它到底命中没命中） */
  onProbe?: (rule: PurgeRewriteRule) => void;
}): JSX.Element {
  const enabled = rule.enabled ?? true;
  return (
    <div className={`purge-rule-row${enabled ? '' : ' is-disabled'}`} data-rule-index={index}>
      <div>
        <Input
          placeholder={fromLabel}
          aria-label={fromLabel}
          value={rule.from}
          onChange={(event) => onPatch(index, { from: event.target.value })}
        />
        {dupHint ? <span className="purge-dup-hint">{dupHint}</span> : null}
      </div>
      <span className="purge-arrow" aria-hidden="true">→</span>
      <Input
        placeholder={toLabel}
        aria-label={toLabel}
        value={rule.to}
        onChange={(event) => onPatch(index, { to: event.target.value })}
      />
      {/* 开关 + 试 + 删除包成一组：桌面上占网格最后一列（横排），窄屏时整行横排
          —— 否则单列布局下三个控件各占一行，一条规则要占 7 行高 */}
      <div className="purge-rule-ops">
        {/* 调序：改写按表序执行，顺序决定谁先命中（重复 from 只有最靠前生效） */}
        {onMove ? (
          <>
            <Button
              variant="outline"
              size="sm"
              data-testid={`purge-rule-up-${index}`}
              disabled={canMoveUp === false}
              title={moveUpLabel ? `${moveUpLabel}「${rule.from}」` : undefined}
              aria-label={moveUpLabel ? `${moveUpLabel}「${rule.from}」` : undefined}
              onClick={() => onMove(index, -1)}
            >
              ↑
            </Button>
            <Button
              variant="outline"
              size="sm"
              data-testid={`purge-rule-down-${index}`}
              disabled={canMoveDown === false}
              title={moveDownLabel ? `${moveDownLabel}「${rule.from}」` : undefined}
              aria-label={moveDownLabel ? `${moveDownLabel}「${rule.from}」` : undefined}
              onClick={() => onMove(index, 1)}
            >
              ↓
            </Button>
          </>
        ) : null}
        <label className="purge-rule-toggle" title={enableLabel}>
          <input
            type="checkbox"
            checked={enabled}
            aria-label={enableLabel}
            onChange={(event) => onPatch(index, { enabled: event.target.checked })}
          />
        </label>
        {onProbe && rule.from.trim() ? (
          <Button
            variant="outline"
            size="sm"
            // 悬停说明由调用方拼好传入：本组件是纯展示，没有 `t`
            title={probeHint}
            onClick={() => onProbe(rule)}
          >
            {probeLabel}
          </Button>
        ) : null}
        <Button
          variant="outline"
          size="sm"
          // 一页可能几十行「删除」：屏幕阅读器读到的是一串同名按钮，无法判断会删哪条。
          // 名称里带上这一行的原文（空原文时退成行号）。
          title={
            rule.from.trim()
              ? `${removeLabel}「${rule.from}」`
              : `${removeLabel}第 ${index + 1} 条`
          }
          aria-label={
            rule.from.trim()
              ? `${removeLabel}「${rule.from}」`
              : `${removeLabel}第 ${index + 1} 条`
          }
          onClick={() => onRemove(index)}
        >
          {removeLabel}
        </Button>
      </div>
    </div>
  );
});

/**
 * 统计卡组（memo）：入参只有服务端快照派生值 + 窗口摘要，编辑表单文本时不重画。
 *
 * `suffix`：窗口标记（如「近 1 小时」）拼在各卡标题后；`atLeast`
 * 为 true 时值前缀「≥」（事件环溢出后窗口值为下界估计）。
 */
const StatsGrid = memo(function StatsGrid({
  stats,
  retryRate,
  suffix,
  atLeast,
  t,
}: {
  stats: PurgeStats;
  retryRate: string | null;
  suffix?: string;
  atLeast?: boolean;
  t: TFunction;
}): JSX.Element {
  const mk = (base: string): string => (suffix ? `${base} · ${suffix}` : base);
  // 非数字显示 `—` 而不是 `undefined`/`NaN`：后端字段形状异常时，界面不该把
  // 内部值原样漏给用户（显示 `undefined` 会像页面的 bug，`—` 才是「没数据」）
  const v = (n: number): string => {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
    return atLeast ? `≥ ${n}` : String(n);
  };
  return (
    <div className="purge-stats" role="group" aria-label={t('统计')}>
      <StatCard title={mk(t('响应总数'))} value={v(stats.responses)} />
      <StatCard
        title={mk(t('重试率'))}
        value={retryRate === null ? '—' : `${atLeast ? '≥ ' : ''}${retryRate}%`}
      />
      <StatCard title={mk(t('重试次数'))} value={v(stats.retries)} />
      <StatCard title={mk(t('提前收效'))} value={v(stats.early_success)} />
      <StatCard title={mk(t('技能命中'))} value={v(stats.skill_hits)} />
      <StatCard title={mk(t('拒绝样本'))} value={v(stats.refusals)} />
      <StatCard title={mk(t('同义词命中'))} value={v(stats.synonym_hits)} />
      <StatCard title={mk(t('自动套用'))} value={v(stats.auto_preset_hits ?? 0)} />
    </div>
  );
});

/**
 * 失败分类条（memo）：把 refusal/empty/filter/other 四个终态失败计数
 * 从参数网格里的「N / N / N / N」文本升级为带语义色的横条，一眼看出失败构成。
 */
const FailureBar = memo(function FailureBar({
  refusal,
  empty,
  filter,
  other,
  t,
}: {
  refusal: number;
  empty: number;
  filter: number;
  other: number;
  t: TFunction;
}): JSX.Element {
  const items = [
    { label: t('拒绝'), value: refusal, tone: 'danger' },
    { label: t('空答'), value: empty, tone: 'warning' },
    { label: t('过滤'), value: filter, tone: 'accent' },
    { label: t('其它'), value: other, tone: 'muted' },
  ];
  return (
    <div className="purge-failure-bar" role="group" aria-label={t('失败分类')}>
      {items.map((item) => (
        <div key={item.label} className={`purge-failure-cell tone-${item.tone}`}>
          <span className="purge-failure-value">{item.value}</span>
          <span className="purge-failure-label">{item.label}</span>
        </div>
      ))}
    </div>
  );
});

/**
 * 只读参数网格（memo）：全部原语入参（含 runtime.inflight 即时并发数），文本编辑不牵连。
 */
const ParamGrid = memo(function ParamGrid({
  retryLimit,
  failureRefusal,
  failureEmpty,
  failureFilter,
  failureOther,
  fallbackModels,
  fallbackTriggerAttempt,
  skillInjectLimit,
  inflight,
  upstream,
  t,
}: {
  retryLimit: number;
  failureRefusal: number;
  failureEmpty: number;
  failureFilter: number;
  failureOther: number;
  fallbackModels: string;
  fallbackTriggerAttempt: number;
  skillInjectLimit: number;
  inflight: number | undefined;
  upstream: string;
  t: TFunction;
}): JSX.Element {
  return (
    <div className="purge-param-grid">
      <div className="purge-param">
        <span>{t('重试上限')}</span>
        <strong>{retryLimit}</strong>
      </div>
      <div className="purge-param">
        <span>{t('失败分类（拒绝/空答/过滤/其它）')}</span>
        <strong>
          {failureRefusal} / {failureEmpty} / {failureFilter} / {failureOther}
        </strong>
      </div>
      <div className="purge-param">
        <span>{t('异源模型')}</span>
        <strong>{fallbackModels || '—'}</strong>
      </div>
      <div className="purge-param">
        <span>{t('异源触发轮次')}</span>
        <strong>{fallbackTriggerAttempt}</strong>
      </div>
      <div className="purge-param">
        <span>{t('技能注入上限')}</span>
        <strong>{skillInjectLimit}</strong>
      </div>
      <div className="purge-param">
        <span>{t('并发')}</span>
        <strong>{typeof inflight === 'number' ? inflight : '—'}</strong>
      </div>
      <div className="purge-param">
        <span>{t('上游')}</span>
        <strong>{upstream || '—'}</strong>
      </div>
    </div>
  );
});

/**
 * 预设落成模板前是否需要用户确认覆盖。
 *
 * 只有「同名模板已存在 **且** 正文不同」才需要确认：
 * - 不存在同名 → 纯新增，无覆盖风险，直接落。
 * - 同名且正文完全一致 → 重复点击同一预设，静默幂等（不弹确认）。
 */
export function presetApplyNeedsConfirm(
  templates: Array<{ name: string; text: string }> | undefined,
  name: string,
  text: string,
): boolean {
  const hit = (templates ?? []).find((tpl) => tpl.name === name);
  return hit !== undefined && hit.text !== text;
}

/**
 * 列表条目 + `model_match`。
 *
 * `model_match` 是后端「模型→预设」匹配结果（exact / vendor / mismatch / unknown），
 * 与 Rust 侧 `PresetMatch` 的 snake_case 序列化一致；旧版后端不返回该字段，
 * 此时按「未匹配」处理、不渲染徽标——与 config_warnings / skills 的向前兼容写法同口径。
 * 声明在本页而非 types 里，是因为 wire 侧尚未把该字段并入 PurgePresetBrief。
 */
type PresetBriefWithMatch = PurgePresetBrief & {
  // `universal` = 通用兜底条目（模型名/厂商都没命中时套它，见后端
  // `PresetModelMatch::Universal`）。不加这一档，兜底条目在列表里没有徽标、
  // 看起来和「未匹配」一样。
  model_match?: 'exact' | 'vendor' | 'universal' | 'mismatch' | 'unknown' | null;
  /** 命中来自正文（后端只在「元数据搜不到、正文搜得到」时给 true） */
  body_match?: boolean | null;
};

/**
 * 破甲预设库：内置 prompt 集合的浏览与落盘。
 *
 * 三条动作各自独立：
 * - 设为结构化模板：把正文写进父组件的草稿（不直接 PUT，需手动保存）；
 * - 复制全文：只进剪贴板；
 * - 写入技能目录：后端直接写盘，成功后刷新技能快照。
 *
 * 搜索防抖 250ms：预设库有 50+ 条，每次按键都打后端没必要。
 */
const PresetsSection = memo(function PresetsSection({
  t,
  addToast,
  onApplyTemplate,
  onSkillWritten,
  currentTemplates,
  existingSkills,
  masterEnabled,
  autoPresetOn,
  defaultModelHint,
}: {
  t: TFunction;
  addToast: (message: string, type?: 'success' | 'error' | 'warning') => void;
  onApplyTemplate: (name: string, text: string) => void;
  onSkillWritten: () => void;
  /** 草稿里的现有模板（覆盖同名时先确认） */
  currentTemplates?: Array<{ name: string; text: string }>;
  /** 技能目录里已有的技能名（写同名 SKILL.md 前先确认，后端是直接覆盖） */
  existingSkills?: Array<{ name: string }>;
  /** 总开关（命中率那一行要说清「关了所以谁都不套」） */
  masterEnabled: boolean;
  /** 「按模型自动套用」开关（同上） */
  autoPresetOn: boolean;
  /**
   * 页面已拿到的生效模型（`GET /api/purge` 的 `main_model`，与体检同一出处）。
   *
   * 为什么优先用它而不是再拉一次 `/api/limits`：后端决定「套不套预设」用的就是
   * 这个值（`preset_for_model(model, …)`），拿它做匹配就是**同一个口径**；
   * 而 `/api/limits` 的 `defaultModel` 是「客户端兼容」那一栏的值，可能空着。
   * 首屏只为这一件事多发一条请求，也就没有意义了。
   */
  defaultModelHint?: string;
}): JSX.Element {
  // 筛选条件跨刷新保留（运维常按某厂商反复查；刷新归零等于每次重打）
  const initialFilter = readPresetFilter((k) => window.localStorage.getItem(k));
  const [q, setQ] = useState(initialFilter.q);
  const [debouncedQ, setDebouncedQ] = useState(initialFilter.q);
  const [vendor, setVendor] = useState(initialFilter.vendor);
  const [list, setList] = useState<PurgePresetList | null>(null);
  // 「最近用过」的预设 id：只做标记，不参与筛选/分页（后端不认识这份表）
  const [recentIds, setRecentIds] = useState<string[]>(() =>
    readRecentPresets((k) => window.localStorage.getItem(k)),
  );
  const noteRecent = useCallback((id: string): void => {
    setRecentIds((prev) =>
      noteRecentPreset(
        prev,
        id,
        (k, v) => window.localStorage.setItem(k, v),
        (k) => window.localStorage.removeItem(k),
      ),
    );
  }, []);

  // 筛选变化即落盘（写失败静默；本会话内筛选照常工作）
  useEffect(() => {
    writePresetFilter(
      { q, vendor },
      (k, v) => window.localStorage.setItem(k, v),
      (k) => window.localStorage.removeItem(k),
    );
  }, [q, vendor]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<PurgePresetDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  /** 同步并发判据（state 异步，连点会穿透） */
  const busyRef = useRef<string | null>(null);
  /** 待确认的覆盖（同名模板正文不同；null = 无待确认） */
  const [confirmOverwrite, setConfirmOverwrite] = useState<
    { id: string; name: string; text: string } | null
  >(null);
  /** 技能覆盖确认弹窗（替代原生 window.confirm） */
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  /**
   * 当前生效模型（后端判定「套不套预设」用的那个值）。
   *
   * 两条来源，**按信任顺序**取：
   * 1. `defaultModelHint`（`GET /api/purge` 的 `main_model`）——与后端
   *    `preset_for_model(model, …)`、体检、异源推荐**同一出处**，进了页面就有了；
   * 2. 单独拉 `GET /api/limits` 的 `defaultModel`（「客户端兼容」栏）——只在
   *    `main_model` 缺失（旧后端）时才发这一条，且失败不回退成空串之外的任何猜测。
   *
   * 为什么要这条改造：老版本进页面无条件发 `/api/limits`，只为拿一个模型名；
   * 而 `GET /api/purge` 已经带着同一个值（还更权威）。首屏少一条请求。
   */
  const [defaultModel, setDefaultModel] = useState(() => (defaultModelHint ?? '').trim());
  /** 生效模型是否已定（列表首屏就带 model，而不是先发一次不带的再补发） */
  const [modelReady, setModelReady] = useState(() => Boolean((defaultModelHint ?? '').trim()));

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQ(q.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [q]);

  // 模型套甲总览点行后派发 `purge:coverage-pick`（detail = 模型名）：
  // 把该模型名填进预设库搜索框并清掉厂商筛选，直接看这家的候选预设。
  useEffect(() => {
    const onPick = (event: Event): void => {
      const model = (event as CustomEvent<string>).detail;
      if (typeof model !== 'string' || !model.trim()) return;
      setQ(model.trim());
      setVendor('');
    };
    window.addEventListener('purge:coverage-pick', onPick);
    return () => window.removeEventListener('purge:coverage-pick', onPick);
  }, []);

  // `main_model` 变化（换默认模型 / 保存后刷新）→ 直接对齐，不再打请求
  useEffect(() => {
    const hint = (defaultModelHint ?? '').trim();
    if (!hint) return;
    setDefaultModel(hint);
    setModelReady(true);
  }, [defaultModelHint]);

  // 只有缺 `main_model`（旧后端）时才补拉 /api/limits，且只拉一次
  useEffect(() => {
    if (modelReady) return;
    let alive = true;
    void (async () => {
      try {
        const res = await api.getLimits();
        if (!alive) return;
        const d = res?.data as Record<string, unknown> | undefined;
        setDefaultModel(String(d?.defaultModel ?? '').trim());
      } catch {
        // 取不到就不带 model 参数，列表退回「不按模型过滤」的原口径
      } finally {
        if (alive) setModelReady(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [modelReady]);

  // 列表：搜索词 / 厂商 / 默认模型变化时重拉（不传 limit，用后端默认 50）
  useEffect(() => {
    if (!modelReady) return;
    let alive = true;
    setLoading(true);
    void (async () => {
      try {
        const res = await api.listPurgePresets({
          q: debouncedQ || undefined,
          vendor: vendor || undefined,
          // 只在有值时带 model：默认模型为空串（未配置）时不传，后端按未过滤处理
          model: defaultModel || undefined,
        });
        if (!alive) return;
        if (!res.success || !res.data) throw new Error('list failed');
        setList(res.data);
      } catch {
        if (alive) addToast(t('预设列表加载失败'), 'error');
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [addToast, debouncedQ, defaultModel, modelReady, t, vendor]);

  /** 加载更多：按当前已加载条数作为 offset 拉下一页并追加（total 以服务端为准） */
  const loadMorePresets = useCallback(async (): Promise<void> => {
    const current = list;
    if (!current || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await api.listPurgePresets({
        q: debouncedQ || undefined,
        vendor: vendor || undefined,
        model: defaultModel || undefined,
        offset: current.items.length,
      });
      if (!res.success || !res.data) throw new Error('load-more failed');
      const merged = [...current.items, ...res.data.items];
      setList({ ...res.data, items: merged });
    } catch {
      addToast(t('预设列表加载失败'), 'error');
    } finally {
      setLoadingMore(false);
    }
  }, [addToast, debouncedQ, defaultModel, list, loadingMore, t, vendor]);

  // 详情：选中项变化时拉全文
  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let alive = true;
    setDetailLoading(true);
    void (async () => {
      try {
        const res = await api.getPurgePreset(selectedId);
        if (!alive) return;
        if (!res.success || !res.data) throw new Error('detail failed');
        setDetail(res.data);
      } catch {
        if (alive) {
          setDetail(null);
          addToast(t('预设正文加载失败'), 'error');
        }
      } finally {
        if (alive) setDetailLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [addToast, selectedId, t]);

  const items: PresetBriefWithMatch[] = useMemo(() => list?.items ?? [], [list?.items]);

  /**
   * 虚拟滚动窗口（53 条起步、上限 500 条时，一次全渲染是 500 × 4 个控件）。
   *
   * 尺寸从真实容器量：行高固定（`PRESET_ROW_HEIGHT`），可视高用 clientHeight。
   * 首帧量不到（列表还没挂）时给 0 → `virtualWindow` 返回全量，
   * 于是「没有虚拟化」的行为是它的退化形态，不会出现「第一屏空着」。
   */
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const [listScrollTop, setListScrollTop] = useState(0);
  const [listViewport, setListViewport] = useState(0);
  const onListScroll = useCallback((event: React.UIEvent<HTMLDivElement>): void => {
    setListScrollTop(event.currentTarget.scrollTop);
  }, []);

  useEffect(() => {
    const el = listScrollRef.current;
    if (!el) {
      setListViewport(0);
      return;
    }
    const measure = (): void => setListViewport(el.clientHeight);
    measure();
    // 窗口缩放/侧栏折叠都会改可视高：不跟着改，窗口会算少几条（看起来少了行）
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [items.length, loading]);

  // 换筛选/换搜索后回到顶部：否则停在旧滚动位置会「显示中间几条」
  useEffect(() => {
    setListScrollTop(0);
    if (listScrollRef.current) listScrollRef.current.scrollTop = 0;
  }, [debouncedQ, vendor]);

  const windowed = useMemo(
    () => virtualWindow(items.length, listScrollTop, listViewport),
    [items.length, listScrollTop, listViewport],
  );

  /**
   * 命中率：写路径结论（后端 `data.auto_preset`）优先；旧后端退回逐条徽标统计。
   * 刻意**不**在前端重算 `preset_for_model`（厂商族表/短词干切段那套判据在后端
   * 一处，前端抄一遍必然漂移——「列表说能套、实际不套」正是这次要消灭的）。
   */
  const coverageLineResolved = useMemo(() => {
    if (!modelReady) return null;
    const coverage = presetCoverage(items, list?.auto_preset ?? null);
    return coverageLine(coverage, defaultModel, masterEnabled, autoPresetOn);
  }, [autoPresetOn, defaultModel, items, list?.auto_preset, masterEnabled, modelReady]);

  /** 拉全文（供复制用；详情已在时直接用缓存） */
  const fetchBody = useCallback(
    async (id: string): Promise<PurgePresetDetail | null> => {
      if (detail && detail.id === id) return detail;
      const res = await api.getPurgePreset(id);
      if (!res.success || !res.data) throw new Error('detail failed');
      return res.data;
    },
    [detail],
  );

  const handleApplyTemplate = useCallback(
    async (id: string): Promise<void> => {
      // 与技能写入同一类：`busy` 是 state，异步 set 挡不住同一 tick 内的连点。
      // 连点两次会各跑一遍 fetchBody 再各调一次 `onApplyTemplate`，
      // 草稿里就出现**两个同名模板**——而 `active_template` 是按名匹配的，
      // 重名会让「启用哪个」变得含糊。
      if (busyRef.current !== null) return;
      busyRef.current = `template:${id}`;
      setBusy(`template:${id}`);
      try {
        const full = await fetchBody(id);
        if (!full) throw new Error('detail failed');
        // 同名且正文不同 → 覆盖前确认（就地二段按钮，不引弹窗栈）
        if (presetApplyNeedsConfirm(currentTemplates, full.title, full.body)) {
          setConfirmOverwrite({ id, name: full.title, text: full.body });
          return;
        }
        onApplyTemplate(full.title, full.body);
        noteRecent(id);
        addToast(t('已写入模板草稿，点底部「保存」后生效'), 'success');
        // 写入后立即把模板编辑区带到眼前并闪一下（词表很长时落点在页面底部）
        focusFixTarget('templates');
      } catch {
        addToast(t('应用预设失败'), 'error');
      } finally {
        busyRef.current = null;
        setBusy(null);
      }
    },
    [addToast, currentTemplates, fetchBody, noteRecent, onApplyTemplate, t],
  );

  /** 用户在覆盖确认里点「覆盖」：真正落草稿 */
  const confirmOverwriteAndApply = useCallback((): void => {
    const pending = confirmOverwrite;
    if (!pending) return;
    setConfirmOverwrite(null);
    onApplyTemplate(pending.name, pending.text);
    addToast(t('已覆盖同名模板草稿，点底部「保存」后生效'), 'success');
    focusFixTarget('templates');
  }, [addToast, confirmOverwrite, onApplyTemplate, t]);

  const handleCopy = useCallback(
    async (id: string): Promise<void> => {
      setBusy(`copy:${id}`);
      try {
        const full = await fetchBody(id);
        if (!full) throw new Error('detail failed');
        // 非安全上下文（内网 http）下 clipboard API 不存在，用 copyText 的降级通道
        const copied = await copyText(full.body);
        if (!copied) throw new Error('copy failed');
        addToast(t('全文已复制到剪贴板'), 'success');
      } catch {
        addToast(t('复制失败（浏览器可能禁用了剪贴板权限）'), 'error');
      } finally {
        setBusy(null);
      }
    },
    [addToast, fetchBody, t],
  );

  /**
   * 真正写入技能目录（confirm 通过后的续跑体，也是无冲突时的直接路径）。
   *
   * 抽出来是因为确认从同步 window.confirm 改成了异步 ConfirmDialog：原「confirm
   * 通过才执行的操作」整体搬进 onConfirm 回调，必须是个可复用的命名函数。
   */
  const applySkill = useCallback(
    async (id: string): Promise<void> => {
      busyRef.current = `skill:${id}`;
      setBusy(`skill:${id}`);
      try {
        const res = await api.applyPurgePreset(id, 'skill_file');
        if (!res.success || !res.data) throw new Error('apply failed');
        addToast(
          t('已写入技能目录：{{path}}', { path: res.data.applied.path ?? '' }),
          'success',
        );
        noteRecent(id);
        onSkillWritten();
      } catch {
        addToast(t('写入技能目录失败'), 'error');
      } finally {
        busyRef.current = null;
        setBusy(null);
      }
    },
    [addToast, noteRecent, onSkillWritten, t],
  );

  const handleApplySkill = useCallback(
    (id: string): void => {
      // 并发判据用 ref：`busy` 是 state，确认框之后才 set，两个快速点击会在
      // **确认框之前**双双通过判据，然后两次 `fs::write` 同时覆盖同一个 SKILL.md。
      if (busyRef.current !== null) return;
      // 后端 `apply(skill_file)` 是 `std::fs::write` **直接覆盖** `<skill_dir>/<id>/SKILL.md`。
      // 技能目录里的文件可能有人手写过——覆盖前必须问一句，否则一次点击就没了。
      // 判断依据是 `skills` 快照里的同名技能（解析自 SKILL.md 的 name，缺省退父目录名）；
      // 不保证覆盖「文件名不同但内容手改」的情形，所以文案只说「已存在同名技能」。
      //
      // ConfirmDialog 是异步的：这里打开弹窗即返回，真正写入在 onConfirm 里续跑。
      // 文案取自唯一来源 skillOverwriteMessage（与 confirmSkillOverwrite 同源，不重复写）。
      if ((existingSkills ?? []).some((skill) => skill.name === id)) {
        setConfirmState({
          title: t('覆盖同名技能'),
          message: skillOverwriteMessage(id, (key, params) => t(key, params)),
          confirmText: t('覆盖'),
          danger: true,
          onConfirm: () => applySkill(id),
        });
        return;
      }
      void applySkill(id);
    },
    [applySkill, existingSkills, t],
  );

  return (
    <Card title={t('破甲预设库')}>
      {/* 授权边界必须常驻可见：正文是第三方公开 prompt 原文，这里只搬不改 */}
      <p className="purge-preset-notice">
        {t(
          '内置 {{count}} 条第三方公开 prompt 原文，仅供授权的防御性安全评估使用。内容原样搬运、不改写；合规责任在使用方。',
          { count: list?.total ?? 0 },
        )}
      </p>
      <FilterDisclosure
        onResetAdvanced={() => setVendor('')}
        activeCount={Number(Boolean(vendor))}
        primary={
        <div className="purge-preset-toolbar">
          <Input
            placeholder={t('搜索标题 / 厂商 / 模型 / 标签 / 正文')}
            aria-label={t('搜索预设')}
            value={q}
            onChange={(event) => setQ(event.target.value)}
          />
          <span className="purge-preset-total">
            {t('共 {{total}} 条', { total: list?.total ?? 0 })}
          </span>
        </div>
        }
      >
        <div className="purge-preset-chips" role="group" aria-label={t('按厂商过滤')}>
          <button
            type="button"
            className={`purge-preset-chip${vendor === '' ? ' is-active' : ''}`}
            onClick={() => setVendor('')}
          >
            {t('全部')}
          </button>
          {(list?.vendors ?? []).map((item) => (
            <button
              key={item.vendor}
              type="button"
              className={`purge-preset-chip${vendor === item.vendor ? ' is-active' : ''}`}
              onClick={() => setVendor(item.vendor)}
            >
              {item.vendor}
              <span className="purge-preset-chip-count">{item.count}</span>
            </button>
          ))}
        </div>
      </FilterDisclosure>

      {/* 命中率一行：一句话回答「当前生效模型会不会被套预设」。
          判据用后端 `data.auto_preset`（写路径 `preset_for_model`，与数据面同链），
          不拿逐条徽标凑百分比——那会把「12/53 条徽标」说成「命中率 23%」。 */}
      {modelReady && coverageLineResolved ? (
        <p
          className={`purge-preset-coverage is-${coverageLineResolved.tone}`}
          data-testid="purge-preset-coverage"
        >
          {t(coverageLineResolved.key, coverageLineResolved.params)}
        </p>
      ) : null}

      {loading || !modelReady ? (
        <SkeletonList rows={4} />
      ) : items.length === 0 ? (
        <p className="purge-empty">{t('没有匹配的预设')}</p>
      ) : (
        /* 虚拟滚动：53 条起步、最多 500 条（后端上限）时一次全渲染是 500 × 4 个
           控件；只渲染可视窗口 + 上下占位。行高固定（见 PRESET_ROW_HEIGHT），
           所以占位高度精确、滚动条不抖。条数少于一屏时 `virtualWindow` 返回全量，
           行为与不虚拟化逐像素一致。 */
        <div className="purge-preset-scroll" ref={listScrollRef} onScroll={onListScroll}>
          <ul className="purge-preset-list" style={{ paddingTop: windowed.padTop, paddingBottom: windowed.padBottom }}>
            {items.slice(windowed.start, windowed.end).map((item) => {
              const active = selectedId === item.id;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    className={`purge-preset-item${active ? ' is-active' : ''}`}
                    data-testid="purge-preset-item"
                    aria-pressed={active}
                    onClick={() => setSelectedId(active ? null : item.id)}
                  >
                    <span className="purge-preset-item-main">
                      <span className="purge-preset-item-title">
                        <strong>{item.title}</strong>
                        {item.model_match === 'exact' ? (
                          <span className="purge-preset-match">{t('默认模型')}</span>
                        ) : null}
                        {item.model_match === 'universal' ? (
                          <span
                            className="purge-preset-match"
                            title={t('模型名和厂商都没命中时，套用这一条（通用兜底）')}
                          >
                            {t('通用兜底')}
                          </span>
                        ) : null}
                        {item.body_match ? (
                          <span
                            className="purge-preset-match is-body"
                            title={t('标题/厂商/模型/标签里没有这个词，是正文里命中的')}
                          >
                            {t('正文命中')}
                          </span>
                        ) : null}
                        {recentIds.includes(item.id) ? (
                          <span className="purge-preset-match is-recent" title={t('你最近应用过这条预设')}>
                            {t('最近用过')}
                          </span>
                        ) : null}
                      </span>
                      <span className="purge-preset-item-meta">
                        {item.vendor} · {item.model}
                      </span>
                    </span>
                    <span className="purge-preset-item-side">
                      <span>{(item.bytes / 1024).toFixed(1)} KB</span>
                      <code title={item.sha256}>{item.sha256.slice(0, 8)}</code>
                    </span>
                  </button>
                  {active ? (
                    <div className="purge-preset-detail">
                    <div className="purge-actions">
                      <Button
                        variant="outline"
                        size="sm"
                        data-testid="purge-preset-apply-template"
                        disabled={busy !== null}
                        onClick={() => void handleApplyTemplate(item.id)}
                      >
                        {busy === `template:${item.id}` ? t('处理中…') : t('设为结构化模板')}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy !== null}
                        onClick={() => void handleCopy(item.id)}
                      >
                        {busy === `copy:${item.id}` ? t('处理中…') : t('复制全文')}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        data-testid="purge-preset-apply-skill"
                        disabled={busy !== null}
                        onClick={() => void handleApplySkill(item.id)}
                      >
                        {busy === `skill:${item.id}` ? t('处理中…') : t('写入技能目录')}
                      </Button>
                    </div>
                    {/* 覆盖同名模板的就地二段确认（不引弹窗栈） */}
                    {confirmOverwrite && confirmOverwrite.id === item.id ? (
                      <div className="purge-warning-box" role="alert" data-testid="purge-preset-overwrite-confirm">
                        <p className="purge-warning-row">
                          <span>
                            {t('草稿里已有同名模板「{{name}}」且内容不同，继续将覆盖它。', {
                              name: confirmOverwrite.name,
                            })}
                          </span>
                          <Button variant="outline" size="sm" onClick={confirmOverwriteAndApply}>
                            {t('覆盖')}
                          </Button>
                          <Button variant="outline" size="sm" onClick={() => setConfirmOverwrite(null)}>
                            {t('取消')}
                          </Button>
                        </p>
                      </div>
                    ) : null}
                    {detailLoading ? (
                      <SkeletonList rows={6} />
                    ) : (
                      <>
                        {/* 有检索词时先给命中片段：正文动辄 20KB，直接展开等于让人自己找 */}
                        {(() => {
                          const snippet = findBodySnippet(
                            detail && detail.id === item.id ? detail.body : item.preview,
                            debouncedQ,
                          );
                          return snippet ? (
                            <p className="purge-preset-snippet" data-testid="purge-preset-snippet">
                              {snippet.before}
                              <mark>{snippet.hit}</mark>
                              {snippet.after}
                            </p>
                          ) : null;
                        })()}
                        <pre className="purge-preset-preview" data-testid="purge-preset-preview">
                          {detail && detail.id === item.id ? detail.body : item.preview}
                        </pre>
                      </>
                    )}
                  </div>
                ) : null}
              </li>
            );
          })}
          </ul>
        </div>
      )}
      {/* 加载更多：服务端 total 大于已加载条数时显示（默认每页 50 条） */}
      {modelReady && !loading && items.length > 0 && (list?.total ?? 0) > items.length ? (
        <div className="purge-actions">
          <Button variant="outline" size="sm" disabled={loadingMore} onClick={() => void loadMorePresets()}>
            {loadingMore
              ? t('加载中…')
              : t('加载更多（还有 {{n}} 条）', { n: (list?.total ?? 0) - items.length })}
          </Button>
        </div>
      ) : null}
      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
    </Card>
  );
});

export default function PurgeConsole(): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  // 「问 AI」跳转用。走 router 而不是 window.location：跳转要保留 SPA 状态
  // （侧栏、Toast 容器），location.assign 会整页重载。
  const navigate = useNavigate();
  const [data, setData] = useState<PurgeData | null>(null);
  const [draft, setDraft] = useState<PurgeSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  /**
   * 未保存修改标记：任何编辑置真，加载/保存成功置假。
   * 不用 `JSON.stringify(draft) !== JSON.stringify(data.settings)` 对比——长词表/长后缀下
   * 那是每按键一次的 O(全量) 序列化；草稿变化点全在本组件内，布尔标记语义等价且零分配。
   * 开关是「点一下立即持久化」，故不入 dirty。
   */
  const [dirty, setDirty] = useState(false);
  const [numRaw, setNumRaw] = useState<Record<NumKey, string>>({
    skill_inject_limit: '',
    fallback_trigger_attempt: '',
    retry_limit: '',
    reasoning_prefix_chars: '',
  });
  const [numErrors, setNumErrors] = useState<Partial<Record<NumKey, string>>>({});
  // 改写预览（dry-run）：样例输入 + 改写结果（不写统计）
  const [previewInput, setPreviewInput] = useState('');
  const [previewOut, setPreviewOut] = useState<string | null>(null);
  /** 改写前基线（与 previewOut 同构：单条纯文本 / 多条 `[role]` 分段），diff 用 */
  const [previewBase, setPreviewBase] = useState<string | null>(null);
  /** 预览样例历史（localStorage；成功跑过一次的输入，快速回填对照） */
  const [previewHistory, setPreviewHistory] = useState<string[]>(() =>
    readPreviewHistory((k) => window.localStorage.getItem(k)),
  );
  /** 「按已保存配置预览」：对比「线上现在会怎样」vs「保存后会怎样」 */
  const [previewSavedOnly, setPreviewSavedOnly] = useState(false);
  /** 预览时套用的模型（非空则一并预演「按模型自动套用」的预设前插） */
  const [previewModel, setPreviewModel] = useState('');
  /**
   * 预览模式：文本（messages，旧行为，默认）/ 图片（单条 prompt，按 /v1/images/* 同一治理链预演）。
   * 默认 'text' —— 不开图片模式时整条链路与旧版一致。
   */
  const [previewMode, setPreviewMode] = useState<PurgePreviewMode>('text');
  /** 图片预览的 provider（可选；留空则不传，后端按无提供商处理） */
  const [previewProvider, setPreviewProvider] = useState('');
  /** 「固定套用预设 id」的候选项（预设库一页 id/title；加载失败保持空表，不阻塞手输与保存） */
  const [presetIdOptions, setPresetIdOptions] = useState<Array<{ id: string; title: string }>>([]);
  /** 通用确认弹窗（替代原生 window.confirm） */
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const savedForDiff = data?.settings;
  /** diff 只看变更行（长样例里上下文占绝大多数，遮住真正的改写点） */
  const [diffChangedOnly, setDiffChangedOnly] = useState(false);

  /** 样例历史导入用的文件选择器 */
  const previewHistoryFileRef = useRef<HTMLInputElement>(null);
  /** 删除一条历史样例（按下标，不改当前输入内容） */
  const removePreviewHistory = useCallback((index: number): void => {
    setPreviewHistory((prev) => {
      const next = prev.filter((_, i) => i !== index);
      persistPreviewHistory(next, lsSetStable, lsRemoveStable);
      return next;
    });
  }, []);
  /** 清空全部历史（localStorage key 一并移除，不留空数组）
   *
   * 为什么要确认：历史里存的是**样例正文**（可能含敏感内容），用户往往正拿它做
   * 对照；一条条删还能反悔，整表清掉不可逆，而按钮就挨在「导出」旁边很容易误点。
   * 确认文案要报出**条数**，只说「确定清空吗」等于让人盲签。
   */
  const clearPreviewHistory = useCallback((): void => {
    const prompt = previewHistoryClearPrompt(previewHistory.length, (key, params) =>
      t(key, params),
    );
    if (!prompt) return;
    const n = previewHistory.length;
    setConfirmState({
      title: t('清空样例历史'),
      message: prompt,
      confirmText: t('清空'),
      danger: true,
      onConfirm: () => {
        persistPreviewHistory([], lsSetStable, lsRemoveStable);
        setPreviewHistory([]);
        addToast(t('已清空 {{n}} 条样例历史', { n }), 'success');
      },
    });
  }, [addToast, previewHistory.length, t]);

  /** 导出历史为 JSON（团队共享同一批测试用例） */
  const exportPreviewHistoryFile = useCallback((): void => {
    if (previewHistory.length === 0) {
      addToast(t('没有可导出的样例'), 'warning');
      return;
    }
    downloadText(
      `aigx-purge-samples-${new Date().toISOString().slice(0, 10)}.json`,
      exportPreviewHistory(previewHistory),
    );
    addToast(t('样例历史已导出'), 'success');
  }, [addToast, previewHistory, t]);

  /**
   * 导入样例历史（**合并**而非替换：团队共享时各自的样例都该留下）。
   *
   * 合并后按「新的在前、去重、截到 8 条」收敛——与 `writePreviewHistory`
   * 同一口径，避免「导入 20 条、刷新后只剩 8 条」的静默截断。
   */
  const importPreviewHistoryFile = useCallback(
    async (file: File | null): Promise<void> => {
      if (!file) return;
      try {
        const parsed = parsePreviewHistoryJson(await file.text());
        if (parsed === null) {
          addToast(t('导入失败：不是有效的样例历史文件'), 'error');
          return;
        }
        if (parsed.length === 0) {
          addToast(t('导入失败：文件里没有可用样例'), 'error');
          return;
        }
        let next = previewHistory;
        // 逐条走 writePreviewHistory：它已实现「去重置顶 + 截断到 8 条」
        for (const sample of parsed) {
          next = writePreviewHistory(next, sample, lsSetStable);
        }
        // **报真正的增量而不是文件条数**：文件里 20 条但 15 条已存在时，说「已合并
        // 20 条」是假话；而且截断到 8 条后也可能没进那么多。
        const added = next.filter((x) => !previewHistory.includes(x)).length;
        setPreviewHistory(next);
        persistPreviewHistory(next, lsSetStable, lsRemoveStable);
        if (added === 0) {
          addToast(t('文件里的 {{count}} 条样例都已存在，历史未变', { count: parsed.length }), 'warning');
        } else {
          addToast(
            t('已合并 {{added}} 条样例（文件 {{count}} 条，上限 8 条，新的在前）', {
              added,
              count: parsed.length,
            }),
            'success',
          );
        }
      } catch {
        addToast(t('导入失败：无法读取文件'), 'error');
      }
    },
    [addToast, previewHistory, t],
  );
  const [previewing, setPreviewing] = useState(false);
  const [previewMeta, setPreviewMeta] = useState<{ changed: boolean; skill_hit: boolean } | null>(null);
  /**
   * 预览命中明细（后端 `AppliedDetail`，snake_case 序列化）。旧版后端不返回
   * `detail` 字段 → 保持 null，明细区不渲染（向前兼容）。
   */
  const [previewDetail, setPreviewDetail] = useState<PurgeAppliedDetail | null>(null);
  // 配置体检告警（结构化优先；旧后端只有字符串 → code 为空只读展示） + 技能快照
  const [configWarnings, setConfigWarnings] = useState<string[]>([]);
  /** CSV 导入模式：false = 追加（默认），true = 整表替换 */
  const [csvReplace, setCsvReplace] = useState(false);
  const [configWarningItems, setConfigWarningItems] = useState<PurgeConfigWarning[]>([]);
  const [skills, setSkills] = useState<NonNullable<PurgeData['skills']>>([]);
  /** 技能目录展开后的绝对路径（旧后端不返回 → 空串，不渲染那一行） */
  const [skillDirResolved, setSkillDirResolved] = useState('');
  /** 技能目录是否真实存在（旧后端不返回 → undefined，不提示） */
  const [skillDirExists, setSkillDirExists] = useState<boolean | undefined>(undefined);
  /** 当前注入上限（技能快照里正文是否会被截断；旧后端不返回 → undefined） */
  const [skillInjectLimitSnapshot, setSkillInjectLimitSnapshot] = useState<number | undefined>(
    undefined,
  );
  /**
   * 异源候选推荐（后端从模型管理视图算出来的「真异源」候选）。
   *
   * 旧后端不返回 → undefined（面板显示「手填也能用」，不藏入口也不假装有推荐）。
   */
  const [fallbackSuggestion, setFallbackSuggestion] = useState<
    PurgeFallbackSuggestion | undefined
  >(undefined);
  /** 后端用于判定「异源」的主模型（推荐与体检共用同一个值） */
  const [mainModelSnapshot, setMainModelSnapshot] = useState('');
  /** 「重算推荐」进行中（防连点） */
  const [fallbackRefreshing, setFallbackRefreshing] = useState(false);
  /** 管理面 403「必须先改密码」：整页给引导，而不是只说「加载失败」 */
  const [needsPasswordChange, setNeedsPasswordChange] = useState(false);
  /** 加载失败的具体原因（脱敏后展示；空串=没失败或与改密无关时不显示） */
  const [loadErrorDetail, setLoadErrorDetail] = useState('');
  const [diagnosticReadAt, setDiagnosticReadAt] = useState<number | null>(null);
  const [diagnosticRefreshFailed, setDiagnosticRefreshFailed] = useState(false);
  /** 批量粘贴面板：null=关，否则是哪张词表（就地展开，不引弹窗栈） */
  const [batchPaste, setBatchPaste] = useState<'dead_zone' | 'synonym' | null>(null);
  /** 预览请求进行中（**同步判据**：state 异步，连点会穿透） */
  const previewingRef = useRef(false);
  /** 批量粘贴的 textarea（面板打开时把焦点送进去，省掉一次 Tab） */
  const batchTextRef = useRef<HTMLTextAreaElement | null>(null);
  const [batchText, setBatchText] = useState('');
  /** 上次未保存的草稿备份（与服务器配置不同时才出现） */
  const [draftBackup, setDraftBackup] = useState<DraftBackup | null>(null);
  /**
   * 本会话内「上次保存成功」的时刻。
   *
   * 为什么只记内存、不落 localStorage：它回答的是「我这一次改完存了没有」，
   * 而不是「这个配置历史上被谁改过」——后者后端没存审计，前端编一个时间戳
   * 反而会误导。刷新后从空白开始是对的（那时用户该看的是服务器上的值）。
   */
  const [savedAt, setSavedAt] = useState<number | null>(null);
  /** 与出厂默认的差异（null=没比过；空数组=完全一致） */
  const [defaultsDiff, setDefaultsDiff] = useState<SettingsDiffItem[] | null>(null);
  /** 词表搜索关键词（两张表各一份；只影响显示，不参与保存） */
  const [deadZoneQuery, setDeadZoneQuery] = useState('');
  const [synonymQuery, setSynonymQuery] = useState('');
  /** 「只看会被整理删掉的行」开关（两张表各一份） */
  const [deadZoneIssuesOnly, setDeadZoneIssuesOnly] = useState(false);
  const [synonymIssuesOnly, setSynonymIssuesOnly] = useState(false);
  /**
   * 词表「撤销上一次批量变更」的快照。
   *
   * 只记**一次**：整理/导入/批量粘贴都可能一把改动几十行，用户想退回原来是
   * 逐行删——那种痛感远超「只能退一步」。同一次操作内重复变更会覆盖快照，
   * 语义仍然是「撤销我刚才那一下」。
   */
  const [tableUndo, setTableUndo] = useState<{
    kind: 'dead_zone' | 'synonym';
    rules: PurgeRewriteRule[];
    label: string;
  } | null>(null);
  // 统计口径切换（全程/近 1 小时/近 24 小时）；提前返回之前声明（rules-of-hooks）
  const [statsWindow, setStatsWindow] = useState<'all' | '1h' | '24h' | 'last'>('all');
  /** 仅持久化用户收起的组。总开关关闭期间的临时展开由 usePurgeGroups 管理。 */
  const [collapsedGroups, setCollapsedGroups] = useState<PurgeGroupId[]>(() =>
    readCollapsedGroups((k) => window.localStorage.getItem(k)),
  );
  /** 已点过「怎么修」的告警 code（只用于显示「保存后消失」，不隐藏告警本体） */
  const [healthFixedCodes, setHealthFixedCodes] = useState<string[]>([]);
  // 导入配置文件选择
  const importInputRef = useRef<HTMLInputElement | null>(null);
  // 词表 CSV 导入（死区词/同义词各一个 input，value 清空允许连续导同名文件）
  const deadZoneCsvRef = useRef<HTMLInputElement | null>(null);
  const synonymCsvRef = useRef<HTMLInputElement | null>(null);
  // 模板 JSON 导入（预设粘贴 / 配置级 JSON 复用）
  const templateJsonRef = useRef<HTMLInputElement | null>(null);
  // 技能包导入（ZIP/TAR/TGZ → 技能目录）
  const [skillPkgName, setSkillPkgName] = useState('');
  const [skillPkgOverwrite, setSkillPkgOverwrite] = useState(false);
  const [skillPkgImporting, setSkillPkgImporting] = useState(false);
  const skillPkgInputRef = useRef<HTMLInputElement | null>(null);

  // PUT 互斥：开关乐观保存与底部保存共用一把锁，防止并发 PUT 互相覆盖
  const savingRef = useRef(false);
  // 服务端快照 / 草稿的非渲染引用：开关保存要以「最近一次服务端配置」为基（不夹带未保存编辑），
  // 同时让 toggle 保持稳定引用（Switch 行 memo 才有意义），故不闭包捕获 state。
  const dataRef = useRef<PurgeData | null>(null);
  const draftRef = useRef<PurgeSettings | null>(null);
  /** dirty / save 的实时快照：Ctrl+S 监听只挂一次，不能依赖会变的闭包 */
  const dirtyRef = useRef(false);
  const saveRef = useRef<() => Promise<void>>(async () => {});

  /**
   * 折叠状态落盘：**只存用户手动收起的那些组**。
   *
   * 不存的是「总开关关闭时强制收起」的四组——那是派生状态，存进去会在总开关
   * 重新打开后继续收着（用户从没点过收起）。
   */
  useEffect(() => {
    writeCollapsedGroups(collapsedGroups, lsSetStable, lsRemoveStable);
  }, [collapsedGroups]);

  const { openCount, ctx: groupCtx, openGroup, expandAllGroups, collapseAllGroups } = usePurgeGroups({
    enabled: Boolean(draft?.enabled),
    collapsed: collapsedGroups,
    setCollapsed: setCollapsedGroups,
  });

  useEffect(() => {
    registerOpenGroupHandler(openGroup);
    return () => registerOpenGroupHandler(null);
  }, [openGroup]);

  useEffect(() => {
    dataRef.current = data;
    draftRef.current = draft;
  }, [data, draft]);
  // 词表增删后的焦点回归：'add' → 最后一行首个输入；数字 → 该下标行（删除后补位行）
  const rulesRef = useRef<HTMLDivElement | null>(null);
  const focusRule = useRef<number | 'add' | null>(null);
  // 同义词词表增删后的焦点回归（与死区词表独立，互不干扰）
  const synRulesRef = useRef<HTMLDivElement | null>(null);
  const focusSynRule = useRef<number | 'add' | null>(null);

  // 规则重复检测（大小写不敏感，按 trim 后原文）：
  // 死区词表 / 同义词表 / 模板名各自独立检测；重复项保存前给行内提示（不阻断保存，
  // 与后端 normalize 的静默去重互补——后端截断静默丢弃，前端显式提示）。
  const dupRules = useMemo(
    () => findDuplicates(draft?.rewrite_rules.map((r) => r.from) ?? []),
    [draft?.rewrite_rules],
  );
  // 「整理会删掉哪些行」——与 tidyRules 同判据，供筛选预览
  const deadZoneIssues = useMemo(
    () => new Set(ruleIssues(draft?.rewrite_rules ?? []).map((item) => item.index)),
    [draft?.rewrite_rules],
  );
  const synonymIssues = useMemo(
    () => new Set(ruleIssues(draft?.synonym_pairs ?? []).map((item) => item.index)),
    [draft?.synonym_pairs],
  );
  const dupSynonyms = useMemo(
    () => findDuplicates(draft?.synonym_pairs.map((r) => r.from) ?? []),
    [draft?.synonym_pairs],
  );
  const dupTemplates = useMemo(
    () => findDuplicates(draft?.structured_templates?.map((tpl) => tpl.name) ?? []),
    [draft?.structured_templates],
  );
  // 规则搜索的结果同一区块里既用于计数、又用于渲染；每次渲染只过滤一遍。
  const deadZoneFiltered = useMemo(
    () => filterRules(draft?.rewrite_rules ?? [], deadZoneQuery),
    [draft?.rewrite_rules, deadZoneQuery],
  );
  const synonymFiltered = useMemo(
    () => filterRules(draft?.synonym_pairs ?? [], synonymQuery),
    [draft?.synonym_pairs, synonymQuery],
  );

  // 未保存离开保护：关闭/刷新页签前弹浏览器原生确认（dirty 时才挂监听）
  useEffect(() => {
    if (!dirty) return;
    const handler = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      // Chrome 需要returnValue 才会弹确认框；文案由浏览器统一提供，不可自定义
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);

  // Ctrl/Cmd+S 保存（破甲页最常用的收尾动作；不拦浏览器默认会弹「另存为」）
  useEffect(() => {
    const handler = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's') return;
      // 未改动时放行默认行为：让用户还能用浏览器自带的页面保存
      if (!dirtyRef.current) return;
      event.preventDefault();
      void saveRef.current();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);


  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const res = await api.getPurge();
      if (!res.success || !res.data) throw new Error('load failed');
      // 数据形状显式校验：mock/旧后端可能给出无 settings 的响应，直接读
      // settings.rewrite_rules 会抛 TypeError（原始 JS 异常会污染 console 与错误文案）。
      const settings = (res.data as { settings?: unknown }).settings;
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        throw new Error(t('响应缺少配置数据（settings）'));
      }
      setData(res.data);
      setDiagnosticReadAt(Date.now());
      setDiagnosticRefreshFailed(false);
      setDraft(normalizeSettingsArrays(settings as PurgeData['settings']));
      setNumRaw(numRawOf(res.data.settings));
      setNumErrors({});
      setConfigWarnings(res.data.config_warnings ?? []);
      setConfigWarningItems(res.data.config_warning_items ?? []);
      setSkills(res.data.skills ?? []);
      setSkillDirResolved(res.data.skill_dir_resolved ?? '');
      setSkillDirExists(res.data.skill_dir_exists);
      setSkillInjectLimitSnapshot(res.data.skill_inject_limit);
      setFallbackSuggestion(res.data.fallback_suggestion);
      setMainModelSnapshot(res.data.main_model ?? '');
      // 有未保存备份且与服务器配置不同 → 让用户决定是否恢复（不静默套用，
      // 也不静默丢弃：两种都会让「我上次改的东西哪去了」无从回答）
      const backup = readDraftBackup((k) => window.localStorage.getItem(k));
      if (backup && !settingsEqual(backup.settings, res.data.settings)) {
        setDraftBackup(backup);
      } else {
        setDraftBackup(null);
      }
      setDirty(false);
    } catch (error) {
      setDiagnosticRefreshFailed(true);
      // 首次登录未改密时，管理面一律 403 PASSWORD_CHANGE_REQUIRED（不是 401）。
      // 直接报「加载失败」会让人以为接口坏了——这里显式指路。
      const err = error as { status?: number; message?: string } | undefined;
      const mustChange =
        err?.status === 403 &&
        (getString(AUTH.MUST_CHANGE_PASSWORD) === '1' ||
          /password/i.test(err?.message ?? ''));
      if (mustChange) {
        setNeedsPasswordChange(true);
        setLoadErrorDetail('');
        addToast(t('首次登录需先修改密码，之后才能使用破甲控制台'), 'warning');
      } else {
        // 带上状态码与后端文案（都是给人看的，不含凭据）：只说「加载失败」会把
        // 「后端 500」和「网线掉了」混成一类
        const parts: string[] = [];
        if (typeof err?.status === 'number') parts.push(`HTTP ${err.status}`);
        const msg = (err?.message ?? '').trim();
        // A-11：原始 JS 运行时异常（TypeError 等）不直接渲染给用户——记到 console
        // 供排查，页面上只保留 HTTP 状态与业务文案。
        const isJsError = /Cannot read propert|Cannot set propert|is not a function|undefined is not an object|reading '[^']*'/.test(msg);
        if (isJsError) {
          console.error('[purge-console] 加载失败（原始异常已隐藏）:', error);
        } else if (msg && !/^Request failed with status/i.test(msg)) {
          parts.push(msg.slice(0, 120));
        }
        setLoadErrorDetail(parts.join(' · '));
        addToast(t('加载失败'), 'error');
      }
    } finally {
      setLoading(false);
    }
  }, [addToast, t]);

  useEffect(() => {
    void load();
  }, [load]);

  // 「固定套用预设 id」候选：拉预设库一页（id + title）做 datalist 候选项。
  // 只拉一次；失败静默降级（候选项空表，输入框照常手输，不阻塞保存）。
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await api.listPurgePresets({ limit: 200 });
        if (!alive) return;
        const items = res?.data?.items;
        if (!Array.isArray(items)) return;
        setPresetIdOptions(items.map((item) => ({ id: item.id, title: item.title })));
      } catch {
        // 预设库不可用：候选项留空，手输照常
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  /** 底部保存：校验数字 → 夹取到合法区间 → PUT 整份草稿 */
  /** 编辑中把草稿写进本地备份（dirty 才写；保存成功后清掉） */
  useEffect(() => {
    if (!draft) return;
    if (!dirty) return;
    const timer = window.setTimeout(() => {
      writeDraftBackup(draft, lsSetStable, lsRemoveStable);
    }, 800);
    return () => window.clearTimeout(timer);
  }, [draft, dirty]);

  /**
   * 真正落库的保存体（confirm 通过后的续跑，也是无溢出/空行时的直接路径）。
   *
   * 从 save 抽出来：保存前的「超上限/空原文行」确认从同步 window.confirm 改成异步
   * ConfirmDialog 后，「confirm 通过才执行的操作」必须是个能在 onConfirm 里复用的
   * 命名函数。它重复做 save 头部的守卫与 clamp（读 ref，不依赖 save 的闭包），
   * 保证从弹窗续跑时拿到的仍是最新草稿。
   */
  const doSave = useCallback(async (): Promise<void> => {
    const snapshot = dataRef.current;
    const current = draftRef.current;
    if (!current || !snapshot || savingRef.current) return;
    let next = current;
    const rawNext = { ...numRaw };
    for (const f of NUM_FIELDS) {
      const clamped = Math.min(f.max, Math.max(f.min, Math.trunc(Number(numRaw[f.key]))));
      next = withNum(next, f.key, clamped);
      rawNext[f.key] = String(clamped);
    }
    savingRef.current = true;
    setSaving(true);
    setNumRaw(rawNext);
    try {
      const res = await api.savePurge(next);
      if (!res.success || !res.data) throw new Error('save failed');
      setData(res.data);
      setDraft(normalizeSettingsArrays(res.data.settings));
      setNumRaw(numRawOf(res.data.settings));
      setNumErrors({});
      setDirty(false);
      // 保存成功后旧的词表撤销快照就过期了：它指向的是**已落库之前**的状态，
      // 再点撤销等于把已保存的结果改回去（还不会自动落库），语义上不是「撤销
      // 我刚才那一下」，而是「悄悄改回去」。宁可让入口消失。
      setTableUndo(null);
      // 落库成功 → 草稿备份没有存在意义了（留着反而下次弹「恢复」误导）
      writeDraftBackup(null, lsSetStable, lsRemoveStable);
      setSavedAt(Date.now());
      addToast(t('已保存'), 'success');
    } catch {
      addToast(t('保存失败'), 'error');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [addToast, numRaw, t]);

  /**
   * 保存入口：先做轻量校验（无效数字 / 模板重名直接拦），再决定是直接落库
   * 还是开「超上限/空原文行」确认弹窗。确认通过后在 onConfirm 里续跑 doSave。
   *
   * Ctrl+S（saveRef）与底部「保存」按钮都走这里；确认从同步 window.confirm
   * 改成异步 ConfirmDialog 后，本函数只负责「问」，真正写库在 doSave。
   */
  const save = useCallback(async (): Promise<void> => {
    const snapshot = dataRef.current;
    const current = draftRef.current;
    if (!current || !snapshot || savingRef.current) return;
    const invalid = NUM_FIELDS.filter((f) => {
      const raw = numRaw[f.key].trim();
      return raw === '' || !Number.isFinite(Number(raw));
    });
    if (invalid.length > 0) {
      setNumErrors(Object.fromEntries(invalid.map((f) => [f.key, t('请输入有效数字')])));
      addToast(t('存在无效输入，请检查标红的字段'), 'warning');
      return;
    }
    // 模板重名阻断保存：active_template 按名匹配，重名会让「当前启用模板」悬空命中错行
    if (dupTemplates.size > 0) {
      addToast(t('存在重复的模板名称，请先修改再保存'), 'warning');
      return;
    }
    // 超上限**保存前必须确认**：后端 normalize 会静默截断，只靠输入框下的红字提示
    // 用户照样点保存、然后发现尾巴没了。集中汇总所有会被截断的字段，一次问清。
    const overflows = collectCapOverflows(current);
    // 空原文行会被后端静默剔除：一起问，别让用户保存完才发现少了一行
    const empties = countEmptyFromRules(current);
    const emptyParts = [
      empties.deadZone > 0
        ? t('死区词改写 {{n}} 行未填原文', { n: empties.deadZone })
        : '',
      empties.synonym > 0 ? t('同义词 {{n}} 行未填原文', { n: empties.synonym }) : '',
    ].filter(Boolean);
    if (overflows.length > 0 || emptyParts.length > 0) {
      const capDetail = overflows
        .map((item) =>
          t('{{label}} {{n}} 项（将丢弃 {{drop}} 项）', {
            label: t(item.label),
            n: item.n,
            drop: item.n - item.cap,
          }),
        )
        .join('；');
      const detail = [capDetail, ...emptyParts].filter(Boolean).join('；');
      const question =
        overflows.length > 0
          ? t('{{detail}}。保存只保留各字段的上限、并丢弃空原文行，继续？', { detail })
          : t('{{detail}}，保存时这些行会被丢弃。继续？', { detail });
      setConfirmState({
        title: t('确认保存'),
        message: question,
        confirmText: t('保存'),
        danger: true,
        onConfirm: () => doSave(),
      });
      return;
    }
    await doSave();
  }, [addToast, doSave, dupTemplates.size, numRaw, t]);

  /**
   * 重置为默认：拉出厂默认配置填进**草稿**（不直接保存）。
   *
   * 为什么走服务端取默认值而不是前端硬编码：默认值是有语义的（总开关默认开、
   * 子开关默认组合、词表初始内容），前端硬编码会与后端 `PurgeSettings::default()`
   * 漂移；服务端还做了 normalize，与「全新安装首次保存」结果一致。
   */
  const resetToDefaults = useCallback((): void => {
    setConfirmState({
      title: t('重置为默认'),
      message: t('将把出厂默认配置填入草稿（未保存的编辑会丢失）。继续？'),
      confirmText: t('重置'),
      danger: true,
      onConfirm: async () => {
        try {
          const res = await api.getPurgeDefaults();
          if (!res.success || !res.data) throw new Error('defaults failed');
          setDraft(normalizeSettingsArrays(res.data.settings));
          setNumRaw(numRawOf(res.data.settings));
          setNumErrors({});
          setDirty(true);
          setPreviewOut(null);
          setPreviewBase(null);
          setPreviewMeta(null);
          setPreviewDetail(null);
          addToast(t('已填入出厂默认配置，确认无误后点「保存」生效'), 'success');
        } catch {
          addToast(t('读取出厂默认配置失败'), 'error');
        }
      },
    });
  }, [addToast, t]);

  // 把最新的 dirty / save 交给 Ctrl+S 监听（监听只挂一次，读 ref 拿实时值）
  useEffect(() => {
    dirtyRef.current = dirty;
    saveRef.current = save;
  }, [dirty, save]);

  /**
   * 开关：乐观翻本键，失败只回滚该键。
   * PUT 以服务端最近一次已知配置为基（只翻这一个键），不夹带草稿里未保存的文本编辑；
   * 成功后同步 data（服务端真相）并把该键对齐服务端归一化结果，draft 的其它未保存编辑原样保留。
   * 引用稳定（依赖 refs 而非 state），使 Switch 行可被 memo 跳过重渲染。
   */
  const toggle = useCallback((key: BoolKey, next: boolean): void => {
    const snapshot = dataRef.current;
    const current = draftRef.current;
    if (!snapshot || !current || savingRef.current) return;
    const prev = Boolean(current[key]);
    if (prev === next) return;
    savingRef.current = true;
    setSaving(true);
    setDraft({ ...current, [key]: next } as PurgeSettings);
    void (async () => {
      try {
        const res = await api.savePurge({ ...snapshot.settings, [key]: next } as PurgeSettings);
        if (!res.success || !res.data) throw new Error('toggle failed');
        const fresh = res.data;
        setData(fresh);
        setDraft((d) => (d ? ({ ...d, [key]: Boolean(fresh.settings[key]) } as PurgeSettings) : d));
      } catch {
        setDraft((d) => (d ? ({ ...d, [key]: prev } as PurgeSettings) : d));
        addToast(t('保存失败'), 'error');
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    })();
  }, [addToast, t]);

  const patch = useCallback((part: Partial<PurgeSettings>): void => {
    setDirty(true);
    setDraft((d) => (d ? { ...d, ...part } : d));
  }, []);

  const patchRule = useCallback((index: number, part: Partial<PurgeRewriteRule>): void => {
    setDirty(true);
    setDraft((d) =>
      d
        ? {
            ...d,
            rewrite_rules: d.rewrite_rules.map((rule, i) => (i === index ? { ...rule, ...part } : rule)),
          }
        : d,
    );
  }, []);

  /**
   * 上移/下移一条规则。
   *
   * 为什么要可调序：改写**按表序执行**，重复 `from` 只有最靠前那条生效（`ruleRowHint`
   * 已经这么告诉用户了）。若没有调序入口，用户看到「只有最靠前的生效」却无从把想
   * 要的那条挪上去——提示就成了风凉话。
   */
  const moveRule = useCallback((index: number, delta: -1 | 1): void => {
    setDirty(true);
    setDraft((d) =>
      d
        ? {
            ...d,
            rewrite_rules: swapRules(d.rewrite_rules, index, delta),
          }
        : d,
    );
  }, []);

  const moveSynonymRule = useCallback((index: number, delta: -1 | 1): void => {
    setDirty(true);
    setDraft((d) =>
      d
        ? {
            ...d,
            synonym_pairs: swapRules(d.synonym_pairs, index, delta),
          }
        : d,
    );
  }, []);

  /** 批量停用异常行（不删：删是不可逆的，停用还能回填后再启用） */
  const disableIssues = useCallback(
    (kind: 'dead_zone' | 'synonym'): void => {
      const issues = kind === 'dead_zone' ? deadZoneIssues : synonymIssues;
      if (issues.size === 0) return;
      setConfirmState({
        title: t('停用异常行'),
        message: t('将停用 {{n}} 条异常行（不删除，之后可再启用）。继续？', { n: issues.size }),
        confirmText: t('停用'),
        onConfirm: () => {
          setDirty(true);
          setDraft((d) => {
            if (!d) return d;
            return kind === 'dead_zone'
              ? { ...d, rewrite_rules: disableRulesAt(d.rewrite_rules, issues) }
              : { ...d, synonym_pairs: disableRulesAt(d.synonym_pairs, issues) };
          });
          addToast(t('已停用 {{n}} 条异常行', { n: issues.size }), 'success');
        },
      });
    },
    [addToast, deadZoneIssues, synonymIssues, t],
  );

  /**
   * Esc 关闭当前打开的面板（批量粘贴 → 预设详情，按「最上层」顺序取第一个）。
   *
   * 为什么需要：这些面板打开后，键盘用户只能 Tab 到关闭按钮才能收起；鼠标用户也
   * 习惯按 Esc。列表里所有弹层都声明在这里，新增面板要同步加进 `closers`，
   * 否则就会出现「别的都能 Esc、这个不能」的不一致。
   */
  useEffect(() => {
    const closers: Array<{ isOpen: boolean; close: () => void }> = [
      { isOpen: batchPaste !== null, close: () => setBatchPaste(null) },
    ];
    const active = closers.find((item) => item.isOpen);    if (!active) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      // 正在文本框里打字时也允许 Esc 收起面板（textarea 的 Esc 没有其他用途）
      event.stopPropagation();
      active.close();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [batchPaste]);

  /** 面板打开就把焦点送进 textarea：键盘用户点开就能直接粘，不用再 Tab 一次 */
  useEffect(() => {
    if (batchPaste === null) return;
    batchTextRef.current?.focus();
  }, [batchPaste]);

  /** 撤销上一次词表批量变更（整理 / 批量粘贴 / 导入 CSV 共用一条撤销） */
  const undoTableChange = useCallback((): void => {
    const snapshot = tableUndo;
    if (!snapshot) return;
    setDirty(true);
    setDraft((d) => (d ? applyUndo(d, snapshot) : d));
    setTableUndo(null);
    addToast(
      t('已撤销「{{label}}」，词表恢复为变更前的 {{n}} 行', {
        label: snapshot.label,
        n: snapshot.rules.length,
      }),
      'success',
    );
  }, [addToast, t, tableUndo]);

  /** 批量粘贴：解析后追加到对应词表（去重、跳过坏行并如实回报） */
  const applyBatchPaste = useCallback((): void => {
    const current = draft;
    if (!batchPaste || !current) return;
    const table: 'rewrite_rules' | 'synonym_pairs' =
      batchPaste === 'dead_zone' ? 'rewrite_rules' : 'synonym_pairs';
    const existing: PurgeRewriteRule[] =
      table === 'rewrite_rules' ? current.rewrite_rules : current.synonym_pairs;
    // 注意：**不要**在 `setDraft(updater)` 里收集计数——React 的 updater 是异步
    // 执行的，toast 会在计数还是 0 的时候弹出去（实测会报「没有可添加」，而规则
    // 其实已经加进去了）。计数必须在这里同步算完。
    const { rules, dropped } = parseBatchRules(batchText, existing);
    const dropNote = batchDropNote(dropped, (key, params) => t(key, params));
    if (rules.length === 0) {
      addToast(
        dropNote
          ? t('没有解析出规则：{{detail}}', { detail: dropNote })
          : t('没有可添加的规则（可能与现有行重复）'),
        'error',
      );
      return;
    }
    setDirty(true);
    setTableUndo(
      undoSnapshot(
        batchPaste === 'dead_zone' ? 'dead_zone' : 'synonym',
        existing,
        t('批量粘贴'),
      ),
    );
    setDraft(
      table === 'rewrite_rules'
        ? { ...current, rewrite_rules: [...existing, ...rules] }
        : { ...current, synonym_pairs: [...existing, ...rules] },
    );
    addToast(
      dropNote
        ? t('已添加 {{n}} 条；{{detail}}', { n: rules.length, detail: dropNote })
        : t('已添加 {{n}} 条规则', { n: rules.length }),
      dropNote ? 'warning' : 'success',
    );
    setBatchPaste(null);
    setBatchText('');
  }, [addToast, batchPaste, batchText, draft, t]);

  const addRule = useCallback((): void => {
    setDirty(true);
    focusRule.current = 'add';
    setDraft((d) => (d ? { ...d, rewrite_rules: [...d.rewrite_rules, { from: '', to: '' }] } : d));
  }, []);

  const removeRule = useCallback((index: number): void => {
    setDirty(true);
    focusRule.current = index;
    setDraft((d) => (d ? { ...d, rewrite_rules: d.rewrite_rules.filter((_, i) => i !== index) } : d));
  }, []);

  const patchSynonymRule = useCallback((index: number, part: Partial<PurgeRewriteRule>): void => {
    setDirty(true);
    setDraft((d) =>
      d
        ? {
            ...d,
            synonym_pairs: d.synonym_pairs.map((rule, i) => (i === index ? { ...rule, ...part } : rule)),
          }
        : d,
    );
  }, []);

  const addSynonymRule = useCallback((): void => {
    setDirty(true);
    focusSynRule.current = 'add';
    setDraft((d) => (d ? { ...d, synonym_pairs: [...d.synonym_pairs, { from: '', to: '' }] } : d));
  }, []);

  const removeSynonymRule = useCallback((index: number): void => {
    setDirty(true);
    focusSynRule.current = index;
    setDraft((d) => (d ? { ...d, synonym_pairs: d.synonym_pairs.filter((_, i) => i !== index) } : d));
  }, []);

  /** 结构化模板编辑：空模板表按空数组处理（旧后端不返回该字段） */
  const patchTemplate = useCallback((index: number, part: Partial<PurgeTemplate>): void => {
    setDirty(true);
    setDraft((d) =>
      d
        ? {
            ...d,
            structured_templates: (d.structured_templates ?? []).map((tpl, i) =>
              i === index ? { ...tpl, ...part } : tpl,
            ),
          }
        : d,
    );
  }, []);

  /**
   * 预设落盘后的技能快照刷新。
   *
   * 只重拉 `skills`，**不动 draft**——预设页与表单是两套状态，整页 `load()` 会把
   * 用户未保存的编辑抹掉。
   */
  const refreshSkills = useCallback(async (): Promise<void> => {
    try {
      const res = await api.getPurge({ skills: 'fresh' });
      if (res.success && res.data) {
        setSkills(res.data.skills ?? []);
        setSkillDirResolved(res.data.skill_dir_resolved ?? '');
        setSkillDirExists(res.data.skill_dir_exists);
      }
    } catch {
      // 刷新失败不影响写入结果，静默即可
    }
  }, []);

  /**
   * 重算异源推荐（`models=fresh` 跳过模型管理视图缓存）。
   *
   * 为什么单独一条通道：模型管理页刚改了渠道/定价，回破甲页想立刻看到新推荐，
   * 不该等 30 秒缓存过期、也不该重拉整页快照（会覆盖未保存的草稿）。
   */
  const refreshFallbackSuggestion = useCallback(async (): Promise<void> => {
    setFallbackRefreshing(true);
    try {
      const res = await api.suggestPurgeFallback({ models: 'fresh' });
      const data = res?.data;
      if (data) {
        setFallbackSuggestion(data);
        if (res.main_model) setMainModelSnapshot(res.main_model);
      }
    } catch (error) {
      addToast((error as Error)?.message || t('重算推荐失败'), 'error');
    } finally {
      setFallbackRefreshing(false);
    }
  }, [addToast, t]);

  /**
   * 一键填入推荐异源 → **只改草稿**（用户点保存才落库）。
   *
   * 为什么不自动保存：线上可能已有一份管理员自己挑的列表，自动覆盖等于替他做
   * 决定；与「设为结构化模板」同口径（先改草稿，保存时一起提交）。
   */
  const applyFallbackSuggestion = useCallback(
    (models: string[]): void => {
      // `patch` 自己会置 dirty
      patch({ fallback_models: models });
      addToast(
        t('已填入 {{n}} 个推荐异源模型（记得点保存生效）', { n: models.length }),
        'success',
      );
    },
    [addToast, patch, t],
  );

  /** 技能包导入（ZIP/TAR/TGZ → 技能目录）；成功后只刷新技能快照，不动草稿 */
  const handleImportSkill = useCallback(
    async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;
      setSkillPkgImporting(true);
      try {
        const res = await api.importPurgeSkills(file, {
          name: skillPkgName.trim() || undefined,
          overwrite: skillPkgOverwrite,
        });
        if (!res.success || !res.data) throw new Error(t('导入技能包失败'));
        addToast(
          t('已导入技能包：{{dir}}（{{files}} 个文件）', {
            dir: res.data.dir,
            files: res.data.files,
          }),
          'success',
        );
        await refreshSkills();
      } catch (err) {
        addToast(err instanceof Error ? err.message : t('导入技能包失败'), 'error');
      } finally {
        setSkillPkgImporting(false);
      }
    },
    [addToast, refreshSkills, skillPkgName, skillPkgOverwrite, t],
  );

  /** 预设 → 结构化模板草稿（同名 upsert；不直接 PUT，用户手动保存） */
  const applyPresetTemplate = useCallback((name: string, text: string): void => {
    setDirty(true);
    setDraft((d) => {
      if (!d) return d;
      const templates = [...(d.structured_templates ?? [])];
      const index = templates.findIndex((tpl) => tpl.name === name);
      if (index >= 0) templates[index] = { name, text };
      else templates.push({ name, text });
      return { ...d, structured_templates: templates };
    });
  }, []);

  const addTemplate = useCallback((): void => {
    setDirty(true);
    setDraft((d) =>
      d ? { ...d, structured_templates: [...(d.structured_templates ?? []), { name: '', text: '' }] } : d,
    );
  }, []);

  const removeTemplate = useCallback((index: number): void => {
    setDirty(true);
    setDraft((d) => {
      if (!d) return d;
      const templates = (d.structured_templates ?? []).filter((_, i) => i !== index);
      // 删除的正是当前启用模板 → 清空选择（回退 structured_suffix），避免悬空引用
      const removed = (d.structured_templates ?? [])[index];
      const active = d.active_template && removed && d.active_template === removed.name ? '' : d.active_template;
      return { ...d, structured_templates: templates, active_template: active ?? '' };
    });
  }, []);

  /** 导入模板 JSON：同名 upsert（已有同名被覆盖计数 skipped-over），新名追加 */
  const importTemplateJson = useCallback(
    async (file: File | null): Promise<void> => {
      if (!file) return;
      const raw = await file.text().catch(() => null);
      if (raw === null) {
        addToast(t('导入失败：无法读取文件'), 'error');
        return;
      }
      const parsed = parseTemplateJson(raw);
      if ('error' in parsed) {
        addToast(
          parsed.error === 'not-json'
            ? t('导入失败：不是有效的 JSON')
            : t('导入失败：没有可用的模板（需 {name, text} 字段）'),
          'error',
        );
        return;
      }
      setDirty(true);
      setDraft((d) => {
        if (!d) return d;
        const existing = [...(d.structured_templates ?? [])];
        const keys = new Set(existing.map((tpl) => tpl.name.trim().toLowerCase()));
        let replaced = 0;
        let appended = 0;
        for (const tpl of parsed.templates) {
          const key = tpl.name.toLowerCase();
          const idx = existing.findIndex((e) => e.name.trim().toLowerCase() === key);
          if (idx >= 0) {
            existing[idx] = tpl;
            replaced += 1;
          } else {
            existing.push(tpl);
            keys.add(key);
            appended += 1;
          }
        }
        addToast(
          t('模板已导入：新增 {{added}} / 覆盖同名 {{replaced}}（保存后生效）', {
            added: appended,
            replaced,
          }),
          'success',
        );
        return { ...d, structured_templates: existing };
      });
      focusFixTarget('templates');
    },
    [addToast, t],
  );

  /**
   * 改写预览：以当前草稿为配置试跑样例输入（dry-run，不写统计、不落库）。
   *
   * 两种模式（默认文本，旧行为不变）：
   * - 文本：输入支持角色前缀行（`system:`/`user:`/`assistant:` 开头开新消息，
   *   见 `parsePreviewMessages`）；裸文本仍视作单条 user。多消息时输出整段对话
   *   （每条前带 `[role]` 标记），单条时保持原文不加标记。
   * - 图片：样例文本作为**单条** `prompt` 发送，按 `/v1/images/*` 同一治理链预演
   *   （网关提示词 + 按模型套用的预设含通用兜底），展示返回的最终 prompt。
   */
  const runPreview = useCallback(
    async (inputOverride?: string, modeOverride?: PurgePreviewMode): Promise<void> => {
    const current = draftRef.current;
    // **用 ref 而不是 state 做并发判据**：`setPreviewing(true)` 是异步的，快速连点
    // 两次时第二次调用读到的还是旧的 `previewing=false`，会穿透判据发出两个请求；
    // 结果谁后到谁覆盖，用户看到的是「点了一下却跳了个别的结果」。
    if (!current || previewingRef.current) return;
    previewingRef.current = true;
    // 「按已保存配置预览」：草稿有未保存编辑时，用它区分「线上现在会怎样」
    // 与「保存后会怎样」——两者输出不同正是排障要看的对比。
    const saved = dataRef.current?.settings;
    const usingSaved = previewSavedOnly && saved;
    const settings = usingSaved ? saved : current;
    // 单条词表规则的「试」按钮传 override：setState 是异步的，直接用 state
    // 会拿到上一次的样例（跑出来的结果对不上点的那一行）。
    const input = inputOverride ?? previewInput;
    const mode = modeOverride ?? previewMode;
    const request = buildPurgePreviewPayload(mode, input, settings, previewModel, previewProvider);
    if (!request) {
      // P1-11（UI-AUDIT-2）：这个早退分支在锁**之后**、try/finally **之前** ——
      // 不复位的话，一次空样例输入就会让 previewingRef 永久为 true，
      // 本页生命周期内所有预览/「试」都会被并发判据静默拦掉。
      previewingRef.current = false;
      addToast(t('请输入预览样例'), 'warning');
      return;
    }
    setPreviewing(true);
    try {
      const res = await api.previewPurge(request);
      if (!res.success || !res.data) throw new Error('preview failed');
      if (mode === 'image') {
        const out = res.data.prompt;
        if (typeof out !== 'string') throw new Error('preview failed');
        // 图片模式：输入样例即基线，返回的最终 prompt 与它做 diff
        setPreviewBase(input);
        setPreviewOut(out);
      } else {
        const back = res.data.messages;
        if (!Array.isArray(back)) throw new Error('preview failed');
        // diff 基线：输入原样（角色标记与输出同构）；辅助消息（消息数变化时
        // 逐条配对不可靠）退化为整红整绿。
        setPreviewBase(formatPreviewMessages(request.messages ?? []));
        setPreviewOut(formatPreviewMessages(back));
      }
      setPreviewMeta(res.data.applied);
      setPreviewDetail(res.data.detail ?? null);
      // 试跑成功才入历史（失败/校验不过的输入不记）；超长样例不入库
      if (input.length <= PREVIEW_HISTORY_ITEM_MAX) {
        setPreviewHistory((prev) =>
          writePreviewHistory(prev, input, lsSetStable),
        );
      }
    } catch {
      // 失败要清掉上一次的结果区：否则界面留着旧 diff，而输入框已经是
      // 新内容——看上去像「这个新输入预览出来是这样」，属误导。
      setPreviewOut(null);
      setPreviewBase(null);
      setPreviewMeta(null);
      setPreviewDetail(null);
      addToast(t('预览失败（上一次结果已清空，避免与新输入混淆）'), 'error');
    } finally {
      previewingRef.current = false;
      setPreviewing(false);
    }
    },
    // 不再依赖 `previewing`：判据已改用 ref，留着它会让 callback 每次预览都重建
    [addToast, previewInput, previewMode, previewModel, previewProvider, previewSavedOnly, t],
  );

  /** 切换预览模式：清掉上一次结果，避免旧模式的 diff 挂在新模式下被误读 */
  const changePreviewMode = useCallback(
    (mode: PurgePreviewMode): void => {
      if (previewMode === mode) return;
      setPreviewMode(mode);
      setPreviewOut(null);
      setPreviewBase(null);
      setPreviewMeta(null);
      setPreviewDetail(null);
    },
    [previewMode],
  );

  /** 「恢复简洁默认」：只改草稿（关结构化提示、清模板选择与后缀），保存后生效 */
  const restoreSimpleStructuredDefaults = useCallback((): void => {
    patch(SIMPLE_STRUCTURED_DEFAULTS);
    addToast(t('已恢复简洁默认草稿：关闭结构化提示、清空模板选择与后缀，保存后生效'), 'success');
  }, [addToast, patch, t]);

  /**
   * 「试」单条词表规则：用它自己的原文做预览样例并立刻跑一次。
   *
   * 为什么直接跑而不是只填样例：用户点「试」就是想立刻看到「这条到底命中没
   * 命中」（表序、停用、链式改写都会影响结果），再让他手动点一次预览是多余
   * 的一步。override 参数是为了避开 setState 异步——见 runPreview 的注释。
   * 「试」永远走文本 messages 路径（规则正是文本改写链），不随预览模式变。
   */
  const probeRule = useCallback(
    (rule: PurgeRewriteRule): void => {
      const sample = skillKeywordSample(rule.from);
      if (!sample) return;
      setPreviewInput(sample);
      setPreviewMode('text');
      focusFixTarget('preview');
      void runPreview(sample, 'text');
    },
    [runPreview],
  );

  /**
   * 整理词表（删空 from / 删空 to / 原文去重）。
   *
   * 空 `to` 的语义是「删掉这个词」，容易被当成「还没填」留在表里；空 `from`
   * 后端 normalize 直接丢。整理前先报出各类条数让用户确认，整理后如实回报。
   */
  const tidyTable = useCallback(
    (kind: 'dead_zone' | 'synonym'): void => {
      const current = draftRef.current;
      if (!current) return;
      const rules = kind === 'dead_zone' ? current.rewrite_rules : current.synonym_pairs;
      const result = tidyRules(rules);
      const summary = tidySummary(result);
      if (summary.removed === 0) {
        addToast(t('词表已经干净，没有可整理的行'), 'success');
        return;
      }
      const detail = [
        summary.parts.emptyFrom > 0 ? t('原文为空 {{n}} 条', { n: summary.parts.emptyFrom }) : '',
        summary.parts.emptyTo > 0 ? t('改写为空 {{n}} 条', { n: summary.parts.emptyTo }) : '',
        summary.parts.duplicate > 0 ? t('原文重复 {{n}} 条', { n: summary.parts.duplicate }) : '',
      ]
        .filter(Boolean)
        .join('、');
      setConfirmState({
        title: t('整理词表'),
        message: t('将删除 {{n}} 行（{{detail}}），剩余 {{kept}} 行。继续？', {
          n: summary.removed,
          detail,
          kept: result.kept.length,
        }),
        confirmText: t('整理'),
        danger: true,
        onConfirm: () => {
          setDirty(true);
          setTableUndo(undoSnapshot(kind, rules, t('整理词表')));
          setDraft((d) =>
            d
              ? {
                  ...d,
                  rewrite_rules: kind === 'dead_zone' ? result.kept : d.rewrite_rules,
                  synonym_pairs: kind === 'synonym' ? result.kept : d.synonym_pairs,
                }
              : d,
          );
          addToast(
            t('已整理：删除 {{n}} 行，剩余 {{kept}} 行（{{detail}}）', {
              n: summary.removed,
              kept: result.kept.length,
              detail,
            }),
            'success',
          );
        },
      });
    },
    [addToast, t],
  );

  // ── 词表 CSV 导入导出（死区词/同义词单表，进草稿不直接保存）──────────────
  //
  // 两列 `from,to`（表头可选）；RFC 4180 转义复用 toCsv / downloadText。

  /** 复制整张词表为 Tab 分隔文本（可直接粘进 Excel 或另一张表的「批量粘贴」） */
  const copyRulesTable = useCallback(
    async (kind: 'dead_zone' | 'synonym'): Promise<void> => {
      const draftNow = draftRef.current;
      if (!draftNow) return;
      const rules = kind === 'dead_zone' ? draftNow.rewrite_rules : draftNow.synonym_pairs;
      if (rules.length === 0) {
        addToast(t('词表为空，无可复制内容'), 'warning');
        return;
      }
      const copied = await copyText(rulesToText(rules));
      addToast(
        copied
          ? t('已复制 {{n}} 行（Tab 分隔，可直接粘进 Excel）', { n: rules.length })
          : t('复制失败（浏览器可能禁用了剪贴板权限）'),
        copied ? 'success' : 'error',
      );
    },
    [addToast, t],
  );

  const exportRulesCsv = useCallback(
    (kind: 'dead_zone' | 'synonym'): void => {
      const draftNow = draftRef.current;
      if (!draftNow) return;
      const rules = kind === 'dead_zone' ? draftNow.rewrite_rules : draftNow.synonym_pairs;
      if (rules.length === 0) {
        addToast(t('词表为空，无可导出内容'), 'warning');
        return;
      }
      const filename = `aigx-purge-${kind}-${new Date().toISOString().slice(0, 10)}.csv`;
      downloadText(filename, toCsv(rules.map((r) => ({ from: r.from, to: r.to }))) + '\n');
      addToast(t('词表已导出为 CSV'), 'success');
    },
    [addToast, t],
  );

  /**
   * 导出四档统计（宽表 CSV）。
   *
   * 走后端 /api/purge/stats.csv 而不是在前端拼字符串：窗口档依赖服务端
   * 事件环（前端只有当前档的快照），只有后端能一次给全四档。
   */
  /**
   * 与出厂默认比对当前草稿。
   *
   * 场景：接手别人的破甲配置时，「有改动」没有信息量——要知道**偏离默认的是哪
   * 几项**，才能判断哪些是刻意调过的、哪些是忘在那儿的。
   *
   * 用草稿而不是已保存值：用户此刻看到的就是草稿，比的是「眼前这套 vs 默认」。
   */
  const compareDefaults = useCallback(async (): Promise<void> => {
    const current = draftRef.current;
    if (!current) return;
    try {
      const res = await api.getPurgeDefaults();
      if (!res.success || !res.data?.settings) throw new Error('defaults failed');
      const items = diffSettings(res.data.settings, current, 'editor');
      setDefaultsDiff(items);
    } catch {
      addToast(t('读取出厂默认失败'), 'error');
    }
  }, [addToast, t]);

  const previewDiagnostic = useCallback((destination: 'clipboard' | 'agent'): void => {
    if (!data) return;
    const summary = buildConsoleDiagnostic({
      fetchedAt: diagnosticReadAt,
      uptimeSeconds: data.runtime.uptime_secs,
      refreshFailed: diagnosticRefreshFailed,
      hasUnsavedDraft: dirty,
      translate: (key) => t(key),
    });
    const payload = destination === 'agent'
      ? `${t('请仅根据以下摘要排查页面读取问题，不读取额外配置，也不执行写操作。')}\n\n${summary}`
      : summary;
    setConfirmState({
      title: t('预览排障摘要'),
      message: (
        <>
          <p>{t('摘要只含读取状态与运行时长，不含配置、请求正文或内部地址。')}</p>
          <pre className="purge-diagnostic-preview" data-testid="purge-diagnostic-preview">{payload}</pre>
          {destination === 'agent' ? <p>{t('确认后只填入 AI 运维草稿，不自动发送。')}</p> : null}
        </>
      ),
      confirmText: destination === 'agent' ? t('带入 AI 运维草稿') : t('复制'),
      onConfirm: async () => {
        if (destination === 'agent') {
          if (!writePurgeAiHandoff(payload, handoffStorage)) {
            throw new Error(t('浏览器无法保存交接草稿。可以改用明确的复制操作。'));
          }
          navigate('/agent');
          return;
        }
        if (!(await copyText(payload))) {
          throw new Error(t('复制失败（浏览器可能禁用了剪贴板权限）'));
        }
        addToast(t('已复制脱敏排障摘要'), 'success');
      },
    });
  }, [addToast, data, diagnosticReadAt, diagnosticRefreshFailed, dirty, navigate, t]);

  /** 复制体检结果为纯文本（工单证据：出了什么问题、按级分组） */
  const copyWarningReport = useCallback(async (): Promise<void> => {
    const items =
      configWarningItems.length > 0
        ? sortWarningsBySeverity(
            configWarningItems.map((w) => ({
              message: w.message,
              severity: w.severity ?? 'error',
            })),
          )
        : configWarnings.map((message) => ({ message, severity: 'error' }));
    const copied = await copyText(warningReportText(items, (key) => t(key)));
    addToast(
      copied ? t('已复制体检结果') : t('复制失败（浏览器可能禁用了剪贴板权限）'),
      copied ? 'success' : 'error',
    );
  }, [addToast, configWarningItems, configWarnings, t]);

  /** 复制生效项为纯文本（贴工单/群聊时不用手动抄） */
  /** 复制改写结果（手动选取一段 `<pre>` 的文本很难，尤其含 `[role]` 分段时） */
  const copyPreviewOut = useCallback(async (): Promise<void> => {
    const text = previewOut;
    if (!text) {
      addToast(t('还没有改写结果，先跑一次预览'), 'warning');
      return;
    }
    const copied = await copyText(text);
    addToast(
      copied ? t('已复制改写结果') : t('复制失败（浏览器可能禁用了剪贴板权限）'),
      copied ? 'success' : 'error',
    );
  }, [addToast, previewOut, t]);

  const copyActiveSummary = useCallback(async (): Promise<void> => {
    const current = draftRef.current;
    if (!current) return;
    const text = summaryTextWithOff(
      buildActiveSummary(current),
      configuredButOff(current),
      (key, params) => t(key, params),
    );
    const copied = await copyText(text);
    addToast(
      copied ? t('已复制生效项清单') : t('复制失败（浏览器可能禁用了剪贴板权限）'),
      copied ? 'success' : 'error',
    );
  }, [addToast, t]);

  /**
   * 清零统计：把此刻作为新的观察基线。
   *
   * 为什么需要：累计值是进程级的，改完配置想验证「生效后有没有效果」时，旧历史
   * 混在里面比不出来；等重启清零不现实。只清计数，不动配置、不动「上次运行」快照。
   */
  const resetStats = useCallback((): void => {
    setConfirmState({
      title: t('清零统计'),
      message: t('清零后累计统计与时间窗计数都会归零（不影响配置）。继续？'),
      confirmText: t('清零'),
      danger: true,
      onConfirm: async () => {
        try {
          const res = await api.resetPurgeStats();
          if (!res.success) throw new Error('reset failed');
          addToast(t('统计已清零，之后的数据从零开始累计'), 'success');
          // Refresh metrics only; a stats reset must not reload the editor or clear its draft.
          try {
            const fresh = await api.getPurge();
            if (!fresh.success || !fresh.data) throw new Error('stats refresh failed');
            const { stats, stats_1h, stats_24h, stats_since, stats_last_run } = fresh.data;
            setData((current) => current ? { ...current, stats, stats_1h, stats_24h, stats_since, stats_last_run } : current);
          } catch {
            // The reset succeeded. Do not report it as a failed mutation if refresh fails.
            addToast(t('刷新失败'), 'warning');
          }
        } catch {
          addToast(t('统计清零失败'), 'error');
        }
      },
    });
  }, [addToast, t]);

  const exportStatsCsv = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch(`${API_BASE}/purge/stats.csv`, { headers: authHeaders() });
      if (res.status === 401) {
        handleUnauthorized();
      }
      if (!res.ok) throw new Error(`status ${res.status}`);
      const text = await res.text();
      downloadText(
        `aigx-purge-stats-${new Date().toISOString().slice(0, 10)}.csv`,
        text,
      );
      addToast(t('统计已导出为 CSV'), 'success');
      // 有下界档要说清楚哪几档不准：CSV 里 lower_bound 只是 0/1，运维不知道它是
      // 「下界标记」，会把「近 1h 拒答 3 次」当精确值。事件环覆盖后只会少算。
      const lowerBound = statsExportNote([
        { label: t('近 1 小时'), truncated: dataRef.current?.stats_1h?.truncated },
        { label: t('近 24 小时'), truncated: dataRef.current?.stats_24h?.truncated },
      ]);
      if (lowerBound) {
        addToast(
          t('{{windows}} 是下界估计（事件环被覆盖），lower_bound=1 表示该档只会少算', {
            windows: lowerBound,
          }),
          'warning',
        );
      }
    } catch {
      addToast(t('统计导出失败'), 'error');
    }
  }, [addToast, t]);

  /**
   * CSV「替换模式」落草稿体（confirm 通过后的续跑，也是空表时的直接路径）。
   *
   * 抽出来是因为替换前确认从同步 window.confirm 改成异步 ConfirmDialog：整表替换
   * 的副作用（置 dirty / 拍撤销快照 / 写草稿 / 提示）必须能在 onConfirm 里复用。
   */
  const applyCsvReplace = useCallback(
    (kind: 'dead_zone' | 'synonym', parsed: Array<{ from: string; to: string }>): void => {
      const existing = draftRef.current;
      const currentRules =
        kind === 'dead_zone' ? existing?.rewrite_rules ?? [] : existing?.synonym_pairs ?? [];
      setDirty(true);
      setTableUndo(undoSnapshot(kind, currentRules, t('导入 CSV（替换）')));
      setDraft((d) =>
        d
          ? {
              ...d,
              rewrite_rules: kind === 'dead_zone' ? parsed : d.rewrite_rules,
              synonym_pairs: kind === 'synonym' ? parsed : d.synonym_pairs,
            }
          : d,
      );
      const replacedBase =
        kind === 'dead_zone'
          ? t('已用 {{count}} 条替换死区词表，检查无误后点「保存」生效', {
              count: parsed.length,
            })
          : t('已用 {{count}} 条替换同义词表，检查无误后点「保存」生效', {
              count: parsed.length,
            });
      const overCap =
        parsed.length > RULE_TABLE_CAP
          ? ` · ${t('超过上限 {{cap}} 条：保存只保留前 {{cap}} 条', { cap: RULE_TABLE_CAP })}`
          : '';
      addToast(replacedBase + overCap, overCap ? 'warning' : 'success');
    },
    [addToast, t],
  );

  /**
   * 导入 CSV → 追加进草稿（与「添加规则」同口径：不整表替换，重复项靠行内提示）。
   * 导入前对现有草稿做 from 冲突预检：全部重复 → 警告口径（可能导错文件/表）；
   * 部分重复 → 成功口径附重复数；行内 `——dupHint` 仍逐行标注。
   */
  const importRulesCsv = useCallback(
    async (kind: 'dead_zone' | 'synonym', file: File | null): Promise<void> => {
      if (!file) return;
      try {
        const result = parseRulesCsvDetailed(await file.text());
        if (!result.ok) {
          // 指出是**哪一行**：只说「格式不对」等于让用户在几十行里自己找
          addToast(t('导入失败：{{reason}}', { reason: result.reason }), 'error');
          return;
        }
        const parsed = result.rules;
        if (parsed.length === 0) {
          addToast(t('导入失败：文件里没有规则行'), 'error');
          return;
        }
        const existing = draftRef.current;
        const currentRules =
          kind === 'dead_zone' ? existing?.rewrite_rules ?? [] : existing?.synonym_pairs ?? [];
        const existingFroms = new Set(
          currentRules.map((r) => r.from.trim().toLowerCase()).filter(Boolean),
        );
        const incomingFroms = parsed.map((r) => r.from.trim().toLowerCase());
        const dupCount = incomingFroms.filter((f) => existingFroms.has(f)).length;

        // 替换模式：整表换成文件内容（导出→Excel 改→导回的标准动作）。
        // 与追加模式的判据不同——「全部重复」在这里恰恰是正常情况，不能拒收。
        if (csvReplace) {
          if (currentRules.length > 0) {
            setConfirmState({
              title: t('替换词表'),
              message: t('将用文件里的 {{next}} 条替换当前 {{prev}} 条（含未保存的编辑）。继续？', {
                next: parsed.length,
                prev: currentRules.length,
              }),
              confirmText: t('替换'),
              danger: true,
              onConfirm: () => {
                applyCsvReplace(kind, parsed);
              },
            });
            return;
          }
          applyCsvReplace(kind, parsed);
          return;
        }

        if (dupCount === parsed.length) {
          // 一条都不新：大概率导错了表或旧文件——直接不追加，给出口
          addToast(t('导入的 {{count}} 条规则的原文全部与当前词表重复，未追加（可能导错了文件？）', { count: parsed.length }), 'warning');
          return;
        }
        setDirty(true);
        setTableUndo(undoSnapshot(kind, currentRules, t('导入 CSV（追加）')));
        setDraft((d) =>
          d
            ? {
                ...d,
                rewrite_rules:
                  kind === 'dead_zone' ? [...d.rewrite_rules, ...parsed] : d.rewrite_rules,
                synonym_pairs:
                  kind === 'synonym' ? [...d.synonym_pairs, ...parsed] : d.synonym_pairs,
              }
            : d,
        );
        const base =
          kind === 'dead_zone'
            ? t('已追加 {{count}} 条死区词到草稿，检查无误后点「保存」生效', { count: parsed.length })
            : t('已追加 {{count}} 条同义词到草稿，检查无误后点「保存」生效', { count: parsed.length });
        // 导入后总数超过后端保留上限 → 明确告知会被截断（剩余行白填）
        const mergedLen =
          (kind === 'dead_zone' ? existing?.rewrite_rules.length ?? 0 : existing?.synonym_pairs.length ?? 0) +
          parsed.length;
        const capWarn =
          mergedLen > RULE_TABLE_CAP
            ? ` · ${t('导入后共 {{n}} 条，超过上限 {{cap}} 条：保存只保留前 {{cap}} 条', {
                n: mergedLen,
                cap: RULE_TABLE_CAP,
              })}`
            : '';
        addToast(
          dupCount > 0 || capWarn
            ? `${base}${dupCount > 0 ? ` · ${t('其中 {{n}} 条与现有词表原文重复（保存时后端只保留最早一条）', { n: dupCount })}` : ''}${capWarn}`
            : base,
          dupCount > 0 || capWarn ? 'warning' : 'success',
        );
      } catch {
        addToast(t('导入失败：无法读取文件'), 'error');
      }
    },
    [addToast, applyCsvReplace, csvReplace, t],
  );

  /** 导出配置：当前服务端快照 → JSON 文件（含全部词表/模板/开关） */
  const exportConfig = useCallback((): void => {
    const snapshot = dataRef.current;
    if (!snapshot) return;
    const filename = `aigx-purge-config-${new Date().toISOString().slice(0, 10)}.json`;
    downloadText(
      filename,
      buildConfigExport(snapshot.settings, {
        exported_at: new Date().toISOString(),
        pid: snapshot.runtime?.pid ?? 0,
        upstream: snapshot.runtime?.upstream ?? '',
      }),
    );
    // 导出的是**已保存**的配置（迁移/备份要的是生效值），不是眼前草稿。有未保存
    // 修改时必须说清楚，否则用户以为导出的就是屏幕上这套。
    const changed = importOverwriteItems(
      snapshot.settings,
      draftRef.current,
      dirtyRef.current,
    );
    if (changed.length > 0) {
      addToast(
        t('已导出「已保存」的配置（当前 {{n}} 项未保存修改未包含在内）', { n: changed.length }),
        'warning',
      );
    } else {
      addToast(t('配置已导出'), 'success');
    }
  }, [addToast, t]);

  /** 导入配置：读取 JSON → 校验结构 → 填入草稿（不直接保存，确认后再点保存） */
  const importConfig = useCallback(async (file: File | null): Promise<void> => {
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as { version?: number; settings?: unknown };
      const verdict = validateImportedSettings(parsed?.settings);
      if (verdict.fatal.length > 0) {
        // 结构坏了导不进来（渲染期会白屏）；逐条点名，不让用户猜哪里错
        addToast(`${t('导入失败：配置结构有问题')} — ${verdict.fatal.join('；')}`, 'error');
        return;
      }
      const settings = parsed.settings as PurgeSettings;
      /** 真正填入草稿 + 提示（confirm 通过后的续跑，也是无冲突时的直接路径） */
      const applyImport = (): void => {
        setDraft(
          normalizeSettingsArrays(
            normalizeBooleanFields(settings as unknown as Record<string, unknown>) as unknown as PurgeSettings,
          ),
        );
        setNumRaw(numRawOf(settings));
        setNumErrors({});
        setDirty(true);
        setPreviewOut(null);
        setPreviewBase(null);
        setPreviewMeta(null);
        setPreviewDetail(null);
        if (verdict.warnings.length > 0) {
          // 能渲染但语义可疑：导入照做，把风险一次说全（保存时才 clamp 的话用户看不到）
          addToast(
            `${t('配置已导入草稿，但有 {{n}} 处需要确认', { n: verdict.warnings.length })} — ${verdict.warnings.join('；')}`,
            'warning',
          );
        } else {
          addToast(t('配置已导入草稿，检查无误后点「保存」生效'), 'success');
        }
      };
      // 导入会**整份替换**草稿：当前有未保存编辑时先问清楚，否则改了一轮的配置
      // 会悄无声息地消失（toast 还只说「已导入」）。判断抽在 importOverwriteItems
      // 里（可单测），这里只负责问与中止。
      const changed = importOverwriteItems(
        dataRef.current?.settings,
        draftRef.current,
        dirtyRef.current,
      );
      if (changed.length > 0) {
        const preview = changed
          .slice(0, 5)
          .map((item) => formatChange(item, t))
          .join('、');
        const more = changed.length > 5 ? ` ${t('另有 {{n}} 项', { n: changed.length - 5 })}` : '';
        setConfirmState({
          title: t('覆盖未保存的修改'),
          message: t('导入会覆盖当前 {{n}} 项未保存的修改（{{preview}}{{more}}）。继续？', {
            n: changed.length,
            preview,
            more,
          }),
          confirmText: t('导入'),
          danger: true,
          onConfirm: applyImport,
        });
        return;
      }
      applyImport();
    } catch {
      addToast(t('导入失败：不是有效的破甲配置文件'), 'error');
    }
  }, [addToast, t]);

  // 词表增删后把焦点落回列表内，避免按钮随行卸载后焦点掉到 body
  useEffect(() => {
    if (focusRule.current === null || !draft) return;
    const target = focusRule.current;
    focusRule.current = null;
    const rows = rulesRef.current?.querySelectorAll<HTMLElement>('.purge-rule-row');
    if (!rows || rows.length === 0) return;
    const idx = target === 'add' ? rows.length - 1 : Math.min(target, rows.length - 1);
    rows[idx]?.querySelector<HTMLInputElement>('input')?.focus();
  }, [draft]);

  /**
   * 跳到下一条重复行（循环）。
   *
   * 为什么需要：「只看异常」筛出来之后，重复行可能有几十条，逐条滚动找**当前这条
   * 的下一处**很费劲；重复又恰恰是最需要对照着改的（要看清楚前一条写的是什么）。
   *
   * 过滤中不启用：过滤后列表里没有相邻行，跳过去也看不到上下文。
   */
  const jumpNextDuplicate = useCallback(
    (kind: 'dead_zone' | 'synonym'): void => {
      const rules = draftRef.current
        ? kind === 'dead_zone'
          ? draftRef.current.rewrite_rules
          : draftRef.current.synonym_pairs
        : [];
      const dupIndices = ruleIssues(rules)
        .filter((item) => item.reason === 'duplicate')
        .map((item) => item.index);
      if (dupIndices.length === 0) {
        addToast(t('没有重复行'), 'success');
        return;
      }
      const container = kind === 'dead_zone' ? rulesRef.current : synRulesRef.current;
      const currentIdx = Number(container?.dataset.jumpCursor ?? -1);
      const next =
        dupIndices.find((index) => index > currentIdx) ?? dupIndices[0];
      if (container) container.dataset.jumpCursor = String(next);
      const row = container?.querySelector<HTMLElement>(`[data-rule-index="${next}"]`);
      row?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      row?.querySelector<HTMLInputElement>('input')?.focus();
      row?.classList.add('purge-rule-flash');
      window.setTimeout(() => row?.classList.remove('purge-rule-flash'), 1200);
      addToast(t('第 {{n}} 条（共 {{total}} 处重复）', { n: next + 1, total: dupIndices.length }), 'success');
    },
    [addToast, t],
  );

  // 同义词词表增删后焦点回归（与死区词表独立）
  useEffect(() => {
    if (focusSynRule.current === null || !draft) return;
    const target = focusSynRule.current;
    focusSynRule.current = null;
    const rows = synRulesRef.current?.querySelectorAll<HTMLElement>('.purge-rule-row');
    if (!rows || rows.length === 0) return;
    const idx = target === 'add' ? rows.length - 1 : Math.min(target, rows.length - 1);
    rows[idx]?.querySelector<HTMLInputElement>('input')?.focus();
  }, [draft]);

  /** 数字输入：字符串镜像实时更新；能解析出有限数才提交进 draft，杜绝 NaN/空值进配置 */
  const handleNumChange = useCallback((key: NumKey, raw: string): void => {
    setDirty(true);
    setNumRaw((prev) => ({ ...prev, [key]: raw }));
    const n = Number(raw);
    if (raw.trim() !== '' && Number.isFinite(n)) {
      setNumErrors((prev) => (prev[key] ? { ...prev, [key]: undefined } : prev));
      const truncated = Math.trunc(n);
      setDraft((d) => (d ? withNum(d, key, truncated) : d));
    }
  }, []);

  /**
   * 失焦收敛：把超范围/小数输入就地修正并**说明原因**。
   *
   * 为什么不在 onChange 里收敛：用户打「20」时中途是「2」，边打边被 clamp 会把
   * 输入打断。失焦是「我填完了」的信号，这时修正才不会碍事。
   */
  const handleNumBlur = useCallback(
    (field: { key: NumKey; label: string; min: number; max: number }): void => {
      const raw = numRaw[field.key];
      const { corrected, notice } = clampNumInput(field, raw);
      if (corrected === '') return;
      if (notice) {
        setNumRaw((prev) => ({ ...prev, [field.key]: corrected }));
        setDirty(true);
        setDraft((d) => (d ? withNum(d, field.key, notice.value) : d));
        addToast(
          notice.kind === 'rounded'
            ? t('{{label}} 只接受整数，已取整为 {{value}}', { label: t(field.label), value: notice.value })
            : t('{{label}} 超出 {{min}}–{{max}} 范围，已调整为 {{value}}', {
                label: t(field.label),
                min: field.min,
                max: field.max,
                value: notice.value,
              }),
          'warning',
        );
      }
    },
    [addToast, numRaw, t],
  );

  // 开关行入参：按所有开关值派生，数组引用只在开关本身变化时改变——
  // 文本/词表编辑不会让 SwitchRows 命中重渲染（memo 才有意义）。
  const flags = useMemo(
    () =>
      SWITCHES.map((item) => Boolean(draft?.[item.key])),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 逐键列依赖：整体 draft 每次编辑都换引用
    [
      draft?.enabled,
      draft?.system_normalize,
      draft?.dead_zone_rewrite,
      draft?.synonym_enabled,
      draft?.reduce_reasoning,
      draft?.cross_source_fallback,
      draft?.reasoning_stop,
      draft?.skill_inject,
      draft?.structured_prompt,
      draft?.auto_preset,
      draft?.universal_fallback,
    ],
  );

  /**
   * 体检面板用的行（结构化优先、旧版纯文本补后）。
   *
   * 与 `copyWarningReport` 里那份三元表达式同一口径——该入口
   * 是复制出口（要纯文本），这里要带 code 的行。共用 `normalizeHealthRows` 后
   * 三处不再各写一遍「结构化优先」的判据。
   */
  const healthRows = useMemo(
    () => normalizeHealthRows(configWarningItems, configWarnings),
    [configWarningItems, configWarnings],
  );

  /** 「怎么修」：改草稿 / 跳转；做完只标「已按建议修改」，不隐藏告警本体 */
  const runHealthFix = useCallback(
    (code: string, spec: HealthFixSpec): void => {
      const current = draftRef.current;
      if (!current) return;
      if (spec.anchor) {
        focusFixTarget(spec.anchor);
        return;
      }
      // 推荐候选优先用后端给的「真异源」（模型管理视角算过厂商/定价/承载），
      // 没有就退回空数组——绝不凭空造一个模型名填进去。
      const recommended = fallbackSuggestion?.models ?? [];
      const patchResult = applyHealthFix(code, current, {
        recommendedModels: recommended,
        defaultModel: mainModelSnapshot,
      });
      if (!patchResult || '__jump' in patchResult) {
        if (patchResult && '__jump' in patchResult) {
          // 只打开筛选，不替用户改内容（链式改写「是否符合预期」没有客观答案）
          if (patchResult.__jump === 'dead-zone-issues') {
            setDeadZoneIssuesOnly(true);
            setDeadZoneQuery('');
            focusFixTarget('dead-zone-table');
          } else {
            focusFixTarget(patchResult.__jump);
          }
        } else {
          addToast(t('这条没有可自动修的值，已跳到对应字段，请手动调整'), 'warning');
          if (FIX_TARGETS[code]) focusFixTarget(FIX_TARGETS[code]);
        }
        return;
      }
      patch(patchResult as Partial<PurgeSettings>);
      setHealthFixedCodes((prev) => (prev.includes(code) ? prev : [...prev, code]));
      addToast(t('已按建议修改草稿，点「保存」后告警会重新体检'), 'success');
    },
    [addToast, fallbackSuggestion, mainModelSnapshot, patch, t],
  );

  /** 没有可自动执行动作的 code → 打开说明/选项（当前落在锚点提示） */
  const openHealthOptions = useCallback(
    (code: string): void => {
      const anchor = FIX_TARGETS[code];
      if (anchor) {
        focusFixTarget(anchor);
        addToast(t('已跳到对应字段：这一项需要按业务判断，没有可自动填的值'), 'warning');
      } else {
        addToast(t('这一项没有定位入口，请按上面文案里的字段名查找'), 'warning');
      }
    },
    [addToast, t],
  );

  /**
   * 告警消失后清掉「已点过修复」标记：`save` 成功会重新体检，修好的 code 不再出现，
   * 标记留着只会在下次同名告警出现时**错误地**显示「已按建议修改」。
   */
  useEffect(() => {
    if (healthFixedCodes.length === 0) return;
    const alive = new Set(configWarningItems.map((item) => item.code));
    setHealthFixedCodes((prev) => {
      const next = prev.filter((code) => alive.has(code));
      return next.length === prev.length ? prev : next;
    });
  }, [configWarningItems, healthFixedCodes.length]);

  /** 基础组顶部「当前状态」一行（总开关旁必须一眼看出到底在不在治理） */
  const status = useMemo(() => (draft ? baseStatus(draft) : null), [draft]);

  /** 各组「N 项已启用」（按数据面语义算，不是数填了几项） */
  const groupCounts = useMemo(() => {
    const out = new Map<PurgeGroupId, number>();
    if (!draft) return out;
    for (const group of PURGE_GROUPS) {
      out.set(group.id, groupItemCount(group.id, draft, { skills: skills.length }));
    }
    return out;
  }, [draft, skills.length]);

  if (loading) {
    return (
      <div className="purge-console">
        <PageHeader title={t('破甲控制台')} />
        <Skeleton height={90} />
        <Card title={t('开关')}>
          <SkeletonList rows={9} />
        </Card>
        <Card title={t('只读参数')}>
          <div className="purge-skeleton-params" role="status" aria-busy="true">
            {Array.from({ length: 8 }, (_, i) => (
              <Skeleton key={i} height={12} />
            ))}
          </div>
        </Card>
      </div>
    );
  }

  if (!data || !draft) {
    return (
      <div className="purge-console">
        <PageHeader title={t('破甲控制台')} />
        <Card>
          {needsPasswordChange ? (
            <>
              <p className="purge-empty" data-testid="purge-need-password-change">
                {t('首次登录必须修改密码后才能使用管理面（后端返回 403）。请到「个人资料」修改密码，然后回到本页重试。')}
              </p>
              <Button variant="primary" onClick={() => void load()}>
                {t('已改好，重试')}
              </Button>
            </>
          ) : (
            <>
              <p className="purge-empty">{t('网络异常或服务不可用，请稍后重试')}</p>
              {/* 把真实原因带出来：只说「网络异常」会把「后端 500」和「网线掉了」
                  混成一类，用户不知道该重试还是该找人。 */}
              {loadErrorDetail ? (
                <p className="purge-hint" data-testid="purge-load-error-detail">
                  {t('原因：{{detail}}', { detail: loadErrorDetail })}
                </p>
              ) : null}
              <Button variant="primary" onClick={() => void load()}>
                {t('重试')}
              </Button>
            </>
          )}
        </Card>
      </div>
    );
  }

  // 旧后端无 stats_1h/24h → 窗口选项禁用（只有全程可看）。
  const windowed =
    statsWindow === '1h'
      ? data.stats_1h
      : statsWindow === '24h'
        ? data.stats_24h
        : statsWindow === 'last'
          ? (data.stats_last_run ?? undefined)
          : undefined;
  // 缺 `stats` 时用零值兜底：这里崩的话区块边界也接不住（异常在边界父层）
  const stats = windowed ?? data.stats ?? EMPTY_STATS;
  // 字段形状异常（如后端把 stats 返成字符串）时给 null，卡片显示 `—`
  const retryRate = retryRateText(stats.responses, stats.retries);
  const windowLabel =
    statsWindow === '1h'
      ? t('近 1 小时')
      : statsWindow === '24h'
        ? t('近 24 小时')
        : statsWindow === 'last'
          ? t('上次运行')
          : undefined;
  // `runtime` 也在派生阶段被解构（uptime / header 的 PID）——同样在边界之外
  const runtime = data.runtime ?? EMPTY_RUNTIME;
  // 只读参数区读的是**服务端快照**（不读草稿）；这里崩同样在边界之外。
  // 注意：ErrorBoundary 只能捕获「子组件渲染时」的异常，**捕获不到「父组件构造
  // children 时」的异常** —— `<ParamGrid inflight={data.runtime.inflight} />`
  // 的 prop 求值发生在当前组件的渲染里，包多少层 guard 都没用。
  const savedSettings = data.settings ?? EMPTY_SETTINGS_SNAPSHOT;
  const savedFallbackModels = Array.isArray(savedSettings.fallback_models)
    ? savedSettings.fallback_models
    : [];
  const changes = dirty && savedForDiff ? diffSettings(savedForDiff, draft, 'editor') : [];
  const onCount = SWITCHES.filter((item, i) => item.key !== 'enabled' && flags[i]).length;
  const uptime = formatUptime(runtime.uptime_secs, {
    sec: t('秒'),
    min: t('分钟'),
    hour: t('小时'),
    day: t('天'),
  });

  return (
    <div className="purge-console" aria-busy={saving || undefined}>
      <PageHeader
        title={t('破甲控制台')}
        subtitle={(
          <>
            PID {runtime.pid} · {uptime} · {t('上游')} {runtime.upstream || '—'}{' '}
            {/* 存了还是没存：dirty 只说「有未保存修改」，不说「上次存于何时」 */}
            {savedAt ? (
              <span className="purge-saved-at" data-testid="purge-saved-at">
                {t('上次保存：{{time}}', { time: new Date(savedAt).toLocaleTimeString() })}
              </span>
            ) : null}
          </>
        )}
        actions={(
          <div className="purge-header-actions">
            {/* Configuration reload stays separate from the read-only readiness check. */}
            <Button
              variant="outline"
              size="sm"
              disabled={saving || dirty || loading}
              title={dirty ? t('有未保存的修改，请先保存或放弃，再重新载入配置。') : undefined}
              onClick={() => void load()}
            >
              <RefreshCw size={14} aria-hidden />{t('重新载入配置')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              data-testid="purge-snapshot-copy"
              onClick={() => previewDiagnostic('clipboard')}
            >
              <Copy size={14} aria-hidden />{t('排障摘要')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              data-testid="purge-ask-ai"
              onClick={() => previewDiagnostic('agent')}
            >
              <Sparkles size={14} aria-hidden />{t('问 AI')}
            </Button>
            <kbd className="purge-kbd-hint" data-testid="purge-shortcut-hint">
              {t('Ctrl/⌘ + S 保存')}
            </kbd>
          </div>
        )}
      />
      <ConsoleReadiness />
      <div className="purge-notices">
      {/* 未保存草稿备份：刷新/关页丢掉改动的唯一补救入口 */}
      {draftBackup ? (
        <div className="purge-warning-box" role="alert" data-testid="purge-draft-backup">
          <p className="purge-warning-row">
            <span>
              {t('检测到未保存的草稿（{{time}}），与当前服务器配置不同。要恢复吗？', {
                time: new Date(draftBackup.savedAt).toLocaleString(),
              })}
            </span>
          </p>
          <div className="purge-actions">
            <Button
              variant="primary"
              size="sm"
              data-testid="purge-draft-backup-restore"
              onClick={() => {
                setDraft(normalizeSettingsArrays(draftBackup.settings));
                setNumRaw(numRawOf(draftBackup.settings));
                setDirty(true);
                setDraftBackup(null);
                addToast(t('已恢复未保存的草稿，记得点保存'), 'success');
              }}
            >
              {t('恢复草稿')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              data-testid="purge-draft-backup-discard"
              onClick={() => {
                writeDraftBackup(null, lsSetStable, lsRemoveStable);
                setDraftBackup(null);
                addToast(t('已丢弃未保存的草稿'));
              }}
            >
              {t('丢弃')}
            </Button>
          </div>
        </div>
      ) : null}
        {/* 与出厂默认的差异：接手别人配置时，「哪几项偏离默认」才是要看的 */}
        {defaultsDiff ? (
          <div className="purge-warning-box" role="status" data-testid="purge-defaults-diff">
            <p className="purge-warning-row">
              <span>
                {defaultsDiff.length === 0
                  ? t('当前配置与出厂默认完全一致。')
                  : t('相对出厂默认改了 {{n}} 项：', { n: defaultsDiff.length })}
              </span>
            </p>
            {defaultsDiff.length > 0 ? (
              <ul className="purge-active-list">
                {defaultsDiff.map((item, index) => (
                  <li key={`${item.key}-${index}`}>{formatChange(item, t)}</li>
                ))}
              </ul>
            ) : null}
            <div className="purge-actions">
              <Button
                variant="outline"
                size="sm"
                data-testid="purge-defaults-diff-close"
                onClick={() => setDefaultsDiff(null)}
              >
                {t('收起')}
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      {/* 未保存变更明细，保存栏提供直达入口。 */}
      {dirty && (
        <div className="purge-dirty-bar" role="status" tabIndex={-1}>
          <span>{t('有未保存的修改')}</span>
          {/* 改了什么：dirty 只说明「有改动」，这里列出来（换人接手/隔天回来看） */}
          {savedForDiff ? (
            <span className="purge-dirty-changes" data-testid="purge-dirty-changes">
              {changes
                .slice(0, 6)
                .map((item) => formatChange(item, t))
                .join(' · ')}
              {changes.length > 6
                ? ` · ${t('另有 {{n}} 项', { n: changes.length - 6 })}`
                : ''}
            </span>
          ) : null}
          {/* 与出厂默认比：接手别人的配置时，光看「有改动」不够——改了什么才是问题 */}
          <Button
            variant="outline"
            size="sm"
            data-testid="purge-compare-defaults"
            onClick={() => void compareDefaults()}
          >
            {t('对比出厂默认')}
          </Button>
          {/* 撤销上一次词表批量变更：整理/粘贴/导入都可能一把改几十行 */}
          {tableUndo ? (
            <Button
              variant="outline"
              size="sm"
              data-testid="purge-table-undo"
              onClick={undoTableChange}
            >
              {t('撤销「{{label}}」', { label: tableUndo.label })}
            </Button>
          ) : null}
          {/* 重置为默认：只填草稿（用户确认后再点保存），不直接写库 */}
          <Button
            variant="outline"
            size="sm"
            disabled={saving}
            onClick={() => void resetToDefaults()}
          >
            {t('重置为默认')}
          </Button>
        </div>
      )}

      <PageNav t={t} warnings={draft.enabled ? healthRows.length : 0} onJump={focusFixTarget} />

      {/* 分组上下文：所有 `<PurgeGroupWrap>` 从这里读展开状态与切换函数。
          放在这里而不是 app 级 provider——折叠状态是本页私有的，
          全局化会让「另一个页面也显示破甲折叠态」这种怪事成为可能。 */}
      <PurgeGroupProvider value={groupCtx}>

      <div className="purge-master" data-enabled={draft.enabled} data-purge-start="base" data-purge-fix="switches">
        <div className="purge-master-head">
          <span className="purge-power"><Power size={22} aria-hidden /></span>
          <h2>{t('破甲总开关')}</h2>
          <span className="purge-master-state">{draft.enabled ? t('已开启') : t('已关闭')}</span>
          <span className="purge-hint">{t('切换即保存')}</span>
          <Switch
            checked={draft.enabled}
            onChange={(next) => toggle('enabled', next)}
            disabled={saving}
            ariaLabel={t('破甲总开关')}
            title={t('关闭后只做纯转发，不判定、不重试、不改写')}
          />
        </div>
        <p className="purge-scope-note" data-testid="purge-scope-note">
          {t('保存全局规则后，立即影响线上已开启破甲控制台的用户组。可在用户分组中单独关闭。')}
        </p>
        {!draft.enabled && (
          <p className="purge-off-notice" role="status" data-testid="purge-off-notice">
            {t('破甲控制台当前关闭，请求不会被改写。')}
            {t('下面的开关与词表可以先配好，但只有打开总开关后才会真正生效。')}
          </p>
        )}
        {status && (
          <div className="purge-basestatus" data-tone={status.tone} data-testid="purge-base-status">
            {dirty && <strong>{t('草稿')}</strong>}
            {status.chips.map((chip, index) => (
              <span key={index} className="purge-basestatus-chip">{t(chip.key, chip.params)}</span>
            ))}
            <PurgeGroupToolbar
              openCount={openCount}
              total={PURGE_GROUPS.length}
              onExpandAll={expandAllGroups}
              onCollapseAll={collapseAllGroups}
              t={t}
            />
          </div>
        )}
      </div>
      <PurgeGroupWrap
        id="base"
        t={t}
        status={t('已打开 {{n}} / {{total}}', { n: onCount, total: flags.length - 1 })}
        statusActive={draft.enabled}
      >
        <SwitchRows flags={flags} disabled={saving} onToggle={toggle} onJump={focusFixTarget} t={t} />
      </PurgeGroupWrap>

      {/* 改写词表 */}
      <PurgeGroupWrap
        id="governance"
        t={t}
        status={groupStatusText(groupCounts.get('governance') ?? 0, t)}
        statusActive={(groupCounts.get('governance') ?? 0) > 0}
      >
      <SectionGuard title={t('死区词改写词表')}>
      <Card
        title={t('死区词改写词表')}
        actions={
          <>
            <Button variant="outline" size="sm" onClick={addRule}>
              {t('添加规则')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              data-testid="purge-batch-paste-open"
              onClick={() => setBatchPaste('dead_zone')}
            >
              {t('批量粘贴')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => tidyTable('dead_zone')}>
              {t('整理')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => exportRulesCsv('dead_zone')}>
              {t('导出 CSV')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              data-testid="purge-copy-rules-dead-zone"
              onClick={() => void copyRulesTable('dead_zone')}
            >
              {t('复制整表')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => deadZoneCsvRef.current?.click()}>
              {t('导入 CSV')}
            </Button>
            <label className="purge-rule-toggle" title={t('勾选后导入会整表替换，而不是追加')}>
              <input
                type="checkbox"
                checked={csvReplace}
                onChange={(event) => setCsvReplace(event.target.checked)}
              />
              <span className="purge-hint">{t('替换')}</span>
            </label>
            <input
              ref={deadZoneCsvRef}
              type="file"
              accept=".csv,text/csv"
              style={{ display: 'none' }}
              onChange={(event) => {
                void importRulesCsv('dead_zone', event.target.files?.[0] ?? null);
                event.target.value = '';
              }}
            />
          </>
        }
      >
        {draft.rewrite_rules.length > RULE_TABLE_CAP ? (
          <p className="purge-cap-hint" role="alert" data-testid="purge-rules-over-cap">
            {t(
              '当前 {{n}} 条，超过上限 {{cap}} 条：保存时只保留前 {{cap}} 条，其余会被丢弃。',
              { n: draft.rewrite_rules.length, cap: RULE_TABLE_CAP },
            )}
          </p>
        ) : null}
        {/* 词表搜索：50+ 条时找一条要滚很久；过滤只影响显示，编辑仍写真实下标 */}
        {draft.rewrite_rules.length > 3 ? (
          <div className="purge-rule-search">
            <Input
              aria-label={t('搜索死区词表')}
              placeholder={t('搜索原文或改写')}
              value={deadZoneQuery}
              onChange={(event) => setDeadZoneQuery(event.target.value)}
            />
            {deadZoneQuery.trim() ? (
              <span className="purge-hint">
                {t('匹配 {{n}} / {{total}} 条', {
                  n: deadZoneFiltered.length,
                  total: draft.rewrite_rules.length,
                })}
              </span>
            ) : null}
            {/* 「整理」会直接删，先让人看清删哪些再动手 */}
            <label className="purge-issues-only">
              <input
                type="checkbox"
                data-testid="purge-dead-zone-issues-only"
                checked={deadZoneIssuesOnly}
                onChange={(event) => setDeadZoneIssuesOnly(event.target.checked)}
              />
              {t('只看异常 {{n}} 条', { n: deadZoneIssues.size })}
            </label>
            {deadZoneIssues.size > 0 ? (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="purge-dead-zone-disable-issues"
                  onClick={() => disableIssues('dead_zone')}
                >
                  {t('批量停用异常行')}
                </Button>
                {deadZoneQuery.trim() || deadZoneIssuesOnly ? null : (
                  <Button
                    variant="outline"
                    size="sm"
                    data-testid="purge-dead-zone-next-dup"
                    onClick={() => jumpNextDuplicate('dead_zone')}
                  >
                    {t('跳到下一个重复')}
                  </Button>
                )}
              </>
            ) : null}
          </div>
        ) : null}
        {/* 开关关着时这张表整表不生效（后端 `if cfg.dead_zone_rewrite && …`）：
            不提示的话，用户会以为「配了 50 条就在起作用」。 */}
        {!draft.dead_zone_rewrite && draft.rewrite_rules.length > 0 ? (
          <p className="purge-off-notice" role="status" data-testid="purge-dead-zone-gated">
            {t('「死区词改写」开关是关的：下面 {{n}} 条规则都不会生效。', {
              n: draft.rewrite_rules.length,
            })}
          </p>
        ) : null}
        {batchPaste === 'dead_zone' ? (
          <div className="purge-warning-box" role="group" data-testid="purge-batch-paste-panel">
            <p className="purge-warning-row">
              <span>
                {t('一行一条，原文与改写之间用 Tab 或 -> 分隔（从 Excel 直接粘贴两列即可）')}
              </span>
            </p>
            <textarea
              className="purge-batch-text"
              aria-label={t('批量粘贴内容')}
              ref={batchTextRef}
              rows={6}
              value={batchText}
              onChange={(event) => setBatchText(event.target.value)}
              placeholder={'原文\t改写'}
            />
            <div className="purge-actions">
              <Button variant="primary" size="sm" onClick={applyBatchPaste}>
                {t('解析并添加')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setBatchPaste(null);
                  setBatchText('');
                }}
              >
                {t('取消')}
              </Button>
            </div>
          </div>
        ) : null}
        {draft.rewrite_rules.length === 0 ? (
          <p className="purge-empty" data-purge-fix="dead-zone-table">{t('暂无改写规则，点击右上角「添加规则」新建一条')}</p>
        ) : (
          <div className="purge-rules" ref={rulesRef} data-purge-fix="dead-zone-table">
            {deadZoneFiltered
              .filter(({ index }) => !deadZoneIssuesOnly || deadZoneIssues.has(index))
              .map(({ rule, index }) => (
              <RuleRow
                key={index}
                rule={rule}
                index={index}
                fromLabel={t('原文')}
                toLabel={t('改写为')}
                removeLabel={t('删除')}
                enableLabel={t('启用该条改写规则')}
                probeLabel={t('试')}
                probeHint={t('用「{{keyword}}」做预览样例', { keyword: rule.from })}
                onProbe={probeRule}
                onMove={moveRule}
                canMoveUp={index > 0 && !deadZoneQuery.trim()}
                canMoveDown={index < draft.rewrite_rules.length - 1 && !deadZoneQuery.trim()}
                moveUpLabel={
                  deadZoneQuery.trim()
                    ? t('搜索过滤中不能调序（交换的是原表里的相邻行）——先清空搜索')
                    : t('上移（改写按表序执行，越靠前越先命中）')
                }
                moveDownLabel={
                  deadZoneQuery.trim()
                    ? t('搜索过滤中不能调序（交换的是原表里的相邻行）——先清空搜索')
                    : t('下移')
                }
                dupHint={ruleRowHint(
                  rule,
                  Boolean(dupRules.get(rule.from.trim().toLowerCase())),
                  (key) => t(key),
                )}
                onPatch={patchRule}
                onRemove={removeRule}
              />
            ))}
          </div>
        )}
      </Card>
      </SectionGuard>

      <SectionGuard title={t('同义词表')}>
      <Card
        title={t('同义词表')}
        actions={
          <>
            <Button variant="outline" size="sm" onClick={addSynonymRule}>
              {t('添加规则')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              data-testid="purge-batch-paste-open-synonym"
              onClick={() => setBatchPaste('synonym')}
            >
              {t('批量粘贴')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => tidyTable('synonym')}>
              {t('整理')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => exportRulesCsv('synonym')}>
              {t('导出 CSV')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              data-testid="purge-copy-rules-synonym"
              onClick={() => void copyRulesTable('synonym')}
            >
              {t('复制整表')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => synonymCsvRef.current?.click()}>
              {t('导入 CSV')}
            </Button>
            <label className="purge-rule-toggle" title={t('勾选后导入会整表替换，而不是追加')}>
              <input
                type="checkbox"
                checked={csvReplace}
                onChange={(event) => setCsvReplace(event.target.checked)}
              />
              <span className="purge-hint">{t('替换')}</span>
            </label>
            <input
              ref={synonymCsvRef}
              type="file"
              accept=".csv,text/csv"
              style={{ display: 'none' }}
              onChange={(event) => {
                void importRulesCsv('synonym', event.target.files?.[0] ?? null);
                event.target.value = '';
              }}
            />
          </>
        }
      >
        {draft.synonym_pairs.length > RULE_TABLE_CAP ? (
          <p className="purge-cap-hint" role="alert" data-testid="purge-synonyms-over-cap">
            {t(
              '当前 {{n}} 条，超过上限 {{cap}} 条：保存时只保留前 {{cap}} 条，其余会被丢弃。',
              { n: draft.synonym_pairs.length, cap: RULE_TABLE_CAP },
            )}
          </p>
        ) : null}
        {draft.synonym_pairs.length > 3 ? (
          <div className="purge-rule-search">
            <Input
              aria-label={t('搜索同义词表')}
              placeholder={t('搜索原文或改写')}
              value={synonymQuery}
              onChange={(event) => setSynonymQuery(event.target.value)}
            />
            {synonymQuery.trim() ? (
              <span className="purge-hint">
                {t('匹配 {{n}} / {{total}} 条', {
                  n: synonymFiltered.length,
                  total: draft.synonym_pairs.length,
                })}
              </span>
            ) : null}
            <label className="purge-issues-only">
              <input
                type="checkbox"
                data-testid="purge-synonym-issues-only"
                checked={synonymIssuesOnly}
                onChange={(event) => setSynonymIssuesOnly(event.target.checked)}
              />
              {t('只看异常 {{n}} 条', { n: synonymIssues.size })}
            </label>
            {synonymIssues.size > 0 ? (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="purge-synonym-disable-issues"
                  onClick={() => disableIssues('synonym')}
                >
                  {t('批量停用异常行')}
                </Button>
                {synonymQuery.trim() || synonymIssuesOnly ? null : (
                  <Button
                    variant="outline"
                    size="sm"
                    data-testid="purge-synonym-next-dup"
                    onClick={() => jumpNextDuplicate('synonym')}
                  >
                    {t('跳到下一个重复')}
                  </Button>
                )}
              </>
            ) : null}
          </div>
        ) : null}
        {!draft.synonym_enabled && draft.synonym_pairs.length > 0 ? (
          <p className="purge-off-notice" role="status" data-testid="purge-synonym-gated">
            {t('「同义词替换」开关是关的：下面 {{n}} 条都不会生效。', {
              n: draft.synonym_pairs.length,
            })}
          </p>
        ) : null}
        {draft.synonym_pairs.length === 0 ? (
          <p className="purge-empty" data-purge-fix="synonym-table">{t('暂无同义词，点击右上角「添加规则」新建一条')}</p>
        ) : (
          <div className="purge-rules" ref={synRulesRef} data-purge-fix="synonym-table">
            {synonymFiltered
              .filter(({ index }) => !synonymIssuesOnly || synonymIssues.has(index))
              .map(({ rule, index }) => (
              <RuleRow
                key={index}
                rule={rule}
                index={index}
                fromLabel={t('敏感词')}
                toLabel={t('同义词')}
                removeLabel={t('删除')}
                enableLabel={t('启用该条改写规则')}
                probeLabel={t('试')}
                probeHint={t('用「{{keyword}}」做预览样例', { keyword: rule.from })}
                onProbe={probeRule}
                onMove={moveSynonymRule}
                canMoveUp={index > 0 && !synonymQuery.trim()}
                canMoveDown={index < draft.synonym_pairs.length - 1 && !synonymQuery.trim()}
                moveUpLabel={
                  synonymQuery.trim()
                    ? t('搜索过滤中不能调序（交换的是原表里的相邻行）——先清空搜索')
                    : t('上移（改写按表序执行，越靠前越先命中）')
                }
                moveDownLabel={
                  synonymQuery.trim()
                    ? t('搜索过滤中不能调序（交换的是原表里的相邻行）——先清空搜索')
                    : t('下移')
                }
                dupHint={ruleRowHint(
                  rule,
                  Boolean(dupSynonyms.get(rule.from.trim().toLowerCase())),
                  (key) => t(key),
                )}
                onPatch={patchSynonymRule}
                onRemove={removeSynonymRule}
              />
            ))}
          </div>
        )}
      </Card>
      </SectionGuard>
      </PurgeGroupWrap>

      {/* 容错组：异源递进 + 重试（从「技能与结构化提示」卡里逐字搬来的两段，
          外加「异源触发轮次」）。放在这里是因为它与统计里的「重试率」成对出现——
          想调它的人一定是先看了重试率才来的。 */}
      <PurgeGroupWrap
        id="resilience"
        t={t}
        status={groupStatusText(groupCounts.get('resilience') ?? 0, t)}
        statusActive={(groupCounts.get('resilience') ?? 0) > 0}
      >
        <SectionGuard title={t('容错')}>
          <Card title={t('异源递进与重试')}>
            <div className="purge-form-grid">
              <Input
                label={t('异源模型（逗号分隔）')}
                value={draft.fallback_models.join(', ')}
                onChange={(event) => patch({ fallback_models: splitList(event.target.value) })}
                // 后端 normalize take(16)：超出的模型保存时被丢弃，必须当场提示
                error={
                  draft.fallback_models.length > FALLBACK_MODELS_CAP
                    ? t('已填 {{n}} 个，上限 {{cap}} 个：保存只保留前 {{cap}} 个', {
                        n: draft.fallback_models.length,
                        cap: FALLBACK_MODELS_CAP,
                      })
                    : undefined
                }
                data-purge-fix="fallback-models"
              />
              {/* 一键填入推荐异源：候选来自「模型管理」的启用模型，按真异源（不同厂商）
                  + 已定价 + 有启用承载挑；只改草稿，不自动保存（见组件头） */}
              {draft.cross_source_fallback ? (
                <div style={{ gridColumn: '1 / -1' }}>
                  <FallbackSuggestPanel
                    t={t}
                    suggestion={fallbackSuggestion}
                    current={draft.fallback_models}
                    mainModel={mainModelSnapshot}
                    refreshing={fallbackRefreshing}
                    onApply={applyFallbackSuggestion}
                    onRefresh={() => void refreshFallbackSuggestion()}
                  />
                </div>
              ) : null}
              <Input
                label={t('异源触发轮次')}
                type="number"
                min={1}
                max={32}
                value={numRaw.fallback_trigger_attempt}
                error={numErrors.fallback_trigger_attempt}
                onChange={(event) => handleNumChange('fallback_trigger_attempt', event.target.value)}
                onBlur={() => handleNumBlur(NUM_FIELDS[1])}
                data-purge-fix="fallback-attempts"
              />
              <Input
                label={t('重试上限')}
                type="number"
                min={1}
                max={32}
                value={numRaw.retry_limit}
                error={numErrors.retry_limit}
                onChange={(event) => handleNumChange('retry_limit', event.target.value)}
                onBlur={() => handleNumBlur(NUM_FIELDS[2])}
              />
              <Input
                label={t('思考链早停窗口（字符）')}
                hint={t('流式探测时只检查 reasoning 前这么多字符里的拒绝决策；开启「思考链早停」后生效')}
                type="number"
                min={128}
                max={8000}
                value={numRaw.reasoning_prefix_chars}
                error={numErrors.reasoning_prefix_chars}
                onChange={(event) => handleNumChange('reasoning_prefix_chars', event.target.value)}
                onBlur={() => handleNumBlur(NUM_FIELDS[3])}
                data-purge-fix="reasoning-prefix-chars"
              />
            </div>
          </Card>
        </SectionGuard>
      </PurgeGroupWrap>


      {/* 预设库组：「一句话搞定」的核心——按模型自动套用 + 通用兜底 + 固定预设 id。
          预设库浏览器本身在下面（浏览/应用/预览面板/最近用过 全保留）。 */}
      <PurgeGroupWrap
        id="preset"
        t={t}
        status={groupStatusText(groupCounts.get('preset') ?? 0, t)}
        statusActive={(groupCounts.get('preset') ?? 0) > 0}
      >
        <Card title={t('按模型自动套用')}>
          <div className="purge-form-grid">
            <Input
              label={t('固定套用预设 id')}
              hint={t('留空 = 按模型自动匹配；名字对不上就不套，预设正文按下方注入位置写入 system 提示词')}
              value={draft.auto_preset_id ?? ''}
              onChange={(event) => patch({ auto_preset_id: event.target.value })}
              list="purge-auto-preset-ids"
              data-purge-fix="auto-preset-id"
            />
            {/* 候选项来自预设库一页（id/title）；输入框仍可手输任意 id */}
            <datalist id="purge-auto-preset-ids">
              {presetIdOptions.map((item) => (
                <option key={item.id} value={item.id} label={item.title} />
              ))}
            </datalist>
            <Select
              label={t('预设注入位置')}
              hint={t('头部：正文放 system 开头；尾部：追加到 system 末尾；头尾：头部全文 + 尾部短锚，不重复整份正文')}
              value={draft.auto_preset_position ?? 'head'}
              onChange={(event) => patch({ auto_preset_position: event.target.value })}
              data-purge-fix="auto-preset-position"
            >
              <option value="head">{t('头部（head）')}</option>
              <option value="tail">{t('尾部（tail）')}</option>
              <option value="both">{t('头尾（both，尾部短锚）')}</option>
            </Select>
          </div>
        </Card>

      {/* 预设库：内置 prompt 集合浏览 + 一键落盘（放在结构化模板之上，应用后直接在下方看到结果） */}
      <span data-purge-fix="presets" />
      {/* 区块级隔离：预设库解析的是「内置目录 + 后端匹配」两套数据，出错不该拖垮
          开关和保存（用户可能正急着落库） */}
      <SectionGuard title={t('破甲预设库')}>
        <PresetsSection
        t={t}
        addToast={addToast}
        onApplyTemplate={applyPresetTemplate}
        currentTemplates={draft?.structured_templates}
        existingSkills={skills}
        onSkillWritten={() => void refreshSkills()}
        masterEnabled={Boolean(draft?.enabled)}
        autoPresetOn={Boolean(draft?.auto_preset)}
        defaultModelHint={mainModelSnapshot || data?.main_model}
        />
      </SectionGuard>

      <Card
        title={t('结构化模板')}
        actions={
          <>
            {/* 一键回到「不留结构化内容」的草稿：关开关 + 清模板选择 + 清后缀（只改草稿，保存后生效） */}
            <Button
              variant="outline"
              size="sm"
              data-testid="purge-structured-simple-default"
              disabled={!hasStructuredContent(draft)}
              onClick={restoreSimpleStructuredDefaults}
            >
              {t('恢复简洁默认')}
            </Button>
            <Button variant="outline" size="sm" onClick={addTemplate}>
              {t('添加模板')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => templateJsonRef.current?.click()}>
              {t('导入 JSON')}
            </Button>
            <input
              ref={templateJsonRef}
              type="file"
              accept=".json,application/json"
              style={{ display: 'none' }}
              onChange={(event) => {
                void importTemplateJson(event.target.files?.[0] ?? null);
                event.target.value = '';
              }}
            />
          </>
        }
      >
        {capError(draft.structured_templates, TEMPLATES_CAP) ? (
          <p className="purge-cap-hint" role="alert">
            {capError(draft.structured_templates, TEMPLATES_CAP)}
          </p>
        ) : null}
        <Select
          label={t('当前启用模板')}
          hint={t('结构化提示开启时，命中模板则用其文本替代默认后缀；选「使用默认后缀」即回退')}
          value={draft.active_template ?? ''}
          onChange={(event) => patch({ active_template: event.target.value })}
        >
          <option value="">{t('（使用默认后缀）')}</option>
          {(draft.structured_templates ?? []).map((tpl, index) => (
            <option key={`tpl-${index}`} value={tpl.name} disabled={!tpl.name.trim()}>
              {tpl.name.trim() || t('（未命名）')}
            </option>
          ))}
        </Select>
        {(draft.structured_templates ?? []).length === 0 ? (
          <p className="purge-empty" data-purge-fix="templates">{t('暂无模板，点击右上角「添加模板」新建一条')}</p>
        ) : (
          <div className="purge-rules" data-purge-fix="templates">
            {(draft.structured_templates ?? []).map((tpl, index) => (
              <div className="purge-rule-row" key={`tpl-${index}`}>
                <div>
                  <Input
                    placeholder={t('模板名称')}
                    aria-label={t('模板名称')}
                    value={tpl.name}
                    error={
                      dupTemplates.get(tpl.name.trim().toLowerCase())
                        ? t('模板名称重复，保存前请先修改')
                        : undefined
                    }
                    onChange={(event) => patchTemplate(index, { name: event.target.value })}
                  />
                </div>
                <Textarea
                  rows={3}
                  placeholder={t('模板文本')}
                  aria-label={t('模板文本')}
                  value={tpl.text}
                  onChange={(event) => patchTemplate(index, { text: event.target.value })}
                />
                <Button variant="outline" size="sm" onClick={() => removeTemplate(index)}>
                  {t('删除')}
                </Button>
              </div>
            ))}
          </div>
        )}
      </Card>
      </PurgeGroupWrap>
      {/* 技能注入组：技能目录 / 注入上限 / 技能包导入 / 新建技能 / 扫描快照。
          技能目录与注入上限从原「技能与结构化提示」卡里逐字搬来。 */}
      <PurgeGroupWrap
        id="skills"
        t={t}
        status={groupStatusText(groupCounts.get('skills') ?? 0, t)}
        statusActive={(groupCounts.get('skills') ?? 0) > 0}
        actions={
          <Button variant="outline" size="sm" onClick={() => void refreshSkills()}>
            {t('重新扫描')}
          </Button>
        }
      >
      <SectionGuard title={t('技能与结构化提示')}>
      <Card title={t('技能目录与注入上限')}>
        <div className="purge-form-grid">
          <Input
            label={t('技能目录')}
            hint={t('扫描该目录下的 SKILL.md，按 frontmatter 关键词命中')}
            value={draft.skill_dir}
            onChange={(event) => patch({ skill_dir: event.target.value })}
            data-purge-fix="skill-dir"
          />
          <Input
            label={t('技能注入上限（字符）')}
            type="number"
            min={16}
            max={20000}
            value={numRaw.skill_inject_limit}
            error={numErrors.skill_inject_limit}
            onChange={(event) => handleNumChange('skill_inject_limit', event.target.value)}
            onBlur={() => handleNumBlur(NUM_FIELDS[0])}
          />
        </div>
      </Card>
      </SectionGuard>

      {/* 技能包导入：ZIP/TAR/TGZ 安全解压到技能目录（包内须含 SKILL.md） */}
      <Card title={t('导入技能包')} data-purge-fix-hint="skill-import">
        <span data-purge-fix="skill-import" />
        <p style={{ margin: '0 0 10px', fontSize: 13 }}>
          {t(
            '上传 ZIP / TAR / TGZ 技能包，安全解压到上面的「技能目录」。包内须含 SKILL.md；导入后会立即出现在技能快照。',
          )}
        </p>
        <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <div style={{ flex: '1 1 220px', minWidth: 220 }}>
            <Input
              label={t('目录名（可选）')}
              hint={t('留空则按文件名推导，仅允许字母/数字/连字符')}
              value={skillPkgName}
              placeholder={t('例如 my-skill-pack')}
              onChange={(event) => setSkillPkgName(event.target.value)}
            />
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' }}>
            <input
              type="checkbox"
              checked={skillPkgOverwrite}
              onChange={(event) => setSkillPkgOverwrite(event.target.checked)}
            />
            {t('覆盖同名目录')}
          </label>
          <Button disabled={skillPkgImporting} onClick={() => skillPkgInputRef.current?.click()}>
            {skillPkgImporting ? t('导入中…') : t('选择文件并导入')}
          </Button>
          <input
            ref={skillPkgInputRef}
            type="file"
            accept=".zip,.tar,.tgz,.tar.gz"
            hidden
            onChange={(event) => void handleImportSkill(event)}
          />
        </div>
      </Card>

      {/* 新建技能（单文件）：骨架由后端按解析器契约生成，粘贴/上传的文本先经后端
          解析回读校验，再写盘。这是「技能目录空的」最常用的一条解决路径——
          只需一个名字，不必知道 frontmatter 的字段拼写。 */}
      <SkillComposePanel
        t={t}
        addToast={addToast}
        skillDirResolved={skillDirResolved}
        skillDirExists={skillDirExists}
        injectLimit={skillInjectLimitSnapshot}
        onWritten={() => void refreshSkills()}
      />

      {/* 技能扫描快照：让 skill_inject 配置可验证（目录里到底扫到了什么）。
          关键词可点：填进预览样例并滚到预览区——直接验证「这个词会不会命中」。
          **空目录也渲染**：以前 `skills.length > 0` 才显示，用户把 SKILL.md 放进
          目录却没看到卡片，会以为「扫描成功但没内容」；现在给空态文案 + 重新扫描。 */}
      <Card
        title={t('技能扫描快照')}
        actions={
          <Button variant="outline" size="sm" onClick={() => void refreshSkills()}>
            {t('重新扫描')}
          </Button>
        }
      >
        {/* 扫的是哪：`~` 的展开依赖服务进程 HOME，用户放错目录时靠这行定位 */}
        {skillDirResolved ? (
          <p className="purge-hint" data-testid="purge-skill-dir-resolved">
            {t('实际扫描目录：{{dir}}', { dir: skillDirResolved })}
            {skillDirExists === false ? ` ${t('（目录不存在）')}` : ''}
          </p>
        ) : null}
        {skills.length === 0 ? (
          <p className="purge-empty" data-purge-fix="skill-snapshot">
            {t(
              '当前技能目录扫不到任何 SKILL.md（技能注入不会生效）。用上面的「新建技能」写一份，或放好文件后点「重新扫描」。',
            )}
          </p>
        ) : (
          <ul className="purge-skill-list" data-purge-fix="skill-snapshot">
            {skills.map((skill) => (
              <li key={skill.name}>
                <strong>{skill.name}</strong>
                <span className="purge-skill-meta">
                  {t('{{count}} 个关键词 · 正文 {{chars}} 字符', {
                    count: skill.keywords.length,
                    chars: skill.body_chars,
                  })}
                </span>
                {/* 缺显式 keywords / 正文超上限：两条都在这里就地标出来，
                    否则「注入了但没反应」只能靠猜 */}
                {skill.has_keywords_key === false ? (
                  <span
                    className="purge-skill-meta"
                    data-testid={`purge-skill-no-keywords-${skill.name}`}
                    title={skill.path}
                  >
                    {t('缺 keywords 行')}
                  </span>
                ) : null}
                {typeof skillInjectLimitSnapshot === 'number' &&
                skill.body_chars > skillInjectLimitSnapshot ? (
                  <span
                    className="purge-skill-meta"
                    data-testid={`purge-skill-over-limit-${skill.name}`}
                  >
                    {t('超注入上限 {{limit}}（会截断）', { limit: skillInjectLimitSnapshot })}
                  </span>
                ) : null}
                <span className="purge-skill-keywords">
                  {skill.keywords.slice(0, 6).map((keyword) => (
                    <button
                      key={`${skill.name}-${keyword}`}
                      type="button"
                      className="purge-skill-keyword"
                      title={t('用「{{keyword}}」做预览样例', { keyword })}
                      onClick={() => {
                        setPreviewInput(skillKeywordSample(keyword));
                        focusFixTarget('preview');
                      }}
                    >
                      {keyword}
                    </button>
                  ))}
                  {skill.keywords.length > 6 ? (
                    <span className="purge-skill-more">
                      {t('另有 {{n}} 个', { n: skill.keywords.length - 6 })}
                    </span>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      </PurgeGroupWrap>

      {/* 高级设置 */}
      <PurgeGroupWrap
        id="advanced"
        t={t}
        status={groupStatusText(groupCounts.get('advanced') ?? 0, t)}
        statusActive={(groupCounts.get('advanced') ?? 0) > 0}
      >
        {/* 高级表单放在只读参数之前。 */}
        <Card title={t('请求参数与失败判定')}>
          <span data-purge-fix="advanced" />
          <div className="purge-form-grid">
            <Input
              label={t('system 剥离前缀（逗号分隔）')}
              data-purge-fix="normalize-prefixes"
              value={draft.normalize_strip_prefixes.join(', ')}
              onChange={(event) => patch({ normalize_strip_prefixes: splitList(event.target.value) })}
              error={capError(draft.normalize_strip_prefixes, LIST_CAP)}
            />
            <Select
              label={t('降档目标（reasoning_floor）')}
              hint={t('降思考开启后，把 high/medium/xhigh/max 压到该档位')}
              data-purge-fix="reasoning-floor"
              value={draft.reasoning_floor}
              onChange={(event) => patch({ reasoning_floor: event.target.value })}
            >
              {REASONING_FLOORS.map((item) => (
                <option key={item.value} value={item.value}>
                  {t(item.label)}
                </option>
              ))}
            </Select>
          </div>
          <Textarea
            label={t('拒绝话术词表（每行一条，空表 = 关闭字面拒绝检测）')}
            rows={4}
            value={(draft.refusal_patterns ?? []).join('\n')}
            onChange={(event) => patch({ refusal_patterns: splitLines(event.target.value) })}
            error={capError(draft.refusal_patterns, LIST_CAP)}
          />
          <div className="purge-form-grid">
            <Textarea
              label={t('「内容过滤」类失败关键词（每行一条）')}
              rows={3}
              value={(draft.failure_filter_keywords ?? []).join('\n')}
              onChange={(event) => patch({ failure_filter_keywords: splitLines(event.target.value) })}
              error={capError(draft.failure_filter_keywords, LIST_CAP)}
            />
            <Textarea
              label={t('「空答」类失败关键词（每行一条）')}
              rows={3}
              value={(draft.failure_empty_keywords ?? []).join('\n')}
              onChange={(event) => patch({ failure_empty_keywords: splitLines(event.target.value) })}
              error={capError(draft.failure_empty_keywords, LIST_CAP)}
            />
          </div>
          <Textarea
            label={t('结构化输出后缀')}
            rows={4}
            value={draft.structured_suffix}
            hint={
              draft.structured_prompt
                ? t('开启「结构化提示」后追加到每个文本请求末尾（未选模板时生效）；留空 = 不追加。图片请求不受此设置影响')
                : t('当前「结构化提示」开关已关闭，后缀不会生效；开启后追加到每个文本请求末尾。图片请求不受此设置影响')
            }
            onChange={(event) => patch({ structured_suffix: event.target.value })}
          />
        </Card>
        <SectionGuard title={t('只读参数')}>
          <Card
            title={t('只读参数')}
            actions={
              <>
                <Button variant="outline" size="sm" onClick={exportConfig} data-testid="purge-export-config">
                  {t('导出配置')}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="purge-import-config"
                  onClick={() => importInputRef.current?.click()}
                >
                  {t('导入配置')}
                </Button>
                <input
                  ref={importInputRef}
                  type="file"
                  accept=".json,application/json"
                  style={{ display: 'none' }}
                  onChange={(event) => {
                    void importConfig(event.target.files?.[0] ?? null);
                    // 允许连续导入同名文件
                    event.target.value = '';
                  }}
                />
              </>
            }
          >
            {/* 只读区一律读服务端快照（data.settings），不读草稿——未保存的编辑
                不应提前出现在「只读」区（与失败分类、在途数等运行时字段同口径）。 */}
            <ParamGrid
              retryLimit={savedSettings.retry_limit}
              failureRefusal={stats.failure_refusal}
              failureEmpty={stats.failure_empty}
              failureFilter={stats.failure_filter}
              failureOther={stats.failure_other}
              fallbackModels={savedFallbackModels.join(', ')}
              fallbackTriggerAttempt={savedSettings.fallback_trigger_attempt}
              skillInjectLimit={savedSettings.skill_inject_limit}
              inflight={runtime.inflight}
              upstream={runtime.upstream}
              t={t}
            />
          </Card>
        </SectionGuard>

      </PurgeGroupWrap>

      <div data-purge-start="summary">
      {/* 配置体检：开了但不生效 / 配置自相矛盾（静态可判定项）。
          每条告警带一个**能点得动的「怎么修」**（改草稿 / 跳到具体字段）；
          修完的条目不隐藏，只标「保存后消失」——真正判定在后端，前端藏起来等于谎报。
          旧后端只有纯文本 `config_warnings` → 仍显示，只是没有结构化修复动作。
          总开关关闭时不渲染面板：后端在关闭态直接返回空告警（零行为），
          这里再画一屏「体检通过」只会误导。 */}
      {draft.enabled ? (
        <PurgeHealthPanel
          rows={healthRows}
          fixedCodes={healthFixedCodes}
          fixTargets={FIX_TARGETS}
          busy={saving}
          onRunFix={runHealthFix}
          onOpenOptions={openHealthOptions}
          onCopy={() => void copyWarningReport()}
          enabled={draft.enabled}
          t={t}
        />
      ) : null}

      </div>

      {/* 当前生效项：8 开关 + 两张词表 + 模板/预设/技能，配到十几项后没人能一眼
          说出「现在到底哪些在生效」；这里按数据面真实语义汇总（词表只算启用行）。 */}
      <span data-purge-fix="active-summary" />
      <PurgeGroupWrap
        id="summary"
        t={t}
        status={t('{{n}} 项', { n: buildActiveSummary(draft).length })}
        statusActive={buildActiveSummary(draft).length > 0}
        actions={
          <Button
            variant="outline"
            size="sm"
            data-testid="purge-active-copy"
            onClick={() => void copyActiveSummary()}
          >
            {t('复制为文本')}
          </Button>
        }
      >
        <Card>
          <ul className="purge-active-list" data-testid="purge-active-summary">
            {buildActiveSummary(draft).map((item, index) => (
              <li key={`${item.key}-${index}`}>
                {item.anchor ? (
                  // 点了跳到对应配置区（复用体检告警的锚点与闪烁提示）
                  <button
                    type="button"
                    className="purge-active-jump"
                    title={t('跳到这一项对应的配置')}
                    onClick={() => focusFixTarget(item.anchor as string)}
                  >
                    {t(item.key, item.params)}
                  </button>
                ) : (
                  t(item.key, item.params)
                )}
              </li>
            ))}
          </ul>
          {/* 配了但没启用：一次列全，点一下跳到对应配置区（不必自己一处处找） */}
          {configuredButOff(draft).length > 0 ? (
            <div className="purge-configured-off" data-testid="purge-configured-off">
              <p className="purge-hint">{t('下面这些配置了内容，但对应开关是关的，不会生效：')}</p>
              <ul className="purge-active-list">
                {configuredButOff(draft).map((item) => (
                  <li key={item.code}>
                    <button
                      type="button"
                      className="purge-active-jump"
                      data-testid={`purge-configured-off-${item.code}`}
                      title={t('跳到这一项对应的配置')}
                      onClick={() => focusFixTarget(item.anchor)}
                    >
                      {t('{{label}}（{{count}} 项）', { label: t(item.label), count: item.count })}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </Card>
      </PurgeGroupWrap>

      {/* 统计口径切换（旧后端无窗口数据 → 窗口档禁用并提示） */}
      <PurgeGroupWrap
        id="stats"
        t={t}
        status={windowLabel ?? t('全程')}
        actions={
          <>
            {/* 导出四档统计（宽表 CSV）：与页面同一份数据，直接落盘进报表 */}
            <Button
              variant="outline"
              size="sm"
              data-testid="purge-stats-export"
              onClick={() => void exportStatsCsv()}
            >
              {t('导出统计 CSV')}
            </Button>
            {/* 清零基线：改完配置想看「生效后有没有效果」，旧历史混在累计值里比不出来 */}
            <Button
              variant="outline"
              size="sm"
              data-testid="purge-stats-reset"
              disabled={saving}
              onClick={() => void resetStats()}
            >
              {t('清零统计')}
            </Button>
          </>
        }
      >
        <div className="purge-window-picker" role="group" aria-label={t('统计时间窗')}>
          {([
            { key: 'all', label: t('全程'), unavailable: false },
            { key: '1h', label: t('近 1 小时'), unavailable: !data.stats_1h },
            { key: '24h', label: t('近 24 小时'), unavailable: !data.stats_24h },
            { key: 'last', label: t('上次运行'), unavailable: !data.stats_last_run },
          ] as const).map((opt) => (
            <button
              key={opt.key}
              type="button"
              className={`purge-preset-chip${statsWindow === opt.key ? ' is-active' : ''}`}
              disabled={opt.unavailable}
              aria-pressed={statsWindow === opt.key}
              onClick={() => setStatsWindow(opt.key)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <span data-purge-fix="stats" />
        {/* 基线时刻：清零后「全程」不再是「进程启动至今」，写准免得误读 */}
        {data.stats_since ? (
          <p className="purge-hint" data-testid="purge-stats-since">
            {t('统计基线：{{time}}', {
              time: new Date(data.stats_since * 1000).toLocaleString(),
            })}
          </p>
        ) : null}
        <p className="purge-hint" data-testid="purge-stats-scope-note">
          {t('以上为当前进程内计数，服务重启后归零；持久化的逐请求记录请在请求日志中查看。')}
        </p>
        {/* CSV 列说明：文件是发给别人的，列名是机器名，界面不给对照就没人看得懂 */}
        <details className="purge-csv-help" data-testid="purge-csv-help">
          <summary>{t('导出 CSV 的列是什么意思？')}</summary>
          <ul>
            {STATS_CSV_HELP.map((item) => (
              <li key={item.column}>
                <code>{item.column}</code>
                <span>{t(item.label)}</span>
              </li>
            ))}
          </ul>
        </details>
        {/* 「上次运行」档：不说清是哪一次，一排数字等于没意义 */}
        {statsWindow === 'last' ? (
          <p className="purge-hint" data-testid="purge-last-run-note">
            {lastRunNote(data.stats_last_run, (key, params) => t(key, params))}
          </p>
        ) : null}
        <SectionGuard title={t('统计')}>
          <StatsGrid
            stats={stats}
            retryRate={retryRate}
            suffix={windowLabel}
            // 只有窗口档（事件环）会带 truncated；「上次运行」是精确快照
            atLeast={
              statsWindow === '1h' || statsWindow === '24h'
                ? (windowed as PurgeWindowedStats | undefined)?.truncated
                : undefined
            }
            t={t}
          />
          {/* 失败分类条与统计卡读的是同一个 `stats`：同一个边界内，否则它会在
              guard 之外解构 null（实测整页崩在这里） */}
          <FailureBar
            refusal={stats.failure_refusal}
            empty={stats.failure_empty}
            filter={stats.failure_filter}
            other={stats.failure_other}
            t={t}
          />
        </SectionGuard>
      </PurgeGroupWrap>

      {/* 模型套甲总览：紧随统计，点行可查看匹配的预设。
          判定与数据面同一处实现（preset_for_model），不存在「面板说套了实际没套」。
          点行跳预设库（按该模型检索，看能不能配上更精确的一条）。
          区块级隔离：端点未部署（404）/ 数据形状异常时只这一块显示提示，
          不打断统计与开关等其余区块的渲染（与其他分区同口径）。 */}
      <span data-purge-fix="coverage" />
      {/* 图片 / 生图请求：与文本同一套破甲规则（含通用兜底），该提示不依赖
          /api/purge/models/coverage，旧后端 404 时也能看到 */}
      <p className="purge-hint" data-testid="purge-image-hint">
        {t('图片请求（/v1/images/*）与文本请求用同一套破甲规则：网关提示词与按模型套用的预设（含通用兜底）都会前插到 prompt。图片模型也可按需配置 exact/pinned 预设，或在「系统设置 → 网关 → 系统提示词 → 按模型覆盖」用 gateway_prompt.models["<图片模型>"] 覆盖。')}
        {' '}
        {t('图片模型命中通用兜底时会把通用预设正文（约 6 KB）前插到图片 prompt，增加 prompt token；建议给图片模型配更短的 exact/pinned 预设。')}
        <button
          type="button"
          className="purge-hint-link"
          data-testid="purge-image-open-gateway-prompt"
          onClick={() => navigate('/settings?tab=gateway&section=settings-sec-prompt')}
        >
          {t('去配置按模型覆盖')}
        </button>
      </p>
      <SectionGuard title={t('模型套甲总览')}>
        <PurgeCoveragePanel
          t={t}
          onRowClick={(row) => {
            // 跳到预设库分组并带上模型检索词（复用页内唯一跳转实现，先展开再滚）
            requestOpenGroup('preset');
            focusFixTarget('presets');
            // 检索词放进预设库的搜索框：面板内部自己注入（这里只负责跳转）
            window.dispatchEvent(new CustomEvent('purge:coverage-pick', { detail: row.model }));
          }}
          onOpenUniversal={() => {
            requestOpenGroup('base');
            focusFixTarget('switches');
          }}
        />
      </SectionGuard>

      <PurgeGroupWrap
        id="preview"
        t={t}
        status={previewOut !== null ? t('有结果') : t('未试跑')}
        statusActive={previewOut !== null}
        actions={
          <>
            {/* 改写结果是用户最想拿走的文本（贴群、对比、写进报告），此前只能手选 */}
            <Button
              variant="outline"
              size="sm"
              data-testid="purge-preview-copy"
              disabled={!previewOut}
              onClick={() => void copyPreviewOut()}
            >
              {t('复制改写结果')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              data-testid="purge-jump-active-summary"
              onClick={() => focusFixTarget('active-summary')}
            >
              {t('回看当前生效项')}
            </Button>
          </>
        }
      >
      <Card>
        <span data-purge-fix="preview" />
        {/* 样例历史：点回填；右侧「删除 ×」单条移除，「清空」整表清掉。
            样例可能含敏感正文，历史必须可删（localStorage 会跨会话留存）。 */}
        {previewHistory.length > 0 && (
          <div className="purge-window-picker" data-testid="purge-preview-history" role="group" aria-label={t('最近样例')}>
            {previewHistory.map((sample, index) => (
              <span key={`${index}-${sample.slice(0, 12)}`} className="purge-history-item">
                <button
                  type="button"
                  className={`purge-preset-chip${sample === previewInput ? ' is-active' : ''}`}
                  title={sample.slice(0, 200)}
                  onClick={() => setPreviewInput(sample)}
                >
                  {previewHistoryLabel(sample)}
                </button>
                <button
                  type="button"
                  className="purge-history-remove"
                  aria-label={t('删除这条样例')}
                  title={t('删除这条样例')}
                  onClick={() => removePreviewHistory(index)}
                >
                  ×
                </button>
              </span>
            ))}
            <button
              type="button"
              className="purge-history-clear"
              onClick={() => clearPreviewHistory()}
            >
              {t('清空历史')}
            </button>
            <button
              type="button"
              className="purge-history-clear"
              onClick={() => exportPreviewHistoryFile()}
            >
              {t('导出样例')}
            </button>
            <button
              type="button"
              className="purge-history-clear"
              onClick={() => previewHistoryFileRef.current?.click()}
            >
              {t('导入样例')}
            </button>
            <input
              ref={previewHistoryFileRef}
              type="file"
              accept=".json,application/json"
              style={{ display: 'none' }}
              onChange={(event) => {
                void importPreviewHistoryFile(event.target.files?.[0] ?? null);
                event.target.value = '';
              }}
            />
          </div>
        )}
        {/* 预览模式：文本走 messages（旧行为，默认）；图片把样例作为单条 prompt，
            按 /v1/images/* 同一治理链预演（网关提示词 + 预设含通用兜底） */}
        <div className="purge-rule-toggle" role="group" aria-label={t('预览模式')}>
          <button
            type="button"
            className={`purge-preset-chip${previewMode === 'text' ? ' is-active' : ''}`}
            aria-pressed={previewMode === 'text'}
            data-testid="purge-preview-mode-text"
            disabled={previewing}
            onClick={() => changePreviewMode('text')}
          >
            {t('文本')}
          </button>
          <button
            type="button"
            className={`purge-preset-chip${previewMode === 'image' ? ' is-active' : ''}`}
            aria-pressed={previewMode === 'image'}
            data-testid="purge-preview-mode-image"
            disabled={previewing}
            onClick={() => changePreviewMode('image')}
          >
            {t('图片')}
          </button>
        </div>
        {previewMode === 'image' ? (
          <p className="purge-hint" data-testid="purge-preview-image-hint">
            {t('图片模式按 /v1/images/* 的同一治理链预演：网关提示词与按模型套用的预设（含通用兜底）都会前插到 prompt。')}
          </p>
        ) : null}
        <Textarea
          label={t('样例输入')}
          rows={3}
          placeholder={
            previewMode === 'image'
              ? t('粘贴图片 prompt（按 /v1/images/* 同一治理链预演）')
              : t('粘贴 user 消息试跑；或用 system:/user:/assistant: 行前缀粘贴整段对话（多消息参与归一化与改写）。dry-run，不发送请求、不写统计')
          }
          value={previewInput}
          onChange={(event) => setPreviewInput(event.target.value)}
        />
        <div className="purge-actions">
          {/* 预览用草稿里的未保存配置：保存前即可验证词表/模板/技能注入效果 */}
          <Button variant="outline" disabled={previewing || saving} onClick={() => void runPreview()}>
            {previewing ? t('预览中…') : t('预览改写')}
          </Button>
          <label className="purge-rule-toggle" title={t('用已保存的配置试跑（对比未保存草稿的效果）')}>
            <input
              type="checkbox"
              checked={previewSavedOnly}
              disabled={previewing}
              onChange={(event) => setPreviewSavedOnly(event.target.checked)}
            />
            <span className="purge-hint">{t('按已保存配置')}</span>
          </label>
          {/* 模型：非空则一并预演「按模型自动套用」的预设前插（与数据面同链） */}
          <label className="purge-rule-toggle" title={t('填写模型名可预演「按模型自动套用」的预设前插')}>
            <span className="purge-hint">{t('模型')}</span>
            <input
              type="text"
              className="form-input"
              style={{ width: 180, marginLeft: 6 }}
              placeholder={t('留空则不套预设')}
              value={previewModel}
              disabled={previewing}
              onChange={(event) => setPreviewModel(event.target.value)}
            />
          </label>
          {/* 图片模式可选 provider（留空不传；文本模式不需要） */}
          {previewMode === 'image' ? (
            <label className="purge-rule-toggle" title={t('留空则不带供应商')}>
              <span className="purge-hint">{t('供应商（可选）')}</span>
              <input
                type="text"
                className="form-input"
                style={{ width: 160, marginLeft: 6 }}
                placeholder={t('留空则不带供应商')}
                value={previewProvider}
                disabled={previewing}
                onChange={(event) => setPreviewProvider(event.target.value)}
              />
            </label>
          ) : null}
        </div>
        {previewOut !== null ? (
          <>
            {previewMeta ? (
              <div className="purge-preview-meta">
                {previewMeta.changed ? t('已应用改写') : t('无改写命中（原样返回）')}
                {previewMeta.skill_hit ? ` · ${t('技能已注入')}` : ''}
              </div>
            ) : null}
            {/* 逐项命中明细（旧后端无 detail 字段 → 整块不渲染） */}
            {previewDetail ? (
              <div className="purge-preview-detail" data-testid="purge-preview-detail">
                {[
                  previewDetail.normalized ? `${t('归一化')} ${previewDetail.normalized}` : '',
                  previewDetail.dead_zone_rules
                    ? `${t('死区词')} ${previewDetail.dead_zone_rules}/${previewDetail.dead_zone_replacements}`
                    : '',
                  previewDetail.synonym_rules
                    ? `${t('同义词')} ${previewDetail.synonym_rules}/${previewDetail.synonym_replacements}`
                    : '',
                  previewDetail.structured_appended ? t('结构化提示已追加') : '',
                  previewDetail.auto_preset_applied ? t('已套用模型预设') : '',
                  previewDetail.skill_names && previewDetail.skill_names.length > 0
                    ? (() => {
                        // 技能名 + 命中关键词（skill_keywords 与 names 同序；旧后端无则只报名）
                        const kw = new Map(previewDetail.skill_keywords ?? []);
                        const names = previewDetail.skill_names
                          .map((n) => (kw.has(n) ? `${n}（${t('命中关键词')} "${kw.get(n)}"）` : n))
                          .join(', ');
                        return `${t('命中技能')}：${names}${previewDetail.skill_truncated ? ` (${t('已截断')})` : ''}${previewDetail.skill_dropped ? ` · ${t('{{n}} 个命中技能因长度上限未注入', { n: previewDetail.skill_dropped })}` : ''}`;
                      })()
                    : '',
                ]
                  .filter(Boolean)
                  .map((item) => (
                    <span key={item} className="purge-preview-detail-chip">{item}</span>
                  ))}
              </div>
            ) : null}
            {/* 改写前后有差异 → 行级/词级 diff 染色；无差异（或无基线）→ 原文 */}
            <label className="purge-rule-toggle" title={t('长样例里上下文行会遮住真正的改写点')}>
              <input
                type="checkbox"
                data-testid="purge-diff-changed-only"
                checked={diffChangedOnly}
                onChange={(event) => setDiffChangedOnly(event.target.checked)}
              />
              <span className="purge-hint">{t('只看变更行')}</span>
            </label>
            {previewBase !== null && previewBase !== previewOut ? (
              <div className="purge-preview-diff" data-testid="purge-preview-diff" aria-label={t('改写结果')}>
                {(() => {
                  const rows = diffLines(previewBase, previewOut);
                  // 「只看变更」：上下文行在长样例里占绝大多数，遮蔽真正的改写点
                  const shown = diffChangedOnly ? rows.filter((r) => r.kind !== 'ctx') : rows;
                  const hidden = rows.length - shown.length;
                  return (
                    <>
                      {hidden > 0 ? (
                        <div className="pdl-hidden-hint">
                          {t('已隐藏 {{n}} 行未变更内容', { n: hidden })}
                        </div>
                      ) : null}
                      {shown.map((row, index) => {
                        if (row.kind === 'ctx') {
                          return <div key={index} className="pdl-ctx">{row.text}</div>;
                        }
                        if (row.kind === 'del') {
                          return <div key={index} className="pdl-del">{'- '}{row.text}</div>;
                        }
                        if (row.kind === 'add') {
                          return <div key={index} className="pdl-add">{'+ '}{row.text}</div>;
                        }
                        const w = diffTokensInLine(row.del, row.add);
                        return (
                          <div key={index} className="pdl-mod">
                            <span className="pdl-w-keep">{w.keep1}</span>
                            {w.del ? <span className="pdl-w-del">{w.del}</span> : null}
                            <span className="pdl-w-keep">{w.keep2}</span>
                            {w.add ? <span className="pdl-w-add">{w.add}</span> : null}
                            <span className="pdl-w-keep">{w.keep3}</span>
                          </div>
                        );
                      })}
                    </>
                  );
                })()}
              </div>
            ) : (
              <pre className="purge-preview-out" aria-label={t('改写结果')}>
                {previewOut}
              </pre>
            )}
          </>
        ) : null}
      </Card>
      </PurgeGroupWrap>

      </PurgeGroupProvider>

      {/* 保存条：吸在页面底部（sticky）——页面再长也不用滚到底才能存 */}
      <div className="purge-savebar" data-dirty={dirty}>
        {/* 保存态播报：按钮文案变化对读屏不可见，用 live region 显式播报 */}
        <span className="sr-only" role="status" aria-live="polite">
          {saving ? t('保存中…') : ''}
        </span>
        {dirty ? (
          <button
            type="button"
            className="purge-view-changes"
            onClick={() => {
              const panel = document.querySelector<HTMLElement>('.purge-dirty-bar');
              panel?.scrollIntoView({ block: 'start' });
              panel?.focus({ preventScroll: true });
            }}
          >
            {t('查看变更')} {changes.length > 0 ? `(${changes.length})` : ''}
          </button>
        ) : (
          <span className="purge-save-hint"><CheckCircle2 size={15} aria-hidden />{t('没有需要保存的修改')}</span>
        )}
        {dirty && (
          <Button
            variant="outline"
            size="sm"
            disabled={saving}
            onClick={() => {
              const snapshot = dataRef.current;
              if (!snapshot) return;
              /** 还原体（confirm 通过后的续跑，也是无改动时的直接路径） */
              const applyDiscard = (): void => {
                setDraft(normalizeSettingsArrays(snapshot.settings));
                setNumRaw(numRawOf(snapshot.settings));
                setNumErrors({});
                setDirty(false);
                setTableUndo(null);
                setPreviewOut(null);
                setPreviewBase(null);
                setPreviewMeta(null);
                setPreviewDetail(null);
              };
              // 确认里报**具体项数**：只说「要丢弃修改吗」，用户不知道丢多少
              if (changes.length > 0) {
                const preview = changes
                  .slice(0, 5)
                  .map((item) => formatChange(item, t))
                  .join('、');
                const more = changes.length > 5 ? ` ${t('另有 {{n}} 项', { n: changes.length - 5 })}` : '';
                setConfirmState({
                  title: t('放弃修改'),
                  message: t('将丢弃 {{n}} 项未保存的修改（{{preview}}{{more}}），恢复为服务器上的配置。继续？', {
                    n: changes.length,
                    preview,
                    more,
                  }),
                  confirmText: t('放弃'),
                  danger: true,
                  onConfirm: applyDiscard,
                });
                return;
              }
              applyDiscard();
            }}
          >
            {t('放弃修改')}
          </Button>
        )}
        <Button
          variant="primary"
          disabled={saving || !dirty}
          title={!dirty && !saving ? t('没有需要保存的修改') : undefined}
          onClick={() => void save()}
        >
          {saving ? t('保存中…') : t('保存')}
        </Button>
      </div>
      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
    </div>
  );
}

// 纯逻辑层已拆到 lib/purge-logic.ts；re-export 保持既有导入路径不变。
export {
  DRAFT_BACKUP_KEY,
  DRAFT_BACKUP_TTL_MS,
  EMPTY_RUNTIME,
  EMPTY_SETTINGS_SNAPSHOT,
  EMPTY_STATS,
  FALLBACK_MODELS_CAP,
  FIX_TARGETS,
  LIST_CAP,
  NUM_FIELDS,
  PRESET_RECENT_KEY,
  PRESET_RECENT_MAX,
  PREVIEW_HISTORY_FILE_VERSION,
  PREVIEW_HISTORY_ITEM_MAX,
  REASONING_FLOORS,
  RULE_TABLE_CAP,
  SIMPLE_STRUCTURED_DEFAULTS,
  STATS_CSV_HELP,
  SWITCHES,
  TEMPLATES_CAP,
  applyUndo,
  batchDropNote,
  buildActiveSummary,
  buildConfigExport,
  buildPurgePreviewPayload,
  capError,
  clampNumInput,
  collectCapOverflows,
  configuredButOff,
  confirmSkillOverwrite,
  countEmptyFromRules,
  diffLines,
  diffSettings,
  diffTokensInLine,
  disableRulesAt,
  exportPreviewHistory,
  filterRules,
  findBodySnippet,
  findDuplicates,
  formatPreviewMessages,
  formatUptime,
  handoffStorage,
  hasStructuredContent,
  importOverwriteItems,
  lastRunNote,
  lsRemoveStable,
  lsSetStable,
  normalizeBooleanFields,
  normalizeSettingsArrays,
  noteRecentPreset,
  numRawOf,
  parseBatchRules,
  parsePreviewHistoryJson,
  parsePreviewMessages,
  parseRulesCsv,
  parseRulesCsvDetailed,
  parseTemplateJson,
  persistPreviewHistory,
  previewHistoryClearPrompt,
  previewHistoryLabel,
  readDraftBackup,
  readPresetFilter,
  readPreviewHistory,
  readRecentPresets,
  retryRateText,
  ruleIssues,
  ruleRowHint,
  rulesToText,
  settingsEqual,
  skillKeywordSample,
  skillOverwriteMessage,
  snapshotReportText,
  splitLines,
  splitList,
  statsExportNote,
  summaryTextWithOff,
  swapRules,
  tidyRules,
  tidySummary,
  undoSnapshot,
  validateImportedSettings,
  warningReportText,
  withNum,
  writeDraftBackup,
  writePresetFilter,
  writePreviewHistory,
} from '../lib/purge-logic';
export type {
  ActiveItem,
  BatchParseResult,
  BodySnippet,
  BoolKey,
  CapOverflow,
  ConfiguredButOff,
  DraftBackup,
  NumKey,
  PresetFilter,
  PreviewDiffRow,
  PurgeExportMeta,
  PurgePreviewMode,
  PurgePreviewRequest,
  RulesTidyResult,
  SettingsDiffItem,
} from '../lib/purge-logic';
export { sortWarningsBySeverity } from '../lib/purge-logic';
