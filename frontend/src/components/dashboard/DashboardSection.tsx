// 仪表盘分组外壳：把图表/低频面板按主题归组，窄屏下默认折叠低频组以缩短页面。
// 折叠只隐藏 DOM（hidden），不卸载子面板 —— 已取到的数据不会因为展开/收起被重取，
// 也不会在折叠时伪造「摘要数字」。
import { useId, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';

interface Props {
  title: string;
  /** 可选副标题（只放静态说明，不放数据读数） */
  subtitle?: string;
  defaultOpen?: boolean;
  children: ReactNode;
}

export default function DashboardSection({ title, subtitle, defaultOpen = true, children }: Props): JSX.Element {
  const { t } = useTranslation();
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  const bodyId = `${id}-body`;
  const titleId = `${id}-title`;
  return (
    <section className={`dash-section${open ? '' : ' is-collapsed'}`} aria-labelledby={titleId}>
      <div className="dash-section-head">
        <h2 id={titleId}>{title}</h2>
        {subtitle && <span className="dash-section-sub">{subtitle}</span>}
        <button
          type="button"
          className="dash-section-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? t('收起') : t('展开')}
          <ChevronDown size={14} aria-hidden="true" className="dash-section-chevron" />
        </button>
      </div>
      <div id={bodyId} className="dash-section-body" hidden={!open}>
        {children}
      </div>
    </section>
  );
}
