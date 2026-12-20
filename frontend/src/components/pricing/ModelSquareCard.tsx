/**
 * ModelSquareCard —— 模型广场卡片视图（new-api ModelCard 对照）。
 *
 * 纯布局壳：价格单元格、徽标、能力标签与管理员操作全部由 `ModelPricePage`
 * 以节点传入，确保卡片与表格共用**同一套**计价换算 / 双计价 / 折扣徽标 /
 * 可见性 / 权限逻辑，不产生第二份判定。
 *
 * 卡片点击模型名打开详情抽屉；勾选框沿用表格的对比选择。
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import './ModelSquareCard.css';

export interface ModelSquareCardProps {
  modelName: string;
  compare?: ReactNode;
  /** 模型名旁徽标（免费 / 官方价折扣 / 未定价 / 已下架 / 仅定价目录等）。 */
  badges?: ReactNode;
  /** 名称右侧的附加动作（如复制模型 ID 图标按钮）。 */
  headerExtra?: ReactNode;
  typeBadge?: ReactNode;
  vendor?: string | null;
  volumePrice: ReactNode;
  countPrice: ReactNode;
  /** 能力 / 上下文 / 端点等元信息。 */
  meta?: ReactNode;
  /** 性能徽标（真实统计或「暂无数据」）。 */
  perf?: ReactNode;
  /** 底部动作（试算 / 详情 / 管理员编辑 / 上下架）。 */
  footer?: ReactNode;
  /** 替换或追加的详情入口，默认底部「详情」按钮由 footer 提供。 */
  selected?: boolean;
  className?: string;
  /** 卡片内展开的行内容（管理员编辑表单等）。 */
  children?: ReactNode;
}

export default function ModelSquareCard({
  modelName,
  compare,
  badges,
  headerExtra,
  typeBadge,
  vendor,
  volumePrice,
  countPrice,
  meta,
  perf,
  footer,
  selected = false,
  className = '',
  children,
}: ModelSquareCardProps): JSX.Element {
  const { t } = useTranslation();
  return (
    <article
      className={`mpg-card mpg-market-card${selected ? ' is-selected' : ''}${className ? ` ${className}` : ''}`}
      data-model={modelName}
      data-picked={selected ? 'true' : undefined}
    >
      <header className="mpg-card-head">
        {compare}
        <span className="mpg-card-name" title={modelName}>{modelName}</span>
        {headerExtra}
      </header>
      {badges && <div className="mpg-card-badges">{badges}</div>}
      <div className="mpg-card-sub">
        {typeBadge}
        {vendor && <span className="mpg-card-vendor" title={t('模型厂商')}>{vendor}</span>}
      </div>
      <div className="mpg-card-prices">
        <div className="mpg-card-price-block">
          <span className="mpg-card-price-title">{t('按量价')}</span>
          {volumePrice}
        </div>
        <div className="mpg-card-price-block">
          <span className="mpg-card-price-title">{t('按次价')}</span>
          {countPrice}
        </div>
      </div>
      {meta && <div className="mpg-card-meta mpg-market-tags">{meta}</div>}
      {perf && <div className="mpg-card-perf">{perf}</div>}
      {footer && <footer className="mpg-card-foot mpg-market-actions">{footer}</footer>}
      {children}
    </article>
  );
}
