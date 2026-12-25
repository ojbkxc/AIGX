/**
 * 路由配置视图（AIGX `/routing` 配置模式的 A2A v3.7.4 三栏工作台）。
 *
 * 对照 Agent2API v3.7.4：
 *   · 中列 = `routing-config-panel.tsx` 的配置卡：列头「路由配置 {作用域}」→
 *     路由策略 / 会话粘滞 / 生效优先级 / 参与方式 / 能力需求 / 默认路由组
 *     （AIGX 的档案字段，三态语义保留）→ 供应商前缀模型名 → 并发请求 →
 *     底部 `已保存 · 撤销修改 · 保存路由`。
 *   · 右列 = `ProviderGroupsColumn`（账号组卡片 / 搜索 / 启停 / 更多 / 加入名单）。
 *   · 左列 rail 仍在 `pages/Routing.tsx`（本组件由 `.rt-shell-main` 承载）。
 *   · 连线层 = `RoutingConfigShell` 里的 `RoutingCanvasEdges`（`data-route-source`
 *     与 `data-route-node` 两端的实测位置）。
 *
 * 预演 / 档案工具 / 模型覆盖对比是 AIGX 独有能力，放在画布下方折叠区，不删。
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, Loader2, Shield, Trash2 } from 'lucide-react';
import type { RefObject } from 'react';
import type {
  Layer,
  ProviderBalanceOrders,
  RoutingGroup,
  RoutingProfile,
  RoutingProfiles,
  RoutingPolicyWithProfiles,
  RoutingPreviewItem,
} from '../../types/routing-profile';
import { ROUTING_CAPS, fieldState, isProfileEmpty, setFieldState, type ProfileField, type RoutingScope, type RequestNeeds } from '../../types/routing-profile';
import type { RoutingQueueEntryItem, RoutingQueueItem, RouteStrategy, StickyMode } from '../../types';
import type { RoutingQueueWithLayers } from '../../types/routing-profile';
import { PROFILE_FIELDS } from '../../types/routing-profile';
import { Badge, Button, Card, Switch } from '../../components/ui';
import { useToast } from '../../components/Toast';
import GroupEditor from '../../components/routing/GroupEditor';
import type { profileChanges } from '../../components/routing/profileChanges';
import { RoutingCanvasLayout } from '../../components/routing/RoutingCanvas';
import { RoutingPriorityDialog, prioritySummaryText } from '../../components/routing/routing-priority-dialog';
import ProviderConsumptionOrder from '../../components/routing/ProviderConsumptionOrder';
import RoutingWorkspace from '../../components/routing/RoutingWorkspace';
import TriStateField, { LayerChip } from '../../components/routing/TriStateField';
import { PreviewEmpty, PreviewExclusions } from '../../components/routing/PreviewEvidence';
import { PROFILE_FIELD_LABELS, profileFieldText } from '../../components/routing/profileSummary';
import { useRoutingCanvasActivity } from '../../components/routing/RoutingCanvasActivity';
import ProviderGroupsColumn from './ProviderGroupsColumn';
import {
  effectiveParallelFor,
  isTargetEnabled,
  modelTargetId,
  type ParallelOverride,
  type ParallelSettings,
} from './ParallelRequestsPanel';
import { RoutingParallelTargetDialog } from './RoutingParallelTargetDialog';
import { useParallelTargetConfig } from '../../components/routing/useParallelTargetConfig';
import './RoutingConfigView.css';

type Changes = ReturnType<typeof profileChanges>;

export interface RoutingConfigViewProps {
  mode: 'config' | 'replay' | 'plugins' | 'proxy';
  panel: 'global' | 'errors' | 'parallel' | 'compact' | 'vision' | 'title' | 'group';
  layerSel: 'global' | 'groups' | `m:${string}`;
  modelKey: string | null;
  groupSel: string;
  policy: RoutingPolicyWithProfiles | null;
  profiles: RoutingProfiles | null;
  savedProfiles: RoutingProfiles | null;
  currentProfile: RoutingProfile | null;
  inheritedProfile: RoutingProfile;
  groupIds: string[];
  setProfiles(next: RoutingProfiles | null): void;
  setModelProfile(name: string, next: RoutingProfile): void;
  patchGroupList(next: RoutingGroup[]): void;
  profilesEndpointReady: boolean;
  noProfiles: boolean;
  policyRevision?: string;
  profileConflict: boolean;
  dirty: boolean;
  changes: Changes | null;
  savingProfiles: boolean;
  loading: boolean;
  enabledBusy: boolean;
  queueLoading: boolean;
  pvLoading: boolean;
  showGraph: boolean;
  setShowGraph(next: boolean | ((v: boolean) => boolean)): void;
  queueModel: string | null;
  setQueueModel(v: string | null): void;
  queue: (RoutingQueueItem & RoutingQueueWithLayers) | null;
  queueResultModel: string;
  queueError: string;
  forecastInput: RefObject<HTMLInputElement>;
  pvModel: string;
  setPvModel(v: string): void;
  pvGroup: string;
  setPvGroup(v: string): void;
  pv: RoutingPreviewItem | null;
  pvNotReady: boolean;
  showWorkspace: boolean;
  setShowWorkspace(next: boolean | ((v: boolean) => boolean)): void;
  copyJson(): Promise<void>;
  reloadWithConfirm(): void;
  saveProfiles(): void;
  toggleEnabled(next: boolean): Promise<void>;
  reviewRollback(): Promise<void>;
  loadQueue(): Promise<void>;
  runPreview(opts?: { failFirst?: boolean; useDraft?: boolean }): Promise<void>;
  openBaseStrategy(): void;
  scrollToSticky(): void;
  choosePanel(next: 'global' | 'errors' | 'parallel' | 'compact' | 'vision' | 'title' | 'group'): void;
  removeModel(name: string): void;
  toggleProviderPrefixed(next: boolean): Promise<void>;
  providerBalanceOrder?: ProviderBalanceOrders;
  onProviderBalanceOrder(next?: ProviderBalanceOrders): void;
  /**
   * 路由组按目标并发：A2A 的组卡片自带「并发请求 · 配置」入口（RoutingGroupPanel）。
   * 由本视图承载弹窗（组卡片在 GroupEditor 列表里，各自弹窗会叠 N 份）。
   */
  onConfigureGroupParallel?(target: { id: string; label: string; providerCount: number; accountCount: number }): void;
}

