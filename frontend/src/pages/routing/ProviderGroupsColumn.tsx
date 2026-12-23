/**
 * 路由配置视图右列 —— 「账号组」（对齐 A2A v3.7.4 `routing-config-panel.tsx` 的
 * `routing-groups-column`）。
 *
 * 每条原生供应渠道独立显示；默认只列启用渠道。
 * 模型筛选只读取统一模型管理的别名绑定，不代表实时可路由。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { RefreshCw, Search } from 'lucide-react';
import { api } from '../../api';
import ConfirmDialog, { type ConfirmState } from '../../components/ConfirmDialog';
import { useToast } from '../../components/Toast';
import { RoutingActions } from '../../components/routing/routing-actions';
import { Button, Loading } from '../../components/ui';
import {
  buildProviderGroups,
  channelStatusPatch,
  filterGroups,
  type ProviderGroup,
  type RouteChannelRow,
} from '../../components/routing/routeChannelGroups';
import { BALANCE_ORDER_FAMILIES, RoutingProviderCard } from '../../components/routing/routing-provider-card';
import { reorderRoute, RoutingDragOverlay, useRoutingDrag } from '../../components/routing/routing-drag';
import { buildSupplyRoutingAccounts } from '../../lib/supplyRoutingAccounts';
import { routingAliasKey } from '../../lib/routingAlias';
import { loadSupplyRoutingChannels, type SupplyRoutingChannel } from './supplyRoutingChannels';
import { useSupplyRoutingModels } from './useSupplyRoutingModels';

export interface ProviderGroupsColumnProps {
  /** 当前层是否允许「加入本路由名单」（layerSel === 'groups' 时为 false） */
  canJoinScope: boolean;
  /** 当前层参与名单里已有的 provider（用于按钮禁用态/说明） */
  joinedProviders: readonly string[];
  /** 把某 provider 加入当前层参与名单（写草稿） */
  onJoinScope(provider: string): void;
  /** 选中统一模型别名（空 = 全部）。 */
  modelFilter: string;
  onModelFilterChange(model: string): void;
  /** 页面级锁定（保存中 / 冲突 / 加载中） */
  locked: boolean;
  /** 家内轮询余额排序（档案 provider_balance_order）；缺省 = 不渲染下拉 */
  balanceOrders?: Partial<Record<'openai_compatible' | 'zai', 'high' | 'low'>>;
  onBalanceOrderChange?(family: 'openai_compatible' | 'zai', value: '' | 'high' | 'low'): void;
}

type Order = 'default' | 'name' | 'enabled';

