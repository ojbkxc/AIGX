import { channelTemplatePreset, opensChannelTemplate } from '../lib/channelTemplateEntry';
import FilterDisclosure from '../components/ui/FilterDisclosure';
import { lazy, Suspense, Fragment, useState, useEffect, useMemo, useRef, useCallback, memo } from 'react';
import { UNGROUPED_LABEL, groupChannels } from '../lib/channel-groups';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Eye, EyeOff, ArrowLeftRight, MoreHorizontal, Search, X,
  Pencil, Gauge, Power, PowerOff, Loader2, MessageSquare, RotateCcw, Trash2,
  DollarSign, Cloud, Sparkles, Gem, BrainCircuit, Settings2, Plus,
  Timer, AlertTriangle, Users, KeyRound, Puzzle, Server,
} from 'lucide-react';
import { api } from '../api';
import { useListKeyboard } from '../hooks/useListKeyboard';
import type { ChannelItem as ApiChannelItem } from '../types';
import { useToast } from '../components/Toast';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
// 对话调试弹窗（含消息渲染与流式调试代码）只在点开「对话」时才需要。
const ChatDebugger = lazy(() => import('../components/ChatDebugger'));
const ModelMappingEditor = lazy(() => import('../components/ModelMappingEditor'));
const CostPricingEditor = lazy(() => import('../components/CostPricingEditor'));
import type { BadgeTone } from '../components/ui/Badge';
import {
  BALANCE_SCHEME_LABELS,
  PRESET_PROVIDERS,
  presetIconOf,
  type ChannelQuirks,
  type PresetProvider,
} from '../lib/channelPresets';
import { getFilter, setFilter } from '../lib/filterMemory';
import { FILTERS, TABLE_COLUMNS, tableColcfgKey, tablePageSizeKey } from '../lib/storage-keys';
import { getJSON, getString, remove } from '../lib/storage';
import {
  readTableColumns,
  resetTableColumns,
  writeTableColumns,
  type TableColumnDef,
  type TableColumnItem,
  type TableColumnState,
} from '../lib/tableColumns';
import TableColumnSettings from '../components/ui/TableColumnSettings';
import { useColumnResize } from '../components/ui/useColumnResize';
import { usePageSize, TablePaginationFooter } from '../components/ui/TableShell';
import { Button, Input, ListPage, Select, SkeletonTable, Modal, Drawer, Badge } from '../components/ui';
import { formatDateTime } from '../lib/format';
import { modelBadgeColor } from '../lib/format';
import ChannelPageBrowse from '../components/channels/ChannelPageBrowse';
import CustomAccountModelsPane from '../components/channels/CustomAccountModelsPane';
import ChannelSetupGuide, { channelSetupModelsLink } from '../components/channels/ChannelSetupGuide';
import { KeyPoolDrawer } from '../components/channels/KeyPoolDrawer';
import ChannelModelScope from '../components/channels/ChannelModelScope';
import { buildApiKeysPayload, channelKeyRows, emptyKeyRow, LEGACY_KEY_ID, type ChannelKeyForm, type ChannelKeySnapshot } from '../lib/channelKeys';
import { parseChannelPage, parseChannelSelection, type ChannelSelectionScope } from '../lib/channel-page-result';
import { runChannelBatch, type ChannelBatchProgress } from '../lib/channel-batch-test';
import {
  CHANNEL_SEARCH_MAX_CHARS,
  buildChannelListQuery,
  normalizeChannelFilters,
  type ChannelKindFilter as ChKindFilter,
  type ChannelSortMode as ChSortMode,
  type ChannelStateFilter as ChStateFilter,
  type ChannelTypeFilter as ChTypeFilter,
} from '../lib/channel-filters';
import { IMAGE_SIZES, formatChannelImageSizes, parseChannelImageSizes, type ChannelImageSizeDeclaration } from '../lib/channel-image-sizes';
import './Channels.css';

export { KeyPoolDrawer } from '../components/channels/KeyPoolDrawer';
export { buildApiKeysPayload, channelKeyRows, emptyKeyRow, legacyKeyRow, LEGACY_KEY_ID } from '../lib/channelKeys';
export type { ChannelKeyForm } from '../lib/channelKeys';

export interface ChannelItem extends ChannelKeySnapshot {
  id: string | number;
  /** 展示用短编号（后端按创建顺序注入 1..N；旧数据可能缺失，回退取 id 前 8 位） */
  seq?: number;
  name: string;
  channel_type: string;
  base_url?: string;
  /** 备用入口（同一上游的备用 base_url 列表，仅可信 HTTPS；按顺序尝试） */
  backup_base_urls?: string[];
  /** 多 Key 数量（= api_keys 长度；legacy 单 Key 渠道为 0） */
  key_count?: number;
  failure_policy?: ApiChannelItem['failure_policy'];
  priority: number;
  weight: number;
  status: string;
  models?: string[];
  discovered_models?: string[];
  saved_manual_models?: string[];
  can_edit_model_scope?: boolean;
  account_id?: string;
  model_mapping?: Record<string, string>;
  cost_pricing?: Record<string, { input_price?: number; output_price?: number; price_type?: string }>;
  last_error?: string | null;
  last_used_at?: number | null;
  created_at?: number;
  updated_at?: number;
  // new-api 风格字段
  balance?: number;
  credit?: number;
  response_time?: number;
  test_time?: number;
  remark?: string;
  tags?: string[];
  /** 上游特判（预置供应商写入） */
  quirks?: ChannelQuirks | null;
  /** 插件渠道接管的 provider id（channel_type=plugin 时必填；serde(default)，老渠道空串） */
  plugin_provider?: string;
  /** 余额查询方案（空 = OpenAI 计费端点） */
  balance_scheme?: string;
  /** 余额展示单位（USD / CNY / % / quota …；随余额查询响应回填） */
  balance_unit?: string;
  /**
   * #32 PR3 三键。后端 `mask_channel` 恒显式序列化（无 `skip_serializing_if`），
   * 所以 `null` 与「旧数据缺字段」在界面上是**同一个状态**：一律按「未启用」画，
   * 不出现「未配置」这种区分，也不把 0 读成「每 0 秒查一次」。
   * 口径详见 `types/index.ts` 的 `ChannelItem`。
   */
  balance_query_interval_secs?: number | null;
  /** 上次自动巡检查询时间（unix **秒**；手动刷新不写这条） */
  balance_last_query_at?: number | null;
  /** 上次自动巡检失败文案（出口侧已脱敏，仍可能含上游正文片段） */
  balance_last_error?: string | null;
}

/**
 * 列表接口 → 编辑用渠道对象。
 *
 * **必须保留 `api_keys` / `key_count`**：多 Key 渠道的 legacy `api_key` 是空串
 * （以 `api_keys` 为权威）。映射时丢掉这两个字段，编辑弹窗会把多 Key 渠道
 * 误判成「无密钥」，且取消勾选后也回填不出已配置的 Key（2026-12-11 线上回归）。
 */
export function mapChannelItem(ch: ApiChannelItem): ChannelItem {
  return {
    id: ch.id as string | number,
    seq: ch.seq,
    name: ch.name,
    channel_type: ch.channel_type || 'openai_compatible',
    base_url: ch.base_url,
    backup_base_urls: ch.backup_base_urls,
    api_key: ch.api_key,
    api_keys: ch.api_keys,
    key_count: ch.key_count,
    failure_policy: ch.failure_policy,
    priority: ch.priority ?? 0,
    weight: ch.weight ?? 1,
    status: ch.status || 'disabled',
    models: ch.models,
    discovered_models: ch.discovered_models,
    saved_manual_models: ch.saved_manual_models,
    can_edit_model_scope: ch.can_edit_model_scope,
    model_mapping: ch.model_mapping,
    cost_pricing: ch.cost_pricing || {},
    last_used_at: typeof ch.last_used_at === 'number' ? ch.last_used_at : null,
    // 后端 Option 序列化为 null（非缺省），?? 归一为 undefined，
    // 否则 null !== undefined 判断穿透 → null.toFixed() 运行时崩溃
    response_time: ch.response_time ?? undefined,
    test_time: ch.test_time ?? undefined,
    balance: ch.balance ?? undefined,
    credit: ch.credit ?? undefined,
    quirks: ch.quirks ?? null,
    plugin_provider: ch.plugin_provider || '',
    balance_scheme: ch.balance_scheme || '',
    balance_unit: ch.balance_unit || '',
    created_at: typeof ch.created_at === 'number' ? ch.created_at : undefined,
    updated_at: typeof ch.updated_at === 'number' ? ch.updated_at : undefined,
    // #32 PR3 三键：后端恒显式序列化（null 与旧数据缺字段同态），照
    // last_used_at 的口径收成 `number | null`，渲染层只需判 `=== null`，
    // 不会漏 `undefined` 这一支（新字段两侧都得有值，否则老桩数据会画歪）。
    balance_query_interval_secs:
      typeof ch.balance_query_interval_secs === 'number' ? ch.balance_query_interval_secs : null,
    balance_last_query_at:
      typeof ch.balance_last_query_at === 'number' ? ch.balance_last_query_at : null,
    balance_last_error:
      typeof ch.balance_last_error === 'string' && ch.balance_last_error
        ? ch.balance_last_error
        : null,
  };
}

/** 编辑弹窗「无密钥」判据：既无 legacy 单 Key，也无多 Key/计数。 */
export function isNoKeyChannel(
  ch: Pick<ChannelItem, 'api_key' | 'api_keys' | 'key_count'>,
): boolean {
  return !ch.api_key && !(ch.api_keys?.length) && !(ch.key_count && ch.key_count > 0);
}

/**
 * 余额查询专用凭证在 `quirks.headers` 里的约定头名（与后端
 * `channel::balance::credential_field` 一致）。它们不随转发发出，只给余额
 * 查询用；表单里用专用输入框承载，避免用户误以为要填到「额外请求头」。
 */
const BALANCE_CREDENTIAL_HEADERS = [
  'x-balance-access-token',
  'x-balance-user-id',
  'x-balance-token',
  'x-balance-username',
  'x-balance-password',
];

/**
 * #32 PR3 周期余额巡检档位（秒）。刻意沿用同一组档位：同一套语义，
 * 用户不需要重新学，也避免后端 30 天上限
 * （`apply_interval_patch` 的 `secs.min(30 * 86_400)`）被自由输入框绕开后
 * 出现「界面写 100 天、库里存 30 天」的落差。
 */
const BALANCE_INTERVAL_OPTIONS = [
  // 关闭档用「未启用」而不是账号池页的「关闭」：`关闭` 这个 key 的英文值是
  // "Close"（按钮义：关闭窗口），当状态词用会在英文界面渲染成 "Close"。
  // `未启用` 的英文是 "Disabled"，且与本文件徽章关闭态同一个词。账号池页那处
  // 是既有问题，不在本次面内顺手改（改了要重跑该页 e2e），已单独报 lead。
  { value: '0', labelKey: '未启用' },
  { value: '3600', labelKey: '每小时' },
  { value: '21600', labelKey: '每 6 小时' },
  { value: '43200', labelKey: '每 12 小时' },
  { value: '86400', labelKey: '每天' },
] as const;

/**
 * 三态归一（**唯一**入口，渲染层不要再各自判）：`null` / `undefined` / `0`
 * 一律收成 `null` = 未启用。
 *
 * 为什么必须收成同一个值：后端 `mask_channel` 三键恒显式序列化、不带
 * `skip_serializing_if`，所以「巡检关闭」与「旧数据压根没这个字段」在线上是
 * **同一条 JSON**，前端无从区分，只能统一显示「未启用」——显示「未配置」
 * 等于凭空造出一个界面上不存在、也无法通过操作到达的状态。
 * `0` 也要归一：`apply_interval_patch` 把 0 当关闭，但手写 config / 旧库存量
 * 可能是 `Some(0)`，照字面渲染会变成「每 0 秒查一次」。
 */
function normalizeIntervalSecs(value?: number | null): number | null {
  return typeof value === 'number' && value > 0 ? value : null;
}

/**
 * 不支持多 Key 编辑器的渠道类型：插件（无密钥）、Vertex（服务账号 JSON）、
 * Cloudflare（账号 ID + 单 token）、账号池（凭证在账号上）。其余 API Key 型
 * 供应商（openai_compatible / anthropic / gemini / zai）走多 Key 编辑器。
 */
const NO_MULTI_KEY_TYPES = new Set(['plugin', 'vertex', 'cloudflare', 'account']);

interface ChannelFormState {
  name: string;
  channel_type: string;
  base_url: string;
  api_key: string;
  /** 多 API Key 编辑行（仅 API Key 型供应商、且未勾选无密钥时渲染/提交） */
  api_keys: ChannelKeyForm[];
  failure_policy: NonNullable<ChannelItem['failure_policy']>;
  /** 无密钥模式（参照 cf-ai-gw「永久」复选框思路）：勾选后 API Key 输入框置灰，提交 api_key=null */
  no_key: boolean;
  priority: number | string;
  weight: number | string;
  status: string;
  models: string;
  account_id: string;
  model_mapping: Record<string, string>;
  cost_pricing: Record<string, { input_price?: number; output_price?: number; price_type?: string }>;
  /** 上游特判（预置供应商卡片写入；编辑时回填） */
  quirks: ChannelQuirksForm;
  image_sizes: string;
  /** 余额查询方案（空 = OpenAI 计费端点） */
  balance_scheme: string;
  /**
   * #32 PR3 周期余额巡检间隔（秒，字符串照表单口径）。
   * **写入只走 PATCH**：后端 `ChannelRequest`（POST/PUT body）没有这个字段，
   * PUT 带上也会被 serde 静默忽略，所以 `buildPayload()` 刻意不带它 ——
   * 让 payload 假装能写这个值是下一坑（详见 handleSave 注释）。
   */
  balance_query_interval_secs: string;
  /** 余额查询额外凭证（按 header 名存，提交时并入 quirks.headers） */
  balance_fields: Record<string, string>;
  /**
   * 备用入口（每行一个 URL，与后端 textarea 表单惯例一致；提交时按行切分）。
   * 后端三态语义与 api_key 同口径：缺省 = 保持原值、[] = 显式清空、
   * 有值 = 覆盖（服务端归一化 + 校验可信 HTTPS）。这里总是提交（空串切分
   * 后为 []），用户清空输入框即等于「清掉备用入口」，与 quirks 同策略。
   */
  backup_base_urls: string;
}

/** quirks 的表单形态（与后端 snake_case 字段对齐） */
interface ChannelQuirksForm {
  url_suffix: string;
  /** 每行 `Key: Value` */
  headers: string;
  anthropic_tool_type: string;
  client_emulation: string;
  /** Vertex AI 项目 ID（空 = 取服务账号 JSON 的 project_id） */
  vertex_project: string;
  /** Vertex AI 区域（空 = global） */
  vertex_location: string;
}

// 渠道类型选项 — 与后端 ChannelType 枚举对齐（snake_case）。
// 不含 `account` / `plugin`：账号池与插件宿主整体下线后不再提供手工新建入口
// （旧库存量行仍会出现在统一列表里，形态/类型徽章按原值回显）。
const CHANNEL_TYPES = [
  { value: 'cloudflare', labelKey: 'Cloudflare Workers AI', isRaw: true },
  { value: 'openai_compatible', labelKey: 'OpenAI 兼容 (DeepSeek/OpenRouter/...)' },
  { value: 'anthropic', labelKey: 'Anthropic 兼容' },
  { value: 'gemini', labelKey: 'Gemini (Google AI)', isRaw: true },
  { value: 'vertex', labelKey: 'Google Vertex AI', isRaw: true },
  { value: 'zai', labelKey: 'Zai (智谱AI)', isRaw: true },
];

// 各渠道类型的默认 Base URL（创建时自动填充，减少用户手动输入）
const DEFAULT_BASE_URL = {
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  zai: 'https://api.z.ai/api/v2',
};

// 各渠道类型的鉴权方式提示
const AUTH_HINT = {
  gemini: '鉴权方式：x-goog-api-key（在 API Key 字段填入 Google AI Studio 密钥）',
  vertex: '鉴权方式：服务账号 JSON（粘贴 Google Cloud 服务账号密钥；Project ID 可留空以使用 JSON 内的 project_id）',
  zai: '鉴权方式：Bearer token（在 API Key 字段填入智谱 API Key）',
};

// 类型徽章图标（new-api ProviderBadge 同款思路：图标 + 着色标签）
const TYPE_ICONS: Record<string, typeof Cloud> = {
  cloudflare: Cloud,
  openai_compatible: Sparkles,
  anthropic: BrainCircuit,
  gemini: Gem,
  vertex: Gem,
  zai: Sparkles,
  plugin: Puzzle,
};

// 模型名 → 稳定颜色（new-api autoColor 同思路：字符串 hash → HSL 色相）

/** 余额展示：按单位渲染（USD/CNY 加符号，% 加百分号，quota 原样） */
function formatBalance(value: number, unit?: string): string {
  const u = (unit || '').toUpperCase();
  if (u === '%') return `${value.toFixed(1)}%`;
  if (u === 'USD' || u === '') return `$${value.toFixed(2)}`;
  if (u === 'CNY') return `¥${value.toFixed(2)}`;
  return `${value.toFixed(2)} ${unit}`;
}

// ── 列表交互（对齐 ModelManage：分段筛选/排序、列显隐、客户端分页，全部落盘）──

/** localStorage 键（Phase 2：一律取自 storage-keys 注册表，通配键用 builder 产出） */
const LS_FILTERS = FILTERS.CHANNELS;
const LS_COLS = TABLE_COLUMNS.LEGACY.CH_COLS; // 旧显隐表（公共层 v1 迁移源）
const LS_COLCFG = TABLE_COLUMNS.LEGACY.CH_COLCFG; // 旧数组配置（顺序+对齐；v1 形态喂公共层）
const LS_COLW = TABLE_COLUMNS.LEGACY.CH_COLW; // 旧列宽覆盖（init 时一次性并进 v2 后删键）
const LS_PAGE_SIZE = TABLE_COLUMNS.LEGACY.CH_PAGE_SIZE; // 旧每页条数（usePageSize legacy 搬迁）
/** 公共列设置键（tableColumns v2） */
const LS_TCOLS = tableColcfgKey('channels');
/** 公共每页条数键（usePageSize；旧 aigx-ch-pagesize 搬迁源） */
const LS_PSZ = tablePageSizeKey('channels');

const PAGE_SIZES = [20, 50, 100];

/** 批量操作动作（对齐 ModelManage BatchAction） */
type BatchAction = 'enable' | 'disable' | 'delete';

const CH_STATE_OPTIONS: Array<[ChStateFilter, string]> = [
  ['all', '全部'],
  ['on', '已启用'],
  ['off', '已禁用'],
];
const CH_KIND_OPTIONS: Array<[ChKindFilter, string]> = [
  ['all', '全部形态'],
  ['key', 'API Key'],
  ['account', '账号池'],
];
const CH_TYPE_OPTIONS: Array<[ChTypeFilter, string]> = [
  ['all', '全部类型'],
  ['openai_compatible', 'OpenAI 兼容'],
  ['anthropic', 'Anthropic'],
  ['gemini', 'Gemini'],
  ['vertex', 'Vertex'],
  ['zai', 'Z.ai'],
  ['cloudflare', 'CF'],
  ['plugin', '插件'],
];
const CH_SORT_OPTIONS: Array<[ChSortMode, string]> = [
  ['default', '默认'],
  ['priority', '优先级'],
  ['response', '响应快'],
  ['balance', '余额多'],
  ['name', '名称'],
];

/** 可显隐列（select 勾选列与 actions 操作列锁定，不进面板、不参与拖序）
 *  kind 为 2026-11 IA 整合新增：形态（API Key / 账号池存量行）。
 *  旧存盘没有这一列时由公共层 sanitizeItems 按声明相对位置自动补回。 */
type ChColKey = 'id' | 'name' | 'kind' | 'type' | 'status' | 'models' | 'priority' | 'weight' | 'balance' | 'response' | 'testtime';
/** 列声明顺序（面板顺序、colgroup 与表头同源） */
const CH_COL_ORDER: ChColKey[] = ['id', 'name', 'kind', 'type', 'status', 'models', 'priority', 'weight', 'balance', 'response', 'testtime'];
/** 列设置面板显示的列名（ID 固定英文不译） */
const CH_COL_PANEL_LABEL: Record<ChColKey, string> = {
  id: 'ID',
  name: '名称',
  kind: '形态',
  type: '类型',
  status: '状态',
  models: '模型',
  priority: '优先级',
  weight: '权重',
  balance: '余额',
  response: '响应',
  testtime: '测试时间',
};
/** 列默认宽（colgroup 接管宽度后 CSS 不再声明；与原有 CSS 宽度一致） */
const CH_COL_DEFAULT_W: Record<string, number> = {
  select: 32,
  id: 48,
  name: 170,
  kind: 88,
  type: 140,
  status: 72,
  models: 200,
  priority: 68,
  weight: 62,
  balance: 150,
  response: 84,
  testtime: 88,
  actions: 132,
};

