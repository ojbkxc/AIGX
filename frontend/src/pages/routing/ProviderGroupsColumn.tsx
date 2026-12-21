/**
 * 路由配置视图右列 —— 「账号组」（对齐 A2A v3.7.4 `routing-config-panel.tsx` 的
 * `routing-groups-column`）。
 *
 * 数据：`GET /api/channels`（AIGX 的**供应渠道** = A2A 的账号；供应商 = `channel_type`）。
 * 启停：`PATCH /api/channels/:id { status: 'enabled' | 'disabled' }`（真实接口，立即生效；
 * 与「渠道」页同一个端点，所以「账号组」与「渠道」页看到的是同一份状态）。
 *
 * 与 A2A 的差异（数据源决定，不造假）：
 *  - 没有账号级「到期/积分」→ 卡片的消耗顺序只保留「余额排序」说明，不渲染积分下拉。
 *  - 参与本路由名单是**档案草稿**（`scope.providers` / `disabled_providers`），
 *    与渠道启停是两套语义 → 「加入本路由名单」在卡片「更多」菜单里，写草稿，
 *    需要「保存路由」才生效。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { RefreshCw, Search } from 'lucide-react';
import { api } from '../../api';
import { useToast } from '../../components/Toast';
import { Button, Loading } from '../../components/ui';
import {
  buildProviderGroups,
  channelStatusPatch,
  filterGroups,
  type ProviderGroup,
  type RouteChannelRow,
} from '../../components/routing/routeChannelGroups';
import { BALANCE_ORDER_FAMILIES, RoutingProviderCard } from '../../components/routing/routing-provider-card';
import { RoutingActions } from '../../components/routing/routing-actions';

export interface ProviderGroupsColumnProps {
  /** 当前层是否允许「加入本路由名单」（layerSel === 'groups' 时为 false） */
  canJoinScope: boolean;
  /** 当前层参与名单里已有的 provider（用于按钮禁用态/说明） */
  joinedProviders: readonly string[];
  /** 把某 provider 加入当前层参与名单（写草稿） */
  onJoinScope(provider: string): void;
  /** 选中模型筛选（AIGX：按渠道 models 过滤；空 = 全部） */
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
  const addToast = useToast();
  const navigate = useNavigate();
  const [channels, setChannels] = useState<import('../../types').ChannelItem[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [order, setOrder] = useState<Order>('default');
  const [viewOrder, setViewOrder] = useState<string[]>([]);
  const [pending, setPending] = useState<Set<string>>(() => new Set());
  const pendingRef = useRef(false);

  useEffect(() => {
    const ac = new AbortController();
    setError('');
    api.listChannels({}, ac.signal)
      .then((res) => {
        if (ac.signal.aborted) return;
        const list = (res?.data ?? []) as unknown as import('../../types').ChannelItem[];
        setChannels(list);
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      });
    return () => ac.abort();
  }, [reload]);

  const groups = useMemo(() => (channels ? buildProviderGroups(channels) : []), [channels]);

  /** 模型筛选：渠道 `models` 为空 = 全部模型（与「渠道」页口径一致）。 */
  const modelFiltered = useMemo(() => {
    if (!modelFilter) return groups;
    return groups
      .map((group) => {
        const rows = group.rows.filter((row) => {
          const models = row.channel.models ?? [];
          return models.length === 0 || models.includes(modelFilter);
        });
        return { ...group, rows, enabledCount: rows.filter((r) => r.enabled).length, total: rows.length };
      })
      .filter((group) => group.total > 0);
  }, [groups, modelFilter]);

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

  const allModels = useMemo(() => {
    const seen = new Set<string>();
    for (const group of groups) for (const row of group.rows) for (const m of row.channel.models ?? []) seen.add(m);
    return [...seen].sort((a, b) => a.localeCompare(b));
  }, [groups]);

  const enabledTotal = useMemo(() => groups.reduce((n, g) => n + g.enabledCount, 0), [groups]);
  const totalAccounts = useMemo(() => groups.reduce((n, g) => n + g.total, 0), [groups]);

  const expandable = searched.length > 0;
  const allOpen = expandable && searched.every((g) => Boolean(open[g.provider]) || Boolean(query));

  /** 批量启停：逐条 PATCH；失败逐条报，不整体回滚（服务端每条独立）。 */
  const setEnabled = useCallback(async (rows: RouteChannelRow[], enabled: boolean): Promise<void> => {
    const targets = rows.filter((row) => row.enabled !== enabled);
    if (!targets.length || pendingRef.current) return;
    pendingRef.current = true;
    setBusy(true);
    setPending(new Set(targets.map((row) => row.id)));
    const failed: string[] = [];
    try {
      for (const row of targets) {
        try {
          await api.patchChannel(row.id, channelStatusPatch(enabled));
        } catch (err) {
          failed.push(`${row.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (failed.length) {
        addToast(t('账号启停部分完成：成功 {{ok}} 个，失败 {{fail}} 个。{{details}}', {
          ok: targets.length - failed.length, fail: failed.length, details: failed.join('；'),
        }), 'error');
      } else {
        addToast(enabled
          ? t('已启用 {{n}} 个账号', { n: targets.length })
          : t('已禁用 {{n}} 个账号', { n: targets.length }));
      }
      setReload((x) => x + 1);
    } finally {
      pendingRef.current = false;
      setBusy(false);
      setPending(new Set());
    }
  }, [addToast, t]);

  const moveGroup = (provider: string, direction: number): void => {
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
          <RoutingActions
            label={t('账号启停操作')}
            actions={[
              {
                label: t('启用当前列表账号'),
                disabled: locked || busy || !searched.some((g) => g.rows.some((r) => !r.enabled)),
                onClick: () => void setEnabled(searched.flatMap((g) => g.rows), true),
              },
              {
                label: t('禁用当前列表账号'),
                disabled: locked || busy || !searched.some((g) => g.rows.some((r) => r.enabled)),
                onClick: () => void setEnabled(searched.flatMap((g) => g.rows), false),
              },
            ]}
          />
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
        <Button variant="outline" size="sm" onClick={() => setReload((x) => x + 1)} disabled={busy}
          aria-label={t('刷新账号组')} title={t('刷新账号组')}>
          <RefreshCw size={13} />
        </Button>
      </div>

      {allModels.length ? (
        <div className="rt-groups-filter">
          <label htmlFor="rt-groups-model-filter">{t('筛选模型')}</label>
          <select
            id="rt-groups-model-filter"
            className="form-input"
            aria-label={t('筛选模型')}
            value={modelFilter}
            onChange={(e) => onModelFilterChange(e.target.value)}
          >
            <option value="">{t('全部')}</option>
            {allModels.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
          <p className="routing-config-note">{t('仅筛选右侧账号列表，不改变路由配置。')}</p>
        </div>
      ) : null}

      <p className="routing-groups-hint">{t('拖动把手或按 Alt + 方向键调整顺序，更多操作在右侧菜单。')}</p>

      {error ? (
        <div className="rt-notice rt-notice-warn" role="alert">
          <p>{t('无法读取账号组：{{error}}', { error })}</p>
          <Button variant="outline" size="sm" onClick={() => setReload((x) => x + 1)}>{t('重试')}</Button>
        </div>
      ) : null}

      <div className="routing-config-listcol" data-route-list aria-busy={busy || undefined}>
        {!error && searched.length === 0 ? (
          <p className="routing-canvas-empty">
            {modelFilter
              ? t('当前模型没有对应的账号，请先添加账号或检查模型绑定。')
              : query
                ? t('没有匹配的提供商或账号')
                : t('还没有账号，先在账号页添加；有账号的提供商才会出现在这里')}
          </p>
        ) : null}
        {searched.map((group, index) => (
          <RoutingProviderCard
            key={group.provider}
            group={group}
            rank={index}
            first={index === 0}
            last={index === searched.length - 1}
            open={Boolean(query) || Boolean(open[group.provider])}
            locked={locked || busy}
            query={query}
            onOpen={(next) => setOpen((cur) => ({ ...cur, [group.provider]: next }))}
            onToggle={(row) => void setEnabled([row], !row.enabled)}
            onToggleGroup={(enabled) => void setEnabled(group.rows, enabled)}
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
        {pending.size > 0 ? (
          <p className="routing-groups-hint" role="status">{t('正在保存 {{n}} 个账号的启停…', { n: pending.size })}</p>
        ) : null}
      </div>
      <p className="routing-groups-hint">
        {t('共 {{n}} 个账号（{{m}} 个提供商）；启停立即生效，与「渠道」页同步。', { n: totalAccounts, m: groups.length })}
      </p>
    </section>
  );
}
