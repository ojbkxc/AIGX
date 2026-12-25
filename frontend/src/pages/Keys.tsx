import QuotaAmount from '../components/QuotaAmount';
import FilterDisclosure from '../components/ui/FilterDisclosure';
import { lazy, Suspense, useState, useEffect, useMemo, useRef, useCallback, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Columns3, X,
  Eye, EyeOff, MoreHorizontal, Search, Pencil, Power, PowerOff,
  Loader2, RotateCcw, Trash2, Copy, Check, RefreshCcw,
} from 'lucide-react';
import { api } from '../api';
import { loadAvailableModels } from '../lib/models-cache';
import { useToast } from '../components/Toast';
import { isAdmin } from '../lib/utils';
import { formatDateTime, formatNumber } from '../lib/format';
import { modelBadgeColor } from '../lib/format';
import {
  applyTableColumns,
  readTableColumns,
  resetTableColumns,
  writeTableColumns,
  type TableColumnDef,
  type TableColumnItem,
  type TableColumnState,
} from '../lib/tableColumns';
import { tableColcfgKey, tablePageSizeKey } from '../lib/storage-keys';
import TableColumnSettings from '../components/ui/TableColumnSettings';
import { useColumnResize } from '../components/ui/useColumnResize';
import { TablePaginationFooter, usePageSize, CLIENT_PAGE_SIZES } from '../components/ui/TableShell';
import { Tooltip } from '../components/ui';
import { useListKeyboard } from '../hooks/useListKeyboard';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import UsageLimitEditor, {
  EMPTY_USAGE_LIMIT_FORM,
  usageLimitFromForm,
  usageLimitToForm,
  type UsageLimitForm,
} from '../components/UsageLimitEditor';
import type { TokenUsageLimit, TokenUsageSnapshot } from '../types';
import KeysDocsPanel from '../components/KeysDocsPanel';
import KeyBatchEditModal from '../components/KeysBatchEditModal';
import { Button, Card, Input, EmptyState, Select, SkeletonTable, MultiSelect, TabPageShell, Modal, Loading } from '../components/ui';
import PageHeader from '../components/PageHeader';
import { copyText } from '../lib/clipboard';
import './Keys.css';

// TabPageShell mounts each panel on first visit. Keep the reference and prices
// outside the initial key-management bundle, without changing their tab state.
const DocsApiBrowser = lazy(() => import('../components/docs-api-browser'));
const ModelPricePage = lazy(() => import('./ModelPricePage'));
const KEYS_TAB_ALIASES = { price: 'pricing' } as const;

const LS_PSZ = tablePageSizeKey('keys');
const LS_TCOLS = tableColcfgKey('keys');
/** 客户端分页每页条数默认档（与公共 usePageSize 的 fallback、ModelManage、A2A table-shell 同为 50；
 *  原值 20 是本页自己写的覆盖，导致同一产品里两个列表的新用户默认页大小不同） */
const DEFAULT_PAGE_SIZE = 50;
// Token IDs are generated UUIDv4s, independent of the credential itself.
const TOKEN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** 密钥表列声明（select/actions 锁定） */
const KEYS_COL_DEFS: TableColumnDef[] = [
  { key: 'select', label: '选择', align: 'center', width: 32, locked: true },
  { key: 'name', label: '名称', width: 150 },
  { key: 'user', label: '用户', width: 150 },
  { key: 'status', label: '状态', align: 'center', width: 80 },
  { key: 'key', label: '密钥', width: 220 },
  { key: 'quota', label: '额度', align: 'right', width: 130 },
  // 用量限额（v3.6.1）：显示当前窗口已用 / 上限，超限标红。缺它时「这把 Key
  // 还能不能调」在列表里看不见，只能点开编辑逐个看。
  { key: 'usage', label: '用量限额', width: 170 },
  // 并发上限与当前在途（对齐 A2A ConcurrencyCell）：Key 的 max_concurrent
  // 数据面已生效（429），列表可见才不用逐个开编辑查。
  { key: 'concurrency', label: '并发上限', align: 'center', width: 120 },
  { key: 'group', label: '分组', width: 100 },
  // 提供商白名单（07 D 章 allowed_providers）：与「模型」列同构的可见性，
  // 缺它时「这把 Key 能被路由到哪些上游」在列表里看不见，只能逐个点开编辑。
  { key: 'providers', label: '提供商', width: 140 },
  { key: 'models', label: '模型', width: 160 },
  { key: 'expires', label: '过期', width: 150 },
  { key: 'created', label: '创建时间', width: 150 },
  { key: 'actions', label: '操作', width: 130, locked: true },
];

type KeysTab = 'keys' | 'docs' | 'api' | 'pricing';

interface TokenItem {
  id: string | number;
  name: string;
  /** 所属用户邮箱（管理员视角带出归属；管理员级令牌为空串） */
  user_email?: string;
  group?: string;
  allowed_models?: string[] | string;
  /** Provider 白名单（None/空 = 不限；07 D 章 allowed_providers） */
  allowed_providers?: string[] | string | null;
  /** 账号白名单（None/空 = 不限；A2A v3.7.4 allowedAccounts） */
  allowed_accounts?: string[] | string | null;
  /** 路由组白名单（None/空 = 不限；A2A v3.7.4 allowedRoutingGroups） */
  allowed_routing_groups?: string[] | string | null;
  /** 各维度名单模式（allow/deny，A2A v3.7.4 ListMode） */
  provider_list_mode?: string;
  account_list_mode?: string;
  routing_group_list_mode?: string;
  model_list_mode?: string;
  /** 当前在途并发请求数（后端 with_usage_batch 下发） */
  in_flight?: number;
  ip_limit?: string[];
  quota_limit?: number | null;
  used_quota?: number;
  expires_at?: number | null;
  status?: string;
  is_active?: boolean;
  created_at?: number;
  plain_key?: string;
  key?: string;
  api_key?: string;
  /** 用量限额配置（v3.6.1）：null = 不限制 */
  usageLimit?: TokenUsageLimit | null;
  /** 当前用量快照（每日/每周/每月/累计 + 是否超限） */
  usage?: TokenUsageSnapshot;
  /** 并发上限（>0 = 受限；缺省/0 = 不限）。用于「设有限制」分段筛选。 */
  max_concurrent?: number | null;
}

/** Keys 页状态分段筛选档位（对齐 A2A keys 页 SegmentedControl） */
type KeyStatusFilter = 'all' | 'enabled' | 'disabled' | 'limited';

/** 是否「设有限制」：额度上限 / 用量限额 / 并发上限 任一非空即算受限。
 *  与 A2A `isKeyRestricted` 同口径（quota_limit>0 视为设置，0/空 = 不限）。 */
function isKeyLimited(tk: TokenItem): boolean {
  const quotaLimited = typeof tk.quota_limit === 'number' && tk.quota_limit > 0;
  const usage = tk.usageLimit;
  const usageLimited = !!usage && (
    (usage.daily ?? 0) > 0
    || (usage.weekly ?? 0) > 0
    || (usage.monthly ?? 0) > 0
    || (usage.total ?? 0) > 0
  );
  const concurrencyLimited = typeof tk.max_concurrent === 'number' && tk.max_concurrent > 0;
  return quotaLimited || usageLimited || concurrencyLimited;
}

/** 令牌是否已过期（status=expired 或 expires_at 已到；与后端 ApiKey::is_expired 同口径） */
function isKeyExpired(tk: TokenItem, now = Math.floor(Date.now() / 1000)): boolean {
  if (tk.status === 'expired') return true;
  return typeof tk.expires_at === 'number' && tk.expires_at > 0 && tk.expires_at <= now;
}

/** 令牌是否处于停用态（is_active=false 或 status 非 active；与后端 is_enabled() 同口径） */
function isKeyDisabled(tk: TokenItem): boolean {
  return tk.is_active === false || (typeof tk.status === 'string' && tk.status !== '' && tk.status !== 'active');
}

/** 令牌当前是否真正可用（启用且未过期） */
function isKeyActive(tk: TokenItem, now = Math.floor(Date.now() / 1000)): boolean {
  return !isKeyDisabled(tk) && !isKeyExpired(tk, now);
}

/** 编辑表单的状态口径：只有 active 且未禁用才算启用 */
function editStatusOf(tk: TokenItem): 'active' | 'disabled' {
  if (tk.is_active === false) return 'disabled';
  if (typeof tk.status === 'string' && tk.status !== '') {
    return tk.status === 'active' ? 'active' : 'disabled';
  }
  return 'active';
}

interface GroupItem {
  name?: string;
}

/** 账号候选（后端 /api/tokens 顶层 accounts：渠道快照里带 account_id 的账号渠道） */
type AccountCandidate = { id: string; name: string; provider: string; enabled: boolean };
/** 路由组候选（后端 /api/tokens 顶层 routingGroups：当前路由策略快照） */
type RoutingGroupCandidate = { id: string; name: string; model: string };

/** 候选 → 下拉标签（用 "名称 (id)" 形态，反查回 id 时按最后一个括号取值） */
function candidateLabel(item: { name: string; id: string }): string {
  return `${item.name} (${item.id})`;
}

/** 下拉标签 → id（括号内最后一个字段即 id） */
function candidateLabelToId(label: string): string {
  const open = label.lastIndexOf('(');
  const close = label.lastIndexOf(')');
  return open >= 0 && close > open ? label.slice(open + 1, close).trim() : label.trim();
}

/** 名单模式切换（对齐 A2A ListModeSwitch）：白名单/黑名单二选一 */
function ListModeToggle({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}): JSX.Element {
  return (
    <div className="keys-list-mode" role="group" aria-label={value === 'deny' ? '黑名单' : '白名单'}>
      {(['allow', 'deny'] as const).map((mode) => (
        <button
          key={mode}
          type="button"
          className={`keys-mode-btn${value === mode ? (mode === 'deny' ? ' is-active is-deny' : ' is-active') : ''}`}
          aria-pressed={value === mode}
          onClick={() => onChange(mode)}
        >
          {mode === 'deny' ? '黑名单' : '白名单'}
        </button>
      ))}
    </div>
  );
}

interface KeyFormState {
  name: string;
  group: string;
  allowed_models: string;
  /** 提供商白名单（多选，值 = provider 键；空 = 不限） */
  allowed_providers: string[];
  /** 账号白名单（多选，值 = account id；空 = 不限） */
  allowed_accounts: string[];
  /** 路由组白名单（多选，值 = routing group id；空 = 不限） */
  allowed_routing_groups: string[];
  /** 各维度名单模式（allow=白名单 / deny=黑名单，A2A v3.7.4 ListMode） */
  provider_list_mode: string;
  account_list_mode: string;
  routing_group_list_mode: string;
  model_list_mode: string;
  /** 过期时间：表单内为 datetime-local 字符串（空串=永不过期），提交时转 Unix 秒 */
  expires_at: string;
  quota_limit: string;
  ip_limit: string;
  status: string;
  /** 并发上限（>0 = 受限；空串/0 = 不限） */
  max_concurrent: string;
  /** 自定义密钥值（cf-ai-gw 同款语义）：创建时可选，留空随机生成 sk-xxx */
  custom_key: string;
  /** 用量限额编辑态（v3.6.1）：创建时随表单提交；编辑时按「是否改动」决定提交 */
  usage: UsageLimitForm;
}

interface GeneratedKeyState {
  key?: string;
  api_key?: string;
  [field: string]: unknown;
}

interface RotatedKeyState {
  name: string;
  key: string;
}

const EMPTY_FORM: KeyFormState = {
  name: '',
  group: 'default',
  allowed_models: '',
  allowed_providers: [],
  allowed_accounts: [],
  allowed_routing_groups: [],
  provider_list_mode: 'allow',
  account_list_mode: 'allow',
  routing_group_list_mode: 'allow',
  model_list_mode: 'allow',
  expires_at: '',
  quota_limit: '',
  ip_limit: '',
  status: 'active',
  max_concurrent: '',
  custom_key: '',
  usage: { ...EMPTY_USAGE_LIMIT_FORM },
};

