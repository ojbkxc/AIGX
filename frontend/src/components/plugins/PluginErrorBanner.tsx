/**
 * 脚本插件失败横幅 —— 对齐 A2A 3.6.1 `ui-shared/plugins-error-banner.tsx`。
 *
 * 统一展示安装 / 更新 / 重载 / 启停 / 卸载失败：一条可读文案 + 「重试」+
 * 「关闭」。关闭走 `dismiss_error` 清后端失败态（携带 operationId 精确匹配），
 * 重试按 action/target 复用对应变更端点。
 */
import { useTranslation } from 'react-i18next';
import { AlertTriangle, X } from 'lucide-react';
import { Button } from '../ui';import type { ScriptOperation, ScriptPackageView } from '../../types';

export interface PluginErrorBannerProps {
  operation: ScriptOperation;
  packages: ScriptPackageView[];
  locked?: boolean;
  onRetry?: () => void;
  onDismiss?: () => void;
}

/** 目标展示名：优先已装包 label，其次操作 target 的 name/source。 */
function targetName(operation: ScriptOperation, packages: ScriptPackageView[]): string {
  const target = operation.target;
  const pack = target?.id ? packages.find((item) => item.id === target.id) : undefined;
  if (pack) return pack.label || pack.id;
  return target?.name?.trim() || target?.source?.trim() || '';
}

/** 把操作失败格式化成「动作「名称」失败：原因」。 */
export function formatScriptOperationFailure(
  operation: ScriptOperation,
  packages: ScriptPackageView[],
  t: (key: string, options?: Record<string, unknown>) => string
): string {
  const reason = (operation.error ?? '').trim();
  if (!reason) return '';
  const name = targetName(operation, packages);
  const pack = operation.target?.id
    ? packages.find((item) => item.id === operation.target?.id)
    : undefined;
  const action = operation.action === 'install' && pack ? 'update' : operation.action || '';
  if (action === 'update') {
    return name
      ? t('更新「{{name}}」失败：{{reason}}', { name, reason })
      : t('更新脚本插件失败：{{reason}}', { reason });
  }
  if (action === 'install') {
    return name
      ? t('安装「{{name}}」失败：{{reason}}', { name, reason })
      : t('安装脚本插件失败：{{reason}}', { reason });
  }
  if (action === 'reload') {
    return name
      ? t('重载「{{name}}」失败：{{reason}}', { name, reason })
      : t('重载脚本插件失败：{{reason}}', { reason });
  }
  if (action === 'enable' || action === 'provider') {
    return name
      ? t('切换「{{name}}」状态失败：{{reason}}', { name, reason })
      : t('切换脚本插件状态失败：{{reason}}', { reason });
  }
  if (action === 'remove') {
    return name
      ? t('卸载「{{name}}」失败：{{reason}}', { name, reason })
      : t('卸载脚本插件失败：{{reason}}', { reason });
  }
  return name ? t('「{{name}}」操作失败：{{reason}}', { name, reason }) : reason;
}

/** 失败横幅主体（无错误时不渲染）。 */
export function PluginErrorBanner({
  operation,
  packages,
  locked = false,
  onRetry,
  onDismiss,
}: PluginErrorBannerProps): JSX.Element | null {
  const { t } = useTranslation();
  const message = formatScriptOperationFailure(operation, packages, t);
  if (!message) return null;
  return (
    <div className="pl-error-banner" role="alert">
      <AlertTriangle size={14} className="pl-error-banner-icon" />
      <p className="pl-error-banner-text">{message}</p>
      <div className="pl-error-banner-actions">
        {onRetry ? (
          <Button variant="outline" size="sm" disabled={locked} onClick={onRetry}>
            {t('重试')}
          </Button>
        ) : null}
        {onDismiss ? (
          <Button variant="secondary" size="sm" disabled={locked} onClick={onDismiss} aria-label={t('关闭')}>
            <X size={13} />
            {t('关闭')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export default PluginErrorBanner;
