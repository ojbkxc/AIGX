/**
 * 路由 —— 页面形态对照 Agent2API v3.5.0-beta.1 的 rail 工作台：
 * 左窄栏五项（配置 / 回放 / 压缩 / 标题 / 视觉）+ 右侧内容区；
 * 能力面结合 AIGX 自己的多规则档案体系（#40）与后端 be-special /
 * be-vision / be-routing 的端点。
 *
 * ── 五项 ↔ 旧 Tabs 能力对应（不许丢功能）───────────────────────
 *  配置：旧 config 档的全部内容 —— 多规则总开关、基础策略（RoutingPanel）、
 *        分层档案（全局/模型级/路由组三态编辑 + 保存/放弃/复制 JSON）、
 *        候选与命中层预演（/routing/queue）、能力需求/指定组预演与逐字段来源
 *        （/routing/preview），**再加**两处：
 *          · 模型覆盖对比（RoutingWorkspace，/routing/workspace）
 *          · 粘滞会话（RouteSticky，旧 sticky 档，原样保留在配置视图底部）
 *  回放：旧 replay 档的 RouteReplayPanel（按请求 ID 回放 + 执行时间线），
 *        **再加**请求流向（RoutingFlow）与请求跟踪（RoutingTrace）。
 *  压缩 / 标题 / 视觉：本波新增的三个特殊路由面板（各含开关、规则表增删改、
 *        模型选择、revision 409 冲突提示）。
 *
 * ── 两条硬约束（别在实现里破坏）──────────────────────────────
 * 1. **不在这里算生效结果**：候选裁剪、命中层、覆盖对比、来源层一律取后端返回。
 * 2. **provenance 不许猜**：后端没给来源时显示「来源未知」，绝不按推算冒充。
 *
 * ── 草稿保持 ───────────────────────────────────────────────
 * 配置视图的草稿存在本组件 state（rail 切换只是显隐，不丢）；三个特殊面板
 * **首次打开后保持挂载**，仅在当前面板启用数据读取，所以切走再切回，
 * 未保存草稿仍在 —— 与 A2A 的 useSpecialEditor 口径一致。
 */
import FilterDisclosure from '../components/ui/FilterDisclosure';
import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { copyText } from '../lib/clipboard';
import { statusOf, toMillis } from '../lib/utils';
import { ROUTING_BASE_STRATEGY_ANCHOR } from '../lib/config-index';
import { useTranslation } from 'react-i18next';
import {
  Archive,
  ChevronDown,
  Eye,
  Globe,
  Heading,
  History,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  ScrollText,
  Search,
  SlidersHorizontal,
} from 'lucide-react';
import { api } from '../api';
import { useToast } from '../components/Toast';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import { Badge, Button, Loading, Modal, Switch } from '../components/ui';
const RouteReplayPanel = lazy(() => import('../components/RouteReplay'));
const RouteReplayView = lazy(() => import('../components/RouteReplay').then((m) => ({ default: m.RouteReplayView })));
import { uniqueRoutingAlias } from '../lib/routingAlias';
import RoutingChanges from '../components/routing/RoutingChanges';
import { profileChanges, sameRoutingProfiles } from '../components/routing/profileChanges';
import { RoutingConfigShell } from '../components/routing/RoutingCanvas';
import RoutingConfigView, { type RoutingConfigViewProps } from './routing/RoutingConfigView';

const RouteSticky = lazy(() => import('../components/RouteSticky'));
const RoutingPanel = lazy(() => import('../components/RoutingPanel'));
const RoutingErrorsPanel = lazy(() => import('../components/RoutingErrorsPanel'));
const CompactRoutes = lazy(() => import('../components/routing/special/CompactRoutes'));
const TitleRoutes = lazy(() => import('../components/routing/special/TitleRoutes'));
const VisionCompat = lazy(() => import('../components/routing/special/VisionCompat'));
const SpecialHits = lazy(() => import('../components/routing/special/SpecialHits'));
// v1.0.93：图片兼容（原系统设置「聊天」Tab 的 ImageCompatPanel）并入路由「特殊请求路由 → 图片兼容」
const ImageCompatPanel = lazy(() => import('../components/ImageCompatPanel'));
const PluginRouting = lazy(() => import('../components/routing/PluginRouting'));
// #7：插件路由只读一览（最近一次路由快照的逐别名候选 / 排除原因），编辑仍走 PluginRouting。
const PluginsRoutingView = lazy(() => import('./routing/PluginsRoutingView'));
const ProxyPool = lazy(() => import('./ProxyPool'));
const ParallelRequestsPanel = lazy(() => import('./routing/ParallelRequestsPanel'));
const GroupParallelDialog = lazy(() => import('./routing/GroupParallelDialog'));
import {
  EMPTY_NEEDS,
  EMPTY_SCOPE,
  ROUTING_CAPS,
  emptyProfile,
  mergeProfiles,
  profileOverrideCount,
  type RoutingGroup,
  type RoutingPolicyWithProfiles,
  type RoutingPreviewItem,
  type RoutingProfile,
  type RoutingProfiles,
  type RoutingQueueWithLayers,
} from '../types/routing-profile';
import type { RoutingQueueItem } from '../types';
import './Routing.css';
import './RoutingShell.css';
// 对齐 A2A 新增的页头工具条 / 左栏头零件（本页骨架以外的增量样式，
// 不改 pages/RoutingShell.css 的既有类）
import '../components/routing/RoutingShell.css';

/** 顶部模式分段（对齐 Agent2API：路由配置 / 请求回放） */
type RoutingMode = 'config' | 'replay' | 'plugins' | 'proxy';
const ROUTING_MODES = ['config', 'replay', 'plugins', 'proxy'] as const;

