/**
 * 路由「账号组」卡（`/routing` 配置视图右列）—— 对齐 A2A v3.7.4 `routing-provider-card.tsx`。
 *
 * 卡头：拖动把手 · 序号 · 供应商标记 · 名称 + 「{selected}/{total} 个账号启用」
 *      · 展开三角 · 启用开关 · 设置 · 更多（启用全部 / 禁用全部 / 上移 / 下移）
 * 卡身：消耗顺序行（AIGX 只能做家内轮询的余额排序；积分规则 AIGX 不存在，整段不渲染）
 * 展开：渠道行（= A2A 的 account 行）：启用开关 · 名称 · 优先级/权重/失败策略 ·
 *      余额（若有）· 「账号设置」跳到渠道编辑页。
 *
 * ── 与 A2A 的差异（数据源决定，不造假数据）────────────────────────
 *  - **参与本路由**：AIGX 的路由名单是「档案级 `scope.providers`」，与渠道启停是两套
 *    语义（渠道启停 = 数据面全局生效；档案名单 = 选路前裁剪）。本卡是「账号组」，
 *    对应 A2A 的全局账号视图，开关 = 渠道启停；「加入本路由名单」是卡内「更多」里的
 *    独立动作，写的是草稿（要保存才生效），和启停不能混成一个开关。
 *  - **拖动排序**：AIGX 渠道顺序由「渠道」页的优先级 / 权重决定，路由算法按权重选，
 *    所以本卡不提供「拖了就改了选路」的假动作——把手只调整当前页面的显示顺序。
 */
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp, ChevronDown, GripVertical, Plus, Settings2 } from 'lucide-react';
import Switch from '../ui/Switch';
import { routingOrderKey, RoutingActions, RoutingProviderMark } from './routing-actions';
import type { ProviderGroup, RouteChannelRow } from './routeChannelGroups';

export interface RoutingProviderCardProps {
  group: ProviderGroup;
  /** 本卡在列表中的序号（0 起；-1 = 不显示） */
  rank: number;
  orderLocked?: boolean;
  startDrag?(event: React.PointerEvent): void;
  first: boolean;
  last: boolean;
  open: boolean;
  /** 页面忙碌（保存中 / 加载中）时全部控件 lock */
  locked: boolean;
  /** 搜索词（有值时行内高亮匹配） */
  query: string;
  onOpen(open: boolean): void;
  supplyInventory?: boolean;
  aliasesByChannel?: ReadonlyMap<string, readonly string[]>;
  onToggle?(row: RouteChannelRow): void;
  onToggleGroup?(enabled: boolean): void;
  onMove(direction: number): void;
  onAccount(row: RouteChannelRow): void;
  /** 把本供应商名下的全部渠道「加入本路由名单」（写档案草稿的 scope.providers） */
  onJoinScope?(): void;
  /** 打开渠道编辑页 */
  onOpenChannels?(): void;
  /** 家内轮询余额排序（仅 openai_compatible / zai 家族有值；空串 = 不按余额排序） */
  balanceSort?: '' | 'high' | 'low';
  onBalanceSortChange?(value: '' | 'high' | 'low'): void;
}

/** 支持 `provider_balance_order` 的提供商家族（与后端 ProviderBalanceOrders 键一致） */
export const BALANCE_ORDER_FAMILIES = ['openai_compatible', 'zai'] as const;

const FAILURE_POLICY_LABELS = {
  inherit: '跟随全局',
  request_only: '仅本次请求',
  upstream_managed: '上游托管',
} as const;

function formatBalance(row: RouteChannelRow): string | null {
  if (row.balance == null) return null;
  const unit = row.balanceUnit && row.balanceUnit !== 'QUOTA' ? row.balanceUnit : '';
  if (unit === '%') return `${row.balance.toFixed(1)}%`;
  const fixed = Math.abs(row.balance) < 1 ? row.balance.toFixed(4) : row.balance.toFixed(2);
  return unit ? `${fixed} ${unit}` : fixed;
}

