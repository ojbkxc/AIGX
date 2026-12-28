/**
 * 本地/远程包权限预览与确认安装面板（A2A 本地安装面板 + 第三方预览确认语义）。
 * 必须显式勾选未签名确认与权限变更确认（如适用）后才能提交真实批准。
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { pluginPreviewInstallable } from '../../api/pluginCenter';
import {
  approveLocalPackage,
  type LocalInstallResult,
  type LocalPackagePreviewResult,
} from '../../api/localInstall';
import { Badge, Button } from '../../components/ui';
import { PermissionDiffView } from './PermissionDiffView';

export interface LocalInstallPreviewPanelProps {
  result: LocalPackagePreviewResult;
  onClose: () => void;
  onRetryPreview?: () => void;
  onInstalled: (result: LocalInstallResult) => void;
}

export function LocalInstallPreviewPanel({
  result,
  onClose,
  onRetryPreview,
  onInstalled,
}: LocalInstallPreviewPanelProps): JSX.Element {
  const { t } = useTranslation();
  const { preview } = result;
  const installable = pluginPreviewInstallable(preview);
  const unsigned = preview.verification_state === 'unsigned' || preview.signature_state === 'unsigned';
  const [ackUnsigned, setAckUnsigned] = useState(false);
  const [confirmPerm, setConfirmPerm] = useState(false);
  const [enableAfter, setEnableAfter] = useState(true);
  const [busy, setBusy] = useState(false);
  const [installed, setInstalled] = useState<LocalInstallResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const canConfirm = installable
    && (!unsigned || ackUnsigned)
    && (!result.permission_change || confirmPerm)
    && !busy;

  const handleApprove = () => {
    if (!canConfirm) return;
    setBusy(true);
    setError(null);
    approveLocalPackage({
      pluginId: preview.plugin_id,
      version: preview.version,
      expectedPreviewRevision: result.expected_preview_revision,
      expectedInstallRevision: result.expected_install_revision,
      acknowledgeUnsigned: unsigned ? ackUnsigned : true,
      confirmPermissionChange: result.permission_change ? confirmPerm : false,
      enable: enableAfter,
    }).then(
      (res) => {
        setInstalled(res);
        setBusy(false);
        onInstalled(res);
      },
      (err: unknown) => {
        const message = err instanceof Error && err.message ? err.message : t('批准安装请求失败');
        const status = typeof err === 'object' && err !== null && 'status' in err
          ? Number((err as { status?: unknown }).status)
          : 0;
        setError(
          status === 409
            ? t('预览已过期或安装修订已变化，请重新预览后再批准。（{{detail}}）', { detail: message })
            : message,
        );
        setBusy(false);
      },
    );
  };

  const shaText = preview.archive_sha256 ?? preview.declared_sha256;

  return (
    <div className="plugins-verify-result" data-testid="local-install-preview" style={{ marginTop: 8 }}>
      <div className="plugins-badges">
        <strong>{preview.plugin_id}</strong>
        <span>v{preview.version}</span>
        <Badge tone="neutral">{preview.package_kind}</Badge>
        <Badge tone={preview.verification_state === 'unsigned' ? 'warning' : 'success'}>
          {preview.verification_state === 'unsigned' ? t('未签名（按 SHA-256 钉住）') : preview.verification_state}
        </Badge>
        {result.permission_change && <Badge tone="warning">{t('权限有变化')}</Badge>}
      </div>

      <p className="plugins-source-url" style={{ margin: 0 }}>SHA-256: <code>{shaText}</code></p>
      {result.archive_url && (
        <p className="plugins-source-url" style={{ margin: 0, wordBreak: 'break-all' }}>{result.archive_url}</p>
      )}

      {preview.permissions && (
        <PermissionDiffView permissions={preview.permissions} previous={result.previous_permissions} />
      )}

      {preview.layout_findings.length > 0 && (
        <p className="plugins-card-reason">{preview.layout_findings.join('；')}</p>
      )}
      {!installable && (
        <p className="plugins-detail-note" role="note">
          {t('该包未通过当前网关的沙箱策略或包校验，不能批准安装。')}
        </p>
      )}

      <p className="form-hint" role="note" style={{ margin: 0 }}>
        {t('安全提示：第三方代码未经官方逐行审计，请仔细核对联网域名白名单、声明根目录与能力清单后再确认安装。')}
      </p>

      {installable && !installed && (
        <>
          {unsigned && (
            <label className="plugins-check-line">
              <input
                type="checkbox"
                checked={ackUnsigned}
                disabled={busy}
                onChange={(e) => setAckUnsigned(e.target.checked)}
              />
              <span>{t('已知晓该包未签名，仍确认安装此精确摘要版本')}</span>
            </label>
          )}
          {result.permission_change && (
            <label className="plugins-check-line">
              <input
                type="checkbox"
                checked={confirmPerm}
                disabled={busy}
                onChange={(e) => setConfirmPerm(e.target.checked)}
              />
              <span>
                {result.permission_change_from
                  ? t('权限较已装 v{{version}} 有变化，确认继续', { version: result.permission_change_from })
                  : t('权限与已装版本不同，确认继续')}
              </span>
            </label>
          )}
          <label className="plugins-check-line">
            <input
              type="checkbox"
              checked={enableAfter}
              disabled={busy}
              onChange={(e) => setEnableAfter(e.target.checked)}
            />
            <span>{t('批准后立即启用插件')}</span>
          </label>
        </>
      )}

      {installed && (
        <div className="plugins-verify-box" role="status" data-testid="local-install-result">
          {installed.enabled && installed.runner_attached && installed.runtime_authorized ? (
            <p className="form-hint" style={{ margin: 0 }}>
              {t('已完成安装并启用：v{{version}}，运行器已挂载且获授权。', { version: installed.install.active_version ?? preview.version })}
            </p>
          ) : installed.enabled ? (
            <p className="plugins-card-reason" style={{ margin: 0 }}>
              {t('已写入安装账本并请求启用，但运行器尚未挂载或未获运行授权（请查看加载诊断）。')}
            </p>
          ) : (
            <p className="form-hint" style={{ margin: 0 }}>
              {t('已批准安装（当前未启用），可在插件卡片或安装管理中手动启用。')}
            </p>
          )}
        </div>
      )}

      {error && (
        <p className="plugins-detail-note" role="alert" style={{ margin: 0 }}>{error}</p>
      )}

      <div className="plugins-badges">
        {installable && !installed && (
          <Button size="sm" variant="primary" loading={busy} disabled={!canConfirm} onClick={handleApprove}>
            {enableAfter ? t('确认安装并启用') : t('确认批准安装')}
          </Button>
        )}
        {error && onRetryPreview && (
          <Button size="xs" variant="outline" disabled={busy} onClick={onRetryPreview}>
            {t('重新预览')}
          </Button>
        )}
        <Button size="xs" variant="ghost" disabled={busy} onClick={onClose}>
          {installed ? t('关闭预览') : t('取消预览')}
        </Button>
      </div>
    </div>
  );
}
