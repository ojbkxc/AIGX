/**
 * AIGX · ListPage —— 列表页骨架原语。
 *
 * 收敛全站列表页（服务端分页 / 客户端切片）此前各页手写、且口径不一的页面骨架：
 * 页头 → 错误条 → 附加区 → 列表卡片（标题 + 工具栏 + 内容区）→ 页脚，
 * 以及三类内容态（首屏骨架 / 局部加载骨架 / 空态）。
 *
 * 不新增样式：复用既有原语与 App.css 类名 ——
 * - PageHeader（.page-header）
 * - Card（.card / .card-header / .card-body）
 * - SkeletonTable（.skeleton-table，默认骨架）
 * - EmptyState（.empty-state，经 empty 配置接入）
 * - 页脚槽接入 TablePaginationFooter（.tbl-foot）等。默认页脚渲染在卡片之外
 *   （Card 的兄弟节点）；需页脚回到卡片内时传 footerInCard（见下方组件说明）。
 *
 * 内容态决策（由调用方传入的 loading / isEmpty 驱动）：
 * 1) 首屏骨架：loading=true 且从未结束过加载 → 只渲染页头 + 错误条 + 骨架，
 *    不渲染卡片/工具栏/页脚（此时无数据，工具栏没有意义；骨架占满内容区）；
 * 2) 局部加载：首次加载结束后再次 loading（翻页/搜索/刷新）→ 工具栏保持
 *    挂载（搜索框焦点与输入值不丢），骨架只替换卡片内容区；
 * 3) 空态：loading=false 且 isEmpty → 渲染 EmptyState（loading 优先于空态）；
 * 4) 正常：渲染 children。
 *
 * 「首次加载是否已结束」由本组件内部收敛：loading 由 true 变 false 即置位，
 * 用 render 期派生状态实现（同 useServerPaging 的钳位模式，不依赖 effect，
 * 避免「加载刚结束、下一次加载已开始」的竞态把首屏骨架又显示出来）。
 * 调用方因此无需再自维护 firstLoadRef（见 pages/Users.tsx 样板）。
 *
 * 用法（服务端分页样板）：
 *   <ListPage
 *     title={t('用户管理')}
 *     subtitle={t('管理系统用户、角色与配额')}
 *     loading={loading}
 *     error={error}
 *     listTitle={<>{t('所有用户')} ({total})</>}
 *     toolbar={<>搜索框 + 列设置 + 新建</>}
 *     isEmpty={users.length === 0}
 *     empty={{ message: ..., icon: '👥' }}
 *     skeleton={<SkeletonTable columns={6} rows={7} />}
 *     footer={<TablePaginationFooter ... />}
 *   >
 *     <table>…</table>
 *   </ListPage>
 *
 * embedded 模式：`hidden=true` 时页头不渲染（透传 PageHeader 的 hidden，
 * 供 Channels 等嵌入宿主页（如 Gateways 的供应商 Tab）的场景使用）。
 */