export default function ProviderGroupsColumn({
  canJoinScope,
  joinedProviders,
  onJoinScope,
  modelFilter,
  onModelFilterChange,
  locked,
  balanceOrders,
  onBalanceOrderChange,
}: ProviderGroupsColumnProps): JSX.Element {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const addToast = useToast();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [channels, setChannels] = useState<SupplyRoutingChannel[] | null>(null);
  const [error, setError] = useState('');

  const [reload, setReload] = useState(0);
  const [showDisabled, setShowDisabled] = useState(false);
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [order, setOrder] = useState<Order>('default');
  const [viewOrder, setViewOrder] = useState<string[]>([]);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const { models, status: modelStatus } = useSupplyRoutingModels(reload);

  useEffect(() => {
    const ac = new AbortController();
    setError('');
    setChannels(null);
    loadSupplyRoutingChannels(ac.signal, true)
      .then((res) => {
        if (ac.signal.aborted) return;
        setChannels(res);
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      });
    return () => ac.abort();
  }, [reload]);

  const native = useMemo(() => channels ?? [], [channels]);
  const accounts = useMemo(() => buildSupplyRoutingAccounts(native, models ?? []), [native, models]);
  const bindings = useMemo(() => new Map(accounts.map(row => [row.channelId, row.aliases])), [accounts]);
  const groups = useMemo(() => buildProviderGroups(native.filter(row => row.status === 'disabled' ? showDisabled : bindings.has(row.id))), [native, bindings, showDisabled]);
  const effectiveFilter = modelStatus === 'ready' ? modelFilter : '';
  const modelFiltered = useMemo(() => {
    if (modelFilter && modelStatus !== 'ready') return [];
    if (!effectiveFilter) return groups;
    return groups.map(group => {
      const rows = group.rows.filter(row => bindings.get(row.id)?.some(alias => routingAliasKey(alias) === routingAliasKey(effectiveFilter)));
      return { ...group, rows, enabledCount: rows.filter(row => row.enabled).length, total: rows.length };
    }).filter(group => group.total > 0);
  }, [groups, bindings, effectiveFilter, modelFilter, modelStatus]);

  const orderedGroups = useMemo((): ProviderGroup[] => {
    const base = [...modelFiltered];
    if (order === 'name') base.sort((a, b) => a.label.localeCompare(b.label));
    else if (order === 'enabled') base.sort((a, b) => b.enabledCount - a.enabledCount || a.label.localeCompare(b.label));
    else if (viewOrder.length) {
      const idx = new Map(viewOrder.map((id, i) => [id, i] as const));
      base.sort((a, b) => (idx.get(a.provider) ?? 1e9) - (idx.get(b.provider) ?? 1e9));
    }
    return base;
  }, [modelFiltered, order, viewOrder]);

  const searched = useMemo(() => filterGroups(orderedGroups, search), [orderedGroups, search]);
  const query = search.trim().toLowerCase();

  const allModels = useMemo(() => [...new Set(accounts.flatMap(row => row.aliases))].sort((a, b) => a.localeCompare(b)), [accounts]);

  const enabledTotal = useMemo(() => groups.reduce((n, g) => n + g.enabledCount, 0), [groups]);


  const expandable = searched.length > 0;
  const groupOpen = (g: ProviderGroup): boolean => Boolean(query) || (open[g.provider] ?? g.enabledCount > 0);
  const allOpen = expandable && searched.every(groupOpen);

  // Alias filtering is diagnostic only; mutable rows must come from the complete current inventory.
  const writable = !locked && !error && channels !== null && !modelFilter;
  const setEnabled = async (rows: RouteChannelRow[], enabled: boolean): Promise<void> => {
    if (!writable || pending.current) return;
    const currentIds = new Set(native.map(channel => channel.id));
    const targets = rows.filter(row => row.enabled !== enabled && currentIds.has(row.id));
    if (!targets.length) return;
    pending.current = true;
    setBusy(true);
    const failed: string[] = [];
    for (const row of targets) {
      try {
        const receipt = await api.patchChannel(row.id, channelStatusPatch(enabled));
        if (receipt?.success !== true) throw new Error(receipt?.error?.message || t('操作失败'));
      } catch (err) { failed.push(`${row.name}: ${err instanceof Error ? err.message : String(err)}`); }
    }
    if (failed.length) addToast(t('账号启停部分完成：成功 {{ok}} 个，失败 {{fail}} 个。{{details}}', {
      ok: targets.length - failed.length, fail: failed.length, details: failed.join('；'),
    }), 'error');
    // Do not leave old controls clickable between completion and the next snapshot.
    setChannels(null);
    setReload(x => x + 1);
    pending.current = false;
    setBusy(false);
  };

  const confirmBulkEnabled = (enabled: boolean): void => {
    const rows = searched.flatMap((g) => g.rows);
    const targets = rows.filter((row) => row.enabled !== enabled);
    if (!writable || !targets.length) return;
    setConfirmState({
      title: enabled ? t('启用当前列表账号') : t('禁用当前列表账号'),
      message: enabled
        ? t('将启用当前列表中的 {{n}} 个已停用供应渠道，立即影响所有路由。确认继续？', { n: targets.length })
        : t('将禁用当前列表中的 {{n}} 个已启用供应渠道，立即影响所有路由。确认继续？', { n: targets.length }),
      confirmText: enabled ? t('启用全部') : t('禁用全部'),
      danger: !enabled,
      onConfirm: () => setEnabled(rows, enabled),
    });
  };

  const hasFilters = Boolean(query || modelFilter);
  const resetFilters = (): void => {
    setSearch('');
    if (modelFilter) onModelFilterChange('');
  };

  // Display order is local: never reorder a filtered subset or write live routing policy.
  const orderLocked = Boolean(query || modelFilter);
  const drag = useRoutingDrag(!locked && !busy && !error && !orderLocked, modelFilter + ':' + query, (drop) => {
    if (drop.kind !== 'provider') return;
    const ids = orderedGroups.map((group) => group.provider);
    reorderRoute(ids, drop.id, drop.target, drop.after);
    setViewOrder(ids);
    setOrder('default');
  });

  const moveGroup = (provider: string, direction: number): void => {
    if (locked || busy || error || orderLocked) return;
    const ids = searched.map((g) => g.provider);
    const i = ids.indexOf(provider);
    const to = i + direction;
    if (i < 0 || to < 0 || to >= ids.length) return;
    [ids[i], ids[to]] = [ids[to], ids[i]];
    setOrder('default');
    setViewOrder(ids);
  };

  const openChannel = (row: RouteChannelRow): void => {
    navigate(`/channels?channel_id=${encodeURIComponent(row.id)}`);
  };

  if (channels === null && !error) {
    return (
      <section className="routing-groups-column" aria-label={t('账号组')}>
        <div className="routing-column-head"><b>{t('账号组')}</b></div>
        <Loading text={t('读取账号组')} />
      </section>
    );
  }

  return (
    <section className="routing-groups-column" data-route-scroll aria-label={t('账号组')}>
      <div className="routing-column-head">
        <b>{t('账号组')}</b>
        <span>{t('{{n}} 个账号启用', { n: enabledTotal })}</span>
        <div className="right">
          <Button variant="outline" size="sm" disabled={!expandable || Boolean(query)}
            onClick={() => setOpen(Object.fromEntries(searched.map((g) => [g.provider, !allOpen])))}>
            {allOpen ? t('折叠全部') : t('展开全部')}
          </Button>
          {writable ? <RoutingActions label={t('账号启停操作')} actions={[
            { label: t('启用当前列表账号'), disabled: busy || !searched.some(g => g.rows.some(r => !r.enabled)),
              onClick: () => confirmBulkEnabled(true) },
            { label: t('禁用当前列表账号'), disabled: busy || !searched.some(g => g.rows.some(r => r.enabled)),
              onClick: () => confirmBulkEnabled(false) },
          ]} /> : null}
        </div>
      </div>

      <div className="rt-groups-tools">
        <label className="rt-groups-search">
          <Search size={13} aria-hidden="true" />
          <input
            type="search"
            value={search}
            placeholder={t('搜索提供商或账号')}
            aria-label={t('搜索提供商或账号')}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <select
          className="form-input rt-groups-order"
          aria-label={t('账号组排序')}
          value={order}
          onChange={(e) => { setOrder(e.target.value as Order); setViewOrder([]); }}
        >
          <option value="default">{t('默认顺序')}</option>
          <option value="name">{t('按名称')}</option>
          <option value="enabled">{t('按启用数')}</option>
        </select>
        <Button variant="outline" size="sm" onClick={() => { setChannels(null); setReload(x => x + 1); }} disabled={busy}
          aria-label={t('刷新账号组')} title={t('刷新账号组')}>
          <RefreshCw size={13} />
        </Button>
      </div>

      <label className="rt-groups-toggle">
        <input type="checkbox" checked={showDisabled} onChange={e => setShowDisabled(e.currentTarget.checked)} />
        <span>{t('显示已停用供应渠道')}</span>
      </label>

      {modelStatus === 'ready' && (allModels.length > 0 || modelFilter) ? (
        <div className="rt-groups-filter">
          <label htmlFor="rt-groups-model-filter">{t('筛选模型别名')}</label>
          <select
            id="rt-groups-model-filter"
            className="form-input"
            aria-label={t('筛选模型别名')}
            value={effectiveFilter}
            onChange={(e) => onModelFilterChange(e.target.value)}
          >
            <option value="">{t('全部')}</option>
            {effectiveFilter && !allModels.includes(effectiveFilter) ? (
              <option value={effectiveFilter} disabled>{effectiveFilter}</option>
            ) : null}
            {allModels.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
          <p className="routing-config-note">{t('仅筛选右侧账号列表，不改变路由配置。')}</p>
        </div>
      ) : null}

      {hasFilters ? (
        <div className="rt-groups-empty-actions">
          <Button variant="outline" size="sm" onClick={resetFilters}>{t('重置筛选')}</Button>
        </div>
      ) : null}

      {modelStatus === 'unavailable' ? (
        <div className="routing-groups-hint" role="status">
          {t('模型别名暂不可用，当前未按别名筛选。')}
          {modelFilter ? <Button variant="outline" size="sm" onClick={() => onModelFilterChange('')}>{t('清除筛选')}</Button> : null}
        </div>
      ) : null}
      <p className="routing-groups-hint">{t('拖动把手或按 Alt + 方向键调整顺序，更多操作在右侧菜单。')}</p>

      {error ? (
        <div className="rt-notice rt-notice-warn" role="alert">
          <p>{t('无法读取账号组：{{error}}', { error })}</p>
          <Button variant="outline" size="sm" onClick={() => setReload((x) => x + 1)}>{t('重试')}</Button>
        </div>
      ) : null}

      <RoutingDragOverlay state={drag.state} />
      <div className="routing-config-listcol" data-route-list aria-busy={busy || undefined}>
        {!error && searched.length === 0 ? (
          <div className="rt-groups-empty-actions">
            <p className="routing-canvas-empty">
              {effectiveFilter
                ? t('当前模型没有对应的账号，请先添加账号或检查模型绑定。')
                : query
                  ? t('没有匹配的提供商或账号')
                  : t('暂无可显示的供应渠道，请在「供应渠道」中添加或启用。')}
            </p>
            {hasFilters ? (
              <Button variant="outline" size="sm" onClick={resetFilters}>{t('重置筛选')}</Button>
            ) : null}
          </div>
        ) : null}
        {searched.map((group, index) => (
          <RoutingProviderCard
            key={group.provider}
            group={group}
            rank={index}
            orderLocked={orderLocked || Boolean(error)}
            startDrag={(event) => drag.start(event, 'provider', group.provider, group.provider)}
            first={index === 0}
            last={index === searched.length - 1}
            open={groupOpen(group)}
            locked={locked || busy || Boolean(error)}
            query={query}
            onOpen={(next) => setOpen((cur) => ({ ...cur, [group.provider]: next }))}
            supplyInventory
            aliasesByChannel={bindings}
            onToggle={writable ? row => void setEnabled([row], !row.enabled) : undefined}
            onToggleGroup={writable ? enabled => void setEnabled(group.rows, enabled) : undefined}
            onMove={(direction) => moveGroup(group.provider, direction)}
            onAccount={openChannel}
            onOpenChannels={() => navigate('/channels')}
            balanceSort={onBalanceOrderChange && (BALANCE_ORDER_FAMILIES as readonly string[]).includes(group.provider)
              ? (balanceOrders?.[group.provider as 'openai_compatible' | 'zai'] ?? '')
              : undefined}
            onBalanceSortChange={onBalanceOrderChange && (BALANCE_ORDER_FAMILIES as readonly string[]).includes(group.provider)
              ? (value) => onBalanceOrderChange(group.provider as 'openai_compatible' | 'zai', value)
              : undefined}
            onJoinScope={canJoinScope && !joinedProviders.includes(group.provider)
              ? () => onJoinScope(group.provider)
              : undefined}
          />
        ))}
      </div>
      <p className="routing-groups-hint">
        {t('此列表仅展示供应渠道，不代表客户请求的实际候选。')}
      </p>
      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
    </section>
  );
}