// request identifies the exact retained entry; this marker is only for the
// two no-selection views and never belongs in a copied request link.
const REPLAY_VIEW_PARAM = 'routingReplay';
function validReplayId(value: string | null): value is string {
  if (!value || value.length > 256 || value === '.' || value === '..') return false;
  return [...value].every((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127);
}

/** 配置视图左栏可切换的面板 */
type ConfigPanel = 'global' | 'errors' | 'parallel' | 'compact' | 'vision' | 'title' | 'group';
const CONFIG_PANELS: readonly ConfigPanel[] = ['global', 'errors', 'parallel', 'compact', 'vision', 'title', 'group'];
function parseConfigPanel(raw: string | null): ConfigPanel | null {
  return (CONFIG_PANELS as readonly string[]).includes(raw ?? '') ? (raw as ConfigPanel) : null;
}
/** 特殊请求路由三项（照 Agent2API SPECIAL_RAIL 的文案与顺序） */
const SPECIAL_RAIL: Array<{ key: 'compact' | 'vision' | 'title'; label: string; icon: typeof SlidersHorizontal }> = [
  { key: 'compact', label: '压缩上下文', icon: Archive },
  { key: 'vision', label: '图片兼容', icon: Eye },
  { key: 'title', label: '标题生成', icon: Heading },
];
/** 按「严格对齐 A2A」隐藏 AIGX 独有的预演 / 覆盖工作台/Flow/Trace（页面不再出现、菜单无入口）；代码保留，待后续单独清理以免本轮大删引入半死态。 */

/** 层栏选中项：`global` / `m:<模型名>` / `groups` */
type LayerSel = 'global' | 'groups' | `m:${string}`;


/** 空档案容器（后端未返回 profiles 时的本地草稿起点） */
function emptyProfiles(): RoutingProfiles {
  return { global: emptyProfile(), models: {}, groups: [] };
}

/** 稳定的空组列表引用（useMemo 依赖不能每次新建数组，否则每渲染都重算） */
const EMPTY_GROUPS: RoutingGroup[] = [];

/** 秒/毫秒自适应（<1e11 视为秒，与账号页 / 回放页同一口径） */
/** 只认有限数字（日志/在途表的字段是 unknown，不做隐式转换） */
function replayNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/**
 * 回放行的「账号 / 提供商」格文本（对齐 A2A `traceProvider` 的 `providerLabel` 优先）。
 *
 * A2A 显示 `provider · accountName`；AIGX 的请求日志只有渠道维度（`RequestLog`
 * 无 account_id），所以这一格显示 `channel_name` —— 管理员视角原样下发
 * （`api/admin/logs.rs` 的 admin 分支不剥离），名字比 `#id` 可读；
 * 没有名字才回落 `provider` → `#channel_id`。**不编造账号名。**
 */

/**
 * 回放左栏的行形状（列集照 A2A routing-request-list 的 ReplayRow 落地）。
 *
 * 数据来自 `/request-logs`：能取到 model / status_code / latency_ms / created_at /
 * channel_id / channel_name / request_id；「仅在途」档走 `/logs/inflight`
 * （同一列结构 + `running` 标记）。**取不到** A2A 的 accountId/accountName
 * （AIGX 的 RequestLog 没有账号维度，只有渠道）—— 该格显示渠道名，
 * 缺口在交付清单里点名。
 */
interface ReplayLogRow {
  /** 内部 id（回放明细端点按它查） */
  id: string;
  request_id?: string;
  model?: string;
  status_code?: number;
  latency_ms?: number;
  created_at?: number;
  channel_id?: string;
  /** A2A 行内的账号/提供商格：优先 `channel_name`，回落 `#channel_id` */
  provider?: string;
  /** 在途标记（`仅在途` 档的行）：A2A 的 `scope=running` 同一语义 */
  running?: boolean;
}

/** 时间范围档位（A2A：5 / 10 / 30 / 60 分钟，后端 flow 只接受这四档） */
const REPLAY_WINDOWS = [5, 10, 30, 60] as const;
/** 缺省窗口（「全部时间」落在 60 分钟档 —— flow 没有更长窗口；长历史走请求日志页） */
const REPLAY_DEFAULT_MINUTES = 60;
/** 每页条数（A2A 固定 30） */
const REPLAY_PAGE_SIZE = 30;

export default function Routing(): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();

  const location = useLocation();
  const navigate = useNavigate();
  const params = new URLSearchParams(location.search);
  const requestedReplay = params.get('request');
  const replayId = validReplayId(requestedReplay) ? requestedReplay : null;
  const replayViewParam = params.get(REPLAY_VIEW_PARAM);
  const tabParam = params.get('tab');
  const mode: RoutingMode = tabParam === 'plugins' ? 'plugins' : tabParam === 'proxy' ? 'proxy'
    : replayId || replayViewParam === 'latest' || replayViewParam === 'choose' || tabParam === 'replay' ? 'replay'
      : 'config';
  const [pluginVisited, setPluginVisited] = useState(mode === 'plugins');
  const [pluginReloadSeq, setPluginReloadSeq] = useState(0);
  useEffect(() => { if (mode === 'plugins') setPluginVisited(true); }, [mode]);
  const [replayDraft, setReplayDraft] = useState('');

  const writeRoutingLocation = useCallback((next: 'config' | 'latest' | 'choose' | 'request' | 'plugins' | 'proxy', id?: string, replace = false): void => {
    if (next === 'request' && !validReplayId(id ?? null)) return;
    const query = new URLSearchParams(location.search);
    query.delete('request');
    query.delete(REPLAY_VIEW_PARAM);
    if (['plugins', 'proxy'].includes(query.get('tab') ?? '')) query.delete('tab');
    if (new URLSearchParams(location.search).get('tab') === 'plugins') query.delete('model');
    if (next === 'proxy' || next === 'plugins') query.set('tab', next);
    if (next === 'request' && id) query.set('request', id);
    if (next === 'latest' || next === 'choose') query.set(REPLAY_VIEW_PARAM, next);
    const search = query.size ? `?${query.toString()}` : '';
    if (search !== location.search) navigate({ pathname: location.pathname, search, hash: location.hash }, { replace });
  }, [location.pathname, location.search, location.hash, navigate]);

  const setMode = (next: RoutingMode): void => {
    if (next !== mode) writeRoutingLocation(next === 'replay' ? 'latest' : next);
  };
  const selectReplay = (id: string): void => {
    if (id !== replayId) writeRoutingLocation('request', id);
  };
  const copyReplayLink = async (id: string): Promise<void> => {
    const link = new URL(location.pathname, window.location.origin);
    link.searchParams.set('request', id);
    const copied = await copyText(link.href);
    if (copied) addToast(t('回放链接已复制'));
    else addToast(t('复制失败，请从地址栏复制回放链接。'), 'error');
  };
  const [panel, setPanel] = useState<ConfigPanel>(() => parseConfigPanel(params.get('panel')) ?? (params.get('group') ? 'group' : 'global'));
  const [visitedPanels, setVisitedPanels] = useState<ReadonlySet<ConfigPanel>>(() => new Set());
  const [railOpen, setRailOpen] = useState(() => !window.matchMedia?.('(max-width: 900px)').matches);
  const [showGraph, setShowGraph] = useState(true);
  const [showWorkspace, setShowWorkspace] = useState(false);
  const [railSearch, setRailSearch] = useState('');
  const railContentId = useId();
  const workspaceId = useId();
  const [baseStrategyOpened, setBaseStrategyOpened] = useState(false);
  const baseStrategyRef = useRef<HTMLDetailsElement>(null);
  const [stickyOpened, setStickyOpened] = useState(false);
  const [stickyModalOpen, setStickyModalOpen] = useState(false);
  const choosePanel = (next: ConfigPanel): void => {
    setVisitedPanels((previous) => previous.has(next) ? previous : new Set([...previous, next]));
    setPanel(next);
    if (window.matchMedia?.('(max-width: 900px)').matches) setRailOpen(false);
  };
  const panelIsActive = (target: ConfigPanel): boolean => mode === 'config' && panel === target;
  // 深链参数（?tab=replay|config&panel=...&group=...&model=...&sticky=1）在 URL 变化时同步到本地选择态。
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    const p = parseConfigPanel(q.get('panel'));
    if (p) {
      setVisitedPanels((prev) => (prev.has(p) ? prev : new Set([...prev, p])));
      setPanel(p);
    }
    const g = q.get('group');
    if (g) setGroupSel(g);
    const scope = q.get('scope');
    if (scope) setLayerSel(scope === 'global' ? 'global' : `m:${scope}`);
    if (q.get('sticky') === '1') {
      setStickyOpened(true);
      setStickyModalOpen(true);
    }
  }, [location.search]);

  // A2A 跨页 CustomEvent：其他菜单派发 wb:routing-errors-open / wb:routing-parallel-open 打开对应面板。
  useEffect(() => {
    const openInConfig = (next: ConfigPanel) => () => {
      setVisitedPanels((prev) => (prev.has(next) ? prev : new Set([...prev, next])));
      setPanel(next);
      navigate({ pathname: location.pathname, search: `?tab=config&panel=${next}` }, { replace: true });
    };
    const onErrors = openInConfig('errors');
    const onParallel = openInConfig('parallel');
    window.addEventListener('wb:routing-errors-open', onErrors);
    window.addEventListener('wb:routing-parallel-open', onParallel);
    return () => {
      window.removeEventListener('wb:routing-errors-open', onErrors);
      window.removeEventListener('wb:routing-parallel-open', onParallel);
    };
  }, [location.pathname, navigate]);
  /**
   * 回放左栏「最近请求」的行（A2A routing-request-list）。
   *
   * 数据源：`GET /api/routing/flow?detail=requests`（与 A2A 同端），行字段
   * id / model / status（0 = 在途）/ ts / durationMs / channelName。窗口
   * 5/10/30/60 分钟，与 A2A 完全同口径（长历史走请求日志页）。
   */
  const [replayRows, setReplayRows] = useState<ReplayLogRow[]>([]);
  const openSpecialReplay = (requestId?: string): void => {
    if (requestId) selectReplay(requestId);
    else setMode('replay');
  };
  /** 回放左栏筛选（A2A RoutingRequestList：搜索 + 请求模型 + 时间范围 + 仅在途 + 翻页） */
  const [replaySearch, setReplaySearch] = useState('');
  const [replayModel, setReplayModel] = useState('');
  const [replayMinutes, setReplayMinutes] = useState<number>(REPLAY_DEFAULT_MINUTES);
  /** 「仅在途」：`scope=running`（进程内在途表，A2A 同端同参）。 */
  const [replayRunningOnly, setReplayRunningOnly] = useState(false);
  const [replayPage, setReplayPage] = useState(0);
  const [replayMatched, setReplayMatched] = useState(0);
  const [replayLoading, setReplayLoading] = useState(false);
  const [replayRefresh, setReplayRefresh] = useState(0);
  const [replayError, setReplayError] = useState('');
  // 模型下拉候选（A2A：`/routing/flow?detail=models` 的窗口内真实请求过的模型）
  const [replayFlowModels, setReplayFlowModels] = useState<string[]>([]);
  const [searchDraft, setSearchDraft] = useState('');
  // 回放轮询 effect 里的错误文案用 ref 取 t：把 t 放进依赖会让 effect 每次渲染重跑
  // （测试/切换语言时尤其明显），错误码 → 文案的映射在 effect 内完成。
  const replayTRef = useRef(t);
  replayTRef.current = t;
  useEffect(() => {
    if (searchDraft.trim() === replaySearch) return;
    const timer = window.setTimeout(() => {
      setReplaySearch(searchDraft.trim());
      setReplayPage(0);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchDraft, replaySearch]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [policy, setPolicy] = useState<RoutingPolicyWithProfiles | null>(null);
  /** 后端未返回 profiles（契约不符的旧版本）；正常后端恒返回空档案容器 */
  const [noProfiles, setNoProfiles] = useState(false);

  const [enabledBusy, setEnabledBusy] = useState(false);

  // 档案草稿（本页编辑，未落库）—— 存在本组件 state：rail 切换不丢
  const [profiles, setProfileDraft] = useState<RoutingProfiles | null>(null);
  const draftRevision = useRef(0);
  const setProfiles = (next: RoutingProfiles | null): void => {
    draftRevision.current += 1;
    setProfileDraft(next);
  };
  const [savedProfiles, setSavedProfiles] = useState<RoutingProfiles | null>(null);
  const [savingProfiles, setSavingProfiles] = useState(false);
  const [profileConflict, setProfileConflict] = useState(false);
  const [profileHistory, setProfileHistory] = useState<{ revision: string; available: boolean } | null>(null);
  const loadedRevision = useRef<string | undefined>(undefined);
  const mutation = useRef(false);
  /** 档案保存端点是否就绪（首次 404/405 后置 false，避免反复试错） */
  const [profilesEndpointReady, setProfilesEndpointReady] = useState(true);

  /** 错误处理、并发请求与特殊路由草稿状态；切页内区块保持已打开的编辑器。 */
  const [errorsDirty, setErrorsDirty] = useState(false);
  const [parallelDirty, setParallelDirty] = useState(false);


  /** 打开组级并发弹窗（数据来自组件内 useParallelTargetConfig，保存经它 PUT 合并）。 */
  const openParallelTarget = (target: {
    id: string;
    label: string;
    providerCount: number;
    accountCount: number;
  }): void => {
    setParallelTargetDialog({ kind: 'group', ...target });
  };
  /** 组卡片「并发请求 · 配置」的弹窗目标（A2A RoutingGroupPanel → RoutingParallelTargetDialog） */
  const [parallelTargetDialog, setParallelTargetDialog] = useState<{
    id: string;
    kind: 'model' | 'group';
    label: string;
    providerCount: number;
    accountCount: number;
  } | null>(null);
  const [compactDirty, setCompactDirty] = useState(false);
  const [titleDirty, setTitleDirty] = useState(false);
  const [visionDirty, setVisionDirty] = useState(false);
  /** rail 头「新增」按钮的落点：把焦点交给 rail 底部的模型档案输入框 */
  const addModelRef = useRef<HTMLInputElement | null>(null);

  // 层选择
  const [layerSel, setLayerSel] = useState<LayerSel>(() => {
    const scope = params.get('scope') ?? (tabParam === 'config' || params.get('panel') ? params.get('model') : null);
    if (!scope || scope === 'global') return 'global';
    return `m:${scope}`;
  });
  const [newModel, setNewModel] = useState('');
  /** rail 点中的路由组（对齐 A2A：点是条目 → 右侧只展开那一个组） */
  const [groupSel, setGroupSel] = useState(() => params.get('group') ?? '');

  // 预览：候选与命中层（走既有 /api/routing/queue）
  const [handoffModel] = useState<string | null>(() => {
    const model: unknown = location.state?.forecastModel;
    return mode === 'config' && typeof model === 'string' && validReplayId(model)
      && model.trim() === model ? model : null;
  });
  const [queueModel, setQueueModel] = useState<string | null>(handoffModel);
  const forecastInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (handoffModel) forecastInput.current?.focus();
  }, [handoffModel]);
  const [queue, setQueue] = useState<(RoutingQueueItem & RoutingQueueWithLayers) | null>(null);
  const [queueLoading, setQueueLoading] = useState(false);
  const [queueError, setQueueError] = useState('');
  const [queueResultModel, setQueueResultModel] = useState('');

  // 预览：能力需求 / 指定组（走 POST /api/routing/preview）
  const [pvModel, setPvModel] = useState('');
  const [pvGroup, setPvGroup] = useState('');
  const [pv, setPv] = useState<RoutingPreviewItem | null>(null);
  const [pvLoading, setPvLoading] = useState(false);
  /** 预览端点未就绪（404/405）—— 不谎报，直接告知 */
  const [pvNotReady, setPvNotReady] = useState(false);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async (): Promise<void> => {
    const revision = draftRevision.current;
    setLoading(true);
    setError('');
    try {
      const res = await api.getRoutingPolicy();
      if (!mounted.current || !res?.data) return;
      const p = res.data;
      const saved = p.profiles ?? emptyProfiles();
      // Edits made during a refresh still belong to the previous baseline.
      if (draftRevision.current !== revision && loadedRevision.current !== p.revision) {
        setProfileConflict(true);
        return;
      }
      loadedRevision.current = p.revision;
      setPolicy(p);
      setSavedProfiles(saved);
      setNoProfiles(!p.profiles);
      setProfileConflict(false);
      setProfilesEndpointReady(true);
      if (draftRevision.current === revision) setProfileDraft(saved);
      setQueue(null);
      setPv(null);
    } catch (err) {
      if (!mounted.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, []);

  const policyLoadStarted = useRef(false);
  useEffect(() => {
    // Replay gets its labels from the captured request, not the live editor.
    // Comparing with the current model is a separate, explicit read.
    if (mode !== 'config' || policyLoadStarted.current) return;
    policyLoadStarted.current = true;
    void load();
  }, [load, mode]);

  const policyRevision = policy?.revision;
  const historyProbe = useRef<{ revision: string } | null>(null);
  useEffect(() => {
    if (mode !== 'config' || !policyRevision || profileConflict
      || profileHistory?.revision === policyRevision
      || historyProbe.current?.revision === policyRevision) return;
    const probe = { revision: policyRevision };
    historyProbe.current = probe;
    // A read explicitly started in config can finish offscreen. Reuse it on
    // return; never let an old revision update the current rollback control.
    void api.getRoutingProfilesHistory().then((res) => {
      if (mounted.current && historyProbe.current === probe && loadedRevision.current === policyRevision
        && res.success && res.data?.revision === policyRevision) {
        setProfileHistory({ revision: policyRevision, available: Boolean(res.data.previous) });
      }
    }).catch(() => { /* Ordinary saves do not depend on history. */ }).finally(() => {
      if (historyProbe.current === probe) historyProbe.current = null;
    });
  }, [mode, policyRevision, profileConflict, profileHistory?.revision]);

  /**
   * 回放左栏（对齐 A2A `routing-request-list.tsx`）：`GET /api/routing/flow`
   * `detail=requests`（请求行）/ `detail=models`（模型候选）。窗口取 5/10/30/60 分钟
   * （A2A 同档）；`仅在途` = `scope=running`（进程内在途表），与 A2A 同端同参。
   *
   * 轮询：列表 3s 静默刷新，失败保留上次结果（A2A 同口径）；筛选/翻页变化立即
   * 拉一次；`replayRefresh` 是手动「刷新」的触发器。后端 `search` 过滤 ID /
   * 请求号 / 模型 / 渠道名 / 客户端 / 供应商。
   */
  useEffect(() => {
    if (mode !== 'replay') return undefined;
    let alive = true;
    let controller = new AbortController();
    let timer = 0;
    let pending = false;
    let needsVisibleRead = false;
    const minutes = replayMinutes > 0 ? replayMinutes : REPLAY_DEFAULT_MINUTES;
    const scope = replayRunningOnly ? 'running' : 'window';
    const read = async (silent: boolean): Promise<void> => {
      if (pending) return;
      pending = true;
      if (!silent) setReplayLoading(true);
      try {
        const res = await api.getRoutingFlow({
          minutes,
          scope,
          detail: 'requests',
          offset: replayPage * REPLAY_PAGE_SIZE,
          limit: REPLAY_PAGE_SIZE,
          model: replayModel || undefined,
          search: replaySearch || undefined,
        });
        if (!alive || document.hidden) {
          needsVisibleRead = true;
          return;
        }
        needsVisibleRead = false;
        if (res?.success !== true || !res.data) throw new Error('flow-incomplete');
        const data = res.data;
        if (data.available === false) throw new Error('flow-unavailable');
        const entries = Array.isArray(data.entries) ? data.entries : [];
        const rows: ReplayLogRow[] = entries
          .map((raw) => {
            const row = raw as unknown as Record<string, unknown>;
            const status = replayNum(row.status);
            const tsMs = replayNum(row.ts);
            return {
              id: String(row.id ?? ''),
              request_id: typeof row.requestId === 'string' ? row.requestId : undefined,
              model: typeof row.model === 'string' ? row.model : undefined,
              // status 0 = 在途/未定论（与 flow 行同口径，不当作失败）
              status_code: status,
              latency_ms: replayNum(row.durationMs),
              // flow 行 ts 是毫秒；toMillis 自适应（<1e11 视为秒）
              created_at: tsMs,
              channel_id: row.channelId != null ? String(row.channelId) : undefined,
              provider: row.channelName != null && String(row.channelName).trim()
                ? String(row.channelName)
                : (row.providerLabel != null ? String(row.providerLabel) : (row.provider != null ? String(row.provider) : undefined)),
              // 在途判定：running scope 的行，或后端标了 phase=running（status 0 也可能是「未记录」的旧日志）
              running: scope === 'running' || row.phase === 'running',
            };
          })
          .filter((row) => row.id);
        const matched = typeof data.matched === 'number' ? data.matched : rows.length;
        const lastOffset = Math.max(0, Math.ceil(matched / REPLAY_PAGE_SIZE) - 1) * REPLAY_PAGE_SIZE;
        if (replayPage * REPLAY_PAGE_SIZE > lastOffset) {
          setReplayPage(lastOffset / REPLAY_PAGE_SIZE);
          return;
        }
        setReplayRows(rows);
        setReplayMatched(matched);
        setReplayError('');
      } catch (err) {
        if (alive && !document.hidden) {
          needsVisibleRead = false;
          // 轮询失败保留上次结果，只在手动/首拉时显示错误
          if (!silent) {
            const message = err instanceof Error ? err.message : String(err);
            const tr = replayTRef.current;
            setReplayError(
              message === 'flow-incomplete' ? tr('流向接口返回了不完整的数据')
                : message === 'flow-unavailable' ? tr('请求记录数据库不可用')
                  : message,
            );
          }
        } else {
          needsVisibleRead = true;
        }
      } finally {
        pending = false;
        if (alive && !document.hidden) {
          setReplayLoading(false);
          timer = window.setTimeout(() => {
            // 隐藏页不轮询（A2A 同口径：interval 回调里先判 hidden）；恢复可见时
            // visibilitychange 会补拉一次并重新排下一拍。
            if (document.hidden) needsVisibleRead = true;
            else void read(true);
          }, 3000);
        }
      }
    };
    const readModels = async (): Promise<void> => {
      try {
        const res = await api.getRoutingFlow({ minutes, scope, detail: 'models' });
        if (!alive || res?.success !== true) return;
        const models = Array.isArray(res.data?.models) ? res.data.models.filter((m): m is string => typeof m === 'string') : [];
        setReplayFlowModels(models);
      } catch { /* 候选清单失败不影响列表，保留上次结果 */ }
    };
    const onVisibility = (): void => {
      window.clearTimeout(timer);
      if (!document.hidden && needsVisibleRead) {
        controller = new AbortController();
        void read(false);
      }
    };
    void read(false);
    void readModels();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      alive = false;
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [mode, replayPage, replaySearch, replayModel, replayMinutes, replayRunningOnly, replayRefresh]);

  /**
   * 进入回放模式后自动选中最新一条（对齐 A2A `routing-request-list.tsx`：
   * `!selectedKey && entries.length → onOpenRequest(entries[0])`）。
   */
  useEffect(() => {
    // Auto-selection replaces the placeholder entry; Back then returns to
    // the previous actual destination rather than immediately re-opening it.
    if (mode !== 'replay' || replayViewParam !== 'latest' || replayId || replayLoading) return;
    const first = replayRows.find((row) => validReplayId(row.id));
    if (first) writeRoutingLocation('request', first.id, true);
  }, [mode, replayId, replayViewParam, replayLoading, replayRows, writeRoutingLocation]);


  /** 总开关：PUT /api/routing 是读-改-写，只传 enabled 不碰其他字段 */
  const toggleEnabled = async (next: boolean): Promise<void> => {
    const expected = loadedRevision.current;
    if (!expected || profileConflict || mutation.current || loading) return;
    mutation.current = true;
    setEnabledBusy(true);
    try {
      const res = await api.saveRoutingEnabled(next, expected);
      if (!mounted.current || !res.success || !res.data) return;
      const saved = res.data;
      const sameBaseline = Boolean(saved.revision) && sameRoutingProfiles(savedProfiles, saved.profiles);
      if (sameBaseline) loadedRevision.current = saved.revision;
      else setProfileConflict(true);
      setPolicy((current) => current ? {
        ...current, enabled: saved.enabled ?? next,
        revision: sameBaseline ? saved.revision : current.revision,
      } : current);
      setQueue(null);
      setPv(null);
      addToast(next ? t('多规则已启用：下一请求即按档案选路') : t('多规则已关闭：档案全部短路，行为与旧版一致'));
    } catch (err) {
      if (!mounted.current) return;
      if (statusOf(err) === 409) setProfileConflict(true);
      else addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      mutation.current = false;
      if (mounted.current) setEnabledBusy(false);
    }
  };

  const changes = useMemo(() => profiles && savedProfiles ? profileChanges(savedProfiles, profiles) : null, [profiles, savedProfiles]);
  const dirty = Boolean(changes && (changes.rows.length || changes.groupOrder));

  const groupIds = useMemo(() => (profiles?.groups ?? []).map((g) => g.id), [profiles]);

  /**
   * 「内置默认」档案：值是后端 `resolve_profile` 的**基座**。
   * strategy / sticky 取自基础策略现值（后端基座就是 policy 的值，不是枚举默认）。
   * 仅用于「继承会得到什么」的提示，不是判定口径。
   */
  const baseProfile: RoutingProfile = useMemo(
    () => ({
      scope: { ...EMPTY_SCOPE },
      strategy: policy?.strategy ?? 'weighted',
      sticky: policy?.sticky ?? 'auto',
      priority: policy?.priority ?? 'sticky',
      needs: { ...EMPTY_NEEDS },
      sort_rules: [],
      default_group: null,
    }),
    [policy?.strategy, policy?.sticky, policy?.priority],
  );

  const modelNames = useMemo(
    () => Object.keys(profiles?.models ?? {}).sort((a, b) => a.localeCompare(b)),
    [profiles],
  );

  /** rail 条目总数（对齐 A2A RoutingRail：2 个默认规则项 + 特殊三项 + 模型 + 路由组） */
  const railItemCount = 3 + SPECIAL_RAIL.length + modelNames.length + (profiles?.groups.length ?? 0);

  const railQuery = railSearch.trim().toLocaleLowerCase();
  const visibleModels = modelNames.filter((name) => name.toLocaleLowerCase().includes(railQuery));
  const visibleGroups = (profiles?.groups ?? EMPTY_GROUPS).filter((group) =>
    [group.name, group.id, group.model].some((value) => value?.toLocaleLowerCase().includes(railQuery)));
  const focusAddModel = (): void => {
    if (railOpen) {
      addModelRef.current?.focus();
      return;
    }
    setRailOpen(true);
    window.requestAnimationFrame(() => addModelRef.current?.focus());
  };

  /**
   * 回放左栏的筛选候选：只取这一页里出现过的模型（A2A 的候选清单同样是
   * 「窗口内请求过的模型」，没出现过的不列出）。过滤本身在服务端做。
   */
  const replayModels = useMemo(() => {
    const seen = new Set<string>(replayFlowModels);
    // Keep the active selection visible even when the window has no row for it.
    if (replayModel) seen.add(replayModel);
    return [...seen].sort((a, b) => a.localeCompare(b));
  }, [replayFlowModels, replayModel]);

  /** 翻页：A2A 是 30 条一页 + 上一页/下一页 + 「n / m」 */
  const replayPages = Math.max(1, Math.ceil(replayMatched / REPLAY_PAGE_SIZE));
  const replayCanPrev = replayPage > 0 && !replayLoading;
  const replayCanNext = !replayLoading && (replayPage + 1) * REPLAY_PAGE_SIZE < replayMatched;

  /** 页头黄标计数：档案草稿 + 错误处理 + 并发请求 + 特殊路由草稿。 */
  const dirtyCount =
    (dirty ? 1 : 0) +
    (errorsDirty ? 1 : 0) +
    (parallelDirty ? 1 : 0) +
    (compactDirty ? 1 : 0) +
    (titleDirty ? 1 : 0) +
    (visionDirty ? 1 : 0);

  /**
   * 回放只重读请求列表和已选详情；配置重读只替换路由档案，不触碰其他编辑器。
   * 弹窗用本页既有的 ConfirmDialog 实例，不另起一套。
   */
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const reloadWithConfirm = (): void => {
    if (mode === 'replay') {
      setReplayRefresh((revision) => revision + 1);
      return;
    }
    if (!dirty) {
      void load();
      return;
    }
    setConfirmState({
      title: t('重新读取配置'),
      message: t('重新读取会丢弃未保存的路由档案修改。确认重新读取？'),
      confirmText: t('重新读取'),
      danger: true,
      onConfirm: () => {
        void load();
      },
    });
  };

  /**
   * 左栏逐条目的「有未保存修改」（对齐 A2A RoutingRail 的 dirtyDot(per item)：
   * 全局默认 / 每个模型档案 / 每个路由组各自一枚黄点，而不是整栏一枚）。
   * 判据是「该层档案与已保存值不同」—— 与整体 dirty 同一把尺，只是分到层。
   */
  const sameLayer = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const globalDirty = Boolean(profiles && savedProfiles && !sameLayer(profiles.global, savedProfiles.global));
  const modelLayerDirty = (name: string): boolean =>
    Boolean(profiles && savedProfiles && !sameLayer(profiles.models[name], savedProfiles.models[name]));
  const savedGroupById = useMemo(
    () => new Map(savedProfiles?.groups.map((group) => [group.id, group] as const)),
    [savedProfiles?.groups],
  );

  /** 对齐 A2A RoutingStickyDialog：点击「会话粘滞」在弹窗内管理，不打断当前工作区。 */
  const scrollToSticky = (): void => {
    setStickyOpened(true);
    setStickyModalOpen(true);
  };

  const openBaseStrategy = useCallback((): void => {
    setPanel('global');
    setLayerSel('global');
    setBaseStrategyOpened(true);
    window.requestAnimationFrame(() => {
      if (!baseStrategyRef.current) return;
      baseStrategyRef.current.open = true;
      baseStrategyRef.current.querySelector('summary')?.focus({ preventScroll: true });
      baseStrategyRef.current.scrollIntoView?.({ block: 'start' });
    });
  }, []);

  useEffect(() => {
    // The routing workspace is not mounted while its initial policy is loading.
    if (!loading && mode === 'config' && location.hash === `#${ROUTING_BASE_STRATEGY_ANCHOR}`) openBaseStrategy();
  }, [loading, location.key, location.hash, mode, openBaseStrategy]);

  const onBaseStrategySaved = (saved: RoutingPolicyWithProfiles): void => {
    const sameBaseline = Boolean(saved.revision) && !mutation.current && !loading
      && sameRoutingProfiles(savedProfiles, saved.profiles);
    // A base save must not certify profile drafts from a different snapshot.
    if (sameBaseline) loadedRevision.current = saved.revision;
    else setProfileConflict(true);
    setPolicy((current) => current ? {
      ...current,
      revision: sameBaseline ? saved.revision : current.revision,
      strategy: saved.strategy,
      sticky: saved.sticky,
      priority: saved.priority,
      breaker: saved.breaker,
      scheduler_weights: saved.scheduler_weights,
      provider_prefixed_models: saved.provider_prefixed_models,
    } : current);
  };

  /**
   * 策略 / 粘滞的人话标签（对齐 A2A routing-ui 的 strategyLabel / stickyLabel 职责）。
   * 取值用 AIGX 自己的策略枚举，但**文案与 A2A 同义同词**：`session` 在 A2A 叫
   * 「会话内」，本仓的 6h 窗口是同一档位的不同时长参数，故用同一个词，
   * 时长差异靠 tooltip / 说明表达，不靠换名字（换名字等于同一概念两种叫法）。
   */
  const strategyText = (s: string | null | undefined): string => {
    switch (s) {
      case 'weighted': return t('加权随机');
      case 'round_robin': return t('组内轮询');
      case 'ranked': return t('多因子调度');
      case 'order': return t('顺序优先');
      case 'provider': return t('家内轮询');
      default: return s ? s : t('未记录');
    }
  };
  const stickyText = (s: string | null | undefined): string => {
    switch (s) {
      case 'auto': return t('自动');
      case 'session': return t('会话内');
      case 'turn': return t('每轮');
      case 'off': return t('关闭');
      default: return s ? s : t('未记录');
    }
  };

  const modelKey = layerSel.startsWith('m:') ? layerSel.slice(2) : null;

  /** 当前选中层要编辑的档案 */
  const currentProfile: RoutingProfile | null = useMemo(() => {
    if (!profiles) return null;
    if (layerSel === 'global') return profiles.global;
    if (modelKey != null) return profiles.models[modelKey] ?? emptyProfile();
    return null;
  }, [profiles, layerSel, modelKey]);

  /** 下层合并结果：全局层之下是内置默认；模型级之下是「内置默认 + global」 */
  const inheritedProfile: RoutingProfile = useMemo(() => {
    if (layerSel === 'global' || !profiles) return baseProfile;
    return mergeProfiles(baseProfile, profiles.global);
  }, [layerSel, profiles, baseProfile]);

  /* ── 配置画布（对齐 A2A RoutingConfigShell / RoutingCanvasLayout）────────
   * 点阵底 + SVG 连线只用于「账号路由」这两块（全局/模型级层、路由组）；
   * 特殊请求路由与错误处理走 plain —— 去点阵、不画线，与 A2A
   * `RoutingConfigShell({ plain })` 同名同语义。
   *
   * 画布上的「连通」不是装饰：判据是本层**真的**引用了哪个组
   * （全局/模型级的 `default_group`，或正在编辑的那个组）。
   * 在途接口无法归因到实际组或槽位，因此仅显示正式流量总数。 */
  const canvasActive = mode === 'config' && (panel === 'global' || panel === 'group');
  const groupList = profiles?.groups ?? EMPTY_GROUPS;
  const activeGroupId = panel === 'group' ? groupSel || null : null;
  const activeGroup = activeGroupId
    ? groupList.find((g) => g.id === activeGroupId) ?? null
    : null;

  /* ── 当前生效配置 / 主备候选（只读已保存快照；草稿不冒充生效） ── */
  const priorityText = (p: string | null | undefined): string =>
    p === 'consumption' ? t('消耗顺序 > 会话粘滞') : t('会话粘滞 > 消耗顺序');
  const savedGlobal = savedProfiles?.global;
  const savedModel = modelKey != null ? savedProfiles?.models?.[modelKey] : undefined;
  const savedActiveGroup = activeGroupId
    ? savedProfiles?.groups?.find((g) => g.id === activeGroupId)
    : undefined;
  const scopeTitle = layerSel === 'groups'
    ? (savedActiveGroup?.name || savedActiveGroup?.id || activeGroup?.name || activeGroup?.id || t('路由组'))
    : layerSel === 'global' ? t('全局默认') : (modelKey ?? t('全局默认'));
  const effectiveStrategy = layerSel === 'groups'
    ? (savedActiveGroup?.strategy ?? savedGlobal?.strategy ?? policy?.strategy)
    : layerSel === 'global'
      ? (savedGlobal?.strategy ?? policy?.strategy)
      : (savedModel?.strategy ?? savedGlobal?.strategy ?? policy?.strategy);
  const effectiveSticky = layerSel === 'groups'
    ? (savedActiveGroup?.sticky ?? savedGlobal?.sticky ?? policy?.sticky)
    : layerSel === 'global'
      ? (savedGlobal?.sticky ?? policy?.sticky)
      : (savedModel?.sticky ?? savedGlobal?.sticky ?? policy?.sticky);
  const effectivePriority = layerSel === 'groups'
    ? (savedActiveGroup?.priority ?? savedGlobal?.priority ?? policy?.priority)
    : layerSel === 'global'
      ? (savedGlobal?.priority ?? policy?.priority)
      : (savedModel?.priority ?? savedGlobal?.priority ?? policy?.priority);

  /** 页头那行状态摘要（按当前选中作用域回显已保存生效值，不用全局策略冒充组策略） */
  const policyLine = ((): string => {
    if (mode === 'replay') return t('历史只读，不影响当前配置');
    if (panel === 'errors') return t('全局错误规则 · 所有路由共用');
    if (panel === 'compact' || panel === 'vision' || panel === 'title') {
      return t('特殊请求路由 · 只改写模型，不改变渠道选择规则');
    }
    if (panel === 'parallel') return t('并发请求 · 按目标覆盖发车策略');
    if (panel === 'group') {
      return `${activeGroup?.name || groupSel || t('路由组')} · ${strategyText(effectiveStrategy)} · ${t('粘滞')} ${stickyText(effectiveSticky)}`;
    }
    if (modelKey) {
      return `${t('模型')} ${modelKey} · ${strategyText(effectiveStrategy)} · ${t('粘滞')} ${stickyText(effectiveSticky)}`;
    }
    return `${t('已保存基础策略')} · ${strategyText(effectiveStrategy)} · ${t('粘滞')} ${stickyText(effectiveSticky)}`;
  })();
  const referencedGroupId = layerSel === 'groups'
    ? (savedActiveGroup?.id ?? '')
    : layerSel === 'global'
      ? (savedGlobal?.default_group ?? '')
      : (savedModel?.default_group ?? savedGlobal?.default_group ?? '');
  const referencedGroup = referencedGroupId
    ? savedProfiles?.groups?.find((g) => g.id === referencedGroupId)
    : undefined;
  const referencedFromInherit = layerSel !== 'groups' && layerSel !== 'global'
    && !savedModel?.default_group && Boolean(savedGlobal?.default_group);
  const currentLayerDirty = layerSel === 'groups'
    ? Boolean(activeGroupId && !sameLayer(activeGroup, savedActiveGroup))
    : layerSel === 'global'
      ? globalDirty
      : modelKey != null ? modelLayerDirty(modelKey) : false;

  const patchGroupList = (next: RoutingGroup[]): void => {
    if (!profiles) return;
    // 草稿阶段同步清掉已删组的 default_group 悬空引用（与后端整份 PUT 清理口径一致）。
    const ids = new Set(next.map((g) => g.id));
    const cleanRef = (p: RoutingProfile): RoutingProfile =>
      p.default_group && !ids.has(p.default_group) ? { ...p, default_group: null } : p;
    setProfiles({
      ...profiles,
      groups: next,
      global: cleanRef(profiles.global),
      models: Object.fromEntries(Object.entries(profiles.models).map(([k, p]) => [k, cleanRef(p)])),
    });
  };

  // 未保存档案草稿离页提醒（对齐 A2A routing-editor-state 的 beforeunload 守卫）。
  useEffect(() => {
    if (!dirty) return undefined;
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  const setModelProfile = (name: string, next: RoutingProfile): void => {
    if (!profiles) return;
    setProfiles({ ...profiles, models: { ...profiles.models, [name]: next } });
  };

  const addModel = (): void => {
    const name = newModel.trim();
    if (!profiles || !name) return;
    if (profiles.models[name]) {
      addToast(t('该模型名已存在档案'), 'error');
      return;
    }
    if (modelNames.length >= ROUTING_CAPS.MAX_MODELS) {
      addToast(t('模型档案数已达上限 {{cap}}', { cap: ROUTING_CAPS.MAX_MODELS }), 'error');
      return;
    }
    setProfiles({ ...profiles, models: { ...profiles.models, [name]: emptyProfile() } });
    setNewModel('');
    setRailSearch('');
    setLayerSel(`m:${name}`);
  };

  const removeModel = (name: string): void => {
    if (!profiles) return;
    const next = { ...profiles.models };
    delete next[name];
    setProfiles({ ...profiles, models: next });
    setLayerSel('global');
  };

  const applyProfileWrite = async (
    expected: string,
    draftVersion: number,
    write: () => ReturnType<typeof api.saveRoutingProfiles>,
    done: string,
    isRestore = false,
  ): Promise<void> => {
    if (mutation.current || loadedRevision.current !== expected || draftRevision.current !== draftVersion) {
      addToast(t('档案或草稿已有变化，请重新检查后再试。'), 'error');
      return;
    }
    mutation.current = true;
    setSavingProfiles(true);
    try {
      const response = await write();
      if (!mounted.current) return;
      const saved = response.data;
      if (!response.success || !saved?.revision || !saved.profiles) {
        setProfileConflict(true);
        return;
      }
      if (isRestore && draftRevision.current !== draftVersion) {
        // A draft edited while the restore was in flight still describes the old version.
        setProfileConflict(true);
        addToast(done);
        return;
      }
      loadedRevision.current = saved.revision;
      setSavedProfiles(saved.profiles);
      setPolicy((current) => current ? { ...current, enabled: saved.enabled, profiles: saved.profiles, revision: saved.revision } : current);
      if (draftRevision.current === draftVersion) setProfileDraft(saved.profiles);
      setQueue(null);
      setPv(null);
      addToast(done);
    } catch (err) {
      if (!mounted.current) return;
      const st = statusOf(err);
      if (st === 409) {
        setProfileConflict(true);
      } else if (!isRestore && (st === 404 || st === 405)) {
        setProfilesEndpointReady(false);
        addToast(t('档案保存端点尚未就绪（404/405）：本次修改只在本页，未写入服务端'), 'error');
      } else {
        addToast(err instanceof Error ? err.message : String(err), 'error');
      }
    } finally {
      mutation.current = false;
      if (mounted.current) setSavingProfiles(false);
    }
  };

  const saveProfiles = (): void => {
    const expected = loadedRevision.current;
    const submitted = profiles;
    if (!expected || !submitted || !savedProfiles || !changes || !dirty || profileConflict || loading || mutation.current) return;
    const draftVersion = draftRevision.current;
    const commit = () => applyProfileWrite(expected, draftVersion, () => api.saveRoutingProfiles(submitted, expected), t('路由档案已保存（下一请求即生效）'));
    if (!changes.needsConfirm) {
      void commit();
      return;
    }
    setConfirmState({
      title: t('确认保存有影响的路由变更'),
      message: <RoutingChanges before={savedProfiles} after={submitted} />,
      confirmText: t('确认保存档案'),
      onConfirm: commit,
    });
  };

  const reviewRollback = async (): Promise<void> => {
    const expected = loadedRevision.current;
    if (!expected || !savedProfiles || dirty || profileConflict || loading || mutation.current) return;
    const draftVersion = draftRevision.current;
    mutation.current = true;
    setSavingProfiles(true);
    try {
      const res = await api.getRoutingProfilesHistory();
      if (!mounted.current) return;
      if (!res.success || !res.data) {
        addToast(t('无法读取上一版路由档案。'), 'error');
        return;
      }
      if (res.data.revision !== expected) {
        setProfileConflict(true);
        return;
      }
      const previous = res.data.previous;
      if (!previous) {
        setProfileHistory({ revision: expected, available: false });
        return;
      }
      if (loadedRevision.current !== expected || draftRevision.current !== draftVersion) {
        addToast(t('档案或草稿已有变化，请重新检查后再试。'), 'error');
        return;
      }
      setConfirmState({
        title: t('回滚到上一版档案？'),
        message: <><p>{t('只还原路由档案，不改变总开关或基础策略。')}</p><RoutingChanges before={savedProfiles} after={previous.profiles} /></>,
        confirmText: t('确认回滚档案'),
        danger: true,
        onConfirm: () => applyProfileWrite(expected, draftVersion, () => api.restoreRoutingProfiles(expected, previous.revision), t('已回滚到上一版路由档案。'), true),
      });
    } catch (err) {
      if (mounted.current) addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      mutation.current = false;
      if (mounted.current) setSavingProfiles(false);
    }
  };

  const copyJson = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(profiles, null, 2));
      addToast(t('档案 JSON 已复制到剪贴板'));
    } catch {
      addToast(t('复制失败：浏览器未授权剪贴板'), 'error');
    }
  };

  /** 候选与命中层：复用网页版预演端点（服务端只读代表顺序，不在界面复算） */
  const loadQueue = async (): Promise<void> => {
    const m = (queueModel ?? modelKey ?? '').trim();
    if (!m || queueLoading || savingProfiles || enabledBusy || loading) return;
    setQueueLoading(true);
    setQueue(null);
    setQueueError('');
    try {
      const res = await api.getRoutingQueue(m);
      if (mounted.current) {
        setQueue(res?.data ?? null);
        setQueueResultModel(m);
        if (!res?.data) setQueueError(t('未返回候选预演。'));
      }
    } catch (err) {
      if (mounted.current) setQueueError(statusOf(err) === 404 || statusOf(err) === 405
        ? t('当前服务不支持候选预演。')
        : t('无法读取候选预演，请重试。'));
    } finally {
      if (mounted.current) setQueueLoading(false);
    }
  };

  /** 指定组与逐字段来源预演：POST /api/routing/preview（支持草稿 overlay 与模拟首选失败） */
  const runPreview = async (opts?: { failFirst?: boolean; useDraft?: boolean }): Promise<void> => {
    const m = pvModel.trim();
    if (!m || pvLoading || savingProfiles || enabledBusy || loading) return;
    setPv(null);
    setPvLoading(true);
    try {
      const draftGroup = opts?.useDraft && profiles && pvGroup.trim()
        ? profiles.groups.find((g) => g.id === pvGroup.trim())
        : undefined;
      const draftProfile = opts?.useDraft && currentProfile && layerSel !== 'groups'
        ? currentProfile
        : undefined;
      const res = await api.previewRouting({
        model: m,
        needs: { ...(draftProfile?.needs ?? currentProfile?.needs ?? EMPTY_NEEDS) },
        group_id: draftGroup ? draftGroup.id : (pvGroup.trim() || null),
        ...(draftGroup ? { group: draftGroup } : {}),
        ...(draftProfile
          ? { profile: draftProfile, profile_scope: (layerSel === 'global' ? 'global' : 'model') as 'global' | 'model' }
          : {}),
        ...(opts?.failFirst ? { fail_first: true } : {}),
      });
      setPv(res?.data ?? null);
      setPvNotReady(false);
    } catch (err) {
      const st = statusOf(err);
      if (st === 404 || st === 405) {
        setPvNotReady(true);
        setPv(null);
      } else {
        addToast(err instanceof Error ? err.message : String(err), 'error');
      }
    } finally {
      if (mounted.current) setPvLoading(false);
    }
  };

  const enabled = policy?.enabled === true;

  /** 主备候选链：只读已保存路由组的参与成员顺序（草稿不冒充生效）。 */
  const renderCandidateChain = (group: RoutingGroup | undefined): JSX.Element | null => {
    if (!group) return null;
    const included = group.members.filter((member) => member.included);
    if (!included.length) return <p className="form-hint">{t('该路由组没有参与中的成员。')}</p>;
    return (
      <ol className="rt-candidate-chain" aria-label={t('主备候选顺序')}>
        {included.map((member, index) => (
          <li key={`${member.provider}:${member.model}`} className={`rt-candidate-node${index === 0 ? ' is-primary' : ''}`}>
            <span className="rt-candidate-role">{index === 0 ? t('首选') : t('备选 {{n}}', { n: index + 1 })}</span>
            <span className="rt-candidate-node-body">
              <strong>{member.provider}</strong>
              <code>{member.model}</code>
            </span>
          </li>
        ))}
      </ol>
    );
  };

  const activeSummary = canvasActive ? (
    <section className="rt-active-summary" aria-label={t('当前生效配置')}>
      <div className="rt-active-summary-head">
        <div>
          <div className="rt-workspace-eyebrow">{enabled ? t('已保存并生效') : t('已保存（未启用）')}</div>
          <h2>{t('当前生效配置')}</h2>
        </div>
        <div className="rt-active-badges">
          <Badge tone={enabled ? 'success' : 'warning'}>{enabled ? t('多规则已启用') : t('多规则未启用')}</Badge>
          {policyRevision ? <Badge tone="neutral">{t('版本 {{revision}}', { revision: policyRevision })}</Badge> : null}
          {currentLayerDirty ? <Badge tone="warning">{t('草稿未保存')}</Badge> : null}
        </div>
      </div>
      <dl className="rt-active-grid">
        <div><dt>{t('当前作用域')}</dt><dd>{scopeTitle}</dd></div>
        <div><dt>{t('已保存策略')}</dt><dd>{strategyText(effectiveStrategy)}</dd></div>
        <div><dt>{t('会话粘滞')}</dt><dd>{stickyText(effectiveSticky)}</dd></div>
        <div><dt>{t('生效优先级')}</dt><dd>{priorityText(effectivePriority)}</dd></div>
        {layerSel === 'groups' && savedActiveGroup ? (
          <div>
            <dt>{t('组内覆盖')}</dt>
            <dd>
              {savedActiveGroup.strategy ? strategyText(savedActiveGroup.strategy) : t('继承上层')}
              {' · '}
              {savedActiveGroup.sticky ? stickyText(savedActiveGroup.sticky) : t('继承上层')}
            </dd>
          </div>
        ) : null}
        {layerSel !== 'groups' && savedModel ? (
          <div><dt>{t('模型覆盖字段')}</dt><dd>{t('{{n}} 项', { n: profileOverrideCount(savedModel) })}</dd></div>
        ) : null}
        {layerSel !== 'global' && layerSel !== 'groups' && !savedModel ? (
          <div><dt>{t('模型覆盖字段')}</dt><dd>{t('未单独配置（继承全局默认）')}</dd></div>
        ) : null}
      </dl>
      {currentLayerDirty ? (
        <p className="form-hint" role="status">
          {t('此作用域有未保存草稿；当前生效的仍是已保存配置，保存后下一请求生效。')}
        </p>
      ) : null}
      <div className="rt-active-chain">
        <div className="rt-active-chain-head">
          <strong>{t('主备候选')}</strong>
          {referencedGroup ? (
            <span className="form-hint">
              {t('路由组 {{name}}', { name: referencedGroup.name || referencedGroup.id })}
              {referencedFromInherit ? ` · ${t('继承全局默认组')}` : ''}
            </span>
          ) : null}
        </div>
        {referencedGroup
          ? renderCandidateChain(referencedGroup)
          : <p className="form-hint">{t('当前作用域没有引用路由组；请求按候选渠道顺序选路。')}</p>}
        {referencedGroup ? (
          <p className="form-hint">
            {t('候选顺序来自已保存配置；实际选路还受策略（{{strategy}}）影响。', {
              strategy: strategyText(effectiveStrategy),
            })}
          </p>
        ) : null}
      </div>
    </section>
  ) : null;

  const quickScopeValue = panel === 'errors' ? 'errors'
    : panel === 'parallel' ? 'parallel'
      : panel === 'compact' || panel === 'title' || panel === 'vision' ? panel
      : panel === 'group' || layerSel === 'groups' ? `g:${groupSel || groupList[0]?.id || ''}`
        : modelKey ? `m:${modelKey}` : 'global';
  const chooseQuickScope = (value: string): void => {
    if (value === 'global') { choosePanel('global'); setLayerSel('global'); return; }
    if (value.startsWith('m:')) { choosePanel('global'); setLayerSel(value as LayerSel); return; }
    if (value.startsWith('g:')) { choosePanel('group'); setLayerSel('groups'); setGroupSel(value.slice(2)); return; }
    if (value === 'errors') { choosePanel('errors'); return; }
    if (value === 'parallel') { choosePanel('parallel'); return; }
    if (value === 'compact' || value === 'title' || value === 'vision') choosePanel(value);
  };

  /** 供应商前缀模型名：PUT /api/routing 读-改-写，只传该字段 + 当前 revision（与总开关同一套 CAS）。 */
  const toggleProviderPrefixed = async (next: boolean): Promise<void> => {
    const expected = loadedRevision.current;
    if (!expected || profileConflict || mutation.current || loading) return;
    mutation.current = true;
    setEnabledBusy(true);
    try {
      const res = await api.saveRoutingPolicy({ provider_prefixed_models: next, expected_revision: expected });
      if (!mounted.current || !res.success || !res.data) return;
      const saved = res.data;
      const sameBaseline = Boolean(saved.revision) && sameRoutingProfiles(savedProfiles, saved.profiles);
      if (sameBaseline) loadedRevision.current = saved.revision;
      else setProfileConflict(true);
      setPolicy((current) => current ? {
        ...current,
        provider_prefixed_models: saved.provider_prefixed_models ?? next,
        revision: sameBaseline ? saved.revision : current.revision,
      } : current);
      addToast(next
        ? t('已开启供应商前缀模型名：模型列表额外输出「供应商/模型」')
        : t('已关闭供应商前缀模型名'));
    } catch (err) {
      if (!mounted.current) return;
      if (statusOf(err) === 409) setProfileConflict(true);
      else addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      mutation.current = false;
      if (mounted.current) setEnabledBusy(false);
    }
  };

  /* 配置视图已抽成独立组件（pages/routing/RoutingConfigView.tsx，A2A 三栏工作台）；
     本页只把选择态 / 草稿 / 预演 / 总开关这些「跨视图共享」的状态与动作透传下去。 */
  const configViewProps: RoutingConfigViewProps = {
    mode, panel, layerSel, modelKey, groupSel,
    policy, profiles, savedProfiles, currentProfile, inheritedProfile, groupIds,
    setProfiles, setModelProfile, patchGroupList,
    profilesEndpointReady, noProfiles, policyRevision, profileConflict,
    dirty, changes, savingProfiles,
    loading, enabledBusy, queueLoading, pvLoading,
    showGraph, setShowGraph,
    queueModel, setQueueModel, queue, queueResultModel, queueError, forecastInput,
    pvModel, setPvModel, pvGroup, setPvGroup, pv, pvNotReady,
    showWorkspace, setShowWorkspace,
    copyJson, reloadWithConfirm, saveProfiles, toggleEnabled, reviewRollback,
    loadQueue, runPreview,
    openBaseStrategy, scrollToSticky, choosePanel,
    removeModel, toggleProviderPrefixed,
    providerBalanceOrder: profiles?.provider_balance_order,
    onProviderBalanceOrder: (next) => {
      if (!profiles) return;
      setProfiles({ ...profiles, provider_balance_order: next });
    },
    // 组层的「并发请求 · 配置」（A2A RoutingGroupPanel 的 RoutingParallelTargetDialog）
    onConfigureGroupParallel: (target) => {
      openParallelTarget(target);
    },
  };
  const configView = <RoutingConfigView {...configViewProps} />;
  /**
   * 回放左栏的行状态点（A2A RoutingRequestState：成功 / 失败 / 运行中 / 已取消）。
   *
   * `status_code` 为 0 或缺失是「未记录」而不是失败：后端
   * `RequestLog.status_code` 是 `u16` + `#[serde(default)]`，被中断/尚未完成
   * 的老日志会落成 0。旧实现只要 `!= null` 就判 failed，把「不知道」显示成
   * 「失败」（与 Logs.tsx 的 `statusKind` 口径冲突，同一行在两页结论相反）。
   */
  const replayRowState = (r: ReplayLogRow): 'success' | 'failed' | 'running' | 'unknown' => {
    if (r.running) return 'running';
    if (r.status_code == null || r.status_code === 0) return 'unknown';
    return r.status_code >= 200 && r.status_code < 400 ? 'success' : 'failed';
  };

  const resetReplayFilters = (): void => {
    setSearchDraft('');
    setReplaySearch('');
    setReplayModel('');
    setReplayMinutes(REPLAY_DEFAULT_MINUTES);
    setReplayRunningOnly(false);
    setReplayPage(0);
  };
  const hasReplayFilter = Boolean(
    searchDraft.trim() || replaySearch || replayModel || replayMinutes !== REPLAY_DEFAULT_MINUTES || replayRunningOnly,
  );

  const replayView = (
    <div className="rt-replay-layout">
      <aside className="rt-replay-rail" aria-label={t('最近请求')}>
        {/* 左栏头：标题 + 匹配数 + 读取中（对齐 A2A routing-request-head） */}
        <div className="rt-replay-rail-title">
          <b>{t('最近请求')}</b>
          <span className="rt-count">{replayMatched}</span>
          {replayLoading ? <Loader2 size={12} className="spin" /> : null}
        </div>
        {/*
          筛选（对齐 A2A routing-request-list 的请求工具条）：
            搜索请求 / 请求模型 / 时间范围 / 仅在途。
          数据源是 flow 端点（A2A 同端同参），窗口只有 5/10/30/60 分钟，长历史走请求日志页。
        */}
        <FilterDisclosure
          onResetAdvanced={resetReplayFilters}
          panelClassName="rt-replay-tools" activeCount={[replayModel, replayMinutes !== REPLAY_DEFAULT_MINUTES, replayRunningOnly].filter(Boolean).length}
          primary={<>
              <input
                className="form-input"
                placeholder={t('搜索请求、模型或账号')}
                aria-label={t('搜索请求、模型或账号')}
                value={searchDraft}
                onChange={(e) => setSearchDraft(e.target.value)}
              />
          </>}
        >
          <select
            className="form-input"
            aria-label={t('请求模型')}
            value={replayModel}
            onChange={(e) => { setReplayModel(e.target.value); setReplayPage(0); }}
          >
            <option value="">{replayModels.length ? t('全部模型') : t('全部模型（窗口内没有请求）')}</option>
            {replayModels.map((m) => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>
          <select
            className="form-input"
            aria-label={t('已完成请求时间范围')}
            value={String(replayMinutes > 0 ? replayMinutes : REPLAY_DEFAULT_MINUTES)}
            onChange={(e) => { setReplayMinutes(Number(e.target.value)); setReplayPage(0); }}
          >
            {REPLAY_WINDOWS.map((m) => (
              <option key={m} value={m}>{t('最近 {{n}} 分钟', { n: m })}</option>
            ))}
          </select>
          {/*
            「仅在途」（对齐 A2A routing-request-list 的 Switch「仅在途」）：
            `scope=running` 查进程内在途表；行状态显示「在途」（status=0）。
          */}
          <label className="rt-replay-only">
            <input
              type="checkbox"
              checked={replayRunningOnly}
              onChange={(e) => {
                setReplayRunningOnly(e.target.checked);
                setReplayPage(0);
              }}
            />
            <span>{t('仅在途')}</span>
          </label>
        </FilterDisclosure>
        {replayError ? (
          <div className="rt-replay-empty" role="alert">{t('列表读取失败：{{msg}}', { msg: replayError })}</div>
        ) : replayRows.length === 0 ? (
          <div className="rt-replay-empty">
            <span>
              {replayLoading
                ? t('读取中…')
                : hasReplayFilter
                  ? t('没有匹配的请求')
                  : t('暂无可回放的请求')}
            </span>
            {!replayLoading && hasReplayFilter ? (
              <Button variant="outline" size="sm" onClick={resetReplayFilters}>
                {t('重置筛选')}
              </Button>
            ) : null}
          </div>
        ) : (
          replayRows.map((r) => {
            const when = toMillis(r.created_at);
            const state = replayRowState(r);
            return (
              <button
                key={r.id}
                type="button"
                className={`rt-replay-item${replayId === r.id ? ' is-on' : ''}`}
                onClick={() => selectReplay(r.id)}
                aria-pressed={replayId === r.id}
                title={[
                  r.model,
                  when != null ? new Date(when).toLocaleString() : '',
                  r.provider ?? '',
                  r.latency_ms != null ? `${r.latency_ms}ms` : '',
                  r.id,
                ].filter(Boolean).join(' · ')}
              >
                <span className="rt-replay-item-model">
                  <span>{r.model || t('（无模型）')}</span>
                  <span className={`rt-replay-state is-${state}`} aria-label={state}>
                    <i aria-hidden="true" />
                    {state === 'success'
                      ? t('成功')
                      : state === 'running'
                        ? t('在途')
                        : state === 'unknown'
                          ? t('未记录')
                          : t('失败')}
                  </span>
                </span>
                <span className="rt-replay-item-id">
                  {[when != null ? new Date(when).toLocaleTimeString() : null, r.provider, r.request_id || r.id]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </button>
            );
          })
        )}
        {/* 翻页（A2A routing-request-foot：上一页 / n / m / 下一页）；无匹配行时隐藏 */}
        {replayMatched > 0 ? (
          <div className="rt-replay-foot">
            <Button
              variant="outline"
              size="sm"
              disabled={!replayCanPrev}
              onClick={() => setReplayPage((p) => Math.max(0, p - 1))}
            >
              {t('上一页')}
            </Button>
            <span>{`${replayPage + 1} / ${replayPages}`}</span>
            <Button
              variant="outline"
              size="sm"
              disabled={!replayCanNext}
              onClick={() => setReplayPage((p) => p + 1)}
            >
              {t('下一页')}
            </Button>
          </div>
        ) : null}
      </aside>
      <section className="rt-replay-main">
        <Suspense fallback={<Loading />}>
          {replayId ? (
            <RouteReplayView
              key={`${replayId}:${replayRefresh}`}
              requestId={replayId}
              onReset={() => writeRoutingLocation('choose')}
              onCopyLink={() => void copyReplayLink(replayId)}
              onOpenAliasConfig={alias => {
                const selected = uniqueRoutingAlias(modelNames, alias, name => name);
                choosePanel('global');
                setLayerSel(selected ? `m:${selected}` : 'global');
                setMode('config');
                if (!selected) addToast(t('未找到此别名的独立配置，已打开全局默认规则。'), 'warning');
              }}
            />
          ) : (
            <RouteReplayPanel
              input={replayDraft}
              onInput={setReplayDraft}
              canSubmit={validReplayId(replayDraft.trim())}
              onSubmit={() => selectReplay(replayDraft.trim())}
            />
          )}
        </Suspense>
      </section>
    </div>
  );

  return (
    <div>
      <header className="rt-workspace-header">
        <h1>{t('路由网络')}</h1>
        <p>{t('配置请求如何选路，或回放一次请求查看实际结果。')}</p>
      {/* 刷新/重新读取收在下方工具条（与 A2A routing-page-bar 的动作位一致），
          这里不再重复一枚同义按钮 */}

      {/*
        顶部工具条（对齐 A2A routing-page-bar）：模式分段 + 一行策略摘要 + 右侧动作。
        F1：对齐 A2A 页头在「请求回放」模式提供「请求日志」出口——AIGX 有独立的
        /logs 请求日志页，回放左栏是窗口内快照，跳完整日志页能查长历史/审计。
      */}
      <div className="rt-pagebar">
        <div
          className="rt-modebar"
          role="tablist"
          aria-label={t('路由模式')}
          onKeyDown={(event) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const index = ROUTING_MODES.indexOf(mode);
            const step = event.key === 'ArrowRight' ? 1 : -1;
            const next = event.key === 'Home' ? ROUTING_MODES[0]
              : event.key === 'End' ? ROUTING_MODES[ROUTING_MODES.length - 1]
                : ROUTING_MODES[(index + step + ROUTING_MODES.length) % ROUTING_MODES.length];
            setMode(next);
            event.currentTarget.querySelector<HTMLButtonElement>(`[data-routing-tab="${next}"]`)?.focus();
          }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'config'}
            aria-controls={`${workspaceId}-config`}
            id={`${workspaceId}-tab-config`}
            data-routing-tab="config"
            tabIndex={mode === 'config' ? 0 : -1}
            className={`rt-mode-btn${mode === 'config' ? ' is-on' : ''}`}
            onClick={() => setMode('config')}
          >
            <SlidersHorizontal size={14} aria-hidden="true" /> {t('路由配置')}
            {dirtyCount > 0 ? (
              <span className="rt-mode-count" title={t('有未保存的修改')}>{dirtyCount}</span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'replay'}
            aria-controls={`${workspaceId}-replay`}
            id={`${workspaceId}-tab-replay`}
            data-routing-tab="replay"
            tabIndex={mode === 'replay' ? 0 : -1}
            className={`rt-mode-btn${mode === 'replay' ? ' is-on' : ''}`}
            onClick={() => setMode('replay')}
          >
            <History size={14} aria-hidden="true" /> {t('请求回放')}
          </button>
          <button type="button" role="tab" aria-selected={mode === 'plugins'} aria-controls={`${workspaceId}-plugins`}
            id={`${workspaceId}-tab-plugins`} data-routing-tab="plugins" tabIndex={mode === 'plugins' ? 0 : -1}
            className={`rt-mode-btn${mode === 'plugins' ? ' is-on' : ''}`} onClick={() => setMode('plugins')}>
            {t('插件路由')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'proxy'}
            aria-controls={`${workspaceId}-proxy`}
            id={`${workspaceId}-tab-proxy`}
            data-routing-tab="proxy"
            tabIndex={mode === 'proxy' ? 0 : -1}
            className={`rt-mode-btn${mode === 'proxy' ? ' is-on' : ''}`}
            onClick={() => setMode('proxy')}
          >
            <Globe size={14} aria-hidden="true" /> {t('网络代理')}
          </button>
        </div>

        <span className="rt-pagebar-policy">
          {mode === 'plugins' ? t('按统一别名查看不同账号的候选模型。') : mode === 'proxy'
            ? t('管理上游请求的出口代理。')
            : mode === 'replay'
              ? t('回放只读，不影响当前配置。')
              : panel === 'errors'
                ? t('全局错误处理规则')
                : panel === 'parallel'
                  ? t('并发请求 · 按需为指定模型或路由组多路发车')
                  : canvasActive ? policyLine : t('仅影响对应类型的请求。')}
        </span>

        <div className="rt-pagebar-actions">
          <Button variant="outline" size="sm" onClick={scrollToSticky}>
            {t('会话粘滞')}
          </Button>
          {/* F1：仅回放模式提供「请求日志」出口（对齐 A2A：mode==='replay' 才出该按钮），
              跳转到独立的 /logs 请求日志页（可查长历史 + 审计，回放左栏仅窗口快照）。 */}
          {mode === 'replay' ? (
            <Button variant="outline" size="sm" onClick={() => navigate('/logs')}>
              <ScrollText size={13} /> {t('请求日志')}
            </Button>
          ) : null}
          {mode === 'replay' || canvasActive ? (
            <Button variant="outline" size="sm" onClick={reloadWithConfirm} disabled={mode === 'replay' ? replayLoading : loading || savingProfiles || enabledBusy || queueLoading || pvLoading}>
              <RefreshCw size={13} /> {mode === 'replay' ? t('刷新') : t('重新读取')}
            </Button>
          ) : null}
        </div>
      </div>

      </header>

      {mode === 'config' && error ? <div className="error-message" role="alert">{error}</div> : null}
      <div id={`${workspaceId}-plugins`} role="tabpanel" aria-labelledby={`${workspaceId}-tab-plugins`} hidden={mode !== 'plugins'}>
        {(mode === 'plugins' || pluginVisited) && (
          <Suspense fallback={<Loading />}>
            {/* 只读一览（对齐 A2A 路由页「左栏别名 → 右看候选」的读法）：先给全貌，再把编辑交给下面的草稿工作台。 */}
            <PluginsRoutingView reloadSignal={pluginReloadSeq} />
            <PluginRouting
              model={params.get('model') ?? ''}
              onModel={model => {
                const q = new URLSearchParams(location.search);
                if (model) q.set('model', model); else q.delete('model');
                q.delete('fromCatalog');
                navigate({ pathname: location.pathname, search: q.toString(), hash: location.hash }, { replace: true });
              }}
              onSaved={() => setPluginReloadSeq((n) => n + 1)}
            />
          </Suspense>
        )}
      </div>
      <div id={`${workspaceId}-proxy`} role="tabpanel" aria-labelledby={`${workspaceId}-tab-proxy`} hidden={mode !== 'proxy'}>
        {mode === 'proxy' ? <Suspense fallback={<Loading />}><ProxyPool /></Suspense> : null}
      </div>
      <div id={`${workspaceId}-replay`} role="tabpanel" aria-labelledby={`${workspaceId}-tab-replay`} hidden={mode !== 'replay'}>
        {mode === 'replay' ? replayView : null}
      </div>
      <div
        id={`${workspaceId}-config`}
        className="routing-config-view"
        role="tabpanel"
        aria-labelledby={`${workspaceId}-tab-config`}
        hidden={mode !== 'config'}
      >
      {/* 画布外壳（对齐 A2A RoutingConfigShell）：账号路由带点阵底 + 连线层；
          特殊请求路由 / 错误处理走 plain —— 去点阵、不挂连线层 */}
      {loading && !policy ? <Loading text={t('读取路由配置')} /> : (
      <RoutingConfigShell plain={!canvasActive || !showGraph}>
      <div className="rt-shell">
        <nav className="rt-shell-rail" aria-label={t('路由分区')}>
          {/* rail 头：标题 + 条目总数 + 新增（对齐 A2A RoutingRail 的 SidebarHeader） */}
          <div className="rt-rail-head">
            <b>{t('路由配置')}</b>
            <span className="rt-mobile-scope">{canvasActive ? (activeGroup?.name || modelKey || t('全局默认')) : panel === 'errors' ? t('错误处理') : panel === 'parallel' ? t('并发请求') : t(SPECIAL_RAIL.find(({ key }) => key === panel)?.label ?? '路由配置')}</span>
            <span className="rt-count">{railItemCount}</span>
            <Button
              variant="outline"
              size="sm"
              className="rt-rail-add-btn"
              title={t('新增路由配置')}
              aria-label={t('新增路由配置')}
              onClick={focusAddModel}
            >
              <Plus size={13} />
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="rt-rail-toggle"
              aria-expanded={railOpen}
              aria-controls={railContentId}
              aria-label={railOpen ? t('收起路由菜单') : t('展开路由菜单')}
              onClick={() => setRailOpen((open) => !open)}
            >
              <ChevronDown size={14} aria-hidden="true" />
            </Button>
          </div>
          <div id={railContentId} className="rt-rail-body" hidden={!railOpen}>
            <div className="rt-rail-section" role="group" aria-label={t('默认规则')}>
            <div className="rt-rail-group-title" aria-hidden="true">{t('默认规则')}</div>
            <button
              type="button"
              // data-route-scope / data-active：画布连线层的「作用域 → 源卡」起点判据
              // （A2A 用 `.routing-config-scope-item[data-active]`，本仓挂在 rail 条目上）
              data-route-scope="global"
              data-active={panel === 'global' && layerSel === 'global' ? '' : undefined}
              className={`rt-nav-item${panel === 'global' && layerSel === 'global' ? ' is-on' : ''}`}
              aria-current={panel === 'global' && layerSel === 'global' ? 'true' : undefined}
              onClick={() => { choosePanel('global'); setLayerSel('global'); }}
            >
              <SlidersHorizontal size={14} className="rt-nav-icon" aria-hidden="true" />
              <span className="rt-nav-label">{t('全局默认')}</span>
              {profiles ? (
                <span className="rt-nav-count">{profileOverrideCount(profiles.global)}</span>
              ) : null}
              {globalDirty ? <span className="rt-nav-dirty" title={t('有未保存的修改')} /> : null}
            </button>
            <button
              type="button"
              className={`rt-nav-item${panel === 'errors' ? ' is-on' : ''}`}
              aria-current={panel === 'errors' ? 'true' : undefined}
              onClick={() => choosePanel('errors')}
            >
              <RefreshCw size={14} className="rt-nav-icon" aria-hidden="true" />
              <span className="rt-nav-label">{t('错误处理')}</span>
              {errorsDirty ? <span className="rt-nav-dirty" title={t('有未保存的修改')} /> : null}
            </button>
            <button
              type="button"
              className={`rt-nav-item${panel === 'parallel' ? ' is-on' : ''}`}
              aria-current={panel === 'parallel' ? 'true' : undefined}
              onClick={() => choosePanel('parallel')}
            >
              <Layers size={14} className="rt-nav-icon" aria-hidden="true" />
              <span className="rt-nav-label">{t('并发请求')}</span>
              {parallelDirty ? <span className="rt-nav-dirty" title={t('有未保存的修改')} /> : null}
            </button>
            </div>
            {railItemCount > 3 + SPECIAL_RAIL.length ? (
              <div className="rt-rail-search">
                <Search size={14} aria-hidden="true" />
                <input
                  className="form-input"
                  type="search"
                  aria-label={t('搜索模型和路由组')}
                  placeholder={t('搜索模型和路由组')}
                  value={railSearch}
                  onChange={(event) => setRailSearch(event.target.value)}
                />
              </div>
            ) : null}
            {railQuery && visibleModels.length === 0 && visibleGroups.length === 0 ? (
              <div className="rt-rail-empty" role="status">{t('没有匹配的路由')}</div>
            ) : null}
            {visibleModels.length ? (
            <div className="rt-rail-section" role="group" aria-label={t('模型路由')}>
            <div className="rt-rail-group-title" aria-hidden="true">
              {t('模型路由')}<span className="rt-count">{visibleModels.length}</span>
            </div>
            {visibleModels.map((name) => (
              <button
                key={`m:${name}`}
                type="button"
                data-route-scope={`m:${name}`}
                data-active={panel === 'global' && layerSel === `m:${name}` ? '' : undefined}
                className={`rt-nav-item${panel === 'global' && layerSel === `m:${name}` ? ' is-on' : ''}`}
                title={name}
                aria-current={panel === 'global' && layerSel === `m:${name}` ? 'true' : undefined}
                onClick={() => { choosePanel('global'); setLayerSel(`m:${name}`); }}
              >
                <span className="rt-nav-label">{name}</span>
                <span className="rt-nav-count">
                  {profileOverrideCount(profiles?.models[name] ?? emptyProfile())}
                </span>
                {modelLayerDirty(name) ? (
                  <span className="rt-nav-dirty" title={t('有未保存的修改')} />
                ) : null}
              </button>
            ))}

            </div>
            ) : null}
            {!railQuery || visibleGroups.length > 0 ? (
            <div className="rt-rail-section" role="group" aria-label={t('自定义路由组')}>
            <div className="rt-rail-group-title" aria-hidden="true">
              {t('自定义路由组')}<span className="rt-count">{visibleGroups.length}</span>
            </div>
            {visibleGroups.map((g) => (
              <button
                key={`g:${g.id}`}
                type="button"
                data-route-scope={`g:${g.id}`}
                data-active={panel === 'group' && groupSel === g.id ? '' : undefined}
                className={`rt-nav-item${panel === 'group' && groupSel === g.id ? ' is-on' : ''}`}
                title={g.id}
                aria-current={panel === 'group' && groupSel === g.id ? 'true' : undefined}
                onClick={() => { choosePanel('group'); setLayerSel('groups'); setGroupSel(g.id); }}
              >
                <span className="rt-nav-label">{g.name || g.id}</span>
                <span className="rt-nav-count" title={t('{{n}} 个成员槽位', { n: g.members.length })}>
                  {g.members.filter((m) => m.included).length}
                </span>
                {savedProfiles && !sameLayer(g, savedGroupById.get(g.id)) ? (
                  <span className="rt-nav-dirty" title={t('有未保存的修改')} />
                ) : null}
              </button>
            ))}
            {visibleGroups.length === 0 && !railQuery ? (
              <button
                type="button"
                className="rt-nav-item"
                onClick={() => { choosePanel('group'); setLayerSel('groups'); setGroupSel(''); }}
              >
                <Plus size={14} className="rt-nav-icon" aria-hidden="true" />
                <span className="rt-nav-label">{t('新增路由组')}</span>
              </button>
            ) : null}

            </div>
            ) : null}
            <div className="rt-rail-section" role="group" aria-label={t('特殊请求路由')}>
            <div className="rt-rail-group-title" aria-hidden="true">{t('特殊请求路由')}</div>
            {SPECIAL_RAIL.map(({ key, label, icon: Icon }) => {
              const specialDirty = key === 'compact' ? compactDirty : key === 'title' ? titleDirty : visionDirty;
              return (
                <button
                  key={key}
                  type="button"
                  className={`rt-nav-item${panel === key ? ' is-on' : ''}`}
                  aria-current={panel === key ? 'true' : undefined}
                  onClick={() => choosePanel(key)}
                >
                  <Icon size={14} className="rt-nav-icon" aria-hidden="true" />
                  <span className="rt-nav-label">{t(label)}</span>
                  {specialDirty ? <span className="rt-nav-dirty" title={t('有未保存的修改')} /> : null}
                </button>
              );
            })}

            </div>
            <div className="rt-rail-add">
              <input
                ref={addModelRef}
                className="form-input"
                placeholder={t('新增模型档案名')}
                value={newModel}
                onChange={(e) => setNewModel(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { addModel(); setPanel('global'); } }}
              />
              <Button
                variant="outline"
                size="sm"
                onClick={() => { addModel(); setPanel('global'); }}
                disabled={!newModel.trim()}
              >
                <Plus size={13} /> {t('新增路由配置')}
              </Button>
            </div>
          </div>
        </nav>

        <div className="rt-shell-main">
          {/* 移动端：一层下拉即可切换任意作用域（不依赖先展开左栏 rail）。桌面隐藏。 */}
          <nav className="rt-quicknav" aria-label={t('快速切换路由作用域')}>
            <label className="rt-quicknav-field">
              <span>{t('路由作用域')}</span>
              <select
                className="form-input"
                aria-label={t('快速切换路由作用域')}
                value={quickScopeValue}
                onChange={(event) => chooseQuickScope(event.target.value)}
              >
                <optgroup label={t('默认规则')}>
                  <option value="global">{t('全局默认')}</option>
                </optgroup>
                {modelNames.length ? (
                  <optgroup label={t('模型路由')}>
                    {modelNames.map((name) => <option key={`m:${name}`} value={`m:${name}`}>{name}</option>)}
                  </optgroup>
                ) : null}
                {groupList.length ? (
                  <optgroup label={t('自定义路由组')}>
                    {groupList.map((group) => (
                      <option key={`g:${group.id}`} value={`g:${group.id}`}>{group.name || group.id}</option>
                    ))}
                  </optgroup>
                ) : null}
                <optgroup label={t('高级规则')}>
                  <option value="errors">{t('错误处理')}</option>
                  <option value="parallel">{t('并发请求')}</option>
                  {SPECIAL_RAIL.map(({ key, label }) => <option key={key} value={key}>{t(label)}</option>)}
                </optgroup>
              </select>
            </label>
          </nav>
          {/* Scope drafts live above the canvas. Panel editors are mounted lazily
              and then hidden, since unmounting them would discard their drafts. */}
          {canvasActive ? (
            <div className="rt-workspace-settings">
              <span>{enabled ? t('多规则已启用') : t('多规则未启用')}</span>
              <Switch
                checked={enabled}
                disabled={enabledBusy || loading || savingProfiles || queueLoading || pvLoading || !policyRevision || profileConflict}
                ariaLabel={t('多规则路由总开关')}
                onChange={(value) => void toggleEnabled(value)}
              />
            </div>
          ) : null}
          {activeSummary}
          {canvasActive ? configView : null}
          <details
            className="rt-workspace-more rt-workspace-base"
            id={ROUTING_BASE_STRATEGY_ANCHOR}
            ref={baseStrategyRef}
            hidden={!canvasActive || layerSel !== 'global'}
            onToggle={(event) => { if (event.currentTarget.open) setBaseStrategyOpened(true); }}
          >
            <summary>{t('基础策略')}</summary>
            {baseStrategyOpened ? <Suspense fallback={<Loading />}><RoutingPanel onSaved={onBaseStrategySaved} /></Suspense> : null}
          </details>
          <Suspense fallback={<Loading />}>
          {visitedPanels.has('errors') ? (
            <div hidden={!panelIsActive('errors')}><RoutingErrorsPanel onDirty={setErrorsDirty} /></div>
          ) : null}
          {visitedPanels.has('parallel') ? (
            <div hidden={!panelIsActive('parallel')}><ParallelRequestsPanel onDirtyChange={setParallelDirty} /></div>
          ) : null}
          {visitedPanels.has('compact') ? (
            <div className="rt-special-split" hidden={!panelIsActive('compact')}>
              <div className="rt-special-split-main"><CompactRoutes active={panelIsActive('compact')} onDirtyChange={setCompactDirty} /></div>
              <SpecialHits kind="compact" active={panelIsActive('compact')} onOpenReplay={openSpecialReplay} />
            </div>
          ) : null}
          {visitedPanels.has('title') ? (
            <div className="rt-special-split" hidden={!panelIsActive('title')}>
              <div className="rt-special-split-main"><TitleRoutes active={panelIsActive('title')} onDirtyChange={setTitleDirty} /></div>
              <SpecialHits kind="title" active={panelIsActive('title')} onOpenReplay={openSpecialReplay} />
            </div>
          ) : null}
          {visitedPanels.has('vision') ? (
            <div className="rt-special-split" hidden={!panelIsActive('vision')}>
              <div className="rt-special-split-main">
                <VisionCompat active={panelIsActive('vision')} onDirtyChange={setVisionDirty} />
                {/* 会话图片压缩/视觉兼容（原「设置 → 聊天」的 ImageCompatPanel，v1.0.93 并入） */}
                <div className="rt-mt12">
                  <ImageCompatPanel />
                </div>
              </div>
              <SpecialHits kind="vision" active={panelIsActive('vision')} onOpenReplay={openSpecialReplay} />
            </div>
          ) : null}
          </Suspense>
        </div>
      </div>
      </RoutingConfigShell>
      )}
      </div>
      {parallelTargetDialog ? (
        <Suspense fallback={null}>
          <GroupParallelDialog target={parallelTargetDialog} onClose={() => setParallelTargetDialog(null)} />
        </Suspense>
      ) : null}
      {stickyOpened ? (
        <Modal
          open={stickyModalOpen}
          onClose={() => setStickyModalOpen(false)}
          title={t('会话粘滞')}
          size="lg"
        >
          <Suspense fallback={<Loading />}>
            <RouteSticky initialModel={modelKey ?? (activeGroup?.model ? activeGroup.model : undefined) ?? (replayModel || undefined)} />
          </Suspense>
        </Modal>
      ) : null}
      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
    </div>
  );
}