import { isValidElement, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../lib/utils';
import PageHeader from '../PageHeader';
import Card from './Card';
import EmptyState, { type EmptyStateProps } from './EmptyState';
import { SkeletonTable } from './Skeleton';

/** 空态配置：直接复用 EmptyStateProps，保证与 EmptyState 契约一致 */
export type ListPageEmptyConfig = EmptyStateProps;

export interface ListPageProps {
  /** 页头主标题（通常 t() 结果） */
  title: ReactNode;
  /** 页头副标题 */
  subtitle?: ReactNode;
  /** 页头右侧操作（区别于卡片头部的工具栏） */
  headerActions?: ReactNode;
  /** 页头是否隐藏（embedded 模式：嵌入宿主页时不出标题区） */
  hidden?: boolean;
  /** 是否加载中：true 时内容区显示骨架（首屏整页、之后局部） */
  loading?: boolean;
  /** 错误信息：非空时在内容区上方渲染错误提示条 */
  error?: string;
  /** 错误态重试回调：传入时错误条附带「重试」按钮（错误与空态互斥） */
  onRetry?: () => void;
  /** 列表卡片标题（如「所有用户 (total)」）；不传则卡片无标题行 */
  listTitle?: ReactNode;
  /** 工具栏：搜索/筛选/列设置/操作按钮，渲染在卡片头部右侧；加载时保持挂载 */
  toolbar?: ReactNode;
  /** 页面级附加内容（如 Users 的「当前登录」卡），渲染在错误条与列表卡片之间 */
  extra?: ReactNode;
  /** 列表是否为空（配合 empty 决定空态；loading 优先于空态） */
  isEmpty?: boolean;
  /** 空态：配置对象展开给 EmptyState；ReactNode 原样渲染 */
  empty?: ListPageEmptyConfig | ReactNode;
  /** 骨架节点（默认 <SkeletonTable columns={6} rows={6} />），首屏与局部加载共用 */
  skeleton?: ReactNode;
  /** 页脚槽（如 TablePaginationFooter） */
  footer?: ReactNode;
  /**
   * 页脚是否渲染在卡片内部：
   * - 默认 false：footer 渲染在 `<Card>` 之后（Card 的兄弟节点），即全站默认惯例；
   * - true：footer 渲染在 Card 内部、内容节点之后（`<Card>{content}{footer}</Card>`），
   *   供页脚需在卡片内（如 Channels 恢复迁移前语义）的页面使用。
   * 首屏骨架分支（firstScreen）不渲染 footer，本开关不影响。
   */
  footerInCard?: boolean;
  /** 页面外层类名 */
  className?: string;
  /** 列表卡片类名 */
  cardClassName?: string;
  /** 内容区（表格等）；loading / 空态时被骨架 / 空态替代 */
  children?: ReactNode;
}

export default function ListPage({
  title,
  subtitle,
  headerActions,
  hidden = false,
  loading = false,
  error,
  onRetry,
  listTitle,
  toolbar,
  extra,
  isEmpty = false,
  empty,
  skeleton,
  footer,
  footerInCard = false,
  className,
  cardClassName,
  children,
}: ListPageProps): JSX.Element {
  const { t } = useTranslation();
  // 首屏骨架只在「从未结束过加载」时出现：loading 从 true 变 false 即结束一次加载。
  // render 期派生状态收敛（同 useServerPaging 的钳位模式，不依赖 effect，避免
  // 「加载刚结束、下一次加载已开始」的竞态把首屏骨架再显示一次）。
  const [everLoaded, setEverLoaded] = useState(false);
  if (!loading && !everLoaded) {
    setEverLoaded(true);
  }
  const firstScreen = loading && !everLoaded;

  const skeletonNode = skeleton ?? <SkeletonTable columns={6} rows={6} />;

  // 错误条：可重试。错误与空态互斥（有错误时不再叠「暂无数据」）。
  // role="alert"：异步加载失败时读屏即时播报，不等焦点移入。
  const errorNode = error ? (
    <div className="list-error" role="alert">
      <div className="error-message">{error}</div>
      {onRetry && (
        <button type="button" className="btn btn-outline btn-sm" onClick={onRetry}>
          {t('重试')}
        </button>
      )}
    </div>
  ) : null;

  const renderEmptyNode = (): ReactNode => {
    if (empty == null || empty === false) return null;
    if (isValidElement(empty)) return empty;
    // 字符串 / 数字直接作为 EmptyState 文案
    if (typeof empty === 'string' || typeof empty === 'number') {
      return <EmptyState message={String(empty)} />;
    }
    // 其余视作 EmptyStateProps 配置对象
    return <EmptyState {...(empty as ListPageEmptyConfig)} />;
  };

  if (firstScreen) {
    // 首屏：页头 + 错误条 + 整页骨架（无卡片/工具栏/页脚）
    return (
      <div className={cn('list-page', className)}>
        <PageHeader title={title} subtitle={subtitle} actions={headerActions} hidden={hidden} />
        {errorNode}
        {skeletonNode}
      </div>
    );
  }

  // 错误优先于空态：请求失败时只显示错误+重试，不再同时渲染「暂无数据」。
  const content = loading ? skeletonNode : error ? null : isEmpty ? renderEmptyNode() : children;

  return (
    <div className={cn('list-page', className)}>
      <PageHeader title={title} subtitle={subtitle} actions={headerActions} hidden={hidden} />
      {errorNode}
      {extra}
      <Card title={listTitle} actions={toolbar} className={cardClassName}>
        {content}
        {footerInCard && footer}
      </Card>
      {!footerInCard && footer}
    </div>
  );
}