const STRATEGY_LABELS: Record<RouteStrategy, string> = {
  weighted: '加权随机',
  round_robin: '组内轮询',
  ranked: '多因子调度',
  order: '顺序优先',
  provider: '家内轮询',
};

const STICKY_LABELS: Record<StickyMode, string> = {
  auto: '自动',
  session: '会话内',
  turn: '每轮',
  off: '关闭',
};

const STATUS_HINT: Record<string, string> = {
  open: '断路器打开',
  halfopen: '半开试探',
  closed: '正常',
};

function scopeSummary(t: (s: string, o?: Record<string, unknown>) => string, s: RoutingScope | null): string {
  if (!s) return t('（下层未设置）');
  const parts: string[] = [];
  parts.push(s.provider_scope === 'listed'
    ? t('仅列出的 {{n}} 个提供商', { n: s.providers.length })
    : t('全部提供商'));
  if (s.disabled_providers.length) parts.push(t('排除 {{n}} 个', { n: s.disabled_providers.length }));
  return parts.join(' · ');
}

function needsSummary(t: (s: string, o?: Record<string, unknown>) => string, n: RequestNeeds | null): string {
  if (!n) return t('（下层未设置）');
  const on: string[] = [];
  if (n.tools) on.push(t('工具调用'));
  if (n.images) on.push(t('图片理解'));
  if (n.video) on.push(t('视频'));
  return on.length ? t('要求：{{list}}', { list: on.join('、') }) : t('不要求任何能力');
}

