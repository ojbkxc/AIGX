import { useTranslation } from 'react-i18next';
import { SkeletonList } from '../../../components/ui';
import { describeLoadFailure, type Resource } from '../../../components/plugins/workspace/types';

/** 资源加载态：loading → 骨架；503 → 明示未启用；其它失败 → 状态码文案。就绪/空由调用方渲染。 */
export function ResourceStatus({ label, resource }: { label: string; resource: Resource<unknown> }): JSX.Element | null {
  const { t } = useTranslation();
  if (resource.kind === 'loading') return <SkeletonList rows={2} />;
  if (resource.kind === 'unavailable') {
    return <p role="status">{t('{{label}}：当前部署未启用该接口。', { label })}</p>;
  }
  if (resource.kind === 'error') {
    return <p role="alert">{t('{{label}}：{{message}}', { label, message: describeLoadFailure(resource.status, t) })}</p>;
  }
  return null;
}

/** 布尔三态安装徽章（true/false/null）。 */
export function InstallBadge({ installed }: { installed: boolean | null }): JSX.Element {
  const { t } = useTranslation();
  if (installed === true) return <span className="badge badge-success">{t('已安装')}</span>;
  if (installed === false) return <span className="badge badge-neutral">{t('未安装')}</span>;
  return <span className="badge badge-warning">{t('安装状态未确认')}</span>;
}

export type SegmentedOption<T extends string> = { value: T; label: string; count?: number };

/** 轻量分段控件（真实可切换；disabled 选项用于 AIGX 不支持的 scope，带 title 原因）。 */
export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (next: T) => void;
}): JSX.Element {
  return (
    <div className="manage-segmented" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className="manage-segmented-item"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
          {typeof option.count === 'number' && <span className="manage-segmented-count">{option.count}</span>}
        </button>
      ))}
    </div>
  );
}
