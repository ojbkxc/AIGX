import { useTranslation } from 'react-i18next';
import { Badge } from '../../ui';
import { WORKSPACE_UNAVAILABLE_FEATURES } from './nav-model';

/**
 * 能力边界：A2A 有、AIGX 后端当前不提供的能力。
 *
 * 这些条目只展示「当前不可用 + 原因」，不渲染链接/按钮（避免死链与假操作）。
 * 放在工作区侧栏底部，保证任何 rail/面板下都能看到同一份诚实边界。
 */
export default function PluginWorkspaceUnavailable(): JSX.Element {
  const { t } = useTranslation();
  return (
    <section className="plugin-workspace-unavailable" aria-label={t('当前不支持的能力')}>
      <h2 className="plugin-workspace-unavailable-title">
        {t('当前不支持的能力')}
        <Badge tone="neutral" className="plugin-workspace-unavailable-count">
          {WORKSPACE_UNAVAILABLE_FEATURES.length}
        </Badge>
      </h2>
      <p className="plugin-workspace-unavailable-note">
        {t('以下能力在当前后端没有真实接口，入口只说明原因，不提供操作。')}
      </p>
      <ul className="plugin-workspace-unavailable-list">
        {WORKSPACE_UNAVAILABLE_FEATURES.map(item => (
          <li key={item.labelKey} data-testid={`workspace-unavailable-${item.labelKey}`}>
            <span className="plugin-workspace-unavailable-label">{t(item.labelKey)}</span>
            <span className="plugin-workspace-unavailable-reason">{t(item.reasonKey)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