export default function RoutingConfigView(props: RoutingConfigViewProps): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const [showJson, setShowJson] = useState(false);
  const [modelFilter, setModelFilter] = useState('');
  const [priorityOpen, setPriorityOpen] = useState(false);
  const [prefixBusy, setPrefixBusy] = useState(false);

  const {
    mode, panel, layerSel, modelKey, groupSel,
    policy, profiles, savedProfiles, currentProfile, inheritedProfile, groupIds,
    setProfiles, setModelProfile, patchGroupList,
    profilesEndpointReady, noProfiles, policyRevision, profileConflict,
    dirty, changes, savingProfiles, loading, enabledBusy, queueLoading, pvLoading,
    showGraph, setShowGraph,
    queueModel, setQueueModel, queue, queueResultModel, queueError, forecastInput,
    pvModel, setPvModel, pvGroup, setPvGroup, pv, pvNotReady,
    showWorkspace, setShowWorkspace,
    copyJson, reloadWithConfirm, saveProfiles, reviewRollback,
    loadQueue, runPreview, choosePanel, scrollToSticky,
    removeModel, toggleProviderPrefixed, providerBalanceOrder, onProviderBalanceOrder,
    onConfigureGroupParallel,
  } = props;
  const [pvFailFirst, setPvFailFirst] = useState(false);
  const [pvUseDraft, setPvUseDraft] = useState(false);

  const canvasActive = mode === 'config' && (panel === 'global' || panel === 'group');
  /** 按目标快速开关并发（A2A routing-config-panel 的「配置/管理」按钮 → RoutingParallelTargetDialog） */
  const [parallelDialogOpen, setParallelDialogOpen] = useState(false);
  const [parallelDialogError, setParallelDialogError] = useState('');
  const parallelConfig = useParallelTargetConfig(mode === 'config');
  const activity = useRoutingCanvasActivity(canvasActive && showGraph);
  const groupList = profiles?.groups ?? [];
  const activeGroupId = panel === 'group' ? groupSel || null : null;
  const activeGroup = activeGroupId ? groupList.find((g) => g.id === activeGroupId) ?? null : null;
  const enabled = policy?.enabled === true;
  const locked = loading || savingProfiles || enabledBusy || profileConflict || noProfiles || !policyRevision;

  const scopeTitle = layerSel === 'groups'
    ? (activeGroup?.name || activeGroup?.id || t('路由组'))
    : layerSel === 'global' ? t('全局默认') : (modelKey ?? t('全局默认'));
  const eyebrow = layerSel === 'groups'
    ? t('自定义路由组')
    : layerSel === 'global' ? t('默认规则') : t('独立配置');
  const note = layerSel === 'groups'
    ? t('成员参与和顺序保存在本组，不用来判定请求转发，也不会启停供应渠道。')
    : layerSel === 'global'
      ? t('账号启停与「渠道」页同步，立即影响所有路由；策略与排序需保存。')
      : t('仅影响此路由的后续请求');

  // 当前作用域的并发目标键：模型层 = model:<名>（全局层无单目标，走总览面板）。
  const parallelTargetId = layerSel !== 'groups' && modelKey ? modelTargetId(modelKey) : '';
  const [parallelGroupTarget] = useState<{
    id: string;
    label: string;
    providerCount: number;
    accountCount: number;
  } | null>(null);
  const parallelDialogTarget = layerSel === 'groups'
    ? parallelGroupTarget && { ...parallelGroupTarget, kind: 'group' as const }
    : parallelTargetId
      ? {
          id: parallelTargetId,
          kind: 'model' as const,
          label: modelKey || parallelTargetId,
          // 提供商数 = 本层参与名单里的 provider；账号数 AIGX 无账号池 → 同数（不造第二个数）。
          providerCount: (currentProfile?.scope?.providers ?? []).length,
          accountCount: (currentProfile?.scope?.providers ?? []).length,
        }
      : null;
  const parallelSettings: ParallelSettings | null = parallelConfig.view?.settings ?? null;
  const parallelEffective = parallelSettings && parallelTargetId
    ? effectiveParallelFor(parallelSettings, parallelTargetId)
    : null;
  const parallelListed = parallelSettings && parallelTargetId ? isTargetEnabled(parallelSettings, parallelTargetId) : false;
  const openParallelPanel = (): void => {
    choosePanel('parallel');
  };
  const saveParallelTarget = async (targetId: string, enabled: boolean, override: ParallelOverride | null): Promise<void> => {
    setParallelDialogError('');
    try {
      await parallelConfig.saveTarget(targetId, enabled, override);
      setParallelDialogOpen(false);
    } catch (err) {
      setParallelDialogError(err instanceof Error ? err.message : String(err));
    }
  };

  /** 当前层参与名单里的 provider（用于右列「加入本路由名单」的禁用判断）。 */
  const joinedProviders = currentProfile?.scope?.providers ?? [];

  /** 右列「加入本路由名单」：写当前层 scope 草稿（仅 global / 模型层；组层不支持）。 */
  const joinScope = (provider: string): void => {
    if (!profiles || !currentProfile || layerSel === 'groups') return;
    const s = currentProfile.scope ?? { provider_scope: 'listed' as const, providers: [], disabled_providers: [] };
    const next: RoutingScope = {
      provider_scope: s.provider_scope === 'all' ? 'listed' : s.provider_scope,
      providers: s.providers.includes(provider) ? s.providers : [...s.providers, provider],
      disabled_providers: s.disabled_providers.filter((v) => v !== provider),
    };
    const updated: RoutingProfile = { ...currentProfile, scope: next };
    if (layerSel === 'global') setProfiles({ ...profiles, global: updated });
    else if (modelKey != null) setModelProfile(modelKey, updated);
    addToast(t('已将 {{provider}} 加入本层参与名单草稿，保存路由后生效', { provider }));
  };

  const renderCandidate = (c: RoutingQueueEntryItem, i: number): JSX.Element => (
    <li key={c.id} className={`rt-candidate${i === 0 ? ' is-primary' : ''}`}>
      <span className="rt-candidate-rank" aria-hidden="true">{i + 1}</span>
      <span className="rt-candidate-main">
        <span className="rt-candidate-role">{i === 0 ? t('首选') : t('备选 {{n}}', { n: i + 1 })}</span>
        <strong>{c.name}</strong>
        <span className="rt-muted form-hint">
          {` · ${c.provider} · ${t(STATUS_HINT[c.state] ?? c.state)}`}
        </span>
      </span>
    </li>
  );

  const setField = (field: ProfileField, state: ReturnType<typeof fieldState>): void => {
    if (!profiles || !currentProfile) return;
    const next = setFieldState(currentProfile, field, state, inheritedProfile);
    if (layerSel === 'global') setProfiles({ ...profiles, global: next });
    else if (modelKey != null) setModelProfile(modelKey, next);
  };
  const patch = (p: Partial<RoutingProfile>): void => {
    if (!profiles || !currentProfile) return;
    const next = { ...currentProfile, ...p };
    if (layerSel === 'global') setProfiles({ ...profiles, global: next });
    else if (modelKey != null) setModelProfile(modelKey, next);
  };

  const inheritSource = layerSel === 'global' ? t('内置默认') : t('全局');
  return (
    <div className="rt-config-overview rt-parity-view">
      <RoutingCanvasLayout
        showGraph={showGraph}
        inflightCount={activity}
        title={scopeTitle}
        note={note}
        groups={
          <ProviderGroupsColumn
            canJoinScope={layerSel !== 'groups' && Boolean(currentProfile)}
            joinedProviders={joinedProviders}
            onJoinScope={joinScope}
            modelFilter={modelFilter}
            onModelFilterChange={setModelFilter}
            locked={locked || savingProfiles}
            balanceOrders={providerBalanceOrder}
            onBalanceOrderChange={(family, value) => {
              const next = { ...(providerBalanceOrder ?? {}) };
              if (value === 'high' || value === 'low') next[family] = value;
              else delete next[family];
              onProviderBalanceOrder(Object.keys(next).length ? next : undefined);
            }}
          />
        }
      >
        <div className="routing-config-card routing-canvas-source rt-workspace-editor" data-route-source>
          <div className="routing-config-card-scroll">
            <header className="routing-config-head">
              <div>
                <span className="routing-config-eyebrow">{eyebrow}<span className="sr-only"> {t('分层档案')}</span></span>
                <h2>{scopeTitle}</h2>
                <p className="routing-config-desc">
                  {layerSel === 'groups'
                    ? t('调整路由组内的成员和顺序。')
                    : layerSel === 'global'
                      ? t('为没有独立配置的模型设置默认规则。')
                      : t('只覆盖此模型需要调整的规则，其余沿用全局默认。')}
                </p>
              </div>
              <Button variant="outline" size="sm" aria-expanded={showGraph} onClick={() => setShowGraph((open) => !open)}>
                {t('路由关系图')}
              </Button>
              <Button variant="outline" size="sm" onClick={scrollToSticky}>
                {t('会话粘滞')}
              </Button>
              {modelKey ? (
                <Button variant="outline" size="sm" className="rt-config-delete" disabled={savingProfiles}
                  onClick={() => removeModel(modelKey)}>
                  <Trash2 size={13} /> {t('删除')}
                </Button>
              ) : null}
            </header>

            {noProfiles ? (
              <div className="rt-notice rt-notice-warn" role="status">{t('当前服务未提供路由档案，不能保存到服务器。')}</div>
            ) : !enabled ? (
              <div className="rt-workspace-note" role="status">{t('多规则未启用。可以编辑，启用后新请求才会使用档案。')}</div>
            ) : null}
            {profileConflict ? (
              <div className="rt-notice rt-notice-warn" role="status">
                <p>{t('服务器上的路由版本已变化，或无法验证保存结果。没有继续写入，本页草稿仍保留。')}</p>
                <div className="rt-workspace-save-actions">
                  {dirty ? <Button variant="outline" size="sm" onClick={() => void copyJson()}>{t('复制档案草稿')}</Button> : null}
                  <Button variant="outline" size="sm" onClick={reloadWithConfirm} disabled={loading || savingProfiles || enabledBusy}>{t('重新读取')}</Button>
                </div>
              </div>
            ) : !noProfiles && !policyRevision && !loading ? (
              <div className="rt-notice rt-notice-warn" role="status">{t('当前服务未提供版本校验。为避免覆盖他人的修改，不能保存。')}</div>
            ) : null}
            {!profilesEndpointReady ? (
              <div className="rt-notice rt-notice-warn" role="status">
                {t('保存端点未就绪：修改只在本页，刷新即丢 —— 可先「复制 JSON」留档')}
              </div>
            ) : null}

            {layerSel === 'groups' ? (
              profiles ? (
                <>
                  {activeGroup && onConfigureGroupParallel && parallelConfig.view ? (() => {
                    const targetId = `group:${activeGroup.id}`;
                    const eff = effectiveParallelFor(parallelConfig.view!.settings, targetId);
                    const listed = isTargetEnabled(parallelConfig.view!.settings, targetId);
                    const text = eff.enabled
                      ? t('{{n}} 路并发 · 补位 {{m}}{{mode}}', {
                          n: eff.concurrency,
                          m: eff.refillAttempts,
                          mode: eff.isOverride ? t(' · 单独配置') : '',
                        })
                      : listed && !parallelConfig.view!.settings.enabled
                        ? t('已勾选 · 待开启总开关')
                        : t('未开启');
                    const activeMembers = activeGroup.members.filter((m) => m.included);
                    return (
                      <div className="rt-protection-summary rt-parallel-summary">
                        <span>{t('并发请求')}</span>
                        <Badge tone={eff.enabled ? 'info' : 'neutral'}>{text}</Badge>
                        <button
                          type="button"
                          className="rt-link-btn"
                          disabled={savingProfiles}
                          onClick={() =>
                            onConfigureGroupParallel({
                              id: targetId,
                              label: activeGroup.name || activeGroup.id,
                              providerCount: new Set(activeMembers.map((m) => m.provider)).size,
                              accountCount: activeMembers.length,
                            })
                          }
                        >
                          {t('配置')}
                        </button>
                      </div>
                    );
                  })() : null}
                  <GroupEditor
                    groups={profiles.groups}
                    onChange={patchGroupList}
                    focusId={groupSel || null}
                    globalPriority={inheritedProfile.priority ?? undefined}
                    inheritedSticky={inheritedProfile.sticky}
                  />
                </>
              ) : null
            ) : currentProfile && profiles ? (
              <>
                <div className="routing-config-rules">
                  <TriStateField
                    label={t('路由策略')}
                    hint={t('同优先级组内怎么挑供应商。')}
                    state={fieldState(currentProfile, 'strategy')}
                    onStateChange={(s) => setField('strategy', s)}
                    allowClear={false}
                    clearNote=""
                    inheritNote={t('沿用{{src}}的策略：当前为「{{v}}」。下层改了这里跟着变。', {
                      src: inheritSource,
                      v: t(STRATEGY_LABELS[inheritedProfile.strategy ?? 'weighted']),
                    })}
                  >
                    <select
                      className="form-input"
                      aria-label={t('路由策略')}
                      value={currentProfile.strategy ?? inheritedProfile.strategy ?? 'weighted'}
                      onChange={(e) => patch({ strategy: e.target.value as RouteStrategy })}
                    >
                      {(Object.keys(STRATEGY_LABELS) as RouteStrategy[]).map((k) => (
                        <option key={k} value={k}>{t(STRATEGY_LABELS[k])}</option>
                      ))}
                    </select>
                  </TriStateField>

                  <TriStateField
                    label={t('会话粘滞')}
                    hint={t('同一会话是否跟住同一供应商（复用上游上下文缓存）。')}
                    state={fieldState(currentProfile, 'sticky')}
                    onStateChange={(s) => setField('sticky', s)}
                    allowClear={false}
                    clearNote=""
                    inheritNote={t('沿用{{src}}的粘性档位：当前为「{{v}}」。', {
                      src: inheritSource,
                      v: t(STICKY_LABELS[inheritedProfile.sticky ?? 'auto']),
                    })}
                  >
                    <select
                      className="form-input"
                      aria-label={t('会话粘滞')}
                      value={currentProfile.sticky ?? inheritedProfile.sticky ?? 'auto'}
                      onChange={(e) => patch({ sticky: e.target.value as StickyMode })}
                    >
                      {(Object.keys(STICKY_LABELS) as StickyMode[]).map((k) => (
                        <option key={k} value={k}>{t(STICKY_LABELS[k])}</option>
                      ))}
                    </select>
                  </TriStateField>
                </div>

                <div className="rt-priority-summary">
                  <span>{t('生效优先级')}</span>
                  <span className="rt-chip rt-chip-default rt-chip-sm">
                    {prioritySummaryText(currentProfile.priority, currentProfile.sticky ?? inheritedProfile.sticky, t)}
                  </span>
                  <button type="button" className="rt-link-btn" onClick={() => setPriorityOpen(true)}>
                    {t('调整')}
                  </button>
                </div>

                <TriStateField
                  label={t('参与名单')}
                  hint={t('限定这个模型能走哪些提供商；名单外的供应商在选路前就被裁掉。')}
                  state={fieldState(currentProfile, 'scope')}
                  onStateChange={(s) => setField('scope', s)}
                  clearNote={t('不限制提供商与账号（空名单 = 谁都能参与）。')}
                  inheritNote={t('沿用{{src}}的名单：{{v}}', {
                    src: inheritSource,
                    v: scopeSummary(t, inheritedProfile.scope),
                  })}
                >
                  {(() => {
                    const s = currentProfile.scope ?? { provider_scope: 'all' as const, providers: [], disabled_providers: [] };
                    const setScope = (next: Partial<RoutingScope>): void => patch({ scope: { ...s, ...next } });
                    return (
                      <>
                        <div className="rt-subfield">
                          <label>{t('参与方式')}</label>
                          <select
                            className="form-input"
                            aria-label={t('参与方式')}
                            value={s.provider_scope}
                            onChange={(e) => setScope({ provider_scope: e.target.value as RoutingScope['provider_scope'] })}
                          >
                            <option value="all">{t('全部提供商（自动并入新出现的）')}</option>
                            <option value="listed">{t('仅加入的参与')}</option>
                          </select>
                          <span className="form-hint">
                            {s.provider_scope === 'all'
                              ? t('新增提供商自动参与；移出本路由的不会自动加回。右侧「加入本路由名单」可把供应商显式加入。')
                              : t('只有加入的提供商参与，新增提供商需要手动加入。')}
                          </span>
                        </div>
                        <div className="rt-scope-summary" role="status">
                          {t('已加入 {{n}} 个提供商；排除 {{m}} 个。名单在右侧账号组卡片「更多」里维护。', {
                            n: s.providers.length, m: s.disabled_providers.length,
                          })}
                          {s.providers.length >= ROUTING_CAPS.MAX_PROVIDERS ? (
                            <span> · {t('已达上限 {{cap}}', { cap: ROUTING_CAPS.MAX_PROVIDERS })}</span>
                          ) : null}
                        </div>
                      </>
                    );
                  })()}
                </TriStateField>

                <TriStateField
                  label={t('能力需求')}
                  hint={t('本层声明的能力需求会保存进档案；当前数据面暂不据此过滤候选（预演同口径），不会伪造过滤结果。')}
                  state={fieldState(currentProfile, 'needs')}
                  onStateChange={(s) => setField('needs', s)}
                  clearNote={t('不要求任何能力（等价于三个能力全不要求）。')}
                  inheritNote={t('沿用{{src}}的需求：{{v}}', {
                    src: inheritSource,
                    v: needsSummary(t, inheritedProfile.needs),
                  })}
                >
                  {(() => {
                    const n = currentProfile.needs ?? { tools: false, images: false, video: false };
                    return (
                      <div className="rt-needs-row">
                        {([['tools', '工具调用'], ['images', '图片理解'], ['video', '视频']] as Array<[keyof RequestNeeds, string]>).map(([k, label]) => (
                          <label key={k} className="rt-needs-item">
                            <input type="checkbox" checked={n[k]}
                              onChange={(e) => patch({ needs: { ...n, [k]: e.target.checked } })} />
                            <span>{t(label)}</span>
                          </label>
                        ))}
                      </div>
                    );
                  })()}
                </TriStateField>

                <TriStateField
                  label={t('默认路由组')}
                  hint={t('本层为该模型指定默认路由组；请求与 API Key 都没指定组时用它。')}
                  state={fieldState(currentProfile, 'default_group')}
                  onStateChange={(s) => setField('default_group', s)}
                  clearNote={t('不指定默认组：直接按上面的档案选路，不叠加组规则。')}
                  inheritNote={t('沿用{{src}}的默认组：{{v}}', {
                    src: inheritSource,
                    v: inheritedProfile.default_group || t('（下层的默认组）'),
                  })}
                >
                  <input
                    className="form-input"
                    list="rt-group-ids"
                    aria-label={t('默认路由组')}
                    placeholder={t('路由组 id，如 gpt4o-fast')}
                    value={currentProfile.default_group ?? ''}
                    onChange={(e) => patch({ default_group: e.target.value })}
                  />
                  <datalist id="rt-group-ids">
                    {groupIds.map((g) => <option key={g} value={g} />)}
                  </datalist>
                  <div className="form-hint">
                    {t('必须是已存在的路由组 id（见下方「路由组」）；写错 = 找不到组，只会走 global。')}
                  </div>
                </TriStateField>

                {layerSel === 'global' ? (
                  <div className="rt-protection-summary routing-prefix-row">
                    <Shield size={14} aria-hidden="true" />
                    <span className="routing-prefix-label">{t('供应商前缀模型名')}</span>
                    <span className="rt-config-note rt-prefix-tip">
                      {t('开启后，模型列表会额外输出「供应商名/模型名」格式，用于按供应商定向调用（原有不带前缀的模型名仍保留）。')}
                    </span>
                    <Switch
                      checked={Boolean(policy?.provider_prefixed_models)}
                      disabled={savingProfiles || enabledBusy || prefixBusy || profileConflict || !policyRevision}
                      ariaLabel={t('供应商前缀模型名')}
                      onChange={async (checked) => {
                        setPrefixBusy(true);
                        try {
                          await toggleProviderPrefixed(checked);
                        } finally {
                          setPrefixBusy(false);
                        }
                      }}
                    />
                  </div>
                ) : null}

                <div className="rt-protection-summary rt-parallel-summary">
                  <span>{t('并发请求')}</span>
                  <Badge tone={parallelEffective?.enabled ? 'info' : 'neutral'}>
                    {(() => {
                      if (!parallelSettings) return t('读取中…');
                      if (!parallelTargetId) {
                        return parallelSettings.enabled
                          ? t('已开启 · {{n}} 个目标启用', { n: parallelSettings.enabledTargets.length })
                          : t('未开启');
                      }
                      if (parallelEffective?.enabled) {
                        return t('{{n}} 路并发 · 补位 {{m}}{{mode}}', {
                          n: parallelEffective.concurrency,
                          m: parallelEffective.refillAttempts,
                          mode: parallelEffective.isOverride ? t(' · 单独配置') : '',
                        });
                      }
                      if (parallelListed && !parallelSettings.enabled) return t('已勾选 · 待开启总开关');
                      return t('未开启');
                    })()}
                  </Badge>
                  <button
                    type="button"
                    className="rt-link-btn"
                    disabled={savingProfiles}
                    onClick={() => {
                      if (parallelTargetId) {
                        setParallelDialogError('');
                        setParallelDialogOpen(true);
                      } else {
                        openParallelPanel();
                      }
                    }}
                  >
                    {parallelTargetId ? t('配置') : t('打开配置')}
                  </button>
                </div>

                {isProfileEmpty(currentProfile) ? (
                  <div className="rt-state-note rt-state-inherit">
                    {t('本层全部字段都是「继承」：这一层等价于不存在（不产生任何覆盖）。')}
                  </div>
                ) : null}

                {layerSel === 'global' ? (
                  <ProviderConsumptionOrder
                    value={providerBalanceOrder}
                    onChange={onProviderBalanceOrder}
                    profilesEnabled={enabled}
                    disabled={savingProfiles || enabledBusy || profileConflict || noProfiles}
                  />
                ) : null}

              </>
            ) : (
              <div className="rt-state-note rt-state-inherit">
                {loading ? t('读取路由配置') : t('选择作用范围后配置路由')}
              </div>
            )}
          </div>

          <footer className={`routing-config-draft${dirty ? ' is-dirty' : ''}`}>
            <span className="routing-draft-state" role="status">
              {savingProfiles ? t('正在保存档案…') : noProfiles || !profiles ? t('当前没有可保存的档案')
                : dirty ? t('有未保存的修改') : t('已保存')}
            </span>
            <div className="right">
              <Button
                variant="outline"
                size="sm"
                disabled={!dirty || savingProfiles}
                onClick={() => { setProfiles(savedProfiles); addToast(t('已放弃未保存的修改')); }}
              >
                {t('撤销修改')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={saveProfiles}
                disabled={!dirty || savingProfiles || loading || enabledBusy || queueLoading || pvLoading || !profiles || noProfiles || !profilesEndpointReady || !policyRevision || profileConflict}
              >
                {savingProfiles ? <Loader2 size={13} className="spin" /> : null}
                {changes?.needsConfirm ? t('检查后保存') : t('保存路由')}
              </Button>
            </div>
          </footer>
        </div>
      </RoutingCanvasLayout>

      {parallelDialogOpen && parallelDialogTarget && parallelSettings ? (
        <RoutingParallelTargetDialog
          target={parallelDialogTarget}
          settings={parallelSettings}
          busy={parallelConfig.busy}
          error={parallelDialogError || parallelConfig.error}
          onSave={(enabled, override) => saveParallelTarget(parallelDialogTarget.id, enabled, override)}
          onOpenOverview={() => choosePanel('parallel')}
          onClose={() => setParallelDialogOpen(false)}
        />
      ) : null}

      {priorityOpen && currentProfile ? (
        <RoutingPriorityDialog
          title={layerSel === 'global' ? t('全局默认') : (modelKey || t('模型覆盖'))}
          value={currentProfile.priority}
          globalValue={layerSel === 'global' ? undefined : inheritedProfile.priority ?? undefined}
          sticky={currentProfile.sticky ?? inheritedProfile.sticky}
          onChange={(next) => patch({ priority: next ?? null })}
          onClose={() => setPriorityOpen(false)}
        />
      ) : null}

      {/* AIGX 独有：档案工具 / 预演 / 模型覆盖对比（折叠，保留能力） */}
      <details className="rt-workspace-more">
        <summary>{t('档案工具')}</summary>
        <div className="rt-workspace-more-actions">
          <Button variant="outline" size="sm" onClick={() => void copyJson()} disabled={!profiles}>
            <Copy size={13} /> {t('复制 JSON')}
          </Button>
          <Button variant="outline" size="sm" onClick={() => setShowJson((open) => !open)}>
            {showJson ? t('收起 JSON') : t('查看 JSON')}
          </Button>
          {modelKey ? (
            <Button variant="outline" size="sm" disabled={savingProfiles} onClick={() => removeModel(modelKey)}>
              <Trash2 size={13} /> {t('删除「{{name}}」的档案', { name: modelKey })}
            </Button>
          ) : null}
          {policyRevision && savedProfiles && profiles && !dirty ? (
            <Button variant="outline" size="sm" onClick={() => void reviewRollback()} disabled={savingProfiles || profileConflict}>
              {t('查看上一版档案')}
            </Button>
          ) : null}
        </div>
        {showJson && profiles ? (
          <textarea
            className="form-input rt-json rt-mt10"
            aria-label={t('档案 JSON')}
            readOnly
            value={JSON.stringify(profiles, null, 2)}
          />
        ) : null}
      </details>

      <section aria-label={t('已保存配置的候选预演')} tabIndex={-1}>
        <details className="rt-workspace-more rt-workspace-forecast">
          <summary>{t('已保存配置的候选预演')}</summary>
          <Card title={t('已保存配置的候选预演')}>
            <div className="rt-notice">
              {t('只读取服务端已保存的配置与当前状态。不包含草稿、不发送上游请求，也不保证下次实际结果。')}
            </div>
            <div className="rt-flex-row rt-mt10">
              <input
                ref={forecastInput}
                className="form-input rt-input-320"
                placeholder={t('输入模型名（请求名），如 gpt-4o')}
                aria-label={t('输入模型名（请求名），如 gpt-4o')}
                value={queueModel ?? modelKey ?? ''}
                disabled={queueLoading}
                onChange={(e) => { setQueueModel(e.target.value); }}
                onKeyDown={(e) => { if (e.key === 'Enter') void loadQueue(); }}
              />
              <Button variant="outline" onClick={() => void loadQueue()} disabled={queueLoading || savingProfiles || enabledBusy || loading || !(queueModel ?? modelKey ?? '').trim()}>
                {queueLoading ? <Loader2 size={13} className="spin" /> : null}
                {t('预演')}
              </Button>
            </div>
            {queueError ? <div className="rt-notice rt-notice-warn rt-mt10" role="status">{queueError}</div> : null}
            {queue && queueResultModel === (queueModel ?? modelKey ?? '').trim() ? (
              <div className="rt-mt12">
                <div className="rt-flex-row rt-flex-row--center">
                  <span className="rt-muted">{t('命中层：')}</span>
                  {queue.appliedLayers?.length ? (
                    queue.appliedLayers.map((l: Layer) => <LayerChip key={l} layer={l} size="md" />)
                  ) : (
                    <span className="rt-muted">{t('（未命中任何档案层，只走内置默认）')}</span>
                  )}
                  <span className="rt-muted rt-ml8">
                    {t('生效策略：')}{queue.strategy}{' · '}{t('粘性：')}{queue.sticky}{' · '}{t('生效优先级：')}
                    {queue.priority === 'consumption' ? t('消耗顺序 > 会话粘滞') : t('会话粘滞 > 消耗顺序')}
                  </span>
                </div>
                {queue.ordered?.length ? (
                  <ul className="rt-list rt-list--candidates">
                    {queue.ordered.map((c, i) => renderCandidate(c, i))}
                  </ul>
                ) : <PreviewEmpty state={queue.previewState} />}
                <PreviewExclusions channels={queue.blocked} />
              </div>
            ) : null}
          </Card>
        </details>
      </section>

      <details className="rt-workspace-more rt-workspace-forecast">
        <summary>{t('高级预演')}</summary>
        <Card title={t('指定组与规则来源')}>
          <div className="rt-notice">
            {t('可指定路由组，查看每条规则来自哪一层。可勾选「模拟首选失败」或「使用当前层草稿」做只读推演（草稿仅在内存副本判定，不落库）；不模拟工具、图片、视频或客户 Key 权限。')}
          </div>
          <div className="rt-flex-row rt-flex-row--center rt-mt10">
            <input
              className="form-input rt-input-280"
              placeholder={t('模型名（请求名）')}
              value={pvModel}
              disabled={pvLoading}
              aria-label={t('模型名（请求名）')}
              onChange={(e) => { setPvModel(e.target.value); }}
            />
            <input
              className="form-input rt-input-200"
              list="rt-group-ids-preview"
              placeholder={t('指定组 id（可选）')}
              value={pvGroup}
              disabled={pvLoading}
              aria-label={t('指定组 id（可选）')}
              onChange={(e) => { setPvGroup(e.target.value); }}
            />
            <datalist id="rt-group-ids-preview">
              {groupIds.map((g) => <option key={g} value={g} />)}
            </datalist>
            <Button variant="outline" onClick={() => void runPreview({ failFirst: pvFailFirst, useDraft: pvUseDraft })} disabled={pvLoading || savingProfiles || enabledBusy || loading || !pvModel.trim()}>
              {pvLoading ? <Loader2 size={13} className="spin" /> : null}
              {t('预演')}
            </Button>
          </div>
          <div className="rt-needs-row rt-mt10">
            <label className="rt-needs-item">
              <input type="checkbox" checked={pvFailFirst} onChange={(e) => setPvFailFirst(e.target.checked)} />
              <span>{t('模拟首选失败（推演备选接管）')}</span>
            </label>
            <label className="rt-needs-item">
              <input type="checkbox" checked={pvUseDraft} onChange={(e) => setPvUseDraft(e.target.checked)} />
              <span>{t('使用当前选中层未保存草稿')}</span>
            </label>
          </div>
          {pvNotReady ? (
            <div className="rt-notice rt-notice-warn rt-mt10">
              {t('预演端点尚未就绪（404/405）。就绪后这里会显示：命中层、逐字段来源、候选与被裁原因 —— 全部取自后端的同一次判定，界面不复算。')}
            </div>
          ) : pv && pv.model === pvModel.trim() && (pv.groupId ?? '') === pvGroup.trim() ? (
            <div className="rt-mt12">
              <div className="rt-flex-row rt-flex-row--center">
                {pv.draftApplied ? <Badge tone="warning">{t('含未保存草稿（仅本次内存推演）')}</Badge> : null}
                {pv.simulatedFailFirst ? <Badge tone="info">{t('已模拟首选失败')}</Badge> : null}
                <span className="rt-muted">{t('命中层：')}</span>
                {pv.appliedLayers?.length ? (
                  pv.appliedLayers.map((l: Layer) => <LayerChip key={l} layer={l} size="md" />)
                ) : (
                  <span className="rt-muted">{t('（未命中任何档案层，只走内置默认）')}</span>
                )}
                {pv.groupId ? <Badge tone="info">{t('预演指定组：{{id}}', { id: pv.groupId })}</Badge> : null}
              </div>
              {pv.profile ? (
                <div className="rt-table-wrap rt-mt10">
                  <table className="rt-table">
                    <thead>
                      <tr><th>{t('字段')}</th><th>{t('生效值')}</th><th>{t('来源层')}</th></tr>
                    </thead>
                    <tbody>
                      {PROFILE_FIELDS.map((f) => (
                        <tr key={f}>
                          <td>{t(PROFILE_FIELD_LABELS[f])}</td>
                          <td>{profileFieldText(pv.profile as RoutingProfile, f, t)}</td>
                          <td><LayerChip layer={pv.provenance ? pv.provenance[f] : undefined} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
              {pv.ordered?.length ? (
                <ul className="rt-list rt-list--spaced rt-list--candidates">
                  {pv.ordered.map((c, i) => renderCandidate(c, i))}
                </ul>
              ) : pv.simulatedFailFirst ? <p className="form-hint">{t('模拟首选失败后没有备选渠道可用。')}</p> : <PreviewEmpty state={pv.previewState} />}
              <PreviewExclusions channels={pv.blocked} />
            </div>
          ) : null}
        </Card>
      </details>

      <details className="rt-workspace-more" onToggle={(event) => setShowWorkspace(event.currentTarget.open)}>
        <summary>{t('模型覆盖对比')}</summary>
        {showWorkspace ? <RoutingWorkspace active={mode === 'config'} /> : null}
      </details>
    </div>
  );
}