export function RoutingProviderCard({
  group,
  rank,
  orderLocked = false,
  startDrag,
  first,
  last,
  open,
  locked,
  query,
  onOpen,
  supplyInventory,
  aliasesByChannel,
  onToggle,
  onToggleGroup,
  onMove,
  onAccount,
  onJoinScope,
  onOpenChannels,
  balanceSort,
  onBalanceSortChange,
}: RoutingProviderCardProps): JSX.Element {
  const { t } = useTranslation();
  const bodyId = `${useId().replace(/:/g, '')}-body`;
  const name = group.label;
  const allEnabled = group.enabledCount === group.total;
  const noneEnabled = group.enabledCount === 0;
  const summary = allEnabled
    ? t('{{n}} 个账号启用', { n: group.enabledCount })
    : t('{{selected}} / {{total}} 个账号启用', { selected: group.enabledCount, total: group.total });
  const [orderHint, setOrderHint] = useState(false);
  const matchedRow = (row: RouteChannelRow): boolean =>
    !query || row.name.toLowerCase().includes(query) || row.id.toLowerCase().includes(query) || name.toLowerCase().includes(query);
  const rows = open ? group.rows : group.rows.slice(0, 3);

  return (
    <section
      data-route-node={group.provider}
      data-route-connected={group.enabledCount > 0 ? '' : undefined}
      data-route-sort={group.provider}
      className={`rt-provider-card${group.enabledCount > 0 ? '' : ' is-off'}`}
    >
      <header>
        <button
          type="button"
          className="rt-config-grip"
          disabled={locked || orderLocked || (first && last)}
          aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
          onPointerDown={startDrag}
          onKeyDown={(e) => routingOrderKey(e, (dir) => {
            if (!(dir < 0 ? first : last)) onMove(dir);
          })}
          title={t('拖动调整顺序（仅影响查看顺序，不改变选路）')}
          aria-label={t('拖动调整 {{name}} 的显示顺序', { name })}
          onClick={() => setOrderHint(true)}
        >
          <GripVertical size={14} />
        </button>
        <span className="rt-config-rank">{rank >= 0 ? String(rank + 1).padStart(2, '0') : '—'}</span>
        <RoutingProviderMark label={name} />
        <button
          type="button"
          className="rt-provider-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => onOpen(!open)}
        >
          <span className="rt-provider-name">
            <b title={name}>{name}</b>
            <small>{summary}</small>
          </span>
          <ChevronDown size={13} aria-hidden="true" className="rt-provider-chevron" />
        </button>
        {onToggleGroup ? <Switch
          checked={group.enabledCount > 0}
          onChange={onToggleGroup}
          disabled={locked}
          ariaLabel={t('启用 {{provider}} 的账号', { provider: name })}
          title={allEnabled ? t('禁用全部账号') : t('启用全部账号')}
        /> : null}
        <RoutingActions
          label={t('账号组操作')}
          actions={[
            ...(onToggleGroup ? [{ label: t('启用全部账号'), disabled: locked || allEnabled, onClick: () => onToggleGroup(true) },
            { label: t('禁用全部账号'), disabled: locked || noneEnabled, onClick: () => onToggleGroup(false) }] : []),
            { label: t('上移查看顺序'), icon: <ArrowUp size={14} />, disabled: locked || orderLocked || first, onClick: () => onMove(-1) },
            { label: t('下移查看顺序'), icon: <ArrowDown size={14} />, disabled: locked || orderLocked || last, onClick: () => onMove(1) },
            ...(onJoinScope
              ? [{ label: t('加入本路由名单'), disabled: locked, onClick: onJoinScope }]
              : []),
          ]}
        />
      </header>

      {onBalanceSortChange && balanceSort !== undefined ? (
        <div className="rt-consumption-order">
          <Settings2 size={13} aria-hidden="true" />
          <span>{t('消耗顺序')}</span>
          <select
            className="form-input rt-consumption-select"
            aria-label={t('{{provider}} 消耗顺序', { provider: name })}
            value={balanceSort}
            disabled={locked}
            onChange={(e) => onBalanceSortChange(e.target.value as '' | 'high' | 'low')}
          >
            <option value="">{t('不按余额排序')}</option>
            <option value="high">{t('余额高的优先')}</option>
            <option value="low">{t('余额低的优先')}</option>
          </select>
          <small>
            {group.balanceUnitConsistent
              ? t('余额排序对家内轮询生效（渠道有余额时）')
              : t('本组余额单位不一致，余额排序不会生效')}
          </small>
        </div>
      ) : null}

      {orderHint ? (
        <p className="rt-provider-hint" role="status">
          {t('AIGX 的渠道顺序由「渠道」页的优先级与权重决定，这里的排列只影响查看顺序。')}
          <button type="button" className="rt-link-btn" onClick={() => setOrderHint(false)}>{t('知道了')}</button>
        </p>
      ) : null}

      <div id={bodyId} className="rt-provider-body" hidden={!open}>
        {rows.map((row) => {
          const balance = formatBalance(row);
          return (
            <div
              key={`channel:${row.id}`}
              data-route-account={row.id}
              data-route-connected={row.enabled ? '' : undefined}
              className={`rt-provider-row${row.enabled ? '' : ' is-off'}${matchedRow(row) ? '' : ' is-unmatched'}`}
            >
              {onToggle ? <Switch
                checked={row.enabled}
                onChange={() => onToggle(row)}
                disabled={locked}
                ariaLabel={t('{{name}} 启用', { name: row.name }) + ` · ${row.id}`}
                title={row.enabled ? t('禁用此账号') : t('启用此账号')}
              /> : null}
              <span className="rt-provider-row-name">
                <b title={row.name}>{row.name}</b>
                <small>
                  <code>{row.id}</code>
                  {supplyInventory && !row.enabled ? ` · ${t('已停用')}` : ''}
                  {!supplyInventory || row.channel.priority != null ? ` · ${t('优先级')} ${row.priority}` : ''}
                  {!supplyInventory || row.channel.weight != null ? ` · ${t('权重')} ${row.weight}` : ''}
                  {!supplyInventory || row.channel.failure_policy ? ` · ${t(FAILURE_POLICY_LABELS[row.failurePolicy])}` : ''}
                  {balance ? ` · ${t('余额')} ${balance}` : ''}
                  {aliasesByChannel?.get(row.id)?.length ? ` · ${aliasesByChannel.get(row.id)?.join(' / ')}` : ''}
                </small>
              </span>
              <button
                type="button"
                className="rt-link-btn"
                onClick={() => onAccount(row)}
                title={t('打开此渠道的编辑页')}
              >
                {supplyInventory ? t('供应渠道') : t('账号设置')}
              </button>
            </div>
          );
        })}
        {open && group.rows.length === 0 ? <p className="rt-provider-empty">{t('该提供商没有账号。')}</p> : null}
        {open && group.rows.length > 0 ? (
          <div className="rt-provider-foot">
            {onOpenChannels ? (
              <button type="button" className="rt-link-btn" onClick={onOpenChannels}>
                {t('在「渠道」页管理 {{n}} 个账号', { n: group.total })}
              </button>
            ) : null}
            {onJoinScope ? (
              <button type="button" className="rt-link-btn" onClick={onJoinScope} disabled={locked}>
                <Plus size={12} /> {t('加入本路由名单')}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

/**
 * 供应商卡片列表（参与 / 全部两段）—— 保留旧调用方（ProfileForm 的参与名单编辑器）
 * 的 `included / excluded` 契约不变，内部改用新卡片的数据形状：这里没有渠道数据，
 * 所以只渲染「名字 + 参与开关 + 上下移」，不渲染账号行。
 */
export function RoutingProviderList({
  included,
  excluded,
  locked,
  query,
  onJoin,
  onMove,
}: {
  included: string[];
  excluded: string[];
  locked: boolean;
  query: string;
  onJoin(id: string, on: boolean): void;
  onMove(id: string, direction: number): void;
}): JSX.Element {
  const { t } = useTranslation();
  const visible = (id: string): boolean => !query || id.toLowerCase().includes(query);
  const activeVisible = included.filter(visible);
  const excludedVisible = excluded.filter(visible);
  const card = (id: string, on: boolean, idx: number): JSX.Element => (
    <section key={id} data-route-node={id} data-route-connected={on ? '' : undefined} className={`rt-config-provider${on ? '' : ' is-off'}`}>
      <header>
        <span className="rt-config-rank">{on ? String(idx + 1).padStart(2, '0') : '—'}</span>
        <RoutingProviderMark label={id} />
        <span className="rt-provider-name">
          <b title={id}>{id}</b>
          <small>{on ? t('本层参与') : t('本层排除')}</small>
        </span>
        <label className="rt-switch" title={on ? t('移出本路由') : t('加入路由')}>
          <input
            type="checkbox"
            checked={on}
            disabled={locked}
            aria-label={t('{{provider}} 参与本路由', { provider: id })}
            onChange={(event) => onJoin(id, event.currentTarget.checked)}
          />
        </label>
        <RoutingActions
          label={t('提供商路由设置')}
          actions={[
            { label: t('提高优先级'), icon: <ArrowUp size={14} />, disabled: locked || !on || idx === 0, onClick: () => onMove(id, -1) },
            { label: t('降低优先级'), icon: <ArrowDown size={14} />, disabled: locked || !on || idx >= included.length - 1, onClick: () => onMove(id, 1) },
            { label: on ? t('移出本路由') : t('加入路由'), disabled: locked, onClick: () => onJoin(id, !on) },
          ]}
        />
      </header>
    </section>
  );
  return (
    <div className="rt-config-listcol">
      <div className="rt-config-participants" data-route-list>
        {activeVisible.map((id, idx) => card(id, true, idx))}
      </div>
      {!included.length ? (
        <div className="rt-state-note rt-state-inherit">
          <b>{t('还没有参与的提供商')}</b>
          <span>{t('「全部提供商」档下新出现的提供商自动参与；「仅加入的参与」档下需要手动加入。')}</span>
        </div>
      ) : null}
      {excludedVisible.length ? (
        <details className="rt-config-excluded">
          <summary className="rt-excluded-trigger">{t('排除的提供商')} · {excludedVisible.length}</summary>
          <div data-route-list>{excludedVisible.map((id) => card(id, false, -1))}</div>
        </details>
      ) : null}
      {query && !activeVisible.length && !excludedVisible.length ? (
        <div className="rt-state-note rt-state-inherit">{t('没有匹配的提供商')}</div>
      ) : null}
    </div>
  );
}