/** Unix 秒 → datetime-local 字符串（本地时区，取分钟精度） */
function tsToLocalInput(ts: number | null | undefined): string {
  if (ts == null || ts <= 0) return '';
  const d = new Date(ts > 1e12 ? ts : ts * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** datetime-local 字符串 → Unix 秒（空串/非法返回 null） */
function localInputToTs(v: string): number | null {
  if (!v.trim()) return null;
  const ms = new Date(v).getTime();
  if (Number.isNaN(ms)) return null;
  return Math.floor(ms / 1000);
}

/** 白名单字段归一化：后端可能下发数组或逗号串（None/空 = 不限） */
function stringListOf(value: string[] | string | null | undefined): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v)).filter(Boolean);
  if (typeof value === 'string' && value.trim()) {
    return value.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

/** 名单模式归一化（对齐 A2A normalizeListMode）：非 deny（忽略大小写）一律 allow */
function normalizeListMode(value?: string): string {
  return value?.trim().toLowerCase() === 'deny' ? 'deny' : 'allow';
}

/** 列表「名称与范围」的一行范围文案（对齐 A2A keys scopeText 口径） */
function scopeLineOf(
  tk: TokenItem,
  accountCandidates: Array<{ id: string; name: string }>,
  groupCandidates: Array<{ id: string; name: string; model: string }>,
  t: (key: string, opts?: Record<string, string | number>) => string,
): string {
  const providers = stringListOf(tk.allowed_providers);
  const accounts = stringListOf(tk.allowed_accounts);
  const groups = stringListOf(tk.allowed_routing_groups);
  const models = stringListOf(tk.allowed_models);
  if (!providers.length && !accounts.length && !groups.length && !models.length) {
    return t('不限制访问范围');
  }
  const parts: string[] = [];
  if (groups.length) {
    const names = groups.map((g) => {
      const hit = groupCandidates.find((x) => x.id === g);
      return hit ? `${hit.name} (${hit.model})` : g;
    });
    parts.push(normalizeListMode(tk.routing_group_list_mode) === 'deny'
      ? t('排除 {{n}} 个路由组', { n: names.length })
      : t('{{n}} 个路由组', { n: names.length }));
  }
  if (providers.length) {
    parts.push(normalizeListMode(tk.provider_list_mode) === 'deny'
      ? t('排除 {{names}}', { names: providers.join('、') })
      : providers.join('、'));
  }
  if (accounts.length) {
    const names = accounts.map((a) => {
      const hit = accountCandidates.find((x) => x.id === a);
      return hit ? `${hit.name} (${a})` : a;
    });
    parts.push(normalizeListMode(tk.account_list_mode) === 'deny'
      ? t('排除 {{n}} 个账号', { n: names.length })
      : t('{{n}} 个账号', { n: names.length }));
  }
  if (models.length) {
    parts.push(normalizeListMode(tk.model_list_mode) === 'deny'
      ? t('排除 {{n}} 个模型', { n: models.length })
      : t('{{n}} 个模型', { n: models.length }));
  }
  return parts.join(' · ');
}

/** 模型名 → 稳定颜色（与渠道页 autoColor 同思路：字符串 hash → HSL 色相） */

/**
 * 轮换后一次性密钥弹窗（P0 数据丢失防护）。
 *
 * 新密钥仅此一次可见、旧密钥已立即失效 —— 任何「误触遮罩 / × / Esc」都可能
 * 让用户永久丢失唯一可用的 Key。防护口径：
 *   - 遮罩点击**不关闭**（closeOnOverlayClick=false）；
 *   - 未复制前关闭（× / Esc）走**内联二次确认**，确认后才关；
 *   - 底部主按钮「复制并关闭」：复制成功才关；复制失败（非安全上下文等）
 *     保持弹窗打开并提示手动选择，绝不因复制失败而关闭丢 Key。
 */
export function RotatedKeyDialog({
  rotatedKey,
  onClose,
  addToast,
}: {
  rotatedKey: RotatedKeyState;
  onClose: () => void;
  addToast: (msg: string, type?: 'error' | 'success') => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  /** 未复制时的关闭意图：先切到内联确认态，避免误关 */
  const [closing, setClosing] = useState(false);

  // 关闭请求：已复制直接关；未复制先走确认态
  const requestClose = (): void => {
    if (copied) {
      onClose();
      return;
    }
    setClosing(true);
  };

  const handleCopyAndClose = async (): Promise<void> => {
    const ok = await copyText(rotatedKey.key);
    if (!ok) {
      addToast(t('复制失败，请手动选择复制'), 'error');
      return;
    }
    setCopied(true);
    addToast(t('已复制到剪贴板'));
    onClose();
  };

  return (
    <Modal
      open
      onClose={requestClose}
      closeOnOverlayClick={false}
      size="sm"
      title={`${t('令牌已轮换')} — ${rotatedKey.name}`}
      footer={
        closing ? (
          <>
            <Button variant="outline" onClick={() => setClosing(false)}>{t('返回')}</Button>
            <Button variant="danger" onClick={onClose}>{t('仍要关闭')}</Button>
          </>
        ) : (
          <Button onClick={() => { void handleCopyAndClose(); }}>{t('复制并关闭')}</Button>
        )
      }
    >
      {closing ? (
        <div>
          <div className="error-message">{t('新密钥尚未复制，关闭后将无法再次查看，确定关闭？')}</div>
          <p className="key-warning">{t('旧密钥已立即失效，关闭后这把密钥将彻底无法取回。')}</p>
        </div>
      ) : (
        <div>
          <div className="success-message">{t('轮换成功！请立即保存新密钥，此为最后一次显示。')}</div>
          <div className="form-group">
            <label>{t('新 API 密钥')}</label>
            <div className="generated-key-box">
              <code className="generated-key">{rotatedKey.key}</code>
            </div>
            <p className="key-warning">{t('旧密钥已立即失效，请将新密钥保存到安全位置，关闭后将无法再次查看。')}</p>
          </div>
        </div>
      )}
    </Modal>
  );
}

/**
 * 密钥管理面板 —— 令牌列表 + 创建/编辑/轮换等全部交互。
 *
 * 原属 Keys 页内联内容，迁 TabPageShell 时抽为自带 hook 的子组件：
 * shell 的 `panels` 是 ReactNode 映射（非 loader），只有把状态与数据拉取
 * 收在本组件内，才能保持「首次访问才挂载」的懒加载语义，且切走/切回
 * 不丢筛选状态（保活挂载）。
 */
export function KeysPanel({
  focusedKeyId = '',
  onClearKeyFocus,
  onShowFirstRequest,
}: { focusedKeyId?: string; onClearKeyFocus?: () => void; onShowFirstRequest?: () => void } = {}): JSX.Element {
  const [tokens, setTokens] = useState<TokenItem[]>([]);
  const [groups, setGroups] = useState<GroupItem[]>([]);
  /** 模型白名单候选（对话/运维页同源：/api/models/available） */
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  /** 提供商白名单候选（令牌列表响应附带的 providers 候选表，后端 provider_candidates 聚合） */
  const [providerOptions, setProviderOptions] = useState<string[]>([]);
  /** 账号白名单候选（令牌列表响应附带的 accounts 候选表：渠道快照中带 account_id 的账号渠道） */
  const [accountOptions, setAccountOptions] = useState<AccountCandidate[]>([]);
  /** 路由组候选（令牌列表响应附带的 routingGroups 候选表：当前路由策略快照） */
  const [groupOptions, setGroupOptions] = useState<RoutingGroupCandidate[]>([]);
  /** provider → 该家可用模型（modelsByProvider；「可用模型」候选跟着勾选的提供商走） */
  const [modelsByProvider, setModelsByProvider] = useState<Record<string, string[]>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  /** 弹窗内表单错误（FE-03）：列表级 error 会被 Modal 遮罩挡住，
   *  保存失败必须渲染在弹窗 body 里才可见。 */
  const [formError, setFormError] = useState('');
  const addToast = useToast();
  const { t, i18n } = useTranslation();

  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);

  const [showModal, setShowModal] = useState(false);
  // 明文 key 展开状态（列表脱敏；明文经「查看/复制」按需取回）
  const [revealedKeys, setRevealedKeys] = useState<Record<string | number, boolean>>({});
  // 按需取回的明文缓存（管理员列表脱敏，点击查看/复制时经 GET /api/tokens/:id/key 取回）
  const [plainKeys, setPlainKeys] = useState<Record<string | number, string>>({});
  // 正在取明文的令牌 ID（查看按钮 loading 态）
  const [fetchingKeyId, setFetchingKeyId] = useState<string | number | null>(null);
  // 复制成功打勾回显（new-api ApiKeyCell：Copy → Check 短暂切换）
  const [copiedKeyId, setCopiedKeyId] = useState<string | number | null>(null);
  const [editing, setEditing] = useState<TokenItem | null>(null);
  const [form, setForm] = useState<KeyFormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [generatedKey, setGeneratedKey] = useState<GeneratedKeyState | null>(null);
  /** FE-30：创建成功后的一次性明文是否已复制；未复制前 Esc/×/完成 先走内联确认 */
  const [generatedCopied, setGeneratedCopied] = useState(false);
  const [generatedClosing, setGeneratedClosing] = useState(false);

  // 令牌轮换后展示的新密钥（一次性显示，提示用户立即保存）
  const [rotatedKey, setRotatedKey] = useState<RotatedKeyState | null>(null);

  // 批量编辑（A2A v3.7.4 KeyBatchModal：仅覆盖改动项）
  const [batchEditOpen, setBatchEditOpen] = useState(false);

  // ── 批量选择 / 搜索 / 分页 / 行操作菜单（对齐渠道页） ──
  const [selected, setSelected] = useState<Set<string | number>>(new Set());
  const [search, setSearch] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  /** 状态分段筛选（对齐 A2A keys 页）：全部 / 启用 / 停用 / 设有限制 */
  const [statusFilter, setStatusFilter] = useState<KeyStatusFilter>('all');
  const [filtersOpenByDefault] = useState(() => !window.matchMedia?.('(max-width: 767px)').matches);
  // 管理员视角切换（需求 4）：管理员进入本页**默认**查看全系统令牌，
  // 可显式切回「只看自己的」；普通用户恒 false（后端对普通用户无视 all=1
  // 只返回本人，且下方切换按钮仅管理员可见）。
  const [viewAll, setViewAll] = useState(isAdmin());
  // 防止 load() 依赖 viewAll 造成初始双请求：仅由切换控件显式触发重新拉取
  const viewAllRef = useRef(isAdmin());
  // 客户端分页：搜索过滤变化时回第 1 页；每页条数公共 usePageSize（CLIENT 档位含 'all'）
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = usePageSize(LS_PSZ, CLIENT_PAGE_SIZES, DEFAULT_PAGE_SIZE);
  // 列设置已迁公共层（tableColumns v2）
  const [colState, setColState] = useState<TableColumnState>(() => readTableColumns(LS_TCOLS, KEYS_COL_DEFS));
  const [colPanelOpen, setColPanelOpen] = useState(false);
  const colPanelRef = useRef<HTMLDivElement | null>(null);
  const commitKeysCols = useCallback((next: TableColumnItem[], persist: boolean) => {
    setColState((prev) => {
      const nextState: TableColumnState = { ...prev, items: next };
      if (persist) writeTableColumns(LS_TCOLS, nextState);
      return nextState;
    });
  }, []);
  const resetKeysCols = useCallback(() => setColState(resetTableColumns(LS_TCOLS, KEYS_COL_DEFS)), []);
  const appliedCols = useMemo(() => applyTableColumns(colState, KEYS_COL_DEFS), [colState]);
  const visibleKeySet = useMemo(() => new Set(appliedCols.map((c) => c.key)), [appliedCols]);
  const colResize = useColumnResize({
    widths: Object.fromEntries(colState.items.filter((i) => i.width != null).map((i) => [i.key, i.width as number])),
    setWidths: (next) => {
      commitKeysCols(
        colState.items.map((i) => {
          const w = next[i.key];
          const defW = KEYS_COL_DEFS.find((d) => d.key === i.key)?.width;
          if (w == null || (defW != null && w === defW)) {
            const { width: _drop, ...rest } = i;
            return rest;
          }
          return { ...i, width: w };
        }),
        true,
      );
    },
    defaultWidths: Object.fromEntries(KEYS_COL_DEFS.map((d) => [d.key, d.width])),
    // 锁定列 = 「列设置里恒显示」，不是「不能拖宽」：Agent2API 的 locked 只管显隐，
    // 列宽那一层对每一列都给把手（见 ui/table-columns.js 的「末列也有把手」）。
    lockedKeys: new Set<string>(),
    onCommit: () => { /* 落盘已在 setWidths 内做 */ },
  });
  // 菜单用 fixed 定位挂在 body 层级：Card/table-wrap 的 overflow 会裁掉
  // 行内 absolute 弹层（尤其最后一行向下弹出时），fixed 可逃出所有裁剪容器
  const [rowMenuId, setRowMenuId] = useState<string | number | null>(null);
  const [rowMenuPos, setRowMenuPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  // 菜单打开的时刻：浏览器为了「让目标行可点」可能先自动滚动一次，那一次
  // 不该把刚打开的菜单关掉（实测时序 PANEL=1@1017 → scroll@1019 → PANEL=0@1036，
  // 用户看到的是「点了没反应，得再点一次」）。
  const rowMenuOpenedAt = useRef(0);
  useEffect(() => {
    if (rowMenuId === null) return;
    const handler = (): void => setRowMenuId(null);
    document.addEventListener('mousedown', handler);
    // 页面/表格滚动时关闭菜单（fixed 坐标不随滚动联动）。但**打开瞬间的那一次
    // 自动滚动**要放行 —— 点可视区外的行时浏览器会先滚动再派发 click，那个
    // scroll 事件紧跟在 mousedown 之后；照关的话菜单一个 tick 就没了。
    const scrollHandler = (): void => {
      if (Date.now() - rowMenuOpenedAt.current < 150) return;
      setRowMenuId(null);
    };
    window.addEventListener('scroll', scrollHandler, true);
    return () => {
      document.removeEventListener('mousedown', handler);
      window.removeEventListener('scroll', scrollHandler, true);
    };
  }, [rowMenuId]);

  /** 打开行菜单：按触发按钮屏幕坐标计算 fixed 弹出位置（右对齐、下弹出，底部溢出改上弹） */
  const openRowMenu = (e: React.MouseEvent<HTMLButtonElement>, id: string | number): void => {
    e.stopPropagation();
    if (rowMenuId === id) { setRowMenuId(null); return; }
    rowMenuOpenedAt.current = Date.now();
    const rect = e.currentTarget.getBoundingClientRect();
    const menuH = 200; // 菜单预估高度（4 项 + 分隔线）
    const below = window.innerHeight - rect.bottom;
    const top = below < menuH && rect.top > menuH
      ? rect.top - menuH + rect.height
      : rect.bottom + 4;
    setRowMenuPos({ top, left: rect.right });
    setRowMenuId(id);
  };

  useEffect(() => {
    // 管理员默认全量加载（与 viewAll 初值一致）；普通用户 isAdmin() 为 false，
    // 与改动前行为完全一致（只拉自己的令牌）
    void load(isAdmin());
  }, []);

  // 模型白名单候选：与聊天页 / AI 运维页同源（网关聚合的可用模型）。
  // 与 keys 列表分开拉，失败静默降级——候选拿不到时 MultiSelect 仍允许自由填。
  useEffect(() => {
    let mounted = true;
    loadAvailableModels()
      .then((res) => {
        if (!mounted) return;
        const raw = Array.isArray(res) ? res : res?.data;
        const list = Array.isArray(raw)
          ? raw
              .map((m) => (typeof m === 'string' ? m : (m as { id?: string })?.id ?? ''))
              .filter(Boolean)
              .sort()
          : [];
        setModelOptions(list);
      })
      .catch(() => undefined);
    return () => {
      mounted = false;
    };
  }, []);

  /** P2-23：加载代次 —— 「查看全部/只看自己」快速切换时只认最后一次响应 */
  const loadSeqRef = useRef(0);
  const load = async (all = false) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError('');
    try {
      const [tokenRes, groupRes] = await Promise.all([
        api.listTokens(all),
        isAdmin() ? api.listGroups().catch(() => null) : Promise.resolve(null),
      ]);
      if (seq !== loadSeqRef.current) return;
      setTokens(Array.isArray(tokenRes?.data) ? (tokenRes.data as unknown as TokenItem[]) : []);
      // 候选表（后端 GET /api/tokens 顶层附 providers / modelsByProvider）：
      // 让「可用提供商 / 可用模型」白名单选择器不烤死清单。取不到就留空——
      // MultiSelect 仍允许自由填，与改动前行为一致。
      const rawRes = tokenRes as unknown as { providers?: unknown; modelsByProvider?: unknown; accounts?: unknown; routingGroups?: unknown };
      setProviderOptions(
        Array.isArray(rawRes?.providers)
          ? rawRes.providers.map((p) => String(p ?? '')).filter(Boolean).sort()
          : [],
      );
      const accountsRaw = rawRes?.accounts;
      setAccountOptions(
        Array.isArray(accountsRaw)
          ? accountsRaw
              .map((a) => {
                const item = a as unknown as { id?: string; name?: string; provider?: string; enabled?: boolean };
                const id = String(item?.id ?? '').trim();
                return id ? { id, name: String(item?.name ?? id), provider: String(item?.provider ?? ''), enabled: item?.enabled !== false } : null;
              })
              .filter((x): x is { id: string; name: string; provider: string; enabled: boolean } => x !== null)
          : [],
      );
      const groupsRaw = rawRes?.routingGroups;
      setGroupOptions(
        Array.isArray(groupsRaw)
          ? groupsRaw
              .map((g) => {
                const item = g as unknown as { id?: string; name?: string; model?: string };
                const id = String(item?.id ?? '').trim();
                return id ? { id, name: String(item?.name ?? id), model: String(item?.model ?? '') } : null;
              })
              .filter((x): x is { id: string; name: string; model: string } => x !== null)
          : [],
      );
      const byProviderRaw = rawRes?.modelsByProvider;
      if (byProviderRaw && typeof byProviderRaw === 'object' && !Array.isArray(byProviderRaw)) {
        const next: Record<string, string[]> = {};
        for (const [provider, list] of Object.entries(byProviderRaw as Record<string, unknown>)) {
          if (!Array.isArray(list)) continue;
          const models = list.map((m) => String(m ?? '')).filter(Boolean).sort();
          if (models.length) next[provider] = models;
        }
        setModelsByProvider(next);
      } else {
        setModelsByProvider({});
      }
      if (groupRes) setGroups(Array.isArray(groupRes?.data) ? groupRes.data : []);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  };

  // 管理员切换「只看自己的 / 查看全部」：显式触发重新拉取
  const toggleViewAll = (): void => {
    const next = !viewAllRef.current;
    viewAllRef.current = next;
    setViewAll(next);
    setOwnerEmail('');
    setRowMenuId(null);
    setSelected(new Set());
    setPage(1);
    // 离开精确令牌深链筛选时同步清掉 URL key_id，否则视角切换后被旧 ID 过滤成空表。
    if (focusedKeyId) onClearKeyFocus?.();
    void load(next);
  };

  // 前端过滤（后端令牌接口无 search 参数，全量拉回后本地匹配——名称/分组/密钥前缀）
  const q = search.trim().toLowerCase();
  const showOwnerFilter = isAdmin() && viewAll;
  const ownerQuery = showOwnerFilter ? ownerEmail.trim().toLowerCase() : '';
  useEffect(() => {
    if (!focusedKeyId) return;
    setSearch('');
    setOwnerEmail('');
    setStatusFilter('all');
    setPage(1);
    setSelected(new Set());
  }, [focusedKeyId]);

  const clearKeyFocus = () => {
    setPage(1);
    setSelected(new Set());
    onClearKeyFocus?.();
  };

  // 各档计数（对全量 tokens 统计，不随搜索/筛选收缩——用户切换分段前先看到分布）
  const statusCounts = useMemo(() => {
    let enabled = 0;
    let disabled = 0;
    let limited = 0;
    const now = Math.floor(Date.now() / 1000);
    for (const tk of tokens) {
      if (isKeyActive(tk, now)) enabled += 1;
      else disabled += 1;
      if (isKeyLimited(tk)) limited += 1;
    }
    return { all: tokens.length, enabled, disabled, limited };
  }, [tokens]);

  // 仅搜索时索引名称和分组；不缓存密钥或复制明文。
  const searching = Boolean(q);
  const searchFields = useMemo(() => searching ? tokens.map((tk) => ({
    hay: [
      tk.name,
      tk.group,
      tk.key,
      ...stringListOf(tk.allowed_providers),
      ...stringListOf(tk.allowed_models),
      ...stringListOf(tk.allowed_accounts),
      ...stringListOf(tk.allowed_routing_groups),
    ].filter(Boolean).join(' ').toLowerCase(),
  })) : null, [tokens, searching]);

  // 状态分段 + 关键词叠加过滤（AND）
  const filtered = useMemo(() => {
    const now = Math.floor(Date.now() / 1000);
    if (!focusedKeyId && !ownerQuery && !q && statusFilter === 'all') return tokens;
    return tokens.filter((tk, index) => {
      if (focusedKeyId && String(tk.id).toLowerCase() !== focusedKeyId) return false;
      if (statusFilter === 'enabled' && !isKeyActive(tk, now)) return false;
      if (statusFilter === 'disabled' && isKeyActive(tk, now)) return false;
      if (statusFilter === 'limited' && !isKeyLimited(tk)) return false;
      if (ownerQuery && tk.user_email?.trim().toLowerCase() !== ownerQuery) return false;
      if (!searchFields) return true;
      return searchFields[index].hay.includes(q);
    });
  }, [tokens, searchFields, q, ownerQuery, statusFilter, focusedKeyId]);

  // FE-05：搜索变化时把选择收敛到仍可见的行 —— 隐藏行不再被批量删除/停用
  //（批量条也不会出现「已选 1 / 0」这种状态）。
  useEffect(() => {
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      const visible = new Set(filtered.map((tk) => tk.id));
      let changed = false;
      const next = new Set<string | number>();
      for (const id of prev) {
        if (visible.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [filtered]);

  // 客户端分页：'all' 档恒 1 页；其余按每页条数取整（空集也至少 1 页，避免 0 页）。
  // 原实现 'all' 档把总页数算成 filtered.length，会渲染出 N 个页码按钮——一并修正。
  const pageSizeNum = pageSize === 'all' ? Math.max(1, filtered.length) : pageSize;
  const totalPages = pageSize === 'all' ? 1 : Math.max(1, Math.ceil(filtered.length / pageSize));
  // 渲染用钳位页：page 越界时按末页渲染（显示层兜底）
  const safePage = Math.min(page, totalPages);
  const pageItems = useMemo(
    () => pageSize === 'all' ? filtered : filtered.slice((safePage - 1) * pageSizeNum, safePage * pageSizeNum),
    [filtered, pageSize, pageSizeNum, safePage],
  );

  // 页码真复位：删除/筛选收缩令总页数减少后，把 page state 夹回末页。
  // 原先只有 safePage 渲染钳位（page 本身仍停在旧值），再次增删会跳到意外页。
  useEffect(() => {
    setPage((p) => (p > totalPages ? totalPages : p));
  }, [totalPages]);

  // 键盘导航（cc-haha 列表键盘体系）：/ 聚焦搜索、↑↓/j k 行高亮、Enter 打开编辑
  const { searchRef, rowRefs, activeIndex, setActiveIndex } = useListKeyboard(
    pageItems.length,
    (i) => { if (pageItems[i]) openEdit(pageItems[i]); },
    !loading && !showModal && !confirmState && !rotatedKey && rowMenuId === null,
  );

  // 全选/反选（仅当前过滤结果）
  const allSelected = filtered.length > 0 && filtered.every((tk) => selected.has(tk.id));
  const toggleAll = (): void => {
    if (allSelected) setSelected(new Set());
    else setSelected(new Set(filtered.map((tk) => tk.id)));
  };
  const toggleOne = (id: string | number): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const openCreate = () => {
    setEditing(null);
    setForm(EMPTY_FORM);
    setGeneratedKey(null);
    setGeneratedCopied(false);
    setGeneratedClosing(false);
    setFormError('');
    setShowModal(true);
  };

  const openEdit = (tk: TokenItem) => {
    setEditing(tk);
    setForm({
      name: tk.name || '',
      group: tk.group || 'default',
      allowed_models: Array.isArray(tk.allowed_models)
        ? tk.allowed_models.join(', ')
        : (tk.allowed_models || ''),
      allowed_providers: stringListOf(tk.allowed_providers),
      allowed_accounts: stringListOf(tk.allowed_accounts),
      allowed_routing_groups: stringListOf(tk.allowed_routing_groups),
      provider_list_mode: normalizeListMode(tk.provider_list_mode),
      account_list_mode: normalizeListMode(tk.account_list_mode),
      routing_group_list_mode: normalizeListMode(tk.routing_group_list_mode),
      model_list_mode: normalizeListMode(tk.model_list_mode),
      expires_at: tsToLocalInput(tk.expires_at),
      quota_limit: tk.quota_limit != null ? String(tk.quota_limit) : '',
      // 编辑时预填现有 IP 白名单（None=不限展示为空），避免保存时把
      // 未展示的字段清空——后端只要 Some 就覆盖。
      ip_limit: Array.isArray(tk.ip_limit) ? tk.ip_limit.join(', ') : '',
      status: editStatusOf(tk),
      // 并发上限：后端 0/缺省 = 不限
      max_concurrent: typeof tk.max_concurrent === 'number' && tk.max_concurrent > 0 ? String(tk.max_concurrent) : '',
      // 编辑态无自定义密钥值（密钥值只在创建时可选）
      custom_key: '',
      // 用量限额：按现有配置回填（null = 不限制 → 空表单）
      usage: usageLimitToForm(tk.usageLimit ?? null),
    });
    setGeneratedKey(null);
    setGeneratedCopied(false);
    setGeneratedClosing(false);
    setFormError('');
    setShowModal(true);
  };

  const closeModal = () => {
    setShowModal(false);
    setEditing(null);
    setGeneratedKey(null);
    setGeneratedCopied(false);
    setGeneratedClosing(false);
    setFormError('');
  };

  // Esc / 焦点圈定 / 滚动锁由 Modal 原语接管（迁移自手写 overlay）。
  // 轮换密钥弹窗另有 RotatedKeyDialog（未复制前需二次确认）。

  const handleSave = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!form.name.trim()) {
      addToast(t('密钥名称为必填项'), 'error');
      return;
    }
    // 自定义密钥值的长度下限（对齐 A2A KeyModal 的「Key 至少需要 8 个字符」）：
    // 后端 custom_key 不做长度校验，前端不拦就会存进一把过短的密钥 ——
    // 之后每次调用都被上游当非法 key 拒掉，而创建时看起来是成功的。
    if (!editing && form.custom_key.trim() && form.custom_key.trim().length < 8) {
      addToast(t('密钥值至少需要 8 个字符'), 'error');
      return;
    }
    setSaving(true);
    setFormError('');
    try {
      const payload: Record<string, unknown> = { name: form.name.trim() };
      const group = form.group || 'default';
      // Keep group authority on the server: a regular user never sends the field.
      if (isAdmin() && (!editing || group !== (editing.group || 'default'))) {
        payload.group = group;
      }
      const originalStatus = editing ? editStatusOf(editing) : 'active';
      if (!editing || form.status !== originalStatus) payload.status = form.status;
      // 模型白名单/IP 白名单：创建必发；编辑仅在用户改动时发——
      // 后端契约 Some 即覆盖，恒发空数组会把已有白名单清掉。
      const allowedModels = form.allowed_models
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const ipLimit = form.ip_limit
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      // 提供商白名单（allowed_providers）：与模型白名单同一套「改动才发」判据。
      // 后端 PUT 把空数组归一化为 None（不限），所以显式清空要真的发 []。
      const allowedProviders = form.allowed_providers.map((s) => s.trim()).filter(Boolean);
      const origProviders = stringListOf(editing?.allowed_providers);
      if (
        !editing
        || JSON.stringify(origProviders.slice().sort()) !== JSON.stringify(allowedProviders.slice().sort())
      ) {
        payload.allowed_providers = allowedProviders;
      }
      const allowedAccounts = form.allowed_accounts.map((s) => s.trim()).filter(Boolean);
      const origAccounts = stringListOf(editing?.allowed_accounts);
      if (
        !editing
        || JSON.stringify(origAccounts.slice().sort()) !== JSON.stringify(allowedAccounts.slice().sort())
      ) {
        payload.allowed_accounts = allowedAccounts;
      }
      const allowedGroups = form.allowed_routing_groups.map((s) => s.trim()).filter(Boolean);
      const origGroups = stringListOf(editing?.allowed_routing_groups);
      if (
        !editing
        || JSON.stringify(origGroups.slice().sort()) !== JSON.stringify(allowedGroups.slice().sort())
      ) {
        payload.allowed_routing_groups = allowedGroups;
      }
      // 各维度名单模式（A2A v3.7.4 ListMode）：缺省 allow；改动才发，
      // 避免每次保存都覆盖后端（后端 store 端也会归一化，双保险）
      const origProviderMode = normalizeListMode(editing?.provider_list_mode);
      if (form.provider_list_mode !== origProviderMode) payload.provider_list_mode = form.provider_list_mode;
      const origAccountMode = normalizeListMode(editing?.account_list_mode);
      if (form.account_list_mode !== origAccountMode) payload.account_list_mode = form.account_list_mode;
      const origGroupMode = normalizeListMode(editing?.routing_group_list_mode);
      if (form.routing_group_list_mode !== origGroupMode) payload.routing_group_list_mode = form.routing_group_list_mode;
      const origModelMode = normalizeListMode(editing?.model_list_mode);
      if (form.model_list_mode !== origModelMode) payload.model_list_mode = form.model_list_mode;
      // 并发上限：编辑时与原值比较（0/空 = 不限 → 原值 None 时不发）
      const maxConcurrentNum = Number(form.max_concurrent);
      const maxConcurrentChange = form.max_concurrent.trim() === ''
        ? false
        : (!Number.isFinite(maxConcurrentNum) || maxConcurrentNum < 1 || maxConcurrentNum > 10000);
      if (!editing) {
        payload.max_concurrent = form.max_concurrent.trim() ? maxConcurrentNum : null;
      } else if (maxConcurrentChange) {
        addToast(t('最大并发必须是 1-10000 的整数（0 或留空表示不限制）'), 'error');
        return;
      } else if (form.max_concurrent.trim() === ''
        ? editing.max_concurrent != null
        : maxConcurrentNum !== editing.max_concurrent) {
        payload.max_concurrent = form.max_concurrent.trim() ? maxConcurrentNum : null;
      }
      // 可清除字段按「与原值比较」决定是否提交：原来用「非空才发」，
      // 用户把白名单/额度/过期时间清空后保存，后端因字段缺省视为「不修改」，
      // 限制依然生效且界面无任何提示。
      const origModels = stringListOf(editing?.allowed_models);
      if (
        !editing
        || JSON.stringify(origModels.slice().sort()) !== JSON.stringify(allowedModels.slice().sort())
      ) {
        payload.allowed_models = allowedModels;
      }
      const origIps = stringListOf(editing?.ip_limit);
      if (
        !editing
        || JSON.stringify(origIps.slice().sort()) !== JSON.stringify(ipLimit.slice().sort())
      ) {
        // 留空=显式清除；后端 update/generate 均把 [] 归一化为 None（不限）。
        // 注意历史坑：未归一化的版本会把 [] 判成「拒绝所有 IP」。
        payload.ip_limit = ipLimit;
      }
      const expiresTs = localInputToTs(form.expires_at);
      if (editing && form.expires_at !== tsToLocalInput(editing.expires_at)) {
        // Compare the rendered input, not the rounded minute to raw seconds.
        // An unrelated name edit must not shorten the key's exact expiry.
        if (expiresTs != null || !form.expires_at.trim()) payload.expires_at = expiresTs;
      } else if (!editing && expiresTs != null) {
        payload.expires_at = expiresTs;
      }
      // 自定义密钥值（仅创建）：非空才发，留空后端随机生成（cf-ai-gw 语义）
      if (!editing && form.custom_key.trim()) {
        payload.custom_key = form.custom_key.trim();
      }
      const quotaNum = Number(form.quota_limit);
      if (form.quota_limit.trim()) {
        if (!Number.isFinite(quotaNum)) {
          // 非数字输入：finally 会复位 saving，此处提示后直接中止提交
          addToast(t('额度上限必须为数字'), 'error');
          return;
        }
        if (!editing || quotaNum !== editing.quota_limit) {
          payload.quota_limit = quotaNum === 0 ? null : quotaNum;
        }
      } else if (editing && editing.quota_limit != null) {
        // Explicit null clears; omission leaves the previous cap intact.
        payload.quota_limit = null;
      }

      // 用量限额（v3.6.1）：创建时恒发（空 = null 不限制）；编辑时仅在用户改动
      // 时发——三态语义：缺省不动 / null 清空 / 对象设置。
      const usageParsed = usageLimitFromForm(form.usage);
      if (usageParsed.error) {
        addToast(t('用量上限必须是大于 0 的整数'), 'error');
        return;
      }
      if (!editing) {
        payload.usageLimit = usageParsed.limit;
      } else {
        const before = usageLimitFromForm(usageLimitToForm(editing.usageLimit ?? null)).limit;
        const changed = JSON.stringify(before) !== JSON.stringify(usageParsed.limit);
        if (changed) payload.usageLimit = usageParsed.limit;
      }

      if (editing) {
        await api.updateToken(editing.id, payload);
        addToast(t('令牌已更新'));
      } else {
        const res = await api.addToken(payload);
        const created = (res?.data ?? {}) as unknown as GeneratedKeyState;
        // 契约：创建响应额外返回 plain_key（一次性明文），优先展示明文而非脱敏密钥
        if (created && (created.plain_key || created.key || created.api_key)) {
          setGeneratedKey({ ...created, key: String(created.plain_key || created.key || created.api_key) });
          setGeneratedCopied(false);
          setGeneratedClosing(false);
        }
        addToast(t('令牌创建成功'));
      }
      await load(viewAllRef.current);
      // 编辑保存后关闭弹窗；创建路径保持弹窗以展示一次性密钥
      if (editing) closeModal();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = (id: string | number) => {
    setConfirmState({
      title: t('删除令牌'),
      message: t('确定删除此令牌？使用该令牌的调用将立即失败。'),
      confirmText: t('删除'),
      danger: true,
      onConfirm: async () => {
        setError('');
        // FE-31：失败向上抛 —— ConfirmDialog 保留弹窗并把错误显示在框内
        //（只 setError 会让弹窗照关、错误退化成列表区文案）。
        await api.deleteToken(id);
        addToast(t('令牌已删除'));
        await load(viewAllRef.current);
      },
    });
  };

  // 批量删除（对齐渠道页批量操作栏）
  const handleBulkDelete = (): void => {
    const ids = Array.from(selected);
    if (!ids.length) return;
    setConfirmState({
      title: t('批量删除令牌'),
      message: t('确定删除选中的 {{count}} 个令牌？使用这些令牌的调用将立即失败。', { count: ids.length }),
      confirmText: t('删除'),
      danger: true,
      onConfirm: async () => {
        // 逐个删除，失败的计数反馈（原先全吞，部分失败仍报成功）
        let failed = 0;
        for (const id of ids) {
          try {
            await api.deleteToken(id);
          } catch {
            failed += 1;
          }
        }
        if (failed > 0) {
          addToast(t('已删除 {{n}} 个，{{m}} 个失败', { n: ids.length - failed, m: failed }), 'error');
        } else {
          addToast(t('已删除 {{count}} 个令牌', { count: ids.length }));
        }
        setSelected(new Set());
        await load(viewAllRef.current);
      },
    });
  };

  // 批量启停
  const handleBulkStatus = (status: 'active' | 'disabled'): void => {
    const ids = Array.from(selected);
    if (!ids.length) return;
    const disabling = status === 'disabled';
    const run = async (): Promise<void> => {
      // 逐条统计成败：原来把失败全部 `.catch(() => {})` 吞掉后无条件提示
      // 「已启用/禁用 N 个」，实际可能全失败 —— 用户会以为改成功了。
      let ok = 0;
      for (const id of ids) {
        try {
          await api.updateToken(id, { status });
          ok += 1;
        } catch {
          /* 计数后统一提示 */
        }
      }
      if (ok === ids.length) {
        addToast(disabling
          ? t('已禁用 {{count}} 个令牌', { count: ok })
          : t('已启用 {{count}} 个令牌', { count: ok }));
      } else {
        addToast(
          t('{{ok}} 个成功，{{fail}} 个失败', { ok, fail: ids.length - ok }),
          'error',
        );
      }
      setSelected(new Set());
      await load(viewAllRef.current);
    };
    if (disabling) {
      setConfirmState({
        title: t('批量禁用令牌'),
        message: t('确定禁用选中的 {{count}} 个令牌？使用这些令牌的调用将立即失败。', { count: ids.length }),
        confirmText: t('禁用'),
        danger: true,
        onConfirm: run,
      });
      return;
    }
    void run();
  };

  const handleToggleStatus = (tk: TokenItem) => {
    const disabling = !isKeyDisabled(tk);
    const newStatus = disabling ? 'disabled' : 'active';
    // 禁用令牌立即影响生产调用，需要确认；启用方向可直接执行
    if (disabling) {
      setConfirmState({
        title: t('禁用令牌'),
        message: t('确定禁用此令牌？使用该令牌的调用将立即失败。'),
        confirmText: t('禁用'),
        danger: true,
        onConfirm: async () => {
          setError('');
          // FE-31：失败向上抛，确认框保留并显示错误
          await api.updateToken(tk.id, { status: newStatus });
          addToast(t('已禁用'));
          await load(viewAllRef.current);
        },
      });
      return;
    }
    void (async () => {
      setError('');
      try {
        await api.updateToken(tk.id, { status: newStatus });
        addToast(t('已启用'));
        await load(viewAllRef.current);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
  };

  const handleResetUsed = (id: string | number) => {
    setConfirmState({
      title: t('重置已用'),
      message: t('确定重置已用额度为 0？'),
      confirmText: t('重置已用'),
      danger: false,
      onConfirm: async () => {
        setError('');
        // FE-31：失败向上抛，确认框保留并显示错误
        await api.resetTokenUsed(id);
        addToast(t('已重置已用额度'));
        await load(viewAllRef.current);
      },
    });
  };

  /** 重置用量限额台账（v3.6.1）：只清「每日/每周/每月/累计」已用量，不动额度。 */
  const handleResetUsage = (id: string | number) => {
    setConfirmState({
      title: t('重置用量'),
      message: t('确定清零该 Key 的用量统计（每日/每周/每月/累计）？额度与计费不受影响。'),
      confirmText: t('重置用量'),
      danger: false,
      onConfirm: async () => {
        setError('');
        // FE-31：失败向上抛，确认框保留并显示错误
        await api.resetTokenUsage(id);
        addToast(t('用量已清零'));
        await load(viewAllRef.current);
      },
    });
  };

  // 令牌轮换：生成新密钥，旧密钥立即失效；新密钥仅此一次展示
  const handleRotate = (tk: TokenItem) => {
    setConfirmState({
      title: t('轮换令牌密钥'),
      message: t('轮换将生成新密钥，旧密钥立即失效。确定继续？'),
      confirmText: t('轮换'),
      danger: true,
      onConfirm: async () => {
        setError('');
        // FE-31：失败向上抛，确认框保留并显示错误
        const res = await api.rotateToken(tk.id);
        const data = (res?.data ?? {}) as unknown as GeneratedKeyState;
        // 后端返回新密钥明文（plain_key / key / api_key）
        const newKey = data.plain_key || data.key || data.api_key;
        if (newKey) {
          setRotatedKey({ name: tk.name, key: String(newKey) });
        }
        // FE-04：旧明文缓存必须立即失效 —— 否则密钥列继续显示旧明文，
        // 「复制密钥」把已作废的 key 发出去（误导状态）。
        setPlainKeys((prev) => {
          if (!(tk.id in prev)) return prev;
          const next = { ...prev };
          delete next[tk.id];
          return next;
        });
        setRevealedKeys((prev) => {
          if (!(tk.id in prev)) return prev;
          const next = { ...prev };
          delete next[tk.id];
          return next;
        });
        addToast(t('令牌已轮换，请立即保存新密钥'));
        await load(viewAllRef.current);
      },
    });
  };

  // 令牌克隆（对齐 A2A v3.7.4 cloneKey）：继承全部配置、新 id 新密钥
  const handleClone = (tk: TokenItem) => {
    if (rowMenuId === tk.id) setRowMenuId(null);
    void (async () => {
      setError('');
      try {
        const res = await api.cloneToken(tk.id);
        const created = (res?.data ?? {}) as unknown as GeneratedKeyState;
        const newName = String(created.name || '').trim();
        addToast(newName ? t('已克隆为「{{name}}」', { name: newName }) : t('令牌已克隆'));
        await load(viewAllRef.current);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
  };

  // 复制到剪贴板：统一走 lib/clipboard 的 copyText（含非安全上下文
  // execCommand 降级）；返回是否成功，供「一次性明文」的未复制确认使用。
  const copyToClipboard = async (text: string): Promise<boolean> => {
    const ok = await copyText(text);
    addToast(ok ? t('已复制到剪贴板') : t('复制失败，请手动选择复制'), ok ? 'success' : 'error');
    return ok;
  };

  // 取回令牌明文：本地已有则直接用；否则请求后端（失败时提示）
  const fetchPlainKey = async (tk: TokenItem): Promise<string | null> => {
    const cached = plainKeys[tk.id] || tk.plain_key;
    if (cached) return cached;
    try {
      const res = await api.getTokenKey(tk.id);
      const key = res?.data?.plain_key || res?.data?.key;
      if (key) {
        setPlainKeys((prev) => ({ ...prev, [tk.id]: String(key) }));
        return String(key);
      }
    } catch (err) {
      addToast(err instanceof Error ? err.message : t('获取密钥失败'), 'error');
      return null;
    }
    return null;
  };

  // 复制按钮：new-api ApiKeyCell 风格 —— 复制成功后 Copy 图标短暂变绿勾
  const handleCopyKey = (tk: TokenItem): void => {
    void fetchPlainKey(tk).then(async (key) => {
      if (!key) return;
      const ok = await copyToClipboard(key);
      if (!ok) return;
      setCopiedKeyId(tk.id);
      window.setTimeout(() => setCopiedKeyId(null), 1500);
    });
  };

  // 批量编辑：逐条 PUT（三态补丁，改动项才发），逐条统计成败
  const applyBatchPatches = async (
    patches: Array<{ id: string | number; patch: Record<string, unknown> }>,
  ): Promise<{ ok: number; fail: number; firstError: string }> => {
    let ok = 0;
    let fail = 0;
    let firstError = '';
    for (const { id, patch } of patches) {
      try {
        await api.updateToken(id, patch);
        ok += 1;
      } catch (err) {
        fail += 1;
        if (!firstError) firstError = err instanceof Error ? err.message : String(err);
      }
    }
    await load(viewAllRef.current);
    return { ok, fail, firstError };
  };

  const isExpired = (tk: TokenItem): boolean => isKeyExpired(tk);

  // 相对时间（new-api ApiKeyTimestampCell：相对时间 + hover 绝对时间）
  const formatRelativeTime = (ts: number): string => {
    const diff = Date.now() - ts * 1000;
    const seconds = Math.floor(diff / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);
    if (seconds < 60) return t('刚刚');
    if (minutes < 60) return `${minutes}${t('分钟前')}`;
    if (hours < 24) return `${hours}${t('小时前')}`;
    if (days < 30) return `${days}${t('天前')}`;
    return new Date(ts * 1000).toLocaleDateString();
  };

  // 模型白名单数组（兼容字符串形式）
  const modelsOf = (tk: TokenItem): string[] => {
    if (Array.isArray(tk.allowed_models)) return tk.allowed_models;
    if (typeof tk.allowed_models === 'string' && tk.allowed_models.trim()) {
      return tk.allowed_models.split(',').map((s) => s.trim()).filter(Boolean);
    }
    return [];
  };

  /** 表单里「可用模型」的候选：勾了提供商就跟着这几家的并集走（A2A modelsByProvider 联动），
   *  没勾就退回全量可用模型——空 = 还没约束范围，此时给出全部候选才不误导。 */
  const formModelOptions = useMemo((): string[] => {
    if (!form.allowed_providers.length) return modelOptions;
    const set = new Set<string>();
    for (const p of form.allowed_providers) {
      for (const m of modelsByProvider[p] ?? []) set.add(m);
    }
    // 候选表里查不到该家（旧后端/聚合渠道无模型明细）时不收窄，避免把用户卡成空列表
    return set.size ? [...set].sort() : modelOptions;
  }, [form.allowed_providers, modelOptions, modelsByProvider]);

  // 骨架列数与 KEYS_COL_DEFS 同步（新增「提供商」列后 11 → 12，再加「并发上限」13），
  // 否则加载态的表头宽度与真实表头对不齐、出现一次跳动。
  if (loading) return <SkeletonTable columns={KEYS_COL_DEFS.length} rows={6} />;

  return (
    <div>
      <Card
        title={`${viewAll ? t('全部令牌') : t('我的令牌')} (${tokens.length})`}
        actions={
          <div className="keys-toolbar">
            <div className="keys-search">
              <Search size={16} aria-hidden="true" />
              <input
                ref={searchRef}
                autoComplete="off"
                spellCheck={false}
                aria-label={t('搜索名称、分组或脱敏密钥')}
                placeholder={t('搜索名称、分组或脱敏密钥')}
                value={search}
                onChange={(e) => { if (focusedKeyId) clearKeyFocus(); setSearch(e.target.value); setPage(1); }}
              />
              {search && (
                <button
                  type="button"
                  aria-label={t('清除搜索')}
                  onClick={() => { setSearch(''); setPage(1); searchRef.current?.focus(); }}
                >
                  <X size={15} aria-hidden="true" />
                </button>
              )}
            </div>
            {showOwnerFilter && (
              <div className="keys-search">
                <Search size={16} aria-hidden="true" />
                <input
                  aria-label={t('所属用户邮箱（精确匹配）')}
                  placeholder={t('所属用户邮箱（精确匹配）')}
                  value={ownerEmail}
                  autoComplete="off"
                  inputMode="email"
                  onChange={(event) => {
                    if (focusedKeyId) clearKeyFocus();
                    setOwnerEmail(event.target.value);
                    setPage(1);
                    setSelected(new Set());
                    setRowMenuId(null);
                  }}
                />
              </div>
            )}
            {focusedKeyId && (
              <Button variant="outline" size="sm" onClick={clearKeyFocus}>{t('清除筛选')}</Button>
            )}
            <div className="as-colset keys-colset" ref={colPanelRef} style={{ position: 'relative', display: 'inline-block' }}>
              <Tooltip label={t('列设置（显隐 / 顺序 / 对齐 / 列宽拖动）')}>
                <button
                  type="button"
                  className={`btn btn-outline btn-sm${colPanelOpen ? ' as-colset-open' : ''}`}
                  onClick={() => setColPanelOpen((v) => !v)}
                  aria-label={t('列设置')}
                >
                  <Columns3 size={14} />
                </button>
              </Tooltip>
              {colPanelOpen && (
                <TableColumnSettings
                  open
                  onClose={() => setColPanelOpen(false)}
                  defs={KEYS_COL_DEFS}
                  items={colState.items}
                  onChange={commitKeysCols}
                  onReset={resetKeysCols}
                  anchorRef={colPanelRef}
                />
              )}
            </div>
            {isAdmin() && (
              <Button variant="outline" size="sm" onClick={toggleViewAll}>
                {viewAll ? t('只看自己的') : t('查看全部用户')}
              </Button>
            )}
            <Button onClick={openCreate}>{t('+ 创建令牌')}</Button>
          </div>
        }
      >
        {error ? (
          <div className="keys-load-error">
            <div className="error-message">{error}</div>
            <Button variant="outline" size="sm" onClick={() => void load(viewAll)}>{t('重试')}</Button>
          </div>
        ) : tokens.length === 0 ? (
          <EmptyState message={t('暂无 API 令牌')} icon="🔑" action={<Button onClick={openCreate}>{t('创建第一个令牌')}</Button>} />
        ) : (
          <>
            {/* 状态分段筛选（对齐 A2A keys 页）：左侧分段按钮，右侧各档计数。
                与搜索框叠加过滤（AND）；计数对全量统计、不随筛选收缩。 */}
            <FilterDisclosure
              defaultOpen={filtersOpenByDefault}
              onResetAdvanced={() => {
                setStatusFilter('all');
                setPage(1);
              }}
              panelClassName="keys-filterbar" activeCount={Number(statusFilter !== 'all')}>
              <div className="keys-segmented" role="group" aria-label={t('按状态筛选')}>
                {([
                  { key: 'all', label: t('全部') },
                  { key: 'enabled', label: t('启用') },
                  { key: 'disabled', label: t('停用') },
                  { key: 'limited', label: t('设有限制') },
                ] as Array<{ key: KeyStatusFilter; label: string }>).map((seg) => (
                  <button
                    key={seg.key}
                    type="button"
                    className={`keys-seg${statusFilter === seg.key ? ' active' : ''}`}
                    aria-pressed={statusFilter === seg.key}
                    onClick={() => { if (focusedKeyId) clearKeyFocus(); setStatusFilter(seg.key); setPage(1); }}
                  >
                    {seg.label}
                  </button>
                ))}
              </div>
              <div className="keys-filter-counts">
                {t('全部')} {statusCounts.all} · {t('启用')} {statusCounts.enabled} · {t('停用')} {statusCounts.disabled} · {t('设有限制')} {statusCounts.limited}
              </div>
            </FilterDisclosure>

            {/* 批量操作栏（对齐渠道页） */}
            {selected.size > 0 && (
              <div className="keys-bulk">
              <span>{t('已选')} {selected.size} / {filtered.length}</span>
              <Button variant="outline" size="sm" onClick={() => setBatchEditOpen(true)}>{t('批量编辑')}</Button>
              <Button variant="outline" size="sm" onClick={() => handleBulkStatus('active')}>{t('启用')}</Button>
                <Button variant="outline" size="sm" onClick={() => handleBulkStatus('disabled')}>{t('禁用')}</Button>
                <Button variant="danger" size="sm" onClick={handleBulkDelete}>{t('删除')}</Button>
                <Button variant="outline" size="sm" onClick={() => setSelected(new Set())}>{t('取消选择')}</Button>
              </div>
            )}

            <div className="table-wrapper keys-table-wrap">
              <table className="keys-table">
                <colgroup>
                  {appliedCols.map((c) => (
                    <col key={c.key} data-col-key={c.key} style={c.width != null ? { width: `${c.width}px` } : undefined} />
                  ))}
                </colgroup>
                <thead>
                  <tr>
                    {appliedCols.map((c, idx) => {
                      const isLast = idx === appliedCols.length - 1;
                      const grip = colResize.gripProps(c.key, {
                        isLast: false,
                        locked: false,
                        defaultWidth: c.width,
                      });
                      return (
                        <th
                          key={c.key}
                          className={`col-${c.key}${c.align === 'right' ? ' ta-right' : ''}`}
                          style={c.width != null ? { width: `${c.width}px` } : undefined}
                        >
                          {c.key === 'select' ? (
                            <input
                              type="checkbox"
                              checked={allSelected}
                              onChange={toggleAll}
                              aria-label={t('全选')}
                            />
                          ) : (
                            t(KEYS_COL_DEFS.find((d) => d.key === c.key)?.label ?? c.key)
                          )}
                          {c.key !== 'select' && (
                            // 末列也有把手（对齐 A2A `.col-grip-end`：right:0 往内让，
                            // 否则 default 的 -4px 会在表格右缘顶出一条横滚）
                            <span
                              className="as-col-grip"
                              title={t('拖动调整列宽 · 双击还原')}
                              style={isLast ? { right: 0 } : undefined}
                              {...grip}
                            />
                          )}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {pageItems.map((tk, i) => {
                    const expired = isExpired(tk);
                    const disabled = isKeyDisabled(tk);
                    const models = modelsOf(tk);
                    const used = Number(tk.used_quota || 0);
                    const limit = tk.quota_limit;
                    // 额度进度（new-api Quota Cell：剩余/总量 + 进度条着色）
                    const pct = limit ? Math.max(0, Math.min(100, ((limit - used) / limit) * 100)) : null;
                    const maskShown = tk.key || '••••••••••••';
                    return (
                      <tr
                        key={tk.id}
                        ref={(el) => { rowRefs.current[i] = el; }}
                        className={`${selected.has(tk.id) ? 'selected' : ''} ${activeIndex === i ? 'kbd-active' : ''}`}
                        onMouseEnter={() => setActiveIndex(i)}
                      >
                        <td className="col-select">
                          <input
                            type="checkbox"
                            checked={selected.has(tk.id)}
                            onChange={() => toggleOne(tk.id)}
                            aria-label={t('选择')}
                          />
                        </td>
{visibleKeySet.has('name') && (
                        <td className="col-name">
                          <div className="tk-name" title={tk.name}>{tk.name}</div>
                          <div className="tk-name-scope" title={scopeLineOf(tk, accountOptions, groupOptions, (k, opts) => t(k, opts))}>
                            {scopeLineOf(tk, accountOptions, groupOptions, (k, opts) => t(k, opts))}
                          </div>
                        </td>
                        )}
{/* 归属列在「只看自己」模式下恒为本人邮箱，是纯噪声——此处仍保持渲染
    以维持表头/单元格列数对齐（表头由 appliedCols 驱动，不受 viewAll 影响）；
    仅在空值时用 — 占位，视觉上不引入新信息。 */}
{visibleKeySet.has('user') && (
                        <td className="col-user">
                          {viewAll && tk.user_email
                            ? <span className="tk-user-email" title={tk.user_email}>{tk.user_email}</span>
                            : <span className="tk-user-none">—</span>}
                        </td>
                        )}
{visibleKeySet.has('status') && (
                        <td className="col-status">
                          <span className={`tk-status-badge ${expired ? 'warn' : disabled ? 'bad' : 'ok'}`}>
                            {expired ? t('已过期') : disabled ? t('禁用') : t('启用')}
                          </span>
                        </td>
                        )}
{visibleKeySet.has('key') && (
                        <td className="col-key">
                          <div className="tk-key-cell">
                            <code
                              className={`tk-key-code${tk.status === 'active' ? '' : ' is-inactive'}`}
                              title={revealedKeys[tk.id] ? (plainKeys[tk.id] || '') : maskShown}
                            >
                              {revealedKeys[tk.id]
                                ? (plainKeys[tk.id] || tk.plain_key || t('（获取失败）'))
                                : maskShown}
                            </code>
                            <button
                              type="button"
                              className="tk-icon-btn tk-eye-btn"
                              title={revealedKeys[tk.id] ? t('隐藏密钥') : t('查看密钥')}
                              disabled={fetchingKeyId === tk.id}
                              onClick={() => {
                                if (!revealedKeys[tk.id] && !plainKeys[tk.id] && !tk.plain_key) {
                                  setFetchingKeyId(tk.id);
                                  void fetchPlainKey(tk).finally(() => setFetchingKeyId(null));
                                }
                                setRevealedKeys((prev) => ({ ...prev, [tk.id]: !prev[tk.id] }));
                              }}
                            >
                              {fetchingKeyId === tk.id
                                ? <Loader2 size={13} className="animate-spin" />
                                : (revealedKeys[tk.id] ? <EyeOff size={13} /> : <Eye size={13} />)}
                            </button>
                            <button
                              type="button"
                              className="tk-icon-btn tk-copy-btn"
                              title={copiedKeyId === tk.id ? t('已复制到剪贴板') : t('复制密钥')}
                              onClick={() => handleCopyKey(tk)}
                            >
                              {copiedKeyId === tk.id
                                ? <Check size={13} style={{ color: 'var(--success-color, #10b981)' }} />
                                : <Copy size={13} />}
                            </button>
                          </div>
                        </td>
                        )}
{visibleKeySet.has('quota') && (
                        <td className="col-quota" data-col={t('额度')}>
                          {limit ? (
                            <div className="tk-quota">
                              <div className="tk-quota-nums">
                                <QuotaAmount value={used} />
                                <span className="tk-quota-total">/ <QuotaAmount value={limit} /></span>
                              </div>
                              <div className="tk-quota-bar">
                                <div
                                  className={`tk-quota-fill ${pct !== null && pct <= 10 ? 'low' : pct !== null && pct <= 30 ? 'mid' : 'high'}`}
                                  style={{ width: `${pct ?? 0}%` }}
                                />
                              </div>
                            </div>
                          ) : (
                            <span className="tk-quota-free">
                              <QuotaAmount value={used} /> / ∞
                            </span>
                          )}
                        </td>
                        )}
{visibleKeySet.has('usage') && (
                        <td className="col-usage" data-col={t('用量限额')}>
                          {(() => {
                            const ul = tk.usageLimit;
                            const snap = tk.usage;
                            if (!ul) return <span className="tk-usage-none">{t('不限制')}</span>;
                            // 命中窗口：优先已超限窗口，否则取第一档已配置上限
                            const periodKey = (snap?.exceededPeriod as 'daily' | 'weekly' | 'monthly' | 'total' | null)
                              ?? (ul.daily ? 'daily' : ul.weekly ? 'weekly' : ul.monthly ? 'monthly' : 'total');
                            const periodLabel: Record<string, string> = {
                              daily: t('每日'), weekly: t('每周'), monthly: t('每月'), total: t('累计'),
                            };
                            const cap = ul[periodKey] ?? null;
                            const usedValue = snap
                              ? (ul.metric === 'tokens' ? snap[periodKey].tokens : snap[periodKey].requests)
                              : 0;
                            const fmt = (n: number): string => formatNumber(n, i18n.language);
                            const metricLabel = ul.metric === 'tokens' ? t('Token') : t('次');
                            return (
                              <div
                                className={`tk-usage ${snap?.exceeded ? 'tk-usage-exceeded' : ''}`}
                                title={snap?.exceededReason || `${periodLabel[periodKey]} ${metricLabel} ${fmt(usedValue)} / ${fmt(cap ?? 0)}`}
                              >
                                <span className="tk-usage-period">{periodLabel[periodKey]}</span>
                                <span className="tk-usage-nums">
                                  {fmt(usedValue)}
                                  {cap != null ? ` / ${fmt(cap)}` : ''}
                                  <span className="tk-usage-metric"> {metricLabel}</span>
                                </span>
                              </div>
                            );
                          })()}
                        </td>
                        )}
{visibleKeySet.has('concurrency') && (
                        <td className="col-concurrency" data-col={t('并发上限')}>
                          {(() => {
                            const max = tk.max_concurrent;
                            const inFlight = Number(tk.in_flight ?? 0);
                            const hasMax = typeof max === 'number' && max > 0;
                            const warn = hasMax && inFlight >= max;
                            return (
                              <span
                                className={`tk-concurrency${warn ? ' is-warn' : ''}`}
                                title={hasMax
                                  ? t('当前运行 {{cur}} / 上限 {{max}}', { cur: inFlight, max })
                                  : t('当前运行 {{cur}}（不限制并发）', { cur: inFlight })}
                              >
                                {hasMax ? `${inFlight} / ${max}` : String(inFlight)}
                              </span>
                            );
                          })()}
                        </td>
                        )}
{visibleKeySet.has('group') && (
                        <td className="col-group">
                          <span className="tk-group-badge">{tk.group || 'default'}</span>
                        </td>
                        )}
{visibleKeySet.has('providers') && (
                        <td className="col-providers">
                          {(() => {
                            const providers = stringListOf(tk.allowed_providers);
                            return providers.length === 0
                              ? <span className="tk-models-all">{t('全部')}</span>
                              : (
                                // 与模型列同一形态：前 2 个 + "+N"，title 看完整清单
                                <div className="tk-models" title={providers.join(', ')}>
                                  {providers.slice(0, 2).map((p) => (
                                    <span key={p} className="tk-model-badge tk-provider-badge">{p}</span>
                                  ))}
                                  {providers.length > 2 && (
                                    <span className="tk-model-badge tk-models-more">
                                      +{providers.length - 2}
                                    </span>
                                  )}
                                </div>
                              );
                          })()}
                        </td>
                        )}
{visibleKeySet.has('models') && (
                        <td className="col-models">
                          {models.length === 0
                            ? <span className="tk-models-all">{t('全部')}</span>
                            : (
                              // 白名单过长只显示前 2 个 + "+N"，悬停 title 看完整列表
                              <div className="tk-models" title={models.join(', ')}>
                                {models.slice(0, 2).map((m) => (
                                  <span key={m} className="tk-model-badge" style={{ color: modelBadgeColor(m), borderColor: modelBadgeColor(m) }}>
                                    {m}
                                  </span>
                                ))}
                                {models.length > 2 && (
                                  <span className="tk-model-badge tk-models-more">
                                    +{models.length - 2}
                                  </span>
                                )}
                              </div>
                            )}
                        </td>
                        )}
{visibleKeySet.has('expires') && (
                        <td className="col-expires">
                          {tk.expires_at
                            ? (
                              <span
                                title={formatDateTime(tk.expires_at, i18n.language)}
                                style={expired ? { color: 'var(--danger-text, #dc2626)' } : undefined}
                              >
                                {formatDateTime(tk.expires_at, i18n.language, { year: 'numeric', month: '2-digit', day: '2-digit' })}
                              </span>
                            )
                            : <span className="tk-never">{t('永不过期')}</span>}
                        </td>
                        )}
{visibleKeySet.has('created') && (
                        <td className="col-created">
                          {tk.created_at
                            ? (
                              <span
                                title={formatDateTime(tk.created_at, i18n.language)}
                              >
                                {formatRelativeTime(tk.created_at > 1e12 ? Math.floor(tk.created_at / 1000) : tk.created_at)}
                              </span>
                            )
                            : '—'}
                        </td>
                        )}
                        <td className="col-actions">
                          <div className="tk-actions">
                            <button
                              type="button"
                              className={`tk-icon-btn ${!disabled ? 'tk-danger-hover' : ''}`}
                              title={disabled ? t('启用') : t('禁用')}
                              onClick={() => handleToggleStatus(tk)}
                            >
                              {disabled ? <PowerOff size={15} /> : <Power size={15} />}
                            </button>
                            <button
                              type="button"
                              className="tk-icon-btn"
                              title={t('编辑令牌')}
                              onClick={() => openEdit(tk)}
                            >
                              <Pencil size={15} />
                            </button>
                            <div className="tk-row-menu">
                              <button
                                type="button"
                                className="tk-icon-btn"
                                title={t('更多操作')}
                                onClick={(e) => openRowMenu(e, tk.id)}
                              >
                                <MoreHorizontal size={15} />
                              </button>
                            </div>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* 客户端分页：页码导航 + 总数（全选/批量仍作用于过滤集，与分页前语义一致） */}
            <TablePaginationFooter
              total={filtered.length}
              page={safePage}
              totalPages={totalPages}
              size={pageSize}
              sizes={CLIENT_PAGE_SIZES}
              onSizeChange={(n) => { setPageSize(n); setPage(1); }}
              onPageChange={setPage}
            />

            {filtered.length === 0 && (focusedKeyId || search || ownerQuery || statusFilter !== 'all') && (
              <EmptyState message={t('无匹配结果')} icon="🔍" />
            )}
          </>
        )}
      </Card>

      {/* 行操作菜单（fixed 挂在 body 层级，逃出 Card/table 的 overflow 裁剪） */}
      {rowMenuId !== null && (() => {
        const tk = filtered.find((c) => c.id === rowMenuId);
        if (!tk) return null;
        return (
          <div
            className="tk-row-menu-panel tk-row-menu-fixed"
            style={{ top: rowMenuPos.top, left: rowMenuPos.left }}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            <button type="button" onClick={() => { setRowMenuId(null); handleCopyKey(tk); }}>
              <Copy size={14} />
              {t('复制密钥')}
            </button>
            <button type="button" onClick={() => { setRowMenuId(null); handleClone(tk); }}>
              <Copy size={14} />
              {t('克隆密钥')}
            </button>
            {tk.quota_limit && (
              <button type="button" onClick={() => { setRowMenuId(null); handleResetUsed(tk.id); }}>
                <RefreshCcw size={14} />
                {t('重置已用')}
              </button>
            )}
            {tk.usageLimit && (
              <button type="button" onClick={() => { setRowMenuId(null); handleResetUsage(tk.id); }}>
                <RefreshCcw size={14} />
                {t('重置用量')}
              </button>
            )}
            <button type="button" onClick={() => { setRowMenuId(null); handleRotate(tk); }}>
              <RotateCcw size={14} />
              {t('轮换')}
            </button>
            <div className="tk-row-menu-sep" />
            <button
              type="button"
              className="tk-row-menu-danger"
              onClick={() => { setRowMenuId(null); handleDelete(tk.id); }}
            >
              <Trash2 size={14} />
              {t('删除令牌')}
            </button>
          </div>
        );
      })()}

      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />

      {/* 令牌轮换后新密钥展示：一次性显示，防误触丢失（B1 P0） */}
      {rotatedKey && (
        <RotatedKeyDialog
          rotatedKey={rotatedKey}
          onClose={() => setRotatedKey(null)}
          addToast={addToast}
        />
      )}

      {batchEditOpen && selected.size > 0 ? (
        <KeyBatchEditModal
          targets={Array.from(selected).map((id) => {
            const tk = tokens.find((c) => String(c.id) === String(id));
            return { id: tk?.id ?? String(id), name: tk?.name ?? String(id) };
          })}
          providerOptions={providerOptions}
          modelOptions={modelOptions}
          onClose={() => setBatchEditOpen(false)}
          onApply={applyBatchPatches}
        />
      ) : null}

      <Modal
        open={showModal}
        onClose={() => {
          if (saving) return;
          // FE-30：一次性明文未复制前，Esc/× 先走内联确认（与 RotatedKeyDialog 口径一致）
          if (generatedKey && !editing && !generatedCopied) {
            setGeneratedClosing(true);
            return;
          }
          closeModal();
        }}
        closeOnOverlayClick={false}
        disabledClose={saving}
        size="lg"
        title={editing ? t('编辑令牌') : t('创建 API 令牌')}
        footer={generatedKey && !editing ? (
          generatedClosing ? (
            <>
              <Button variant="outline" onClick={() => setGeneratedClosing(false)}>{t('返回')}</Button>
              <Button variant="danger" onClick={closeModal}>{t('仍要关闭')}</Button>
            </>
          ) : (
            <>
              <Button variant={generatedCopied && onShowFirstRequest ? 'outline' : undefined}
                onClick={() => { if (!generatedCopied) setGeneratedClosing(true); else closeModal(); }}>
                {t('完成')}
              </Button>
              {generatedCopied && onShowFirstRequest && (
                <Button onClick={() => { closeModal(); onShowFirstRequest(); }}>{t('查看 curl 示例')}</Button>
              )}
            </>
          )
        ) : (
          <>
            <Button variant="outline" onClick={closeModal} disabled={saving}>{t('取消')}</Button>
            <Button onClick={() => { void handleSave(); }} disabled={saving}>
              {saving ? t('保存中...') : (editing ? t('保存') : t('创建'))}
            </Button>
          </>
        )}
      >
              {/* FE-03：保存失败的错误必须渲染在弹窗 body 内（列表区错误被遮罩挡住） */}
              {formError && <div className="error-message" style={{ marginBottom: 12 }}>{formError}</div>}
              {generatedKey && !editing ? (
                <div>
                  {generatedClosing ? (
                    <>
                      <div className="error-message">{t('新密钥尚未复制，关闭后需通过列表「查看密钥」再次取回。确定关闭？')}</div>
                      <p className="key-warning">{t('建议先复制并保存到安全位置。')}</p>
                    </>
                  ) : (
                    <>
                      <div className="success-message">{t('令牌创建成功！')}</div>
                      <div className="form-group">
                        <label>{t('您的 API 密钥')}</label>
                        <div className="generated-key-box">
                          <code className="generated-key">{generatedKey.key || generatedKey.api_key}</code>
                        </div>
                        <p className="key-warning">{t('请立即复制此密钥并妥善保存；关闭后仍可通过列表「查看密钥」再次取回。')}</p>
                      </div>
                      <Button
                        onClick={() => {
                          void copyToClipboard(String(generatedKey.key || generatedKey.api_key)).then((ok) => {
                            if (ok) setGeneratedCopied(true);
                          });
                        }}
                        style={{ width: '100%' }}
                      >
                        {generatedCopied ? t('已复制，可安全关闭') : t('复制到剪贴板')}
                      </Button>
                    </>
                  )}
                </div>
              ) : (
                <>
                  <Input
                    label={`${t('名称')} *`}
                    placeholder={t('例如：开发环境令牌')}
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    autoFocus
                  />
                  {!editing && (
                    <div className="form-group">
                      <label>
                        {`${t('密钥值')} ${t('(可选，留空则随机生成 sk-...)')} ${t('(至少 8 个字符)')}`}
                      </label>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <Input
                          placeholder="sk-..."
                          value={form.custom_key}
                          onChange={(e) => setForm({ ...form, custom_key: e.target.value })}
                          style={{ flex: 1 }}
                        />
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          title={t('生成随机密钥值')}
                          onClick={() => {
                            const bytes = new Uint8Array(16);
                            crypto.getRandomValues(bytes);
                            const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
                            setForm({ ...form, custom_key: `sk-${hex}` });
                          }}
                        >
                          {t('生成')}
                        </Button>
                      </div>
                    </div>
                  )}
                  {isAdmin() && (
                    <Select
                      label={t('分组')}
                      value={form.group}
                      onChange={(e) => setForm({ ...form, group: e.target.value })}
                    >
                      <option value="default">default</option>
                      {groups.filter((g) => g.name && g.name !== 'default').map((g) => (
                        <option key={g.name} value={g.name}>{g.name}</option>
                      ))}
                    </Select>
                  )}
                  {/* 提供商白名单：候选来自令牌列表响应附带的 providers 候选表
                      （后端 provider_candidates，与数据面 channel_matches_allowed_providers
                      同口径）。空 = 不限制。它比模型白名单更粗一层：模型名跨家重名时，
                      只有它能表达「只允许走这几家」。 */}
                  <div className="form-group">
                    <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span>{`${t('可用提供商')} ${t('(留空则允许全部)')}`}</span>
                      <ListModeToggle
                        value={form.provider_list_mode}
                        onChange={(next) => setForm({ ...form, provider_list_mode: next })}
                      />
                    </label>
                    <MultiSelect
                      value={form.allowed_providers}
                      onChange={(list) => setForm({ ...form, allowed_providers: list })}
                      options={providerOptions}
                      placeholder={t('留空 = 不限制')}
                      emptyHint={t(isAdmin() ? '暂无可用提供商（先添加渠道）' : '当前无可选提供商，可留空使用此账号允许的提供商。')}
                    />
                  </div>
                  {/* 模型白名单：候选来自网关可用模型（与聊天/运维页同源），
                      勾了提供商时收窄到这几家的并集；也允许自由填。
                      空 = 不限制，与 Agent2API 口径一致。 */}
                  <div className="form-group">
                    <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span>{`${t('模型白名单')} ${t('(留空则允许全部)')}`}</span>
                      <ListModeToggle
                        value={form.model_list_mode}
                        onChange={(next) => setForm({ ...form, model_list_mode: next })}
                      />
                    </label>
                    <MultiSelect
                      value={form.allowed_models
                        .split(',')
                        .map((s) => s.trim())
                        .filter(Boolean)}
                      onChange={(list) =>
                        setForm({ ...form, allowed_models: list.join(', ') })
                      }
                      options={formModelOptions}
                      placeholder={t('留空 = 不限制')}
                      emptyHint={t(isAdmin()
                        ? '暂无可用模型（先在模型管理里启用）'
                        : '当前账号暂无可选模型。模型权限以账号和密钥限制为准。')}
                    />
                  </div>
                  {/* 账号白名单（A2A v3.7.4 allowedAccounts）：候选来自令牌列表响应
                      附带的 accounts 候选表（渠道快照中带 account_id 的账号渠道），
                      支持名单/黑名单两种模式。空 = 不限制。 */}
                  <div className="form-group">
                    <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span>{`${t('可用账号')} ${t('(留空则允许全部)')}`}</span>
                      <ListModeToggle
                        value={form.account_list_mode}
                        onChange={(next) => setForm({ ...form, account_list_mode: next })}
                      />
                    </label>
                    <MultiSelect
                      value={form.allowed_accounts.map(candidateLabelToId).map((id) =>
                        accountOptions.some((a) => a.id === id) ? candidateLabel({ name: accountOptions.find((a) => a.id === id)!.name, id }) : id
                      )}
                      onChange={(list) =>
                        setForm({ ...form, allowed_accounts: list.map(candidateLabelToId) })
                      }
                      options={accountOptions.map((a) => candidateLabel(a))}
                      placeholder={t('留空 = 不限制')}
                      emptyHint={t(isAdmin() ? '暂无可用账号（先添加带账号的渠道）' : '当前无可选账号，可留空或按 id 填写。')}
                    />
                  </div>
                  {/* 路由组白名单（A2A v3.7.4 allowedRoutingGroups）：候选来自
                      令牌列表响应附带的 routingGroups 候选表（当前路由策略快照）。 */}
                  <div className="form-group">
                    <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span>{`${t('路由组')} ${t('(留空则允许全部)')}`}</span>
                      <ListModeToggle
                        value={form.routing_group_list_mode}
                        onChange={(next) => setForm({ ...form, routing_group_list_mode: next })}
                      />
                    </label>
                    <MultiSelect
                      value={form.allowed_routing_groups.map(candidateLabelToId).map((id) =>
                        groupOptions.some((g) => g.id === id) ? candidateLabel({ name: groupOptions.find((g) => g.id === id)!.name, id }) : id
                      )}
                      onChange={(list) =>
                        setForm({ ...form, allowed_routing_groups: list.map(candidateLabelToId) })
                      }
                      options={groupOptions.map((g) => candidateLabel(g))}
                      placeholder={t('留空 = 不限制')}
                      emptyHint={t('暂无自定义路由组（先在路由工作台建组）')}
                    />
                  </div>
                  <Input
                    label={`${t('过期时间')} ${t('(留空则永不过期)')}`}
                    type="datetime-local"
                    value={form.expires_at}
                    onChange={(e) => setForm({ ...form, expires_at: e.target.value })}
                  />
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
                    {[null, 1, 7, 30].map((days) => (
                      <Button
                        key={String(days)}
                        type="button"
                        size="xs"
                        variant="outline"
                        title={days == null ? t('永久有效') : t('从现在起 {{n}} 天', { n: days })}
                        onClick={() => setForm((prev) => ({
                          ...prev,
                          expires_at: days == null ? '' : tsToLocalInput(Math.floor(Date.now() / 1000) + days * 86400),
                        }))}
                      >
                        {days == null ? t('永久') : `${days} ${t('天')}`}
                      </Button>
                    ))}
                  </div>
                  <Input
                    label={`${t('额度上限')} ${t('(留空则无上限)')}`}
                    hint={t('单位：额度')}
                    type="number"
                    placeholder={t('keysPlaceholderQuotaLimit')}
                    value={form.quota_limit}
                    onChange={(e) => setForm({ ...form, quota_limit: e.target.value })}
                  />
                  {/* 并发上限（A2A v3.7.4 maxConcurrent，数据面 429 已生效）：留空或 0 = 不限制 */}
                  <div className="form-group">
                    <label>{`${t('最大并发')} ${t('(留空或 0 表示不限制)')}`}</label>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <Input
                        type="number"
                        min={0}
                        max={10000}
                        placeholder={t('不限制')}
                        value={form.max_concurrent}
                        onChange={(e) => setForm({ ...form, max_concurrent: e.target.value })}
                      />
                      <div style={{ display: 'flex', gap: 4 }}>
                        {[1, 3, 5, 10].map((n) => (
                          <Button
                            key={n}
                            type="button"
                            size="xs"
                            variant="outline"
                            title={t('并发上限 {{n}}', { n })}
                            onClick={() => setForm((prev) => ({ ...prev, max_concurrent: String(n) }))}
                          >
                            {n}
                          </Button>
                        ))}
                      </div>
                    </div>
                  </div>
                  {/* 用量限额（v3.6.1）：按 Token 或请求次数，每日/每周/每月/累计四档，
                      单位支持 个/万/亿。四项全空 = 不限制。 */}
                  <div className="form-group">
                    <label>{t('用量限额')}</label>
                    <UsageLimitEditor
                      form={form.usage}
                      onChange={(usage) => setForm({ ...form, usage })}
                    />
                  </div>
                  <Input
                    label={`${t('IP 限制')} ${t('(逗号分隔，留空则不限制)')}`}
                    placeholder={t('keysPlaceholderIpLimit')}
                    value={form.ip_limit}
                    onChange={(e) => setForm({ ...form, ip_limit: e.target.value })}
                  />
                  <Select
                    label={t('状态')}
                    value={form.status}
                    onChange={(e) => setForm({ ...form, status: e.target.value })}
                  >
                    <option value="active">{t('启用')}</option>
                    <option value="disabled">{t('禁用')}</option>
                  </Select>
                </>
              )}
      </Modal>
    </div>
  );
}

/**
 * 轻量「快速接入」卡片（密钥管理 Tab 顶部）：
 * 网关 Base URL 一键复制 + 折叠的 curl 示例 + 文档/价格入口。
 * 文档与完整文档仍是本页 Tab（?tab=docs / ?tab=api），模型价格在 /pricing。
 */
function KeysQuickAccess({ model, firstRequestJump }: { model: string; firstRequestJump: number }): JSX.Element {
  const { t } = useTranslation();
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const base = `${origin}/v1`;
  const [copyStatus, setCopyStatus] = useState<{ kind: 'base' | 'curl' | 'reply'; ok: boolean } | null>(null);
  const discovery = useRef<HTMLDetailsElement>(null);
  const firstMessage = useRef<HTMLDetailsElement>(null);
  const firstMessageSummary = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!firstRequestJump) return;
    if (discovery.current) discovery.current.open = true;
    if (firstMessage.current) firstMessage.current.open = true;
    // Wait for the creation dialog's focus restoration to finish first.
    const frame = window.requestAnimationFrame(() => firstMessageSummary.current?.focus({ preventScroll: false }));
    return () => window.cancelAnimationFrame(frame);
  }, [firstRequestJump]);
  const copyRequest = useRef(0);
  const clearCopyStatus = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    copyRequest.current += 1;
    window.clearTimeout(clearCopyStatus.current);
  }, []);
  // Model discovery makes the first request independent of this gateway's
  // model inventory. Secrets are supplied locally through an environment variable.
  const curl = `curl "${base}/models" -H "Authorization: Bearer $AIGX_API_KEY"`;
  // Quote the JSON for POSIX shells without allowing a model identifier to become shell syntax.
  const payload = JSON.stringify({ model: model || 'YOUR_MODEL_ID', messages: [{ role: 'user', content: 'Reply with OK.' }], stream: false });
  const shellPayload = "'" + payload.replace(/'/g, "'\\''") + "'";
  const reply = `curl -i "${base}/chat/completions" -H "Authorization: Bearer $AIGX_API_KEY" -H "Content-Type: application/json" --data ${shellPayload}`;
  const doCopy = async (kind: 'base' | 'curl' | 'reply', text: string): Promise<void> => {
    const request = ++copyRequest.current;
    window.clearTimeout(clearCopyStatus.current);
    setCopyStatus(null);
    const ok = await copyText(text);
    if (request !== copyRequest.current) return;
    setCopyStatus({ kind, ok });
    if (ok) clearCopyStatus.current = window.setTimeout(() => setCopyStatus(null), 1500);
  };
  return (
    <section className="keys-quick-access" aria-label={t('快速接入')}>
      <div className="kqa-row">
        <span className="kqa-label">{t('Base URL（网关地址）')}</span>
        <code className="kqa-base" title={base}>{base}</code>
        <Button variant="ghost" size="xs" onClick={() => { void doCopy('base', base); }}>
          {copyStatus?.ok && copyStatus.kind === 'base' ? <><Check size={12} /> {t('已复制')}</> : <><Copy size={12} /> {t('复制地址')}</>}
        </Button>
        <span className="kqa-spacer" />
        <Link className="kqa-link" to="/keys?tab=docs">{t('快速上手')}</Link>
        <Link className="kqa-link" to="/keys?tab=api">{t('API 参考')}</Link>
        <Link className="kqa-link" to="/pricing">{t('模型价格')}</Link>
      </div>
      <details className="kqa-curl" ref={discovery}>
        <summary>{t('查看 curl 示例')}</summary>
        <p>{t('API Key')}: <code>AIGX_API_KEY</code> · {t('可用模型')}: <code>GET /v1/models</code></p>
        <div className="kqa-curl-body">
          <pre>{curl}</pre>
          <Button variant="outline" size="xs" onClick={() => { void doCopy('curl', curl); }}>
            {copyStatus?.ok && copyStatus.kind === 'curl' ? <><Check size={12} /> {t('已复制')}</> : <><Copy size={12} /> {t('复制示例')}</>}
          </Button>
        </div>
      </details>
      <details className="kqa-curl" ref={firstMessage} open={Boolean(model) || undefined}>
        <summary ref={firstMessageSummary}>{t('发送第一条真实消息')}</summary>
        <p>{t('先用模型列表确认此密钥允许的模型，再用该模型发送消息。仅获取模型列表不算验证。')}</p>
        <p>{t('示例使用 Bash、Zsh 或 Git Bash。请在本地设置 AIGX_API_KEY，不要把密钥粘贴到聊天或截图。')}</p>
        {!model && <p>{t('先把 YOUR_MODEL_ID 替换为模型列表中的 ID。')}</p>}
        <div className="kqa-curl-body">
          <pre>{reply}</pre>
          <Button variant="outline" size="xs" onClick={() => { void doCopy('reply', reply); }}>
            {copyStatus?.ok && copyStatus.kind === 'reply' ? <><Check size={12} /> {t('已复制')}</> : <><Copy size={12} /> {t('复制消息示例')}</>}
          </Button>
        </div>
      </details>
      <div role="status">
        {copyStatus && !copyStatus.ok && (
          <p>{t('复制失败，请手动选择复制')}</p>
        )}
      </div>
    </section>
  );
}

/** Key management with stable deep links and panels kept alive after first visit. */
export default function Keys(): JSX.Element {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const [firstRequestJump, setFirstRequestJump] = useState(0);
  const requestedId = params.get('key_id') ?? '';
  const focusedKeyId = TOKEN_ID_PATTERN.test(requestedId) ? requestedId.toLowerCase() : '';
  const clearKeyFocus = () => {
    const next = new URLSearchParams(params);
    next.delete('key_id');
    setParams(next, { replace: true });
  };

  return (
    <div>
      <PageHeader
        title={t('API 密钥')}
        subtitle={t('管理密钥，查看 API 接入方式。')}
      />

      <TabPageShell<KeysTab>
        ariaLabel={t('API 密钥')}
        tabsClassName="keys-tabs"
        defaultKey="keys"
        aliases={KEYS_TAB_ALIASES}
        items={[
          { key: 'keys', label: t('密钥管理') },
          { key: 'docs', label: t('快速上手') },
          { key: 'api', label: t('API 参考') },
          { key: 'pricing', label: t('模型价格') },
        ]}
        panels={{
          keys: (
            <>
              <KeysQuickAccess model={(params.get('model') ?? '').slice(0, 256)} firstRequestJump={firstRequestJump} />
              <KeysPanel focusedKeyId={focusedKeyId} onClearKeyFocus={clearKeyFocus}
                onShowFirstRequest={() => setFirstRequestJump((n) => n + 1)} />
            </>
          ),
          docs: <KeysDocsPanel />,
          api: (
            <Suspense fallback={<div role="status"><Loading text={t('加载中…')} /></div>}>
              <DocsApiBrowser />
            </Suspense>
          ),
          pricing: (
            <Suspense fallback={<div role="status"><Loading text={t('加载中…')} /></div>}>
              <ModelPricePage embedded modelPreset={params.get('model') ?? ''} />
            </Suspense>
          ),
        }}
      />
    </div>
  );
}