/** 列对齐三档（对齐 ModelManage ALIGN_OPTIONS） */
type ChAlign = 'left' | 'center' | 'right';

/** 各列默认对齐 = 现有 CSS 的观感（渠道表当前全左对齐），视觉不突变。
 *  声明必须在 CH_COL_DEFS 之前：DEFS 的模块级 map 立即求值，引用后置 const
 *  会 TDZ ReferenceError 打崩 /channels 整页（verifier 2026-11-08 打回项）。 */
const CH_COL_DEFAULT_ALIGN: Record<ChColKey, ChAlign> = {
  id: 'left',
  name: 'left',
  kind: 'left',
  type: 'left',
  status: 'left',
  models: 'left',
  priority: 'left',
  weight: 'left',
  balance: 'left',
  response: 'left',
  testtime: 'left',
};

/** 公共层列声明（键集合与默认值的唯一事实源；CH 数据列全部可显隐可拖序） */
const CH_COL_DEFS: TableColumnDef[] = CH_COL_ORDER.map((key) => ({
  key,
  label: CH_COL_PANEL_LABEL[key],
  align: CH_COL_DEFAULT_ALIGN[key],
  width: CH_COL_DEFAULT_W[key],
}));

/** 行渲染窗口上限：单页行数超过此值只渲染前 N 行（表格容器已有界滚动 + sticky 表头）。
 *  当前 PAGE_SIZES 最大 100，正常路径不会触发；此为上限防护，防未来放开 'all' 档。 */
const MAX_RENDER_ROWS = 200;
/** 非编辑行传入的稳定空值（避免 editValue 变化波及全部行 memo） */
const EMPTY_EDIT_VALUE = '';

/**
 * 显示名 / 时间格式化工具（模块级）：行组件 ChannelRow 与组件内 describeBalanceRefresh
 * 共用，`t` 显式传入——从组件体内联函数提升至此。
 */
function typeLabel(val: string, t: (key: string) => string): string {
  const found = CHANNEL_TYPES.find((x) => x.value === val);
  if (!found) return val;
  return found.isRaw ? found.labelKey : t(found.labelKey);
}

/**
 * 渠道类型 → Badge 语义色（供应商识别色）：
 * OpenAI 系/兼容 → 翠绿；Anthropic → 暖橙；Gemini & Vertex → 天蓝；其它 → 中性。
 * （靛蓝 tone 留给显式 Agent2API 标识——预设卡/文档里使用。）
 */
function channelTypeTone(val: string): BadgeTone {
  if (val === 'anthropic') return 'anthropic';
  if (val === 'gemini' || val === 'vertex') return 'gemini';
  if (val === 'openai_compatible' || val === 'cloudflare') return 'openai';
  return 'neutral';
}

function formatRelativeTime(timestamp: number, t: (key: string) => string): string {
  const now = Date.now();
  const diff = now - timestamp;
  const seconds = Math.floor(diff / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (seconds < 60) return t('刚刚');
  if (minutes < 60) return `${minutes}${t('分钟前')}`;
  if (hours < 24) return `${hours}${t('小时前')}`;
  if (days < 7) return `${days}${t('天前')}`;
  return new Date(timestamp).toLocaleDateString();
}

/** 余额双徽章（new-api BalanceCell：Used 红 / Remaining 绿） */
function getBalanceVariant(v: number | undefined, unit?: string): string {
  if (v === undefined) return 'neutral';
  if (v < 0) return 'danger';
  // 百分比余额（OpenCode / 商汤）：<20% 告警；金额：<$5 告警
  const warn = (unit || '').toUpperCase() === '%' ? 20 : 5;
  return v < warn ? 'warning' : 'success';
}

/** 行内交互回调面（经 ref 透传，身份恒定，见组件内 rowCallbacks） */
interface ChannelRowCallbacks {
  copyText: (text: string) => void;
  toggleOne: (id: string | number) => void;
  handleInlineUpdate: (id: string | number, field: 'priority' | 'weight', value: number) => Promise<void>;
  handleUpdateBalance: (id: string | number) => Promise<void>;
  handleTest: (id: string | number) => Promise<void>;
  handleToggle: (ch: ChannelItem) => void;
  handleDelete: (id: string | number) => void;
  handleResetCircuit: (id: string | number) => void;
  openChat: (ch: ChannelItem) => void;
  openRowMenu: (e: React.MouseEvent<HTMLButtonElement>, id: string | number) => void;
  /** 打开 Key 池管理 Drawer（点形态列的 API Key 徽章） */
  openKeyDrawer: (ch: ChannelItem) => void;
  openModelScope: (ch: ChannelItem) => void;
  describeBalanceRefresh: (ch: ChannelItem) => { state: 'off' | 'ok' | 'error'; title: string };
  setActiveIndex: (i: number) => void;
  setEditingField: (f: { id: string | number; field: 'priority' | 'weight' } | null) => void;
  setEditValue: (v: string) => void;
}

/** 熔断器快照（GET /api/diagnostics/breakers 的逐渠道条目，裁剪为行内需要的字段） */
export interface BreakerInfo {
  state: string;
  failure_count: number;
  cooldown_remaining_secs: number;
}

/** 断路器三态徽章的文案/色调口径（与诊断页同义） */
const BREAKER_LABEL: Record<string, string> = {
  closed: '闭合',
  open: '熔断',
  halfopen: '半开',
};

/** 只按已收到的脱敏状态计数；列表截断、缺字段时不把未知值当可用。 */
function summarizeKeyHealth(ch: Pick<ChannelItem, 'api_keys' | 'key_count'>) {
  const keys = ch.api_keys ?? [];
  const received = keys.length;
  const total = typeof ch.key_count === 'number' &&
    Number.isSafeInteger(ch.key_count) && ch.key_count >= received
    ? ch.key_count
    : null;
  const now = Math.floor(Date.now() / 1000);
  let available = 0;
  let cooling = 0;
  let disabled = 0;
  let unknown = total === null ? 0 : total - received;
  for (const key of keys) {
    if (key.status === 'disabled') {
      disabled += 1;
    } else if (key.status !== 'enabled' || (
      key.cooldown_until !== null && !Number.isFinite(key.cooldown_until)
    )) {
      unknown += 1;
    } else if (typeof key.cooldown_until === 'number' && key.cooldown_until > now) {
      cooling += 1;
    } else {
      available += 1;
    }
  }
  return { available, cooling, disabled, unknown, received, total };
}

export interface ChannelHealthSummary {
  total: number;
  enabled: number;
  disabled: number;
  /** 熔断快照覆盖数（仅已跟踪的渠道）；0 表示没有真实快照数据。 */
  breakerTracked: number;
  breakerOpen: number;
  breakerHalfOpen: number;
  /** 实测响应样本数（仅统计带有 response_time 的渠道）；0 表示尚无实测数据。 */
  responseSamples: number;
  avgResponseMs: number | null;
  responseFast: number;
  responseMedium: number;
  responseSlow: number;
  /** Key 池健康（仅统计已收到脱敏状态的 Key）；knownKeys=0 表示尚无数据。 */
  knownKeys: number;
  keysAvailable: number;
  keysCooling: number;
  keysDisabled: number;
  keysUnknown: number;
  /** 余额自动巡检失败的渠道数（真实 balance_last_error）。 */
  balanceErrors: number;
}

/**
 * 运行状态摘要：**只聚合已加载行上真实返回的字段**，不推测、不补零。
 * 返回 0 / null 时由界面明确显示「暂无…数据」，而不是画成正常。
 */
export function summarizeChannelHealth(
  channels: readonly ChannelItem[],
  breakerMap: Record<string, BreakerInfo>,
): ChannelHealthSummary {
  const summary: ChannelHealthSummary = {
    total: channels.length,
    enabled: 0,
    disabled: 0,
    breakerTracked: 0,
    breakerOpen: 0,
    breakerHalfOpen: 0,
    responseSamples: 0,
    avgResponseMs: null,
    responseFast: 0,
    responseMedium: 0,
    responseSlow: 0,
    knownKeys: 0,
    keysAvailable: 0,
    keysCooling: 0,
    keysDisabled: 0,
    keysUnknown: 0,
    balanceErrors: 0,
  };
  let responseSum = 0;
  for (const ch of channels) {
    if (ch.status === 'enabled') summary.enabled += 1;
    else summary.disabled += 1;
    const breaker = breakerMap[String(ch.id)];
    if (breaker && BREAKER_LABEL[breaker.state]) {
      summary.breakerTracked += 1;
      if (breaker.state === 'open') summary.breakerOpen += 1;
      else if (breaker.state === 'halfopen') summary.breakerHalfOpen += 1;
    }
    if (typeof ch.response_time === 'number' && Number.isFinite(ch.response_time) && ch.response_time >= 0) {
      summary.responseSamples += 1;
      responseSum += ch.response_time;
      if (ch.response_time < 500) summary.responseFast += 1;
      else if (ch.response_time < 2000) summary.responseMedium += 1;
      else summary.responseSlow += 1;
    }
    if (ch.channel_type !== 'account') {
      const health = summarizeKeyHealth(ch);
      const known = health.available + health.cooling + health.disabled + health.unknown;
      summary.knownKeys += known;
      summary.keysAvailable += health.available;
      summary.keysCooling += health.cooling;
      summary.keysDisabled += health.disabled;
      summary.keysUnknown += health.unknown;
    }
    if (typeof ch.balance_last_error === 'string' && ch.balance_last_error) summary.balanceErrors += 1;
  }
  summary.avgResponseMs = summary.responseSamples > 0
    ? Math.round(responseSum / summary.responseSamples)
    : null;
  return summary;
}

interface ChannelRowProps {
  ch: ChannelItem;
  index: number;
  t: (key: string) => string;
  lang?: string;
  colVisible: Record<ChColKey, boolean>;
  colAlign: Record<ChColKey, ChAlign>;
  isSelected: boolean;
  isActive: boolean;
  editingPriority: boolean;
  editingWeight: boolean;
  editValue: string;
  balanceUpdating: boolean;
  testing: boolean;
  testDisabled?: boolean;
  /** 熔断器快照（未跟踪 = 隐含闭合；null/undefined 不画徽章避免噪音） */
  breaker?: BreakerInfo | null;
  callbacks: React.MutableRefObject<ChannelRowCallbacks>;
  registerRow: (index: number) => (el: HTMLTableRowElement | null) => void;
}

/**
 * 渠道表行（memo 行级隔离）：筛选/多选/hover 高亮只重渲染相关行。
 * 交互全部经 callbacks ref 透传（每次父渲染刷新内容、引用恒定），
 * 行级 props 除 t/colVisible/colAlign 外全部 primitive——任一行状态变化
 * 不波及其余行；pageRows 切片保持 ch 对象身份，筛选后未变行 memo 命中跳过。
 */
export const ChannelRow = memo(function ChannelRow({
  ch,
  index,
  t,
  lang,
  colVisible,
  colAlign,
  isSelected,
  isActive,
  editingPriority,
  editingWeight,
  editValue,
  balanceUpdating,
  testing,
  testDisabled,
  breaker,
  callbacks,
  registerRow,
}: ChannelRowProps): JSX.Element {
  const colCls = (key: ChColKey): string => (colVisible[key] ? '' : ' ch-hidden');
  // Hover and selection change frequently, but the channel snapshot stays stable.
  const { mappingCount, mappingTitle, extraModels, keyHealth } = useMemo(() => {
    const entries = Object.entries(ch.model_mapping || {});
    return {
      mappingCount: entries.length,
      mappingTitle: entries.map(([k, v]) => `${k} → ${v}`).join('\n'),
      extraModels: ch.models && ch.models.length > 3 ? ch.models.slice(3).join(', ') : '',
      keyHealth: ch.channel_type === 'account' ? null : summarizeKeyHealth(ch),
    };
  }, [ch]);
  const TypeIcon = TYPE_ICONS[ch.channel_type] || Sparkles;
  const models = ch.models || [];
  const keyCount = keyHealth?.total ?? 0;
  const showHealth = keyHealth !== null && (keyCount > 0 || keyHealth.received > 0);
  const healthCoverage = keyHealth?.total === null
    ? t('Key 总数未知')
    : keyHealth && keyHealth.received < keyCount
      ? `${t('仅返回部分状态')} ${keyHealth.received}/${keyCount}`
      : '';

  return (
    <tr
      ref={registerRow(index)}
      className={`${isSelected ? 'selected' : ''} ${isActive ? 'kbd-active' : ''} ${ch.status === 'enabled' ? '' : 'ch-off'}`}
      onMouseEnter={() => callbacks.current.setActiveIndex(index)}
    >
      <td className="col-select">
        <input
          type="checkbox"
          checked={isSelected}
          onChange={() => callbacks.current.toggleOne(ch.id)}
          aria-label={t('选择')}
        />
      </td>
      <td className={`col-id${colCls('id')} ta-${colAlign.id}`} title={String(ch.id)}>
        {ch.seq ?? String(ch.id).slice(0, 8)}
      </td>
      <td className={`col-name${colCls('name')} ta-${colAlign.name}`}>
        <div
          className="ch-name ch-copy"
          title={`${ch.name}\n${t('点击复制名称')}`}
          onClick={() => callbacks.current.copyText(ch.name)}
        >
          {ch.name}
        </div>
        {(ch.base_url || ch.account_id) && (
          <div
            className="ch-sub ch-copy"
            title={`${ch.base_url || ch.account_id}\n${t('点击复制地址')}`}
            onClick={() => callbacks.current.copyText(ch.base_url || ch.account_id || '')}
          >
            {ch.base_url || ch.account_id}
          </div>
        )}
      </td>
      {/* 形态（API Key / 账号池存量行）：账号池功能已下线，旧行仅按原值回显。
          API Key 徽章打开 Key 池 Drawer，下面的状态计数不触发请求。 */}
      <td className={`col-kind${colCls('kind')} ta-${colAlign.kind}`}>
        <div className={`ch-kind-cell${showHealth ? ' has-health' : ''}`}>
          {ch.channel_type === 'account' ? (
            <span className="ch-kind-badge is-account">
              <Users size={12} />
              {t('账号池')}
            </span>
          ) : (
            <>
              <button
                type="button"
                className="ch-kind-badge is-key"
                onClick={() => callbacks.current.openKeyDrawer(ch)}
                title={t('打开 Key 池管理')}
              >
                <KeyRound size={12} />
                {`${t('API Key')}${keyCount > 0 ? ` ×${keyCount}` : ''}`}
              </button>
              {showHealth && keyHealth && (
                <div className="ch-key-health" role="group" aria-label={t('Key 健康状态')}>
                  {healthCoverage && <span className="ch-key-health-coverage">{healthCoverage}</span>}
                  {keyHealth.received > 0 && (
                    <>
                      <span className="ch-key-health-status s-ok">{t('可用')} {keyHealth.available}</span>
                      <span className="ch-key-health-status s-warn">{t('冷却')} {keyHealth.cooling}</span>
                      <span className="ch-key-health-status">{t('已停用')} {keyHealth.disabled}</span>
                    </>
                  )}
                  {keyHealth.unknown > 0 && (
                    <span className="ch-key-health-status">{t('未知')} {keyHealth.unknown}</span>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </td>
      <td className={`col-type${colCls('type')} ta-${colAlign.type}`}>
        <Badge tone={channelTypeTone(ch.channel_type)} className="ch-type-badge">
          <TypeIcon size={12} />
          {typeLabel(ch.channel_type, t)}
        </Badge>
      </td>
      <td className={`col-status${colCls('status')} ta-${colAlign.status}`}>
        <div className="ch-status-cell">
          <span
            className={`ch-status-badge ${ch.status === 'enabled' ? 'ok' : 'bad'}`}
            title={ch.last_error || undefined}
          >
            {ch.status === 'enabled' ? t('启用') : t('禁用')}
          </span>
          {/* 断路器三态徽章（诊断快照；open/halfopen 提供一键 Reset）。
              closed 只画小圆点（正常态不占宽）；open/halfopen 出文字徽章。 */}
          {breaker && BREAKER_LABEL[breaker.state] && (
            breaker.state === 'open' || breaker.state === 'halfopen' ? (
              <button
                type="button"
                className={`ch-breaker-badge s-${breaker.state}`}
                title={`${t('断路器')}: ${t(BREAKER_LABEL[breaker.state])} · ${t('点击重置')}`}
                onClick={() => callbacks.current.handleResetCircuit(ch.id)}
              >
                <AlertTriangle size={11} />
                {t(BREAKER_LABEL[breaker.state])}
                <RotateCcw size={10} className="ch-breaker-reset" />
              </button>
            ) : (
              <span
                className="ch-breaker-badge s-closed is-dot"
                title={`${t('断路器')}: ${t('闭合')}`}
                aria-label={t('闭合')}
              />
            )
          )}
        </div>
      </td>
      <td className={`col-models${colCls('models')} ta-${colAlign.models}`}>
        {ch.can_edit_model_scope && (
          <button type="button" className="ch-scope-trigger" onClick={() => callbacks.current.openModelScope(ch)}>
            {models.length ? t('手动名单') : t('自动发现')} · {models.length || ch.discovered_models?.length || 0}
          </button>
        )}
        {models.length === 0
          ? (!ch.can_edit_model_scope && <span className="ch-models-all">{t('全部')}</span>)
          : (
            <div className="ch-models">
              {models.slice(0, 3).map((m) => (
                <span
                  key={m}
                  className="ch-model-badge ch-copy"
                  style={{ color: modelBadgeColor(m), borderColor: modelBadgeColor(m) }}
                  title={`${m}\n${t('点击复制模型名')}`}
                  onClick={() => callbacks.current.copyText(m)}
                >
                  {m}
                </span>
              ))}
              {models.length > 3 && (
                <span
                  className="ch-model-badge ch-models-more"
                  title={extraModels}
                >
                  +{models.length - 3}
                </span>
              )}
            </div>
          )}
        {mappingCount > 0 && (
          <div
            className="ch-mapping"
            title={mappingTitle}
          >
            <ArrowLeftRight size={11} />
            {t('映射')} {mappingCount}
          </div>
        )}
      </td>
      <td className={`col-priority${colCls('priority')} ta-${colAlign.priority}`}>
        {editingPriority ? (
          <input
            type="number"
            value={editValue}
            onChange={(e) => callbacks.current.setEditValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                void callbacks.current.handleInlineUpdate(ch.id, 'priority', parseInt(editValue, 10));
              } else if (e.key === 'Escape') {
                callbacks.current.setEditingField(null);
              }
            }}
            className="ch-num-input"
            autoFocus
          />
        ) : (
          <span
            className="inline-editable"
            onClick={() => {
              callbacks.current.setEditingField({ id: ch.id, field: 'priority' });
              callbacks.current.setEditValue(String(ch.priority));
            }}
            title={t('点击编辑')}
          >
            {ch.priority}
          </span>
        )}
      </td>
      <td className={`col-weight${colCls('weight')} ta-${colAlign.weight}`}>
        {editingWeight ? (
          <input
            type="number"
            value={editValue}
            onChange={(e) => callbacks.current.setEditValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                void callbacks.current.handleInlineUpdate(ch.id, 'weight', parseInt(editValue, 10));
              } else if (e.key === 'Escape') {
                callbacks.current.setEditingField(null);
              }
            }}
            className="ch-num-input"
            autoFocus
          />
        ) : (
          <span
            className="inline-editable"
            onClick={() => {
              callbacks.current.setEditingField({ id: ch.id, field: 'weight' });
              callbacks.current.setEditValue(String(ch.weight));
            }}
            title={t('点击编辑')}
          >
            {ch.weight}
          </span>
        )}
      </td>
      <td className={`col-balance${colCls('balance')} ta-${colAlign.balance}`}>
        <button
          className="balance-cell"
          onClick={() => void callbacks.current.handleUpdateBalance(ch.id)}
          disabled={balanceUpdating}
          title={t('点击更新余额')}
        >
          {balanceUpdating ? (
            <Loader2 size={13} className="animate-spin" />
          ) : (
            <>
              <span
                className={`ch-balance-badge v-${getBalanceVariant(ch.balance, ch.balance_unit)}`}
                title={ch.balance_scheme ? `${BALANCE_SCHEME_LABELS[ch.balance_scheme] || ch.balance_scheme}${ch.balance_unit ? ` · ${ch.balance_unit}` : ''}` : undefined}
              >
                {ch.balance !== undefined
                  ? formatBalance(ch.balance, ch.balance_unit)
                  : '—'}
              </span>
              {ch.credit !== undefined && (
                <span className={`ch-balance-badge v-neutral ch-balance-credit`}>
                  {formatBalance(ch.credit, ch.balance_unit)}
                </span>
              )}
            </>
          )}
        </button>
        {/* #32 PR3 周期余额巡检徽标：关闭态也画（默认态更需要看得见）。
            独立于上面那个「点击更新余额」的 button —— 塞进按钮里
            会把 tooltip 抢成按钮的「点击更新余额」，两种口径就混了。 */}
        {(() => {
          const refresh = callbacks.current.describeBalanceRefresh(ch);
          return (
            <span
              className={`ch-balance-refresh s-${refresh.state}`}
              data-testid="balance-refresh"
              data-state={refresh.state}
              data-interval={normalizeIntervalSecs(ch.balance_query_interval_secs) ?? 0}
              title={refresh.title}
              aria-label={refresh.title}
            >
              {refresh.state === 'error'
                ? <AlertTriangle size={11} />
                : <Timer size={11} />}
            </span>
          );
        })()}
      </td>
      <td className={`col-response${colCls('response')} ta-${colAlign.response}`}>
        {ch.response_time !== undefined ? (
          <span className={`response-time-badge ${ch.response_time < 500 ? 'fast' : ch.response_time < 2000 ? 'medium' : 'slow'}`}>
            {ch.response_time}ms
          </span>
        ) : '—'}
      </td>
      <td className={`col-testtime${colCls('testtime')} ta-${colAlign.testtime}`}>
        {ch.test_time ? (
          <span title={formatDateTime(ch.test_time, lang)}>
            {formatRelativeTime(ch.test_time * 1000, t)}
          </span>
        ) : '—'}
      </td>
      <td className="col-actions">
        <div className="ch-actions">
          {ch.channel_type === 'account' ? (
            <>
              {/* 账号池存量行：账号池已下线，仅保留余额 / 启停 / 删除 */}
              <button
                type="button"
                className="ch-icon-btn"
                title={t('查询余额')}
                onClick={() => void callbacks.current.handleUpdateBalance(ch.id)}
                disabled={balanceUpdating}
              >
                {balanceUpdating
                  ? <Loader2 size={15} className="animate-spin" />
                  : <DollarSign size={15} />}
              </button>
              <button
                type="button"
                className={`ch-icon-btn ${ch.status === 'enabled' ? 'ch-danger-hover' : ''}`}
                title={ch.status === 'enabled' ? t('停用') : t('启用')}
                onClick={() => callbacks.current.handleToggle(ch)}
              >
                {ch.status === 'enabled' ? <Power size={15} /> : <PowerOff size={15} />}
              </button>
              <div className="ch-row-menu">
                <button
                  type="button"
                  className="ch-icon-btn ch-danger-hover"
                  title={t('删除供应商')}
                  onClick={() => callbacks.current.handleDelete(ch.id)}
                >
                  <Trash2 size={15} />
                </button>
              </div>
            </>
          ) : (
            <>
              <button
                type="button"
                className="ch-icon-btn"
                title={t('对话调试')}
                onClick={() => callbacks.current.openChat(ch)}
              >
                <MessageSquare size={15} />
              </button>
              <button
                type="button"
                className="ch-icon-btn"
                title={t('测试连通性')}
                onClick={() => void callbacks.current.handleTest(ch.id)}
                disabled={testing || testDisabled}
              >
                {testing
                  ? <Loader2 size={15} className="animate-spin" />
                  : <Gauge size={15} />}
              </button>
              <button
                type="button"
                className={`ch-icon-btn ${ch.status === 'enabled' ? 'ch-danger-hover' : ''}`}
                title={ch.status === 'enabled' ? t('停用') : t('启用')}
                onClick={() => callbacks.current.handleToggle(ch)}
              >
                {ch.status === 'enabled' ? <Power size={15} /> : <PowerOff size={15} />}
              </button>
              <div className="ch-row-menu">
                <button
                  type="button"
                  className="ch-icon-btn"
                  title={t('更多操作')}
                  onClick={(e) => callbacks.current.openRowMenu(e, ch.id)}
                >
                  <MoreHorizontal size={15} />
                </button>
              </div>
            </>
          )}
        </div>
      </td>
    </tr>
  );
});

interface ChannelsProps {
  /** 作为「供应商」页的子页内嵌时隐藏自身标题区 */
  embedded?: boolean;
}

export default function Channels(props: ChannelsProps = {}): JSX.Element {
  const [params] = useSearchParams();
  if (params.get('browse') === 'page' && !params.get('channel_id')) return <ChannelPageBrowse />;
  return <ChannelManagement {...props} />;
}

function ChannelManagement({ embedded = false }: ChannelsProps): JSX.Element {
  const [searchParams, setSearchParams] = useSearchParams();
  const linkedChannelId = searchParams.get('channel_id') || '';
  const serverPaging = searchParams.get('workspace') !== 'legacy';
  const leaveLinkedChannel = (): void => {
    if (!linkedChannelId) return;
    const next = new URLSearchParams(searchParams);
    next.delete('channel_id');
    setSearchParams(next, { replace: true });
  };
  const [channels, setChannels] = useState<ChannelItem[]>([]);
  const [pageFacts, setPageFacts] = useState({ key: '', total: 0, allTotal: 0 });
  const [legacyRequired, setLegacyRequired] = useState(false);
  const [selectionPending, setSelectionPending] = useState(false);
  const [scopeActionPending, setScopeActionPending] = useState(false);
  const selectionVersion = useRef(0);
  const selectionInFlight = useRef(false);
  const scopeActionInFlight = useRef(false);
  const selectionRead = useRef<AbortController | null>(null);
  const scopeRead = useRef<AbortController | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  /** 弹窗内表单/校验错误（FE-06）：与列表级 error 分开维护 ——
   *  同一个 error 一义多用会让「取消弹窗」后的校验残留把整张表替换成错误条。 */
  const [formError, setFormError] = useState('');
  const addToast = useToast();
  const { t, i18n } = useTranslation();

  // This explicit, same-site entry opens only an empty draft. Reload/back must not recreate it.
  const [templateEntry] = useState(() => opensChannelTemplate(searchParams));
  const [entryPreset] = useState(() => channelTemplatePreset(searchParams));
  const [showModal, setShowModal] = useState(templateEntry);
  useEffect(() => {
    if (templateEntry && opensChannelTemplate(searchParams)) {
      const next = new URLSearchParams(searchParams);
      next.delete('intent');
      next.delete('preset');
      setSearchParams(next, {replace:true});
    }
  }, [templateEntry, searchParams, setSearchParams]);
  const [editChannel, setEditChannel] = useState<ChannelItem | null>(null);
  const [form, setForm] = useState<ChannelFormState>(() => {
    const blank = templateEntry ? {...defaultForm(),api_keys:[emptyKeyRow()]} : defaultForm();
    return entryPreset ? formWithPreset(blank, entryPreset) : blank;
  });
  const savedDirectImageScope = editChannel?.channel_type === 'openai_compatible'
    && !(editChannel.backup_base_urls?.length);
  const savedImageSizes = formatChannelImageSizes(editChannel?.quirks?.image_generation_sizes);
  const imageEndpointChanged = !!editChannel && (form.channel_type !== editChannel.channel_type
    || form.base_url !== (editChannel.base_url ?? '')
    || form.quirks.url_suffix.trim() !== (editChannel.quirks?.url_suffix ?? ''));
  const addingImageBackup = form.backup_base_urls.split('\n').some((entry) => entry.trim());
  const [saving, setSaving] = useState(false);
  /** 模型映射存在重复源/空目标（P2-18）：保存禁用，避免后者覆盖前者 */
  const [mappingInvalid, setMappingInvalid] = useState(false);
  const [testingId, setTestingId] = useState<string | number | null>(null);
  const [batchTestProgress, setBatchTestProgress] = useState<ChannelBatchProgress | null>(null);
  const [batchTestStopping, setBatchTestStopping] = useState(false);
  const batchTestRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    const current = batchTestRef.current;
    batchTestRef.current = null;
    current?.abort();
    selectionRead.current?.abort();
    scopeRead.current?.abort();
  }, []);
  // API Key 输入明文切换（防输错无法核对）
  const [showApiKey, setShowApiKey] = useState(false);
  /**
   * 已查看的完整 Key 明文（keyId → 明文）。仅存组件内存、只读展示；
   * **绝不写入表单 `key` 输入**（否则保存时会把原 Key 当成「替换」重写）。
   * 关闭弹窗 / 切换编辑对象时清空（见 closeModal / openEdit / openAdd）。
   */
  const [revealedKeys, setRevealedKeys] = useState<Record<string, string>>({});
  /** 正在拉取明文的 keyId（按钮 loading 态） */
  const [revealingKeyId, setRevealingKeyId] = useState<string | null>(null);
  /** 当前选中的预置供应商 key（仅新增时；编辑回填 null） */
  const [activePreset, setActivePreset] = useState<string | null>(entryPreset?.key ?? null);

  // ── 断路器快照（诊断接口逐渠道三态；行内徽章 + 一键 Reset 的数据源）──
  const [breakerMap, setBreakerMap] = useState<Record<string, BreakerInfo>>({});
  const breakerRead = useRef(0);
  const channelsRead = useRef(0);
  const channelsApplied = useRef(0);
  const fullChannelsRead = useRef(0);
  const drawerApplied = useRef(new Map<string | number, number>());
  const loadBreakers = useCallback(async (): Promise<void> => {
    const request = ++breakerRead.current;
    try {
      const res = await api.getDiagnosticsBreakers();
      if (request === breakerRead.current && res?.success && res.data?.breakers) {
        const map: Record<string, BreakerInfo> = {};
        for (const b of res.data.breakers) {
          map[b.channel_id] = {
            state: b.state,
            failure_count: b.failure_count,
            cooldown_remaining_secs: b.cooldown_remaining_secs,
          };
        }
        setBreakerMap(map);
      }
    } catch {
      /* 快照加载失败静默：行内徽章缺省（不阻塞主列表） */
    }
  }, []);

  // ── Key 池管理 Drawer（点行内「API Key ×N」徽章打开）──
  const [keyDrawerChannel, setKeyDrawerChannel] = useState<ChannelItem | null>(null);
  const [modelScopeChannel, setModelScopeChannel] = useState<ChannelItem | null>(null);
  /** 单行刷新，不重置筛选、页码或跨页选中集合。 */
  const refreshChannelRow = useCallback(async (
    id: string | number,
    scope?: { isCurrent: () => boolean; onUnavailable: () => void },
  ): Promise<void> => {
    const request = ++channelsRead.current;
    try {
      // 旧服务端可能忽略 exact_id 并返回全量；仍须匹配完整 ID。
      const res = await api.listChannels({ exact_id: id });
      if (scope && !scope.isCurrent()) return;
      const row = res?.success && Array.isArray(res.data)
        ? res.data.find((channel) => channel.id === id) : undefined;
      if (!row) {
        if (request > channelsApplied.current && request > (drawerApplied.current.get(id) ?? 0)) {
          scope?.onUnavailable();
        }
        return;
      }
      if (request > channelsApplied.current && request > (drawerApplied.current.get(id) ?? 0)) {
        const fresh = mapChannelItem(row);
        const merge = (previous: ChannelItem): ChannelItem => ({
          ...fresh, seq: fresh.seq || previous.seq,
        });
        drawerApplied.current.set(id, request);
        setKeyDrawerChannel((prev) => (prev && prev.id === id ? merge(prev) : prev));
        setChannels((prev) => prev.map((c) => (c.id === id ? merge(c) : c)));
      }
      void loadBreakers();
    } catch {
      if (scope?.isCurrent() && request > channelsApplied.current && request > (drawerApplied.current.get(id) ?? 0)) {
        scope.onUnavailable();
      }
    }
  }, [loadBreakers]);

  // ── 全局模型目录候选（映射编辑器源/目标的可搜索下拉）──
  const [globalModels, setGlobalModels] = useState<string[]>([]);
  useEffect(() => {
    api.listManageModels()
      .then((res) => {
        const models = res?.data?.models ?? [];
        const seen = new Map<string, string>();
        const push = (n?: string) => {
          const v = n?.trim();
          if (!v) return;
          const k = v.toLowerCase();
          if (!seen.has(k)) seen.set(k, v);
        };
        models.forEach((m) => {
          push(m.id);
          (m.aliases ?? []).forEach(push);
        });
        setGlobalModels([...seen.values()].sort((a, b) => a.localeCompare(b)));
      })
      .catch(() => { /* 候选加载失败静默降级为仅渠道清单 */ });
  }, []);

  /** 映射编辑器候选：渠道已配置模型 ∪ 上游发现模型 ∪ 全局目录（大小写不敏感去重） */
  const mappingModelOptions = useMemo(() => {
    const seen = new Map<string, string>();
    const push = (n?: string) => {
      const v = n?.trim();
      if (!v) return;
      const k = v.toLowerCase();
      if (!seen.has(k)) seen.set(k, v);
    };
    form.models.split(',').forEach(push);
    (editChannel?.discovered_models ?? []).forEach(push);
    globalModels.forEach(push);
    return [...seen.values()].sort((a, b) => a.localeCompare(b));
  }, [form.models, editChannel, globalModels]);

  // 无密钥复选框联动（同 cf-ai-gw onKeyForeverChange）：勾选 → 输入框置灰清空。
  // FE-07：已保存过 Key 的供应商勾选「无密钥」= 保存时清空全部 Key（不可恢复），
  // 先二次确认并列出将删除的数量。
  const onNoKeyChange = (): void => {
    const turningOn = !form.no_key;
    const multiKey = !NO_MULTI_KEY_TYPES.has(form.channel_type);
    const savedKeyCount = turningOn
      ? (multiKey
        ? form.api_keys.filter((r) => r.id && !r.deleted).length
        : (editChannel?.api_key ? 1 : 0))
      : 0;
    if (turningOn && savedKeyCount > 0) {
      setConfirmState({
        title: t('无密钥（免鉴权上游）'),
        message: t('勾选后保存将清除该供应商已保存的 {{count}} 把 Key，且不可恢复。确定继续？', { count: savedKeyCount }),
        confirmText: t('继续'),
        danger: true,
        onConfirm: () => {
          setForm((f) => ({ ...f, no_key: true, api_key: '' }));
        },
      });
      return;
    }
    setForm((f) => {
      const noKey = !f.no_key;
      return { ...f, no_key: noKey, api_key: noKey ? '' : f.api_key };
    });
  };

  // ── 多 API Key 编辑行操作（行级不可变更新，避免整表重建时丢输入） ──
  const addKeyRow = (): void => {
    setForm((f) => ({ ...f, api_keys: [...f.api_keys, emptyKeyRow()] }));
  };
  const updateKeyRow = (index: number, patch: Partial<ChannelKeyForm>): void => {
    setForm((f) => ({
      ...f,
      api_keys: f.api_keys.map((row, i) => (i === index ? { ...row, ...patch } : row)),
    }));
  };
  const removeKeyRow = (index: number): void => {
    setForm((f) => ({ ...f, api_keys: f.api_keys.filter((_, i) => i !== index) }));
  };
  /** 已存在行的删除/撤销（删除时清掉可能已填的替换值，撤销后恢复原行） */
  const toggleKeyDeleted = (index: number, deleted: boolean): void => {
    updateKeyRow(index, deleted ? { deleted: true, key: '' } : { deleted: false });
  };

  /**
   * 查看 / 隐藏某把 Key 的完整明文。明文只进 `revealedKeys`（组件内存），
   * 只读展示；**绝不写入表单 `key` 输入**（否则保存会被当成替换重写原 Key）。
   * 旧版单 Key 合成行（id `__legacy__`）调后端 sentinel `legacy`。
   */
  const toggleRevealKey = async (keyId: string): Promise<void> => {
    if (revealedKeys[keyId]) {
      setRevealedKeys((prev) => {
        const next = { ...prev };
        delete next[keyId];
        return next;
      });
      return;
    }
    if (!editChannel) return;
    const apiKeyId = keyId === LEGACY_KEY_ID ? 'legacy' : keyId;
    setRevealingKeyId(keyId);
    setError('');
    try {
      const res = await api.revealChannelKey(editChannel.id, apiKeyId);
      const plain = res.data?.key || '';
      if (plain) setRevealedKeys((prev) => ({ ...prev, [keyId]: plain }));
    } catch (err) {
      addToast(`${t('失败')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setRevealingKeyId(null);
    }
  };

  /** 当前渠道类型是否走多 Key 编辑器（与提交口径一致；还要叠加 !no_key 才渲染） */
  const multiKeyType = !NO_MULTI_KEY_TYPES.has(form.channel_type);
  const configuredMultiKey = multiKeyType && !form.no_key
    && form.api_keys.filter((row) => !row.deleted && (row.id || row.key.trim())).length > 1;

  // ── 确认弹窗状态 ──
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);

  // ── 对话调试器状态 ──
  const [showChat, setShowChat] = useState(false);
  const [chatChannel, setChatChannel] = useState<ChannelItem | null>(null);

  // ── 批量操作 / 搜索 / "更多"菜单 ──
  const [selected, setSelected] = useState<Set<string | number>>(new Set());
  // 批量弹窗（对齐 ModelManage：动作单选 + 选中清单 + 失败保留现场）
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchAction, setBatchAction] = useState<BatchAction>('enable');
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchReport, setBatchReport] = useState('');
  // 批量删除需要删除密码（与单条删除同口径，ConfirmDialog requirePassword 的弹窗内形态）
  const [batchPassword, setBatchPassword] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);

  // ── 内联编辑状态 ──
  const [editingField, setEditingField] = useState<{ id: string | number; field: 'priority' | 'weight' } | null>(null);
  const [editValue, setEditValue] = useState<string>('');
  const [updatingBalance, setUpdatingBalance] = useState<Set<string | number>>(new Set());

  // ── 行操作下拉菜单（MoreHorizontal）──
  // 菜单用 fixed 定位挂在 body 层级：Card/table-wrap 的 overflow 会裁掉
  // 行内 absolute 弹层（尤其最后一行向下弹出时），fixed 可逃出所有裁剪容器
  const [rowMenuId, setRowMenuId] = useState<string | number | null>(null);
  const [rowMenuPos, setRowMenuPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const rowMenuAnchor = useRef<{ button: HTMLButtonElement; rect: DOMRect; openedAt: number } | null>(null);
  useEffect(() => {
    if (rowMenuId === null) return;
    const handler = (): void => setRowMenuId(null);
    document.addEventListener('mousedown', handler);
    const scrollHandler = (): void => {
      const anchor = rowMenuAnchor.current;
      if (!anchor?.button.isConnected) {
        setRowMenuId(null);
        return;
      }
      const rect = anchor.button.getBoundingClientRect();
      // 自动滚动使触发按钮可点后，scroll 有时晚于 click 才送达。
      // 已就位的按钮不会因此失去菜单，随后真正移动按钮的滚动仍关闭 fixed 菜单。
      if (Math.abs(rect.top - anchor.rect.top) < 1 && Math.abs(rect.right - anchor.rect.right) < 1) return;
      if (performance.now() - anchor.openedAt < 150) {
        setRowMenuPos(pos => ({ top: pos.top + rect.top - anchor.rect.top, left: rect.right }));
        rowMenuAnchor.current = { ...anchor, rect };
        return;
      }
      setRowMenuId(null);
    };
    window.addEventListener('scroll', scrollHandler, true);
    return () => {
      document.removeEventListener('mousedown', handler);
      window.removeEventListener('scroll', scrollHandler, true);
    };
  }, [rowMenuId]);

  /** 打开行菜单：按触发按钮的屏幕坐标计算 fixed 弹出位置（右对齐、下弹出，底部溢出改上弹） */
  const openRowMenu = (e: React.MouseEvent<HTMLButtonElement>, id: string | number): void => {
    e.stopPropagation();
    if (rowMenuId === id) { setRowMenuId(null); return; }
    const rect = e.currentTarget.getBoundingClientRect();
    rowMenuAnchor.current = { button: e.currentTarget, rect, openedAt: performance.now() };
    const menuH = 240; // 菜单预估高度（5 项 + 分隔线）
    const below = window.innerHeight - rect.bottom;
    const top = below < menuH && rect.top > menuH
      ? rect.top - menuH + rect.height // 底部放不下 → 向上弹出
      : rect.bottom + 4;
    setRowMenuPos({ top, left: rect.right });
    setRowMenuId(id);
  };

  // ── 分页（客户端分页：全量拉取后本地过滤/排序/切片，交互对齐模型管理页）──
  // 每页条数走公共 usePageSize（档位校验 + 旧 aigx-ch-pagesize 一次性搬迁）
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = usePageSize(LS_PSZ, PAGE_SIZES, 20, [LS_PAGE_SIZE]);

  // ── 筛选 / 排序 / 列显隐（对齐 ModelManage 的交互面，全部落 localStorage）──
  // Stale localStorage values must never reach the backend filter parser (HTTP 400).
  const [chFilters] = useState(() => normalizeChannelFilters(getFilter<Record<string, string>>(
    LS_FILTERS, { state: 'all', kind: 'all', type: 'all', sort: 'default', search: '' },
  )));
  // ListPage remounts the results on each filter request. Restore the last toggle.
  const [filtersOpen, setFiltersOpen] = useState(() => !window.matchMedia?.('(max-width: 767px)').matches);
  const [search, setSearch] = useState<string>(chFilters.search || '');
  const [stateFilter, setStateFilter] = useState<ChStateFilter>(chFilters.state);
  const [kindFilter, setKindFilter] = useState<ChKindFilter>(chFilters.kind);
  const [typeFilter, setTypeFilter] = useState<ChTypeFilter>(chFilters.type);
  const [sortMode, setSortMode] = useState<ChSortMode>(chFilters.sort);
  // 列配置已迁公共层（tableColumns v2：顺序/显隐/对齐/列宽统一记忆）。
  // 旧键一次性搬迁：ch-colcfg（数组：顺序+对齐）与 ch-cols（显隐表）合成 v1 形态
  // 喂公共层；ch-colw 列宽覆盖并进 v2；搬完删旧键。存储读写走 storage 封装。
  const [colState, setColState] = useState<TableColumnState>(() => {
    let migrated = readTableColumns(LS_TCOLS, CH_COL_DEFS);
    if (getString(LS_TCOLS) === null) {
      const legacyCfg = getJSON<Array<{ key?: unknown; visible?: unknown; align?: unknown }> | null>(LS_COLCFG, null);
      const legacyCols = getJSON<Partial<Record<ChColKey, boolean>> | null>(LS_COLS, null);
      if (legacyCfg || legacyCols) {
        const byKey = new Map<string, { visible?: boolean; align?: unknown }>();
        if (Array.isArray(legacyCfg)) {
          for (const e of legacyCfg) {
            if (e && typeof e === 'object' && typeof e.key === 'string') {
              byKey.set(e.key, { visible: e.visible !== false, align: e.align });
            }
          }
        }
        if (legacyCols && typeof legacyCols === 'object') {
          for (const [k, v] of Object.entries(legacyCols)) {
            if (!byKey.has(k)) byKey.set(k, { visible: v !== false });
          }
        }
        const v1 = {
          columns: CH_COL_ORDER.map((key) => {
            const found = byKey.get(key);
            const def = CH_COL_DEFS.find((d) => d.key === key);
            return {
              key,
              visible: found ? found.visible !== false : true,
              align: (found && typeof found.align === 'string' ? found.align : def?.align ?? 'left') as ChAlign,
            };
          }),
        };
        try {
          migrated = readTableColumns(LS_TCOLS, CH_COL_DEFS, () => JSON.stringify(v1));
        } catch { /* 迁移失败退默认，不炸表 */ }
      }
    }
    const legacyW = getJSON<Record<string, number>>(LS_COLW, {});
    if (Object.keys(legacyW).length === 0) return migrated;
    const merged: TableColumnState = {
      ...migrated,
      items: migrated.items.map((i) =>
        legacyW[i.key] != null && i.width == null ? { ...i, width: legacyW[i.key] } : i,
      ),
    };
    writeTableColumns(LS_TCOLS, merged);
    remove(LS_COLCFG);
    remove(LS_COLS);
    remove(LS_COLW);
    return merged;
  });
  const [colPanelOpen, setColPanelOpen] = useState(false);
  const colPanelRef = useRef<HTMLDivElement | null>(null);

  function defaultForm(): ChannelFormState {
    return {
      name: '',
      channel_type: 'openai_compatible',
      base_url: '',
      api_key: '',
      api_keys: [],
      failure_policy: 'inherit',
      no_key: false,
      priority: 0,
      weight: 1,
      status: 'enabled',
      models: '',
      account_id: '',
      model_mapping: {},
      cost_pricing: {},
      quirks: { url_suffix: '', headers: '', anthropic_tool_type: '', client_emulation: '', vertex_project: '', vertex_location: '' },
      balance_scheme: '',
      balance_query_interval_secs: '0',
      image_sizes: '',
      balance_fields: {},
      backup_base_urls: '',
    };
  }

  /** quirks 对象 → 表单形态（headers 每行 `Key: Value`） */
  function quirksToForm(quirks?: ChannelQuirks | null): ChannelQuirksForm {
    const headers = { ...(quirks?.headers || {}) };
    // 余额凭证走专用输入框，从文本里剔除（提交时再合并回去）
    for (const header of BALANCE_CREDENTIAL_HEADERS) delete headers[header];
    return {
      url_suffix: quirks?.url_suffix || '',
      headers: Object.entries(headers)
        .map(([k, v]) => `${k}: ${v}`)
        .join('\n'),
      anthropic_tool_type: quirks?.anthropic_tool_type || '',
      client_emulation: quirks?.client_emulation || '',
      vertex_project: quirks?.vertex_project || '',
      vertex_location: quirks?.vertex_location || '',
    };
  }

  /** 从渠道 quirks.headers 里抽出余额查询专用凭证（按约定 header 名） */
  function extractBalanceFields(quirks?: ChannelQuirks | null): Record<string, string> {
    const out: Record<string, string> = {};
    const headers = quirks?.headers || {};
    for (const header of BALANCE_CREDENTIAL_HEADERS) {
      if (headers[header]) out[header] = headers[header];
    }
    return out;
  }

  /** 表单形态 → quirks 对象（空则返回 undefined，表示无特判） */
  function formToQuirks(form: ChannelQuirksForm, balanceFields: Record<string, string>): ChannelQuirks | undefined {
    const headers: Record<string, string> = {};
    for (const line of form.headers.split('\n')) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const name = line.slice(0, idx).trim();
      const value = line.slice(idx + 1).trim();
      if (name && value) headers[name] = value;
    }
    for (const [header, value] of Object.entries(balanceFields)) {
      const trimmed = value.trim();
      if (header && trimmed) headers[header] = trimmed;
    }
    const quirks: ChannelQuirks = {};
    if (form.url_suffix.trim()) quirks.url_suffix = form.url_suffix.trim();
    if (Object.keys(headers).length > 0) quirks.headers = headers;
    if (form.anthropic_tool_type.trim()) quirks.anthropic_tool_type = form.anthropic_tool_type.trim();
    if (form.client_emulation.trim()) quirks.client_emulation = form.client_emulation.trim();
    if (form.vertex_project.trim()) quirks.vertex_project = form.vertex_project.trim();
    if (form.vertex_location.trim()) quirks.vertex_location = form.vertex_location.trim();
    return Object.keys(quirks).length > 0 ? quirks : undefined;
  }

  function formWithPreset(prev: ChannelFormState, preset: PresetProvider): ChannelFormState {
    return {
      ...prev,
      name: prev.name || preset.name,
      channel_type: preset.protocol,
      base_url: preset.baseUrl,
      no_key: preset.noAuth ?? false,
      quirks: quirksToForm(preset.quirks),
      balance_scheme: preset.balanceScheme || '',
      balance_fields: {},
    };
  }

  /** 选中预置供应商：把名称 / 协议 / 地址 / quirks / 余额方案填进表单 */
  function applyPreset(preset: PresetProvider): void {
    setForm(prev => formWithPreset(prev, preset));
    setActivePreset(preset.key);
  }

  const serverPageSize = pageSize === 'all' ? 20 : pageSize;
  const listQuery = useMemo(() => buildChannelListQuery({
    search, state: stateFilter, kind: kindFilter, type: typeFilter, sort: sortMode,
  }), [search, stateFilter, kindFilter, typeFilter, sortMode]);
  const filterSignature = JSON.stringify([
    listQuery.search, listQuery.state, listQuery.kind, listQuery.channel_type, linkedChannelId,
  ]);
  const activeFilter = useRef(filterSignature);
  activeFilter.current = filterSignature;
  const requestKey = serverPaging
    ? JSON.stringify([listQuery, linkedChannelId, page, serverPageSize]) : 'legacy';
  const activeRequest = useRef(requestKey);
  activeRequest.current = requestKey;

  useEffect(() => {
    if (serverPaging) {
      // Only a deliberate change to membership criteria resets selection.
      selectionVersion.current++;
      setSelected(new Set());
    }
  }, [filterSignature, serverPaging]);

  useEffect(() => {
    const controller = new AbortController();
    // Debounce typed search and allow a membership/sort change to reset page
    // before issuing the new request. Both the key and abort guard late results.
    const timer = window.setTimeout(() => void loadChannels(controller.signal), serverPaging ? 160 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey, serverPaging]);

  useEffect(() => {
    setPage(1);
    setRowMenuId(null);
  }, [filterSignature, sortMode, pageSize]);

  // 点击外部关闭"更多"菜单
  useEffect(() => {
    if (!moreOpen) return;
    const handler = (e: MouseEvent): void => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [moreOpen]);

  // 过滤（搜索 + 状态 + 形态 + 类型）+ 排序 —— 与模型管理页同管线，纯前端
  const filtered = useMemo(() => {
    if (serverPaging) return channels;
    const q = search.trim().toLowerCase();
    const out = channels.filter((ch) => {
      // Opaque IDs must never behave like partial name/URL searches.
      if (linkedChannelId) return String(ch.id) === linkedChannelId;
      if (stateFilter === 'on' && ch.status !== 'enabled') return false;
      if (stateFilter === 'off' && ch.status === 'enabled') return false;
      if (kindFilter === 'account' && ch.channel_type !== 'account') return false;
      if (kindFilter === 'key' && ch.channel_type === 'account') return false;
      if (typeFilter !== 'all' && ch.channel_type !== typeFilter) return false;
      if (!q) return true;
      return (
        ch.name.toLowerCase().includes(q) ||
        ch.channel_type.toLowerCase().includes(q) ||
        (ch.base_url || '').toLowerCase().includes(q) ||
        (ch.models || []).some((m) => m.toLowerCase().includes(q))
      );
    });
    if (sortMode !== 'default') {
      out.sort((a, b) => {
        if (sortMode === 'priority') return b.priority - a.priority;
        if (sortMode === 'response') {
          return (a.response_time ?? Number.POSITIVE_INFINITY) - (b.response_time ?? Number.POSITIVE_INFINITY);
        }
        if (sortMode === 'balance') {
          return (b.balance ?? Number.NEGATIVE_INFINITY) - (a.balance ?? Number.NEGATIVE_INFINITY);
        }
        return a.name.localeCompare(b.name);
      });
    }
    return out;
  }, [channels, search, stateFilter, kindFilter, typeFilter, sortMode, linkedChannelId, serverPaging]);

  // FE-05：筛选/搜索变化后把选择收敛到仍可见的集合（跨页保留，隐藏行不参与批量操作）
  useEffect(() => {
    if (serverPaging) return;
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      const visible = new Set(filtered.map((ch) => ch.id));
      let changed = false;
      const next = new Set<string | number>();
      for (const id of prev) {
        if (visible.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [filtered, serverPaging]);

  const pageSizeNum = serverPaging ? serverPageSize : pageSize === 'all' ? filtered.length || 1 : pageSize;
  const serverPageCurrent = pageFacts.key === requestKey;
  const filteredTotal = serverPaging ? (serverPageCurrent ? pageFacts.total : 0) : filtered.length;
  const allTotal = serverPaging ? (serverPageCurrent ? pageFacts.allTotal : 0) : channels.length;
  const tableLoading = loading || (serverPaging && !serverPageCurrent && !error);
  const totalPages = Math.max(1, Math.ceil(filteredTotal / pageSizeNum));
  const pageRows = useMemo(
    () => serverPaging ? (serverPageCurrent ? channels : [])
      : filtered.slice((page - 1) * pageSizeNum, (page - 1) * pageSizeNum + pageSizeNum),
    [filtered, channels, serverPaging, serverPageCurrent, page, pageSizeNum],
  );

  // 渲染窗口截断：单页行数超过 MAX_RENDER_ROWS 只渲染前 N 行（表格容器已有界滚动 + sticky 表头）
  const renderRows = pageRows.length > MAX_RENDER_ROWS
    ? pageRows.slice(0, MAX_RENDER_ROWS)
    : pageRows;
  // 「按供应商分组」视图：默认关闭，开启后按 upstream 分组并支持折叠单组。
  // 分组只影响渲染层级，行序号仍取自在 renderRows 中的位置，回调口径不变。
  const groupedRows = useMemo(() => {
    const position = new Map<string | number, number>();
    renderRows.forEach((ch, i) => position.set(ch.id, i));
    return groupChannels(renderRows).map((group) => ({
      ...group,
      items: group.rows.map((ch) => ({ ch })),
      index: position,
    }));
  }, [renderRows]);
  // 不分组时的单组视图：保持原有行顺序与表头，行为与分组前逐字节一致。
  const flatRows = useMemo(() => {
    const position = new Map<string | number, number>();
    renderRows.forEach((ch, i) => position.set(ch.id, i));
    return [{
      key: '__flat__',
      items: renderRows.map((ch) => ({ ch })),
      index: position,
      total: renderRows.length,
      enabled: renderRows.filter((ch) => ch.status === 'enabled').length,
      rows: renderRows,
    }];
  }, [renderRows]);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const [groupByProvider, setGroupByProvider] = useState(false);
  const toggleGroup = (key: string): void => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  // 运行状态摘要：只聚合已加载渠道上真实存在的字段（无数据显示占位，不伪造正常）。
  const healthSummary = useMemo(
    () => summarizeChannelHealth(channels, breakerMap),
    [channels, breakerMap],
  );

  // 档位变化时收敛页码（删渠道后当前页可能越界）
  useEffect(() => {
    if (!serverPaging || serverPageCurrent) setPage((prev) => Math.min(prev, totalPages));
  }, [totalPages, serverPaging, serverPageCurrent]);

  // 筛选/排序/搜索落盘（对齐 ModelManage 的 localStorage 记忆）
  useEffect(() => {
    setFilter(LS_FILTERS, { state: stateFilter, kind: kindFilter, type: typeFilter, sort: sortMode, search });
  }, [stateFilter, kindFilter, typeFilter, sortMode, search]);
  // 每页条数落盘已收敛进 usePageSize（选档时写 LS_PSZ），此处不再重复写

  /** 列 key → 是否可见（tbody 的 ch-hidden 由此来；隐藏列 td 保留但不计入布局） */
  const colVisible = useMemo(() => {
    const map = {} as Record<ChColKey, boolean>;
    for (const item of colState.items) {
      const def = CH_COL_DEFS.find((d) => d.key === item.key);
      map[item.key as ChColKey] = item.visible || def?.locked === true;
    }
    return map;
  }, [colState]);

  /** 列 key → 当前对齐（th/td 的 ta-* 类由此来） */
  const colAlign = useMemo(() => {
    const map = {} as Record<ChColKey, ChAlign>;
    for (const item of colState.items) map[item.key as ChColKey] = item.align;
    return map;
  }, [colState]);

  /** 列设置变更（面板回调；persist=true 才落盘） */
  const commitColItems = useCallback((next: TableColumnItem[], persist: boolean): void => {
    setColState((prev) => {
      const nextState: TableColumnState = { ...prev, items: next };
      if (persist) writeTableColumns(LS_TCOLS, nextState);
      return nextState;
    });
  }, []);

  /** 恢复默认：顺序+显隐+对齐+列宽一并还原（公共层 reset） */
  const resetColConfig = useCallback((): void => {
    setColState(resetTableColumns(LS_TCOLS, CH_COL_DEFS));
  }, []);

  // 列设置浮层：点外部收起
  useEffect(() => {
    if (!colPanelOpen) return;
    const handler = (e: MouseEvent): void => {
      if (colPanelRef.current && !colPanelRef.current.contains(e.target as Node)) {
        setColPanelOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [colPanelOpen]);

  // 窄屏（<520px）：面板以视口为锚（fixed），top 跟随按钮底部，
  // 避免面板右对齐到工具栏按钮时左缘溢出屏外、被 .card 的 overflow:hidden 裁掉手柄列。
  useEffect(() => {
    if (!colPanelOpen || !colPanelRef.current) return;
    const btn = colPanelRef.current.querySelector('button');
    if (!btn) return;
    colPanelRef.current.style.setProperty('--ch-colset-top', `${btn.getBoundingClientRect().bottom + 6}px`);
  }, [colPanelOpen]);

  /** 列宽拖动改公共 hook（pointer events + 双击还原 + 末列无把手） */
  const colResize = useColumnResize({
    widths: Object.fromEntries(
      colState.items.filter((i) => i.width != null).map((i) => [i.key, i.width as number]),
    ),
    setWidths: (next) => {
      commitColItems(
        colState.items.map((i) => {
          const w = next[i.key];
          const defW = CH_COL_DEFS.find((d) => d.key === i.key)?.width;
          if (w == null || (defW != null && w === defW)) {
            const { width: _drop, ...rest } = i;
            return rest;
          }
          return { ...i, width: w };
        }),
        true,
      );
    },
    defaultWidths: Object.fromEntries(CH_COL_DEFS.map((d) => [d.key, d.width])),
    lockedKeys: new Set(CH_COL_DEFS.filter((d) => d.locked).map((d) => d.key)),
    onCommit: () => { /* 落盘已在 setWidths 内做 */ },
  });

  /** 可见列全集（勾选列 + 显隐过滤后的数据列 + 操作列；colgroup 与表头同源） */
  const visibleColKeys = useMemo(
    () => ['select', ...colState.items.filter((c) => c.visible).map((c) => c.key as string), 'actions'],
    [colState],
  );

  /** 可见数据列（不含勾选/操作列；表头把手与 colgroup 数据段同源） */
  const visibleDataCols = useMemo(
    () => colState.items.filter((c) => c.visible),
    [colState],
  );

  /** 列名（ID 固定英文不译） */
  const colLabel = (key: ChColKey): string =>
    CH_COL_PANEL_LABEL[key] === 'ID' ? 'ID' : t(CH_COL_PANEL_LABEL[key]);

  /** 点击复制（对齐 ModelManage 的 data-copy 交互） */
  const copyText = (text: string): void => {
    void navigator.clipboard?.writeText(text).then(
      () => addToast(`${t('已复制')}: ${text}`),
      () => addToast(t('复制失败'), 'error'),
    );
  };

  // 键盘导航（cc-haha 列表键盘体系）：/ 聚焦搜索、↑↓/j k 行高亮、Enter 打开编辑
  // 作用域=当前页行（客户端分页后与表格渲染同源）
  const { searchRef, rowRefs, activeIndex, setActiveIndex } = useListKeyboard(
    pageRows.length,
    (i) => { if (pageRows[i]) openEdit(pageRows[i]); },
    !tableLoading && !showModal && !confirmState && !showChat && !moreOpen && rowMenuId === null,
  );

  // 全选/反选（仅当前页行，跨页选择保留：FE-05 —— 原实现整体替换，
  // 第 1 页勾选后翻到第 2 页点全选，第 1 页的选择被静默丢弃）
  const allSelected = pageRows.length > 0 && pageRows.every((ch) => selected.has(ch.id));
  const toggleAll = (): void => {
    selectionVersion.current++;
    setSelected((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        for (const ch of pageRows) next.delete(ch.id);
      } else {
        for (const ch of pageRows) next.add(ch.id);
      }
      return next;
    });
  };
  const toggleOne = (id: string | number): void => {
    selectionVersion.current++;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  // 批量操作（对齐 ModelManage 批量弹窗）：动作单选 + 选中清单 + 失败保留现场。
  // 逐条执行并统计失败数：单条失败（权限/密码/网络）不能静默吞掉，
  // 否则用户看到「已删除 N 个」而实际一个都没删。失败时弹窗保留并显示汇总。
  const clearSelected = (): void => {
    selectionVersion.current++;
    setSelected(new Set());
  };

  const fetchSelection = async (scope: ChannelSelectionScope, signal?: AbortSignal): Promise<string[]> => {
    const result = await api.listChannels({
      ...(scope === 'filtered' ? listQuery : {}),
      view: 'selection', scope,
    }, signal);
    const ids = parseChannelSelection(result, scope);
    if (ids === null) throw new Error(t('未取得完整目标列表。请缩小筛选范围，或使用兼容管理列表。'));
    return ids;
  };

  const selectAllMatching = async (): Promise<void> => {
    if (!serverPaging || linkedChannelId || tableLoading || selectionInFlight.current) return;
    const version = selectionVersion.current;
    const signature = filterSignature;
    const controller = new AbortController();
    selectionRead.current = controller;
    selectionInFlight.current = true;
    setSelectionPending(true);
    try {
      const ids = await fetchSelection('filtered', controller.signal);
      if (!controller.signal.aborted && version === selectionVersion.current && signature === activeFilter.current) {
        setSelected(new Set(ids));
      }
    } catch (err) {
      if (!controller.signal.aborted) addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      selectionRead.current = null;
      selectionInFlight.current = false;
      if (!controller.signal.aborted) setSelectionPending(false);
    }
  };

  const selectedRows = useMemo(() => {
    if (!selected.size) return [];
    if (!serverPaging) return channels.filter((ch) => selected.has(ch.id));
    const lookup = new Map(channels.map((ch) => [ch.id, ch]));
    return [...selected].map((id) => lookup.get(id) ?? { id, name: String(id), base_url: '' });
  }, [channels, selected, serverPaging]);

  const runBatch = async (): Promise<void> => {
    if (selectedRows.length === 0 || batchRunning) return;
    if (batchAction === 'delete' && !batchPassword) {
      setBatchReport(t('请输入删除密码'));
      return;
    }
    setBatchRunning(true);
    setBatchReport('');
    const failedIds = new Set<string | number>();
    let firstError = '';
    for (const ch of selectedRows) {
      try {
        if (batchAction === 'delete') {
          await api.deleteChannel(ch.id, batchPassword);
        } else {
          await api.patchChannel(ch.id, { status: batchAction === 'enable' ? 'enabled' : 'disabled' });
        }
      } catch (err) {
        failedIds.add(ch.id);
        if (!firstError) firstError = err instanceof Error ? err.message : String(err);
      }
    }
    await loadChannels();
    setBatchRunning(false);
    if (failedIds.size === 0) {
      const n = selectedRows.length;
      addToast(
        batchAction === 'enable'
          ? `${t('已启用')} ${n} ${t('个供应商')}`
          : batchAction === 'disable'
            ? `${t('已停用')} ${n} ${t('个供应商')}`
            : `${t('已删除')} ${n} ${t('个供应商')}`,
        'success',
      );
      setBatchOpen(false);
      clearSelected();
      setBatchPassword('');
    } else {
      selectionVersion.current++;
      setSelected(failedIds);
      setBatchReport(
        `${t('操作失败')} ${failedIds.size}/${selectedRows.length} ${t('个供应商')}${firstError ? `：${firstError}` : ''}`,
      );
    }
  };

  // "更多"菜单项
  const handleTestAll = async (): Promise<void> => {
    if (scopeActionInFlight.current || batchTestRef.current || testingId !== null) return;
    setMoreOpen(false);
    scopeActionInFlight.current = true;
    setScopeActionPending(true);
    const preparing = new AbortController();
    scopeRead.current = preparing;
    let targets: Array<string | number>;
    try {
      targets = serverPaging
        ? await fetchSelection('testable', preparing.signal)
        : channels.filter((ch) => ch.channel_type !== 'account').map((ch) => ch.id);
    } catch (err) {
      if (!preparing.signal.aborted) addToast(err instanceof Error ? err.message : String(err), 'error');
      return;
    } finally {
      scopeRead.current = null;
      scopeActionInFlight.current = false;
      if (!preparing.signal.aborted) setScopeActionPending(false);
    }
    if (preparing.signal.aborted || !targets.length) return;
    const controller = new AbortController();
    batchTestRef.current = controller;
    setBatchTestStopping(false);
    const result = await runChannelBatch(
      targets,
      async (id) => {
        const res = await api.testChannel(id);
        return res.data?.success === true;
      },
      controller.signal,
      (progress) => {
        if (batchTestRef.current === controller) setBatchTestProgress(progress);
      },
    );
    if (batchTestRef.current !== controller) return;
    batchTestRef.current = null;
    setBatchTestProgress(null);
    setBatchTestStopping(false);
    const skipped = result.total - result.started;
    if (skipped > 0) {
      addToast(t('已停止派发：{{ok}}/{{completed}} 个已测供应商连通，{{skipped}} 个未开始', {
        ok: result.passed, completed: result.completed, skipped,
      }), 'warning');
    } else {
      addToast(t('测试完成：{{ok}}/{{total}} 个供应商连通', {
        ok: result.passed, total: result.total,
      }), result.passed === result.total ? 'success' : 'warning');
    }
    void loadChannels();
  };
  const stopBatchTest = (): void => {
    batchTestRef.current?.abort();
    setBatchTestStopping(true);
  };
  const handleDeleteAllDisabled = (): void => {
    // Keep this destructive global operation in the explicit full-list mode.
    // The paginated screen must never substitute its current page.
    if (serverPaging) return;
    setMoreOpen(false);
    const targets = channels.filter((ch) => ch.status !== 'enabled').map((ch) => ch.id);
    if (!targets.length) {
      addToast(t('没有已禁用的供应商'));
      return;
    }
    setConfirmState({
      title: t('删除所有已禁用供应商'),
      message: t('确定删除全部 {{count}} 个已禁用供应商？', { count: targets.length }),
      confirmText: t('删除'),
      danger: true,
      requirePassword: true,
      onConfirm: async (password) => {
        let ok = 0;
        for (const id of targets) {
          try {
            await api.deleteChannel(id, password);
            ok++;
          } catch { /* Each attempt is counted in the summary. */ }
        }
        addToast(
          ok === targets.length
            ? `${t('已删除')} ${ok} ${t('个供应商')}`
            : `${t('已删除')} ${ok}/${targets.length} ${t('个供应商（其余失败：密码错误或权限不足）')}`,
          ok === targets.length ? 'success' : 'error',
        );
        void loadChannels();
      },
    });
  };

  const loadChannels = async (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted || requestKey !== activeRequest.current) return;
    const request = ++channelsRead.current;
    fullChannelsRead.current = request;
    setLoading(true);
    setError('');
    setLegacyRequired(false);
    const stillRelevant = () => !signal?.aborted &&
      request === fullChannelsRead.current && requestKey === activeRequest.current;
    try {
      const res = await api.listChannels(serverPaging
        ? linkedChannelId
          ? { exact_id: linkedChannelId }
          : { ...listQuery, view: 'page', page, page_size: serverPageSize }
        : { page_size: 0 }, signal);
      if (!stillRelevant() || request <= channelsApplied.current) return;
      let items: ChannelItem[];
      if (serverPaging && !linkedChannelId) {
        const result = parseChannelPage(res, page, serverPageSize);
        if (!result) {
          setLegacyRequired(true);
          setError(t('服务器未返回有效分页数据，请使用兼容管理列表。'));
          return;
        }
        items = result.rows.map(mapChannelItem);
        setPageFacts({ key: requestKey, total: result.total, allTotal: result.allTotal });
      } else {
        const rows = (res?.data ?? []).map(mapChannelItem);
        if (serverPaging && (rows.length > 1 || rows.some((row) => String(row.id) !== linkedChannelId))) {
          setLegacyRequired(true);
          setError(t('服务器未返回有效分页数据，请使用兼容管理列表。'));
          return;
        }
        items = rows;
        if (serverPaging) setPageFacts({ key: requestKey, total: items.length, allTotal: items.length });
      }
      channelsApplied.current = request;
      const fresherIds = new Set([...drawerApplied.current].filter(([, seq]) => seq > request).map(([id]) => id));
      for (const [id, seq] of drawerApplied.current) if (seq <= request) drawerApplied.current.delete(id);
      setChannels((previous) => {
        if (!fresherIds.size) return items;
        const fresher = new Map(previous.filter((row) => fresherIds.has(row.id)).map((row) => [row.id, row]));
        return items.map((row) => {
          const latest = fresher.get(row.id);
          return latest ? { ...latest, seq: row.seq || latest.seq } : row;
        });
      });
      // Keep an off-page drawer snapshot. It is independently refreshed after writes.
      setKeyDrawerChannel((current) => current && !fresherIds.has(current.id)
        ? items.find((row) => row.id === current.id) ?? current : current);
      void loadBreakers();
    } catch (err) {
      if (!stillRelevant()) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (stillRelevant()) setLoading(false);
    }
  };

  const openAdd = (): void => {
    setEditChannel(null);
    setRevealedKeys({});
    setRevealingKeyId(null);
    setFormError('');
    // 新增时先给一行空的 Key 输入；非多 Key 类型的表单项不渲染它，也不提交。
    setForm({ ...defaultForm(), api_keys: [emptyKeyRow()] });
    setActivePreset(null);
    setShowModal(true);
  };

  const openEdit = (ch: ChannelItem): void => {
    setEditChannel(ch);
    setActivePreset(null);
    setFormError('');
    // 查看完整 Key 的明文只属于当前编辑对象，切换时清空
    setRevealedKeys({});
    setRevealingKeyId(null);
    // 多 Key 回填：与 Key 池 Drawer 同一口径（只回脱敏 hint + 状态 + 冷却 + 备注）
    const keyRows: ChannelKeyForm[] = channelKeyRows(ch);
    setForm({
      name: ch.name || '',
      channel_type: ch.channel_type || 'openai_compatible',
      base_url: ch.base_url || '',
      api_key: '',
      api_keys: keyRows,
      failure_policy: ch.failure_policy || 'inherit',
      // 渠道当前既无 legacy 单密钥也无多 Key → 默认勾选「无密钥」；否则留空=保持。
      // 只看 ch.api_key 会把多 Key 渠道误判成无密钥（多 Key 提交后 legacy 字段被清空）。
      no_key: isNoKeyChannel(ch),
      priority: ch.priority ?? 0,
      weight: ch.weight ?? 1,
      status: ch.status || 'enabled',
      models: (ch.models || []).join(', '),
      account_id: ch.account_id || '',
      model_mapping: ch.model_mapping || {},
      cost_pricing: ch.cost_pricing || {},
      quirks: quirksToForm(ch.quirks),
      image_sizes: formatChannelImageSizes(ch.quirks?.image_generation_sizes),
      balance_scheme: ch.balance_scheme || '',
      // #32 PR3 巡检间隔回填：三态（null / undefined / 0）已在 loadChannels
      // 收成 null，这里统一落 '0' = 关闭档。后端 mask_channel 恒显式序列化，
      // 「这条渠道从没这字段」与「用户亲手关掉」是同一个值，回填只有一种落点。
      // 非档位值（如手写 config 的 7200）原样回填，由下拉里的「自定义」项接住
      // ——不静默改成最近档位，否则一次「只改名称」的保存会顺手把间隔改写掉。
      balance_query_interval_secs: String(ch.balance_query_interval_secs ?? 0),
      // 余额凭证存在 quirks.headers 里，编辑时回填到专用输入框（并从 headers 文本里剔除，
      // 避免同一份值既在文本框又在专用框、提交时互相覆盖）
      balance_fields: extractBalanceFields(ch.quirks),
      // 备用入口回填：每行一个 URL（后端已归一化为去尾斜杠的可信 HTTPS 列表）
      backup_base_urls: (ch.backup_base_urls || []).join('\n'),
    });
    setShowModal(true);
  };

  // 关闭渠道弹窗：保存中禁止关闭（防误触丢请求/丢表单）；正常关闭时重置表单
  const closeModal = (): void => {
    if (saving) return;
    setShowModal(false);
    setEditChannel(null);
    setForm(defaultForm());
    setRevealedKeys({});
    setFormError('');
  };

  // 构建请求 payload — 与后端 ChannelRequest 对齐
  //
  // api_key 三态（后端 Option<String> 语义）：
  // - 勾选「无密钥」→ null = 显式清除密钥
  // - 不勾且有值 → 新密钥
  // - 不勾且为空 → 缺省不提交 = 编辑保持不变（新增 = 空密钥渠道）
  const buildPayload = (imageSizes?: ChannelImageSizeDeclaration[]) => {
    const payload: Record<string, unknown> = {
      name: form.name,
      channel_type: form.channel_type,
      base_url: form.base_url,
      priority: parseInt(String(form.priority), 10),
      weight: parseInt(String(form.weight), 10),
      status: form.status,
      failure_policy: form.failure_policy,
      models: form.models.split(',').map((s) => s.trim()).filter(Boolean),
      account_id: form.account_id,
      model_mapping: form.model_mapping,
      cost_pricing: form.cost_pricing,
      // 上游特判：新增时总是提交（无特判 = undefined，后端归一为默认）；
      // 编辑时也总是提交，用户清空表单即等于「清掉特判」
      quirks: {
        ...formToQuirks(form.quirks, form.balance_fields),
        ...(imageSizes === undefined ? {} : { image_generation_sizes: imageSizes }),
      },
      balance_scheme: form.balance_scheme,
      // 备用入口：总是提交数组（后端 Option<Vec<String>> 三态，缺省 = 保持原值）。
      // 每行一个 URL，空行丢弃；清空输入框 = 提交 [] = 显式清掉备用入口。
      // 服务端归一化（去重/去主入口/校验可信 HTTPS），超限或非法 URL 返回 400。
      backup_base_urls: form.backup_base_urls
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
      // #32 PR3：巡检间隔**刻意不放进 PUT/POST body**——后端 `ChannelRequest` 没有
      // 这个字段，带上只会被 serde 静默吞掉，看起来「提交了」其实什么都没发生。
      // 写在 payload 里更是个陷阱：下一个人会以为 PUT 能改它。唯一写路径是 PATCH，
      // 见 `persistIntervalIfNeeded`。
    };
    const multiKey = !NO_MULTI_KEY_TYPES.has(form.channel_type);
    const apiKeys = buildApiKeysPayload(form.api_keys, { multiKey, noKey: form.no_key });
    if (apiKeys !== undefined) payload.api_keys = apiKeys;
    if (form.no_key) {
      payload.api_key = null; // 显式清除（多 Key 另由 api_keys=[] 一并清空）
    } else if (!multiKey && form.api_key) {
      // 仅非多 Key 类型走 legacy 单密钥（Vertex 服务账号 JSON / Cloudflare / 账号池）
      payload.api_key = form.api_key;
    }
    // 否则不带 api_key 字段 = 不涉及
    return payload;
  };

  /**
   * #32 PR3：把巡检间隔落到后端，**只在值真的变了的时候发**。
   *
   * 为什么一定要有一发 PATCH：后端 `ChannelRequest`（POST/PUT body）不带这三键，
   * serde 会静默丢弃 ⇒ PATCH 是这条配置的**唯一写路径**，不走 PATCH 就等于写不进去。
   *
   * 为什么**不能**改成「每次保存都无条件补一刀 PATCH」（lead 2026-11-08 裁定）：
   * PUT 丢字段是后端缺陷，正解是 `preserve_non_form_fields` 把三键从已存渠道搬回来
   * （该函数已随 `1a51d6f0` 落在 main，src/api/admin/channels.rs:633，PUT 调用点 :673）；
   * 前端每次重发同一份值只是把那个缺陷盖住，还会让下一个人以为 PUT 是好的。
   * 值没变 ⇒ 一条 PATCH 都不该发，这一点由 e2e「未改间隔保存后不发 PATCH」钉住；
   * PUT 侧的保留由 e2e「PUT 响应三键不变」+ be-api 的后端单测两头钉。
   *
   * `0` 与 `null` 在后端 `apply_interval_patch` 里归一为同一个「关闭」，所以档位
   * `0` 原样发数字即可，不需要特判成 null。
   */
  const persistIntervalIfNeeded = async (id: string | number, prevSecs: number, nextSecs: number): Promise<void> => {
    if (prevSecs === nextSecs) return;
    await api.patchChannel(id, { balance_query_interval_secs: nextSecs });
  };

  const handleSave = async (): Promise<void> => {
    if (!form.name) { setFormError(t('名称为必填项')); return; }
    if (
      form.channel_type !== 'cloudflare' &&
      // 账号池型供应商的选择器里没有 base_url 这个入口（凭证与上游地址都在账号上，
      // 后端 add/update 对空 base_url 合法）；不豁免就会让「键盘 Enter 打开编辑」
      // 的账号池供应商永远卡在「需填写 Base URL」而存不了。
      form.channel_type !== 'account' &&
      !form.base_url
    ) {
      setFormError(t('非 Cloudflare 供应商需填写 Base URL'));
      return;
    }
    // P2-17：权重/优先级显式校验 —— 禁止 `parseInt || 默认值` 静默兜底：
    // 想设权重 0（摘流）会被改成 1，负数被原样下发触发后端 422。
    const priorityNum = parseInt(String(form.priority), 10);
    const weightNum = parseInt(String(form.weight), 10);
    if (!Number.isInteger(priorityNum)) {
      setFormError(t('优先级必须是整数'));
      return;
    }
    if (!Number.isInteger(weightNum) || weightNum < 0) {
      setFormError(t('权重必须是 ≥0 的整数（0 = 摘流）'));
      return;
    }
    let imageSizes: ChannelImageSizeDeclaration[] | undefined;
    if (savedDirectImageScope) {
      const dirty = form.image_sizes !== savedImageSizes;
      if (imageEndpointChanged && dirty && form.image_sizes.trim()) {
        setFormError(t('请先保存新的上游入口，再重新声明图片尺寸。'));
        return;
      }
      if (!imageEndpointChanged) {
        if (addingImageBackup && form.image_sizes.trim()) {
          setFormError(t('添加备用入口前，请先清空图片尺寸声明。'));
          return;
        }
        if (dirty) {
          const parsed = parseChannelImageSizes(form.image_sizes);
          if (!parsed) {
            setFormError(t('图片尺寸声明无效：检查模型名、尺寸格式或重复项，最多 16 个模型。'));
            return;
          }
          imageSizes = parsed;
        }
      }
    }
    setSaving(true);
    setFormError('');
    try {
      const payload = buildPayload(imageSizes);
      // 三态 → 数字（0 = 关闭）；NaN/空串按关闭处理，别让 undefined 变成 PATCH 里的 null 之外形状
      const nextSecs = Number(form.balance_query_interval_secs) || 0;
      if (editChannel) {
        const updated = await api.updateChannel(editChannel.id, payload);
        if (imageSizes !== undefined) {
          const declared = updated?.data?.quirks?.image_generation_sizes;
          if (updated?.success !== true || !Array.isArray(declared)
            || formatChannelImageSizes(declared) !== formatChannelImageSizes(imageSizes)) {
            throw new Error(t('未确认图片尺寸声明已保存，其他供应商设置可能已更新。'));
          }
        }
        addToast(t('供应商更新成功'));
        await persistIntervalIfNeeded(
          editChannel.id,
          normalizeIntervalSecs(editChannel.balance_query_interval_secs) ?? 0,
          nextSecs,
        );
      } else {
        const created = await api.addChannel(payload);
        addToast(t('供应商添加成功'));
        // 新建渠道后端恒按「不参与巡检」起步（`to_channel` 硬置 None 是正确的
        // opt-in 默认），用户在下拉里选了非关闭档才补这刀
        const newId = created.data?.id;
        if (newId !== undefined && newId !== null && nextSecs !== 0) {
          await persistIntervalIfNeeded(newId, 0, nextSecs);
        }
      }
      closeModal();
      // The default unfiltered page is ordered by creation time and ID, which
      // editing preserves. Other views may need a different member or position.
      const sameView = () => requestKey === activeRequest.current;
      const stablePage = sameView() && !linkedChannelId
        && listQuery.search === '' && listQuery.state === 'all' && listQuery.kind === 'all'
        && listQuery.channel_type === 'all' && listQuery.sort === 'default';
      if (editChannel && (!serverPaging || stablePage)) {
        void refreshChannelRow(editChannel.id, serverPaging
          ? { isCurrent: sameView, onUnavailable: () => { void loadChannels(); } }
          : undefined);
      } else {
        void loadChannels();
      }
    } catch (err) {
      // PUT 已成功而 PATCH 失败也会走到这里：文案点明是间隔没写进去，
      // 别让人以为整个渠道都没保存（下面的 loadChannels 会把真实状态刷回来）。
      //
      // **顺序不能反**：`loadChannels()` 首行是 `setError('')`，先设错误再刷新
      // 会让错误在同一个 tick 内被抹掉 —— 保存失败时用户看不到任何原因
      // （弹窗不关、无提示，实测 POST 400 时页面一片安静）。所以先 `await`
      // 刷新（它会清错），再设真实原因。
      const message = err instanceof Error ? err.message : String(err);
      if (editChannel) await refreshChannelRow(editChannel.id);
      else await loadChannels();
      setFormError(message);
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (id: string | number): Promise<void> => {
    if (scopeActionInFlight.current || batchTestRef.current || testingId !== null) return;
    setTestingId(id);
    setError('');
    try {
      const res = await api.testChannel(id);
      const data = res.data || {};
      addToast(data.success
        ? `${t('连通')}: ${data.message || ''} (${data.latency_ms || 0}ms)`
        : `${t('失败')}: ${data.message || ''}`, data.success ? 'success' : 'error');
      if (serverPaging && (stateFilter !== 'all' || sortMode === 'response')) void loadChannels();
      else void refreshChannelRow(id);
    } catch (err) {
      addToast(`${t('测试失败')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setTestingId(null);
    }
  };

  // 手动重置渠道断路器（渠道被熔断后恢复）— 恢复放行可能仍有故障的渠道流量，需确认
  const handleResetCircuit = (id: string | number): void => {
    setConfirmState({
      title: t('重置断路器'),
      message: t('重置后将立即恢复向该供应商放行流量。若供应商仍存在故障，可能再次触发熔断。确定继续？'),
      confirmText: t('重置'),
      onConfirm: async () => {
        setError('');
        // FE-31：失败直接向上抛 —— ConfirmDialog 保留弹窗并把错误显示在框内
        await api.resetChannelCircuit(id);
        addToast(t('断路器已重置'));
        void refreshChannelRow(id);
      },
    });
  };

  // ── 对话调试器 ──
  // 弹窗内渲染统一的 ChatDebugger 组件（与 Playground 共用同一后端入口
  // /api/channels/chat_test），协议/模型/流式/多模态行为完全一致。
  const openChat = (ch: ChannelItem): void => {
    setChatChannel(ch);
    setShowChat(true);
  };

  const closeChat = (): void => {
    setShowChat(false);
    setChatChannel(null);
  };

  // Esc 关闭三个弹窗（键盘可达性）。保存/批量执行中与遮罩点击口径一致，不响应 Esc。
  // Esc / 焦点圈定 / 滚动锁由 Modal 原语接管（迁移自手写 overlay）。

  // PATCH 部分更新 — 仅传 status 字段，避免脱敏 api_key 覆盖真实密钥。
  // 停用直接影响生产流量 → 确认弹窗；启用方向直接执行。
  const handleToggle = (ch: ChannelItem): void => {
    const disabling = ch.status === 'enabled';
    const doToggle = async (): Promise<void> => {
      setError('');
      try {
        const newStatus = disabling ? 'disabled' : 'enabled';
        await api.patchChannel(ch.id, { status: newStatus });
        addToast(disabling ? t('供应商已停用') : t('供应商已启用'));
        if (serverPaging && stateFilter !== 'all') void loadChannels();
        else void refreshChannelRow(ch.id);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    };
    if (disabling) {
      setConfirmState({
        title: t('停用供应商'),
        message: t('停用后该供应商不再接收新请求。确定继续？'),
        confirmText: t('停用'),
        danger: true,
        onConfirm: doToggle,
      });
      return;
    }
    void doToggle();
  };

  const handleDelete = (id: string | number): void => {
    setConfirmState({
      title: t('删除供应商'),
      message: t('确定删除此供应商？'),
      confirmText: t('删除'),
      danger: true,
      requirePassword: true,
      onConfirm: async (password) => {
        setError('');
        // FE-31：密码错误/权限不足时向上抛，确认框保留，用户能改正密码重试
        await api.deleteChannel(id, password);
        addToast(t('供应商已删除'));
        loadChannels();
      },
    });
  };

  // ── 内联编辑处理 ──
  // PATCH 部分更新：PUT 端点要求全量字段（name 必填），单字段提交会 422
  const handleInlineUpdate = async (id: string | number, field: 'priority' | 'weight', value: number): Promise<void> => {
    // P2-17：非整数一律拒绝；权重下限 0（0 = 摘流），负数不得下发
    if (!Number.isInteger(value) || (field === 'weight' && value < 0)) {
      addToast(
        field === 'weight' ? t('权重必须是 ≥0 的整数') : t('优先级必须是整数'),
        'error',
      );
      return;
    }
    try {
      await api.patchChannel(id, { [field]: value } as Record<string, unknown>);
      addToast(t('更新成功'));
      setEditingField(null);
      if (serverPaging && sortMode === 'priority') void loadChannels();
      else void refreshChannelRow(id);
    } catch (err) {
      addToast(`${t('更新失败')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  // ── 余额更新 ──
  const handleUpdateBalance = async (id: string | number): Promise<void> => {
    setUpdatingBalance((prev) => new Set(prev).add(id));
    try {
      const res = await api.getChannelBalance(id);
      if (res.success && res.data) {
        const d = res.data;
        const detail = (d.wallets || [])
          .filter((w) => w.balance !== undefined)
          .map((w) => `${w.displayName || w.type}: ${formatBalance(w.balance as number, w.unit)}`)
          .join(' · ');
        addToast(
          detail
            ? `${t('余额已更新')} — ${detail}`
            : t('余额已更新'),
        );
        if (serverPaging && sortMode === 'balance') void loadChannels();
        else void refreshChannelRow(id);
      } else {
        addToast(`${t('获取余额失败')}: ${res.error?.message || ''}`, 'error');
      }
    } catch (err) {
      addToast(`${t('获取余额失败')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setUpdatingBalance((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  /**
   * #32 PR3 周期余额巡检徽章（余额格右侧那条）。
   *
   * **关闭态也要渲染**：不渲染就等于把「这条供应商不参与巡检」这个运维最需要的
   * 信息藏掉，而它恰恰是默认态（新建供应商 opt-in 关闭）。账号池型供应商
   * 没有独立的余额巡检（凭证在账号池页），这里不渲染该徽标。
   *
   * 「上次查询」只报**自动**巡检：手动点余额格走 `handle_get_channel_balance`，
   * 它写回 balance/unit 但**不写** `balance_last_query_at`（巡检运行态，手点一次
   * 记一笔等于给「周期任务在跑」造假）。所以文案带「自动」并注明「由周期任务更新」，
   * 否则用户刚手动刷过、见时间没动会判定界面坏了。
   */
  const describeBalanceRefresh = (ch: ChannelItem): { state: 'off' | 'ok' | 'error'; title: string } => {
    const secs = normalizeIntervalSecs(ch.balance_query_interval_secs);
    if (secs === null) {
      // 文案就一句「未启用」——`null` / 缺字段 / `0` 到这儿已经收成同一个状态，
      // 界面上不存在第二种「没配」的写法（lead 裁定：三键显式 null 与旧数据同态）
      return { state: 'off', title: `${t('余额自动查询')}: ${t('未启用')}` };
    }
    const preset = BALANCE_INTERVAL_OPTIONS.find((o) => Number(o.value) === secs);
    // 档位外的值（手写 config 的 7200）照字面写秒数，不就近取整到档位——
    // 就近取整会把「后端实际按 7200 跑」显示成「每 6 小时」，是一条假信息
    const intervalText = preset ? t(preset.labelKey) : `${secs}${t('秒')}`;
    const at =
      typeof ch.balance_last_query_at === 'number' && ch.balance_last_query_at > 0
        ? formatRelativeTime(ch.balance_last_query_at * 1000, t)
        : t('从未查询');
    // 秒 → 毫秒：后端这三条是 unix **秒**（`chrono::Utc::now().timestamp()`），
    // 而 formatRelativeTime 收毫秒。直接把秒喂进去会得到「56 年前」。
    const base = `${t('余额自动查询')}: ${intervalText} · ${t('上次查询')}: ${at}（${t('由周期任务更新')}）`;
    if (!ch.balance_last_error) return { state: 'ok', title: base };
    return { state: 'error', title: `${base} · ${t('自动查询失败')}: ${ch.balance_last_error}` };
  };

  // 行级 memo 交互面：ref 对象身份恒定（内容每次渲染刷新），
  // 直接传 ref 本体给 ChannelRow —— 传 .current 会拿到逐渲染新对象，memo 全失效
  const rowCallbacks = useRef<ChannelRowCallbacks>({} as ChannelRowCallbacks);
  rowCallbacks.current = {
    copyText,
    toggleOne,
    handleInlineUpdate,
    handleUpdateBalance,
    handleTest,
    handleToggle,
    handleDelete,
    handleResetCircuit,
    openChat,
    openRowMenu,
    openKeyDrawer: (ch: ChannelItem) => setKeyDrawerChannel(ch),
    openModelScope: setModelScopeChannel,
    describeBalanceRefresh,
    setActiveIndex,
    setEditingField,
    setEditValue,
  };

  // 行 ref 回调按索引缓存（身份稳定，避免每次渲染 detach/attach 丢焦点）
  const rowRefCallbacks = useRef<Map<number, (el: HTMLTableRowElement | null) => void> | null>(null);
  const registerRow = useCallback((i: number): ((el: HTMLTableRowElement | null) => void) => {
    if (rowRefCallbacks.current === null) rowRefCallbacks.current = new Map();
    let cb = rowRefCallbacks.current.get(i);
    if (!cb) {
      cb = (el: HTMLTableRowElement | null): void => { rowRefs.current[i] = el; };
      rowRefCallbacks.current.set(i, cb);
    }
    return cb;
  }, [rowRefs]);

  // 首屏整页骨架 / 之后局部骨架（工具栏保持挂载、搜索框焦点不丢）的分流由
  // ListPage 原语内部收敛（同 useServerPaging 钳位模式），本页不再自维护
  // firstLoadRef。
  return (
    <>
      <ListPage
        hidden={embedded}
        title={t('供应商列表')}
        subtitle={t('管理上游 AI 供应商（API Key 型 + 账号池型；支持混用 Cloudflare + 第三方 OpenAI 兼容上游）')}
        loading={tableLoading}
        error={error}
        onRetry={() => void loadChannels()}
        listTitle={`${t('所有供应商')} (${allTotal})`}
        toolbar={
          <div className="channels-toolbar">
            {/* 搜索框：服务端模式会合并连续输入 */}
            <div className="channels-search">
              <Search size={16} aria-hidden="true" />
              <input
                ref={searchRef}
                placeholder={t('搜索供应商')}
                aria-label={t('搜索供应商')}
                maxLength={CHANNEL_SEARCH_MAX_CHARS}
                value={linkedChannelId
                  ? channels.find((ch) => String(ch.id) === linkedChannelId)?.name ?? linkedChannelId
                  : search}
                onChange={(e) => {
                  leaveLinkedChannel();
                  setSearch(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') setPage(1);
                }}
              />
              {search && !linkedChannelId && (
                <button type="button" aria-label={t('清除搜索')} onClick={() => {
                  setSearch('');
                  searchRef.current?.focus();
                }}>
                  <X size={15} aria-hidden="true" />
                </button>
              )}
            </div>

            {linkedChannelId && (
              <Button size="sm" variant="outline" onClick={() => {
                leaveLinkedChannel();
                setSearch('');
              }}>{t('全部供应商')}</Button>
            )}

            {/* 常用操作前置：主按钮紧跟搜索框，低频入口（列设置/分页浏览/更多）靠后 */}
            <Button size="sm" className="ch-toolbar-add" onClick={openAdd} style={{ gap: 6 }}>
              <Plus size={13} />
              {t('添加供应商')}
            </Button>

            {/* 列设置（顺序 / 显隐 / 对齐浮层，localStorage 记忆，对齐模型管理页） */}
            <div className="ch-colset" ref={colPanelRef}>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setColPanelOpen((v) => !v)}
                title={t('列显示设置')}
                style={{ gap: 6 }}
              >
                <Settings2 size={13} />
                {t('列设置')}
              </Button>
              {colPanelOpen && (
                <TableColumnSettings
                  open
                  onClose={() => setColPanelOpen(false)}
                  defs={CH_COL_DEFS}
                  items={colState.items}
                  onChange={commitColItems}
                  onReset={resetColConfig}
                  anchorRef={colPanelRef}
                />
              )}
            </div>

            {selected.size || batchRunning || scopeActionPending || batchTestProgress || testingId !== null ? (
              <Button variant="outline" size="sm" disabled title={t('取消勾选并等待当前操作结束后可切换浏览模式')}>
                {t('分页浏览渠道')}
              </Button>
            ) : (
              <Link className="btn btn-outline btn-sm" to={
                '/channels?' + new URLSearchParams({
                  browse: 'page', search, state: stateFilter, kind: kindFilter, channel_type: typeFilter, sort: sortMode,
                  page_size: String(pageSize === 'all' ? 20 : pageSize),
                }).toString()
              }>{t('分页浏览渠道')}</Link>
            )}
            {!serverPaging && (
              <Link className="btn btn-outline btn-sm" to="/channels">{t('返回分页管理列表')}</Link>
            )}
            {/* "更多"下拉 */}
            <div className="channels-more" ref={moreRef}>
              <Button variant="outline" size="sm" onClick={() => setMoreOpen((v) => !v)} aria-label={t('更多操作')} title={t('更多操作')}>
                <MoreHorizontal size={13} />
              </Button>
              {moreOpen && (
                <div className="channels-more-menu">
                  <button type="button" onClick={() => void handleTestAll()} disabled={scopeActionPending || batchTestProgress !== null || testingId !== null}>{batchTestProgress ? t('测试中…') : t('测试所有供应商')}</button>
                  {serverPaging ? (
                    selected.size || batchRunning || scopeActionPending || batchTestProgress || testingId !== null ? (
                      <button type="button" disabled>{t('在兼容列表处理全量删除')}</button>
                    ) : (
                      <Link className="ch-setup-menu-link" to="/channels?workspace=legacy">
                        {t('在兼容列表处理全量删除')}
                      </Link>
                    )
                  ) : (
                    <button type="button" onClick={handleDeleteAllDisabled} disabled={batchTestProgress !== null}>
                      {t('删除所有已禁用供应商')}
                    </button>
                  )}
                  {legacyRequired && (
                    <Link className="ch-setup-menu-link" to="/channels?workspace=legacy">
                      {t('使用兼容管理列表')}
                    </Link>
                  )}
                </div>
              )}
            </div>
          </div>
        }
        isEmpty={allTotal === 0}
        empty={{
          message: allTotal > 0 ? t('没有匹配的供应商') : t('暂无供应商'),
          icon: <Server size={32} strokeWidth={1.6} aria-hidden="true" />,
          action: <Button onClick={openAdd}>{t('添加第一个供应商')}</Button>,
        }}
        skeleton={<SkeletonTable columns={6} rows={6} />}
        footerInCard
        footer={
          <TablePaginationFooter
            total={filteredTotal}
            page={page}
            totalPages={totalPages}
            size={pageSize}
            sizes={PAGE_SIZES}
            onSizeChange={setPageSize}
            onPageChange={setPage}
          />
        }
      >
        <>
          {batchTestProgress && (
            <div className="ch-batch-progress">
              <span role="status">
                {t('供应商测试：{{completed}}/{{total}} 完成，{{active}} 个进行中', {
                  completed: batchTestProgress.completed,
                  total: batchTestProgress.total,
                  active: batchTestProgress.started - batchTestProgress.completed,
                })}
                {batchTestStopping && <> · {t('已停止派发，等待已发出的测试结束')}</>}
              </span>
              {!batchTestStopping && batchTestProgress.started < batchTestProgress.total && (
                <Button size="sm" variant="outline" onClick={stopBatchTest}>{t('停止未开始的测试')}</Button>
              )}
            </div>
          )}
          <ChannelSetupGuide
            key={linkedChannelId}
            channelName={channels.find((ch) => String(ch.id) === linkedChannelId)?.name}
            actions={{
              channel: <Button size="sm" variant="outline" onClick={openAdd}>{t('添加供应商')}</Button>,
              models: channels.some((ch) => String(ch.id) === linkedChannelId) ? (
                <Link className="btn btn-outline btn-sm" to={channelSetupModelsLink(linkedChannelId)}>
                  {t('打开该渠道的模型管理')}
                </Link>
              ) : undefined,
            }}
          />
          {/* 筛选/排序分段（对齐模型管理页 mm-filters） */}
          <FilterDisclosure
            defaultOpen={filtersOpen}
            onOpenChange={setFiltersOpen}
            onResetAdvanced={() => {
              setStateFilter('all');
              setKindFilter('all');
              setTypeFilter('all');
              setSortMode('default');
              setPage(1);
            }}
            panelClassName="ch-filters" activeCount={linkedChannelId ? 0 : [stateFilter !== 'all', kindFilter !== 'all', typeFilter !== 'all', sortMode !== 'default'].filter(Boolean).length}>
            <div className="ch-seg" role="group" aria-label={t('状态筛选')}>
              {CH_STATE_OPTIONS.map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={stateFilter === v}
                  className={`ch-seg-btn${stateFilter === v ? ' active' : ''}`}
                  onClick={() => { leaveLinkedChannel(); setStateFilter(v); }}
                >
                  {t(label)}
                </button>
              ))}
            </div>
            {/* 形态筛选（全部 / API Key / 账号池）：本地过滤，切供应商与账号池两态 */}
            <div className="ch-seg" role="group" aria-label={t('形态筛选')}>
              {CH_KIND_OPTIONS.map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={kindFilter === v}
                  className={`ch-seg-btn${kindFilter === v ? ' active' : ''}`}
                  onClick={() => { leaveLinkedChannel(); setKindFilter(v); }}
                >
                  {t(label)}
                </button>
              ))}
            </div>
            <div className="ch-seg" role="group" aria-label={t('类型筛选')}>
              {CH_TYPE_OPTIONS.map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={typeFilter === v}
                  className={`ch-seg-btn${typeFilter === v ? ' active' : ''}`}
                  onClick={() => { leaveLinkedChannel(); setTypeFilter(v); }}
                >
                  {t(label)}
                </button>
              ))}
            </div>
            <div className="ch-seg" role="group" aria-label={t('排序')}>
              {CH_SORT_OPTIONS.map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={sortMode === v}
                  className={`ch-seg-btn${sortMode === v ? ' active' : ''}`}
                  onClick={() => { leaveLinkedChannel(); setSortMode(v); }}
                >
                  {t(label)}
                </button>
              ))}
            </div>
            <div className="ch-seg" role="group" aria-label={t('显示方式')}>
              <button
                type="button"
                aria-pressed={groupByProvider}
                className={`ch-seg-btn${groupByProvider ? ' active' : ''}`}
                onClick={() => setGroupByProvider((v) => !v)}
              >
                {t('按供应商分组')}
              </button>
            </div>
            <span className="ch-filters-count">
              {filteredTotal === allTotal
                ? `${filteredTotal} ${t('个供应商')}`
                : `${filteredTotal} / ${allTotal} ${t('个供应商')}`}
            </span>
          </FilterDisclosure>

          {/* 运行状态摘要 + 健康度可视化：仅用真实字段（breaker / response_time / key 状态），
              缺失时明确写「暂无…数据」，不把未知画成正常。 */}
          {healthSummary.total > 0 && (
            <section className="ch-health-summary" aria-label={t('运行状态摘要')}>
              <div className="ch-health-head">
                <strong>{t('运行状态')}</strong>
                <span className="ch-health-scope">
                  {serverPaging
                    ? t('基于当前页 {{count}} 个已加载供应商（共 {{total}} 个）', { count: healthSummary.total, total: allTotal })
                    : t('基于已加载的 {{count}} 个供应商', { count: healthSummary.total })}
                </span>
              </div>
              <div className="ch-health-metrics">
                <div className="ch-health-metric">
                  <span className="ch-health-label">{t('启用 / 停用')}</span>
                  <span className="ch-health-value">
                    <strong>{healthSummary.enabled}</strong> / {healthSummary.disabled}
                  </span>
                </div>
                <div className={`ch-health-metric${healthSummary.breakerOpen + healthSummary.breakerHalfOpen > 0 ? ' is-warn' : ''}${healthSummary.breakerTracked === 0 ? ' is-empty' : ''}`}>
                  <span className="ch-health-label">{t('断路器')}</span>
                  <span className="ch-health-value">
                    {healthSummary.breakerTracked === 0
                      ? t('暂无断路器快照')
                      : healthSummary.breakerOpen + healthSummary.breakerHalfOpen > 0
                        ? t('熔断 {{open}} · 半开 {{half}}', { open: healthSummary.breakerOpen, half: healthSummary.breakerHalfOpen })
                        : t('已跟踪 {{count}} 个，均闭合', { count: healthSummary.breakerTracked })}
                  </span>
                </div>
                <div className={`ch-health-metric${healthSummary.responseSamples === 0 ? ' is-empty' : ''}`}>
                  <span className="ch-health-label">{t('实测响应')}</span>
                  <span className="ch-health-value">
                    {healthSummary.responseSamples === 0 || healthSummary.avgResponseMs === null
                      ? t('暂无实测响应数据')
                      : t('平均 {{avg}}ms · 慢响应 {{slow}} 个（{{samples}}/{{total}} 有读数）', {
                        avg: healthSummary.avgResponseMs,
                        slow: healthSummary.responseSlow,
                        samples: healthSummary.responseSamples,
                        total: healthSummary.total,
                      })}
                  </span>
                </div>
                <div className={`ch-health-metric${healthSummary.knownKeys === 0 ? ' is-empty' : ''}`}>
                  <span className="ch-health-label">{t('Key 状态')}</span>
                  <span className="ch-health-value">
                    {healthSummary.knownKeys === 0
                      ? t('暂无 Key 健康数据')
                      : t('可用 {{available}} · 冷却 {{cooling}} · 停用 {{disabled}}', {
                        available: healthSummary.keysAvailable,
                        cooling: healthSummary.keysCooling,
                        disabled: healthSummary.keysDisabled,
                      }) + (healthSummary.keysUnknown > 0 ? ` · ${t('未知')} ${healthSummary.keysUnknown}` : '')}
                  </span>
                </div>
                {healthSummary.balanceErrors > 0 && (
                  <div className="ch-health-metric is-warn">
                    <span className="ch-health-label">{t('余额自动查询')}</span>
                    <span className="ch-health-value">{t('{{count}} 个渠道上次查询失败', { count: healthSummary.balanceErrors })}</span>
                  </div>
                )}
              </div>
              <div className="ch-health-bars">
                <div
                  className="ch-health-bar"
                  role="img"
                  aria-label={t('启用 {{enabled}} 个 / 停用 {{disabled}} 个', { enabled: healthSummary.enabled, disabled: healthSummary.disabled })}
                >
                  {healthSummary.enabled > 0 && (
                    <span className="ch-health-seg s-on" style={{ width: `${(healthSummary.enabled / healthSummary.total) * 100}%` }} />
                  )}
                  {healthSummary.disabled > 0 && (
                    <span className="ch-health-seg s-off" style={{ width: `${(healthSummary.disabled / healthSummary.total) * 100}%` }} />
                  )}
                </div>
                {healthSummary.responseSamples > 0 && (
                  <div
                    className="ch-health-bar"
                    role="img"
                    aria-label={t('响应分布：快 {{fast}} / 中 {{medium}} / 慢 {{slow}}', {
                      fast: healthSummary.responseFast, medium: healthSummary.responseMedium, slow: healthSummary.responseSlow,
                    })}
                  >
                    {healthSummary.responseFast > 0 && (
                      <span className="ch-health-seg s-fast" style={{ width: `${(healthSummary.responseFast / healthSummary.responseSamples) * 100}%` }} />
                    )}
                    {healthSummary.responseMedium > 0 && (
                      <span className="ch-health-seg s-medium" style={{ width: `${(healthSummary.responseMedium / healthSummary.responseSamples) * 100}%` }} />
                    )}
                    {healthSummary.responseSlow > 0 && (
                      <span className="ch-health-seg s-slow" style={{ width: `${(healthSummary.responseSlow / healthSummary.responseSamples) * 100}%` }} />
                    )}
                  </div>
                )}
              </div>
            </section>
          )}

          {/* 批量条（勾选后出现，对齐 ModelManage mm-batch-chip：批量操作进弹窗） */}
          {selected.size > 0 && (
            <div className="ch-batch-chip">
              <span>
                {t('已选')} <strong>{selected.size}</strong> {t('个供应商')}
              </span>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                disabled={selectionPending}
                onClick={() => { selectionVersion.current++; setBatchReport(''); setBatchOpen(true); }}
              >
                {t('批量操作')}
              </button>
              <button
                type="button"
                className="ch-batch-clear"
                title={t('清除选择')}
                onClick={clearSelected}
              >
                ×
              </button>
            </div>
          )}

          {serverPaging && !linkedChannelId && filteredTotal > 0 && (
            <div className="ch-batch-progress">
              <Button variant="outline" size="sm" disabled={selectionPending || tableLoading || batchRunning}
                onClick={() => void selectAllMatching()}>
                {t('选中全部 {{count}} 个筛选结果', { count: filteredTotal })}
              </Button>
              <small>{t('选择跨页保留；更改筛选会清空选择。')}</small>
            </div>
          )}
          {allTotal > 0 && !tableLoading && filteredTotal === 0 && (
            <p className="ch-batch-progress" role="status">{t('没有匹配的供应商')}</p>
          )}
          {pageRows.length > 0 && (
            <label className="ch-page-select-mobile">
              <input type="checkbox" checked={allSelected} onChange={toggleAll}
                disabled={tableLoading || selectionPending || batchRunning} />
              {t('全选当前页')}
            </label>
          )}
          <div className="table-wrapper channels-table-wrap">
            <table className="channels-table">
              <colgroup>
                {visibleColKeys.map((k) => (
                  <col
                    key={k}
                    data-col-key={k}
                    style={{ width: `${colResize.effectiveWidth(k) ?? CH_COL_DEFAULT_W[k]}px` }}
                  />
                ))}
              </colgroup>
              <thead>
                <tr>
                  <th className="col-select">
                    <input
                      type="checkbox"
                      checked={allSelected}
                      onChange={toggleAll}
                      aria-label={t('全选当前页')}
                    />
                  </th>
                  {visibleDataCols.map((c, idx) => {
                    const colDef = CH_COL_DEFS.find((d) => d.key === c.key);
                    // 末列（操作列前最后一列）不给把手：钉在操作列左缘会顶出横滚条
                    const grip = colResize.gripProps(c.key, {
                      isLast: idx === visibleDataCols.length - 1,
                      locked: colDef?.locked,
                      defaultWidth: colDef?.width,
                    });
                    return (
                      <th
                        key={c.key}
                        className={`col-${c.key} ta-${colAlign[c.key as ChColKey]}`}
                      >
                        {colLabel(c.key as ChColKey)}
                        <span
                          className="ch-col-grip"
                          title={t('拖动调整列宽 · 双击还原')}
                          {...grip}
                        />
                      </th>
                    );
                  })}
                  <th className="col-actions">{t('操作')}</th>
                </tr>
              </thead>
              <tbody>
                {(groupByProvider ? groupedRows : flatRows).map((group) => (
                  <Fragment key={group.key}>
                    {groupByProvider && (
                    <tr className="ch-group-row" data-group={group.key}>
                      <td colSpan={visibleColKeys.length + 1}>
                        <span className="ch-group-name">{group.key === UNGROUPED_LABEL ? t('未标注分组') : group.key}</span>
                        <span className="ch-group-meta">{t('{{n}} 个渠道 · {{enabled}} 个启用', { n: group.total, enabled: group.enabled })}</span>
                        <button type="button" className="ch-group-toggle" onClick={() => toggleGroup(group.key)}>
                          {collapsedGroups.has(group.key) ? t('展开') : t('收起')}
                        </button>
                      </td>
                    </tr>
                    )}
                    {!collapsedGroups.has(group.key) && group.items.map(({ ch }) => (
                  <ChannelRow
                    key={ch.id}
                    ch={ch}
                    index={group.index.get(ch.id) ?? 0}
                    t={t}
                    lang={i18n.language}
                    colVisible={colVisible}
                    colAlign={colAlign}
                    isSelected={selected.has(ch.id)}
                    isActive={activeIndex === (group.index.get(ch.id) ?? 0)}
                    editingPriority={editingField?.id === ch.id && editingField?.field === 'priority'}
                    editingWeight={editingField?.id === ch.id && editingField?.field === 'weight'}
                    editValue={editingField?.id === ch.id ? editValue : EMPTY_EDIT_VALUE}
                    balanceUpdating={updatingBalance.has(ch.id)}
                    testing={testingId === ch.id}
                    testDisabled={scopeActionPending || batchTestProgress !== null || testingId !== null}
                    breaker={breakerMap[String(ch.id)] ?? null}
                    callbacks={rowCallbacks}
                    registerRow={registerRow}
                  />
                    ))}
                  </Fragment>
                ))}
                {pageRows.length > MAX_RENDER_ROWS && (
                  <tr>
                    <td
                      colSpan={visibleColKeys.length + 2}
                      style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: 12, padding: '8px 0' }}
                    >
                      {t('当前页行数超过渲染上限，仅渲染前 200 行，请调整每页条数后翻页查看剩余数据')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      </ListPage>

      {/* 行操作菜单（fixed 挂在 body 层级，逃出 Card/table 的 overflow 裁剪） */}
      {rowMenuId !== null && (() => {
        const ch = channels.find((c) => c.id === rowMenuId);
        if (!ch) return null;
        return (
          <div
            className="ch-row-menu-panel ch-row-menu-fixed"
            style={{ top: rowMenuPos.top, left: rowMenuPos.left }}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            <button type="button" disabled={scopeActionPending || batchTestProgress !== null || testingId !== null} onClick={() => { setRowMenuId(null); void handleTest(ch.id); }}>
              <Gauge size={14} />
              {t('测试连通性')}
            </button>
            <button type="button" onClick={() => { setRowMenuId(null); void handleUpdateBalance(ch.id); }}>
              <DollarSign size={14} />
              {t('查询余额')}
            </button>
            <button type="button" onClick={() => { setRowMenuId(null); void handleResetCircuit(ch.id); }}>
              <RotateCcw size={14} />
              {t('重置断路器')}
            </button>
            <div className="ch-row-menu-sep" />
            <button type="button" onClick={() => { setRowMenuId(null); openEdit(ch); }}>
              <Pencil size={14} />
              {t('编辑供应商')}
            </button>
            <Link className="ch-setup-menu-link" to={channelSetupModelsLink(ch.id)} onClick={() => setRowMenuId(null)}>
              <Server size={14} />
              {t('打开该渠道的模型管理')}
            </Link>
            <div className="ch-row-menu-sep" />
            <button
              type="button"
              className="ch-row-menu-danger"
              onClick={() => { setRowMenuId(null); handleDelete(ch.id); }}
            >
              <Trash2 size={14} />
              {t('删除供应商')}
            </button>
          </div>
        );
      })()}

      <Modal
        open={showModal}
        onClose={() => { if (!saving) closeModal(); }}
        closeOnOverlayClick={false}
        size="lg"
        title={editChannel ? t('编辑供应商') : t('添加供应商')}
        footer={(
          <>
            <Button variant="outline" onClick={closeModal} disabled={saving}>{t('取消')}</Button>
            <Button loading={saving} onClick={() => { void handleSave(); }} disabled={mappingInvalid}>
              {saving ? t('保存中...') : (editChannel ? t('更新') : t('添加'))}
            </Button>
          </>
        )}
      >
              {/* 错误提示进弹窗 body（页面级 error 会被遮罩盖住；与列表 error 分开维护） */}
              {formError && <div className="error-message" style={{ marginBottom: 12 }}>{formError}</div>}

              {/* ── 顶部：5 大协议预设卡片（仅新增；点卡片一键预填协议/地址/quirks）── */}
              {!editChannel && (
                <div className="ch-preset-strip" role="listbox" aria-label={t('协议预设')}>
                  <div className="ch-preset-strip-head">
                    <span>{t('协议预设')}</span>
                    <span className="ch-preset-strip-hint">{t('点卡片一键预填，仍可手动修改')}</span>
                  </div>
                  <div className="ch-preset-strip-cards">
                    {PRESET_PROVIDERS.map((preset) => {
                      const icon = presetIconOf(preset.key);
                      return (
                        <button
                          type="button"
                          key={preset.key}
                          role="option"
                          aria-selected={activePreset === preset.key}
                          className={`ch-preset-chip ${activePreset === preset.key ? 'active' : ''}`}
                          onClick={() => applyPreset(preset)}
                          title={preset.hint ? t(preset.hint) : preset.baseUrl || undefined}
                        >
                          {icon ? (
                            <img className="ch-preset-chip-logo" src={icon} alt="" loading="lazy" />
                          ) : (
                            <span className="ch-preset-chip-initial">{preset.name.slice(0, 1)}</span>
                          )}
                          <span className="ch-preset-chip-name">{t(preset.name)}</span>
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      role="option"
                      aria-selected={activePreset === null}
                      className={`ch-preset-chip is-custom ${activePreset === null ? 'active' : ''}`}
                      onClick={() => setActivePreset(null)}
                      title={t('自定义供应商（跳过预置）')}
                    >
                      <span className="ch-preset-chip-initial">+</span>
                      <span className="ch-preset-chip-name">{t('自定义')}</span>
                    </button>
                  </div>
                </div>
              )}

              <Input
                label={`${t('名称')} *`}
                placeholder={t('例如：OpenAI 官方')}
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                autoFocus
              />
              <Select
                label={t('供应商类型')}
                value={form.channel_type}
                onChange={(e) => {
                  const newType = e.target.value;
                  const isUsingDefault = Object.values(DEFAULT_BASE_URL).includes(form.base_url) || !form.base_url;
                  setForm({
                    ...form,
                    channel_type: newType,
                    // Vertex 的地址由 Project/Location 推导：切换过去时清空自定义地址，
                    // 避免把上一家的 base_url 带进 Vertex 请求。
                    base_url:
                      newType === 'vertex'
                        ? ''
                        : isUsingDefault
                          ? (DEFAULT_BASE_URL[newType as keyof typeof DEFAULT_BASE_URL] || '')
                          : form.base_url,
                  });
                }}
              >
                {CHANNEL_TYPES.map((tp) => (
                  <option key={tp.value} value={tp.value}>
                    {tp.isRaw ? tp.labelKey : t(tp.labelKey)}
                  </option>
                ))}
              </Select>
              {AUTH_HINT[form.channel_type as keyof typeof AUTH_HINT] && (
                <div className="form-hint" style={{ color: 'var(--accent-color)', marginTop: -8 }}>
                  {t(AUTH_HINT[form.channel_type as keyof typeof AUTH_HINT]!)}
                </div>
              )}
              {form.channel_type === 'cloudflare' ? (
                <Input
                  label={t('Cloudflare 账号 ID')}
                  placeholder={t('Cloudflare 账号 ID')}
                  value={form.account_id}
                  onChange={(e) => setForm({ ...form, account_id: e.target.value })}
                />
              ) : (
                <Input
                  label="Base URL"
                  placeholder={
                    form.channel_type === 'gemini'
                      ? 'https://generativelanguage.googleapis.com/v1beta'
                      : t('https://cf-ai-gw.pages.dev 或 https://api.deepseek.com/v1')
                  }
                  value={form.base_url}
                  onChange={(e) => setForm({ ...form, base_url: e.target.value })}
                  hint={
                    form.channel_type === 'vertex'
                      ? t('Vertex 可留空：自动使用 {location}-aiplatform.googleapis.com；仅私有网关/测试端点需要填写')
                      : form.channel_type === 'gemini'
                        ? t('Gemini 可留空：默认使用 https://generativelanguage.googleapis.com/v1beta')
                        : t('未带 /v1 时会自动补齐')
                  }
                />
              )}
              {form.channel_type === 'vertex' && (
                <div style={{ display: 'flex', gap: 10 }}>
                  <Input
                    label={t('项目 ID')}
                    placeholder="my-gcp-project"
                    value={form.quirks.vertex_project}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        quirks: { ...form.quirks, vertex_project: e.target.value },
                      })
                    }
                    hint={t('留空则使用服务账号 JSON 里的 project_id')}
                  />
                  <Input
                    label={t('区域（Location）')}
                    placeholder="global / us-central1"
                    value={form.quirks.vertex_location}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        quirks: { ...form.quirks, vertex_location: e.target.value },
                      })
                    }
                    hint={t('留空 = global')}
                  />
                </div>
              )}
              {/* 备用入口：主入口连接失败时按顺序改用的备用 base_url（账号池 /
                  Cloudflare / 插件渠道不适用——上游地址由账号或插件包决定）。
                  仅可信 HTTPS（https://、默认 443、不带用户名密码/查询串），
                  上限 8 条；非法 URL 或超限由后端 400 拦下并在表单顶部报错。 */}
              {form.channel_type !== 'plugin' && form.channel_type !== 'cloudflare' && form.channel_type !== 'account' && (
                <div className="form-group">
                  <label>{t('备用入口（可选）')}</label>
                  <textarea
                    className="form-input"
                    rows={3}
                    placeholder={'https://backup-1.example.com\nhttps://backup-2.example.com'}
                    value={form.backup_base_urls}
                    onChange={(e) => setForm({ ...form, backup_base_urls: e.target.value })}
                  />
                  <div className="form-hint">
                    {t('每行一个地址；主入口连接失败（DNS/连接层错误）时按顺序改用，上游已受理后的失败不换。仅可信 HTTPS，最多 8 条。')}
                  </div>
                </div>
              )}
              {form.channel_type === 'vertex' && (
                <div className="form-group">
                  <label>
                    {t('服务账号 JSON')}
                    {editChannel && !form.api_key && t('（留空则保持不变）')}
                  </label>
                  <textarea
                    className="form-input"
                    rows={7}
                    placeholder={'{\n  "type": "service_account",\n  "project_id": "my-gcp-project",\n  "private_key": "-----BEGIN PRIVATE KEY-----\\n...",\n  "client_email": "..."\n}'}
                    value={form.api_key}
                    onChange={(e) => setForm({ ...form, api_key: e.target.value })}
                    style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 12 }}
                  />
                  <div className="form-hint">
                    {t('粘贴 Google Cloud 服务账号密钥 JSON（含 client_email / private_key）。凭证加密存储，仅用于换取 OAuth token。')}
                  </div>
                  {editChannel && editChannel.api_key && (
                    <div className="form-hint">{t('当前已保存：')}{editChannel.api_key}</div>
                  )}
                </div>
              )}
              {form.channel_type !== 'plugin' && form.channel_type !== 'vertex' && (
                <div className="form-group">
                <label>
                  {multiKeyType ? t('多 API Key') : 'API Key'}
                  {!multiKeyType && editChannel && !form.no_key && t('（留空则保持不变）')}
                </label>
                <label className="no-key-row" title={t('勾选后转发请求不带鉴权头，适用于免鉴权上游或网关侧 IP 白名单')}>
                  <input
                    type="checkbox"
                    checked={form.no_key}
                    onChange={onNoKeyChange}
                  />
                  {t('无密钥（免鉴权上游）')}
                </label>
                {multiKeyType ? (
                  form.no_key ? null : (
                    <div className="multi-key-editor">
                      <div className="mk-editor-toolbar">
                        <span className="mk-editor-hint">
                          {t('新增行填写后保存即添加；已有行留空表示保持原密钥，填写则替换。')}
                        </span>
                        <button
                          type="button"
                          className="mk-vis-toggle"
                          onClick={() => setShowApiKey((v) => !v)}
                          title={showApiKey ? t('隐藏') : t('显示')}
                          aria-label={showApiKey ? t('隐藏') : t('显示')}
                        >
                          {showApiKey ? <EyeOff size={14} /> : <Eye size={14} />}
                        </button>
                      </div>
                      {form.api_keys.length === 0 && (
                        <div className="mk-empty">{t('暂无 Key，点「新增一把 Key」添加')}</div>
                      )}
                      {form.api_keys.map((row, idx) => {
                        const revealed = row.id ? revealedKeys[row.id] : undefined;
                        return (
                          <div
                            key={row.id ?? `new-${idx}`}
                            className={`mk-row${row.deleted ? ' is-deleted' : ''}${row.legacy ? ' is-legacy' : ''}`}
                          >
                            <div className="mk-row-main">
                              {row.id && (
                                <span className="mk-hint" title={row.last_error || undefined}>
                                  <KeyRound size={13} />
                                  <code>{row.hint || '••••'}</code>
                                  {row.legacy && <span className="mk-badge legacy">{t('旧版单 Key')}</span>}
                                </span>
                              )}
                              <input
                                className="form-input mk-key-input"
                                type={showApiKey ? 'text' : 'password'}
                                autoComplete="off"
                                spellCheck={false}
                                disabled={row.deleted}
                                placeholder={row.id ? t('更换密钥（留空保持）') : t('新 Key（留空不添加）')}
                                aria-label={t('第 {{index}} 把 Key', { index: idx + 1 })}
                                value={row.key}
                                onChange={(e) => updateKeyRow(idx, { key: e.target.value })}
                              />
                              <label className="mk-enable" title={t('该 Key 是否参与调度')}>
                                <input
                                  type="checkbox"
                                  checked={row.enabled}
                                  disabled={row.deleted}
                                  onChange={(e) => updateKeyRow(idx, { enabled: e.target.checked })}
                                />
                                {row.enabled ? t('启用') : t('停用')}
                              </label>
                              {editChannel && row.id && (
                                <button
                                  type="button"
                                  className="mk-icon-btn"
                                  disabled={row.deleted || revealingKeyId === row.id}
                                  onClick={() => { void toggleRevealKey(row.id!); }}
                                  title={revealed ? t('隐藏完整 Key') : t('查看完整 Key')}
                                  aria-label={revealed ? t('隐藏完整 Key') : t('查看完整 Key')}
                                >
                                  {revealingKeyId === row.id
                                    ? <Loader2 size={14} className="animate-spin" />
                                    : revealed ? <EyeOff size={14} /> : <Eye size={14} />}
                                </button>
                              )}
                              <button
                                type="button"
                                className="mk-delete-btn"
                                onClick={() => (row.id ? toggleKeyDeleted(idx, !row.deleted) : removeKeyRow(idx))}
                              >
                                {row.id && row.deleted ? t('撤销') : t('删除')}
                              </button>
                            </div>
                            <input
                              className="form-input mk-note-input"
                              type="text"
                              maxLength={100}
                              disabled={row.deleted}
                              placeholder={t('备注（可选）')}
                              aria-label={t('第 {{index}} 把 Key 的备注', { index: idx + 1 })}
                              value={row.note}
                              onChange={(e) => updateKeyRow(idx, { note: e.target.value })}
                            />
                            {revealed && (
                              <div className="mk-revealed">
                                <code>{revealed}</code>
                                <button
                                  type="button"
                                  className="mk-copy-btn"
                                  onClick={() => copyText(revealed)}
                                >
                                  {t('复制')}
                                </button>
                              </div>
                            )}
                            {row.id && (
                              <div className="mk-row-meta">
                                <span className={`mk-badge ${row.enabled && !row.deleted ? 'on' : 'off'}`}>
                                  {row.enabled && !row.deleted ? t('启用') : t('已停用')}
                                </span>
                                {!row.deleted && row.cooldown_until != null && row.cooldown_until * 1000 > Date.now() && (
                                  <span className="mk-badge cooldown">
                                    {t('冷却至')} {formatDateTime(row.cooldown_until)}
                                  </span>
                                )}
                                {row.note.trim() && (
                                  <span className="mk-note" title={row.note.trim()}>
                                    {t('备注')}: {row.note.trim()}
                                  </span>
                                )}
                                {row.deleted && (
                                  <span className="mk-badge del">{t('已标记删除，保存后生效')}</span>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                      <button type="button" className="mk-add-btn" onClick={addKeyRow}>
                        <Plus size={14} />
                        {t('新增一把 Key')}
                      </button>
                    </div>
                  )
                ) : (
                <>
                <div className="password-input-wrap">
                  <input
                    className="form-input password-input"
                    type={showApiKey ? 'text' : 'password'}
                    disabled={form.no_key}
                    placeholder={form.no_key ? t('无密钥模式') : (editChannel ? t('留空保持当前值') : 'API Key')}
                    value={form.api_key}
                    onChange={(e) => setForm({ ...form, api_key: e.target.value })}
                  />
                  <button
                    type="button"
                    className="password-input-toggle"
                    tabIndex={-1}
                    disabled={form.no_key}
                    onClick={() => setShowApiKey((v) => !v)}
                    aria-label={showApiKey ? t('隐藏') : t('显示')}
                    title={showApiKey ? t('隐藏') : t('显示')}
                  >
                    {showApiKey ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
                {editChannel && editChannel.api_key && (
                  <div className="form-hint">{t('当前已保存：')}{editChannel.api_key}</div>
                )}
                </>
                )}
              </div>
              )}
              {/* 创建供应商时先编辑模型草稿；存量渠道仍在模型管理中修改。 */}
              {!editChannel && !['plugin', 'account'].includes(form.channel_type) && (
                <CustomAccountModelsPane
                  connection={{
                    channelType: form.channel_type,
                    baseUrl: form.base_url,
                    apiKey: (() => {
                      const keys = form.api_keys.filter(row => !row.deleted && row.key.trim());
                      return keys.length === 1 && keys[0].enabled && !keys[0].id ? keys[0].key : '';
                    })(),
                    noKey: form.no_key,
                    hasOverrides: Object.values(form.quirks).some(value => value.trim())
                      || Object.values(form.balance_fields).some(value => value.trim()),
                  }}
                  selected={form.models.split(',').map(id => id.trim()).filter(Boolean)}
                  onChange={ids => setForm(prev => ({ ...prev, models: ids.join(', ') }))}
                  disabled={saving}
                />
              )}
              {editChannel && (
                <div className="form-group">
                  <label>{t('模型清单')}</label>
                  <div className="ch-model-summary">
                    <div className="ch-model-summary-counts">
                      <span>
                        {t('已配置')} <strong>{(editChannel.models || []).length}</strong> {t('个模型')}
                      </span>
                      <span className="ch-model-summary-sep">·</span>
                      <span>
                        {t('上游发现')} <strong>{(editChannel.discovered_models || []).length}</strong>
                      </span>
                    </div>
                    {(editChannel.models || []).length > 0 && (
                      <div className="ch-models">
                        {(editChannel.models || []).slice(0, 6).map((m) => (
                          <span key={m} className="ch-model-badge">{m}</span>
                        ))}
                        {(editChannel.models || []).length > 6 && (
                          <span
                            className="ch-model-badge ch-models-more"
                            title={(editChannel.models || []).slice(6).join(', ')}
                          >
                            +{(editChannel.models || []).length - 6}
                          </span>
                        )}
                      </div>
                    )}
                    <Link className="btn btn-outline btn-sm" to={channelSetupModelsLink(editChannel.id)}>
                      {t('在模型管理中维护')} →
                    </Link>
                  </div>
                </div>
              )}
              <details className="ch-advanced">
                <summary>{t('高级配置：模型映射 / 成本价 / 上游特判 / 余额查询')}</summary>
                <div className="ch-advanced-body">
                  <div className="form-group">
                    <label htmlFor="channel-failure-policy">{t('失败处理')}</label>
                    <select
                      id="channel-failure-policy"
                      className="form-input"
                      value={configuredMultiKey && form.failure_policy === 'inherit'
                        ? 'request_only' : form.failure_policy}
                      disabled={saving}
                      onChange={(event) => {
                        const policy = event.target.value;
                        if (policy === 'inherit' || policy === 'request_only' || policy === 'upstream_managed') {
                          setForm((previous) => ({ ...previous, failure_policy: policy }));
                        }
                      }}
                    >
                      <option value="inherit" disabled={configuredMultiKey}>{t('沿用现有策略')}</option>
                      <option value="request_only">{t('只处理本次失败')}</option>
                      <option value="upstream_managed">{t('上游网关负责过载重试')}</option>
                    </select>
                    <div className="form-hint">
                      {form.failure_policy === 'upstream_managed'
                        ? t('用于已自行重试或换号的上游网关。明确过载时，AIGX 不再重复请求该网关或另换渠道。')
                        : configuredMultiKey
                          ? t('多 Key 渠道固定不整条熔断或冷却。')
                          : t('只处理本次失败时，渠道不会因失败被自动熔断或冷却。')}
                    </div>
                  </div>
              <div className="form-group">
                    <label>{t('模型映射')}</label>
                    <div className="form-hint" style={{ marginBottom: 8 }}>
                      {t('用户请求的模型名 → 实际转发给上游的模型名。优先级：供应商级映射 > 全局映射 > 原名透传。')}
                    </div>
                    <Suspense fallback={null}>
                    <ModelMappingEditor
                      value={form.model_mapping}
                      onChange={(mapping) => setForm((f) => ({ ...f, model_mapping: mapping }))}
                      onValidityChange={(valid) => setMappingInvalid(!valid)}
                      sourceModelOptions={mappingModelOptions}
                      targetModelOptions={mappingModelOptions}
                      disabled={saving}
                    />
                    </Suspense>
                  </div>
                  <div className="form-group">
                    <label>{t('成本价（可选）')}</label>
                    <div className="form-hint" style={{ marginBottom: 8 }}>
                      {t('按映射后的上游模型名填成本价（人民币 / 百万 Token）。可留空，未填时日志利润显示「—」。')}
                    </div>
                    <Suspense fallback={null}>
                    <CostPricingEditor
                      value={form.cost_pricing}
                      mappingTargets={Object.values(form.model_mapping)}
                      onChange={(cp) => setForm((f) => ({ ...f, cost_pricing: cp }))}
                      disabled={saving}
                    />
                    </Suspense>
                  </div>
                  <div style={{ display: 'flex', gap: 12 }}>
                    <Input
                      label={t('优先级（越大越优先）')}
                      type="number"
                      value={String(form.priority)}
                      onChange={(e) => setForm({ ...form, priority: e.target.value })}
                      style={{ flex: 1 }}
                    />
                    <Input
                      label={t('权重')}
                      type="number"
                      value={String(form.weight)}
                      onChange={(e) => setForm({ ...form, weight: e.target.value })}
                      style={{ flex: 1 }}
                    />
                  </div>
                  <Select
                    label={t('状态')}
                    value={form.status}
                    onChange={(e) => setForm({ ...form, status: e.target.value })}
                  >
                    <option value="enabled">{t('启用')}</option>
                    <option value="disabled">{t('禁用')}</option>
                  </Select>

                  {/* ── 上游特判（quirks）── */}
                  <details className="ch-quirks-section">
                    <summary>
                      {t('上游特判（预置供应商会自动填好，一般不用手改）')}
                      {(form.image_sizes.trim() || formToQuirks(form.quirks, form.balance_fields)) && (
                        <span className="ch-quirks-badge">{t('已配置')}</span>
                      )}
                    </summary>
                    <div className="ch-quirks-body">
                      {savedDirectImageScope && (
                        <div className="form-group">
                          <label htmlFor="channel-image-sizes">{t('图片生成尺寸声明')}</label>
                          <textarea id="channel-image-sizes" className="form-input" rows={3} maxLength={8000}
                            value={form.image_sizes} disabled={saving} aria-describedby="channel-image-sizes-help"
                            onChange={(e) => setForm((current) => ({ ...current, image_sizes: e.target.value }))}
                          />
                          <div className="form-hint" id="channel-image-sizes-help">
                            {t('每行填写准确的上游模型名 = 尺寸1, 尺寸2。留空可清除。请先向上游核实能力；用户端还会检查实际可用路由。')}
                            {' '}{IMAGE_SIZES.join(' / ')}
                          </div>
                          {imageEndpointChanged && <div className="form-hint">{t('更改协议、主入口或 URL 后缀将清除现有声明。')}</div>}
                        </div>
                      )}
                      <Input
                        label={t('URL 查询串后缀')}
                        placeholder="?beta=true"
                        value={form.quirks.url_suffix}
                        onChange={(e) => setForm((f) => ({ ...f, quirks: { ...f.quirks, url_suffix: e.target.value } }))}
                        hint={t('原样追加到出站 URL（GLM / MiniMax 的 Claude 兼容端点要求 ?beta=true）')}
                      />
                      <div className="form-group">
                        <label>{t('额外请求头（每行 Key: Value）')}</label>
                        <textarea
                          className="form-input"
                          rows={4}
                          placeholder={'X-CLIENT-TYPE: cline-sdk\nAnthropic-Beta: claude-code-20250219'}
                          value={form.quirks.headers}
                          onChange={(e) => setForm((f) => ({ ...f, quirks: { ...f.quirks, headers: e.target.value } }))}
                        />
                        <div className="form-hint">
                          {t('合并到默认头上（同名覆盖）。Cline 一类上游按客户端形态校验，缺头会 403。')}
                        </div>
                      </div>
                      <Select
                        label={t('Anthropic 工具类型')}
                        value={form.quirks.anthropic_tool_type}
                        onChange={(e) => setForm((f) => ({ ...f, quirks: { ...f.quirks, anthropic_tool_type: e.target.value } }))}
                      >
                        <option value="">{t('不补（默认）')}</option>
                        <option value="custom">{t('补 type: custom（MiniMax）')}</option>
                      </Select>
                      <Select
                        label={t('客户端伪装')}
                        value={form.quirks.client_emulation}
                        onChange={(e) => setForm((f) => ({ ...f, quirks: { ...f.quirks, client_emulation: e.target.value } }))}
                      >
                        <option value="">{t('不伪装（默认）')}</option>
                        <option value="opencode">{t('OpenCode 官方客户端（免费档必需）')}</option>
                      </Select>
                    </div>
                  </details>

                  {/* ── 余额查询方案 ── */}
                  <div className="ch-balance-section">
                    <Select
                      label={t('余额查询方案')}
                      value={form.balance_scheme}
                      onChange={(e) => setForm((f) => ({ ...f, balance_scheme: e.target.value }))}
                    >
                      <option value="">{t('默认（OpenAI 计费端点）')}</option>
                      {Object.entries(BALANCE_SCHEME_LABELS).map(([value, label]) => (
                        <option key={value} value={value}>{t(label)}</option>
                      ))}
                    </Select>
                    {/* #32 PR3 周期余额巡检间隔。档位与账号池页同款；
                        非档位值（手写 config 留下的 7200 之类）由下面那条
                        「自定义」项接住——不接住的话下拉会显示空白，
                        用户以为没配，实际后端在查。 */}
                    <Select
                      label={t('余额自动查询')}
                      hint={t('按间隔自动拉取上游余额并展示上次读数；仅支持余额查询的供应商生效')}
                      value={form.balance_query_interval_secs}
                      onChange={(e) => setForm((f) => ({ ...f, balance_query_interval_secs: e.target.value }))}
                    >
                      {BALANCE_INTERVAL_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>{t(o.labelKey)}</option>
                      ))}
                      {!BALANCE_INTERVAL_OPTIONS.some((o) => o.value === form.balance_query_interval_secs) && (
                        <option value={form.balance_query_interval_secs}>
                          {`${Number(form.balance_query_interval_secs) || 0} ${t('秒')}（${t('自定义')}）`}
                        </option>
                      )}
                    </Select>
                    {(() => {
                      const preset = PRESET_PROVIDERS.find((p) => p.balanceScheme === form.balance_scheme);
                      const fields = preset?.balanceFields || [];
                      if (!fields.length) return null;
                      return (
                        <div className="ch-balance-fields">
                          {fields.map((field) => (
                            <Input
                              key={field.header}
                              label={t(field.label)}
                              placeholder={t(field.placeholder)}
                              value={form.balance_fields[field.header] || ''}
                              onChange={(e) =>
                                setForm((f) => ({
                                  ...f,
                                  balance_fields: { ...f.balance_fields, [field.header]: e.target.value },
                                }))
                              }
                            />
                          ))}
                        </div>
                      );
                    })()}
                </div>
                </div>
              </details>
      </Modal>

      {/* ── 批量操作弹窗（对齐 ModelManage 批量弹窗：动作单选 + 选中清单 + 失败保留现场） ── */}
      <Modal
        open={batchOpen}
        onClose={() => { if (!batchRunning) setBatchOpen(false); }}
        closeOnOverlayClick={!batchRunning}
        title={`${t('批量操作')} · ${t('已选')} ${selectedRows.length} ${t('个供应商')}`}
        footer={(
          <>
            <Button variant="outline" onClick={() => setBatchOpen(false)} disabled={batchRunning}>
              {t('取消')}
            </Button>
            <Button
              variant={batchAction === 'delete' ? 'danger' : 'primary'}
              onClick={() => void runBatch()}
              disabled={batchRunning || selectedRows.length === 0}
            >
              {batchRunning
                ? t('执行中…')
                : `${t('执行')}${batchAction === 'enable' ? t('启用') : batchAction === 'disable' ? t('停用') : t('删除')}`}
            </Button>
          </>
        )}
      >
              {serverPaging && <p className="ch-dialog-note">{t('跨页选中的记录未加载时按渠道 ID 显示。')}</p>}
              <div className="ch-batch-models">
                {selectedRows.map((ch) => (
                  <code key={ch.id} title={ch.base_url || ''}>{ch.name}</code>
                ))}
              </div>
              <div className="ch-batch-actions">
                {(['enable', 'disable', 'delete'] as BatchAction[]).map((v) => (
                  <label key={v} className={`ch-batch-action${batchAction === v ? ' active' : ''}`}>
                    <input
                      type="radio"
                      name="ch-batch-action"
                      checked={batchAction === v}
                      onChange={() => setBatchAction(v)}
                      disabled={batchRunning}
                    />
                    {v === 'enable' ? t('启用') : v === 'disable' ? t('停用') : t('删除')}
                  </label>
                ))}
              </div>
              {batchAction === 'delete' && (
                <>
                  <p className="ch-dialog-note">{t('删除后供应商不可恢复，此操作需要删除密码确认。')}</p>
                  <input
                    className="form-input"
                    type="password"
                    value={batchPassword}
                    onChange={(e) => setBatchPassword(e.target.value)}
                    placeholder={t('删除密码')}
                    autoFocus
                    disabled={batchRunning}
                  />
                </>
              )}
              {batchReport && <div className="error-message">{batchReport}</div>}
      </Modal>

      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />

      {modelScopeChannel && (
        <ChannelModelScope
          key={modelScopeChannel.id}
          channel={modelScopeChannel}
          onClose={() => setModelScopeChannel(null)}
          onSaved={(row) => {
            const fresh = mapChannelItem(row);
            setChannels((current) => current.map((item) => String(item.id) === String(fresh.id)
              ? { ...fresh, seq: fresh.seq || item.seq } : item));
            setModelScopeChannel(null);
            addToast(t('模型范围已保存'));
            void refreshChannelRow(fresh.id);
          }}
        />
      )}

      {/* ── Key 池管理 Drawer（右侧滑出；点行内「API Key ×N」徽章打开）── */}
      <Drawer
        open={keyDrawerChannel !== null}
        onClose={() => setKeyDrawerChannel(null)}
        title={keyDrawerChannel ? `${t('Key 池管理')} — ${keyDrawerChannel.name}` : t('Key 池管理')}
        subtitle={t('多行批量粘贴、逐 Key 启停 / 测活 / 清冷却；写操作按 id 增量提交，不覆盖其他 Key。')}
        size="lg"
      >
        {keyDrawerChannel && (
          <KeyPoolDrawer
            channel={keyDrawerChannel}
            t={t}
            addToast={addToast}
            confirm={setConfirmState}
            refresh={refreshChannelRow}
          />
        )}
      </Drawer>

      {showChat && chatChannel && (
        <Modal
          open
          onClose={closeChat}
          closeOnOverlayClick
          size="lg"
          title={`${t('对话调试')} — ${chatChannel.name}`}
        >
              <div className="chat-modal-body">
              <Suspense fallback={<p role="status">{t('加载中…')}</p>}>
              <ChatDebugger
                channelId={String(chatChannel.id)}
                channelModels={Array.from(new Set([
                  ...(chatChannel.models || []),
                  ...(chatChannel.discovered_models || []),
                ]))}
                initialProtocol={chatChannel.channel_type === 'anthropic' ? 'anthropic' : 'openai'}
                /* 无密钥渠道：浏览器直连上游，请求从本机发出、不经服务器 IP */
                directUpstream={!chatChannel.api_key ? { base_url: chatChannel.base_url, channel_type: chatChannel.channel_type } : undefined}
                compact
              />
              </Suspense>
              </div>
        </Modal>
      )}
    </>
  );
}
