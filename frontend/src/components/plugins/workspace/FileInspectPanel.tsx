import { useTranslation } from 'react-i18next';
import { Button } from '../../ui';
import PluginPreviewPanel from '../../PluginPreviewPanel';
import type { WorkspacePanelProps } from './types';

export default function FileInspectPanel({ onOpenPanel }: WorkspacePanelProps): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2>{t('文件与离线检查')}</h2>
          <p className="form-hint">
            {t('上传插件包/清单做布局、摘要与权限元数据检查（POST /api/plugins/package/inspect、catalog/preview、script/manifest/preview）。检查仅预览，不会安装或运行插件。')}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => onOpenPanel('sources')}>{t('插件源管理')}</Button>
          <Button variant="outline" size="sm" onClick={() => onOpenPanel('settings')}>{t('运行与设置')}</Button>
        </div>
      </header>

      <div role="status" className="card">
        <div className="card-body space-y-1">
          <strong>{t('本地落盘安装不可用')}</strong>
          <p className="form-hint">
            {t('AIGX 后端没有 /api/plugins/install、/api/plugins/install-from-release、在线地址/GitHub/npm 直装或本机 zip 落盘安装接口，因此本面板不能把检查通过的包直接安装。')}
          </p>
          <p className="form-hint">
            {t('离线原包保管只提供独立运维 CLI（aigx --offline-import-plugin-original，Linux SQLite，独立进程），没有 HTTP 接口；它不授予安装、凭据导入或运行授权。')}
          </p>
          <p className="form-hint">
            {t('要安装插件，请先在插件源中配置可信 HTTPS 目录，再到安装管理页校验精确版本、批准安装并显式启用。')}{' '}
            <a href="/plugin-installations">{t('前往安装管理')}</a>
          </p>
        </div>
      </div>

      <PluginPreviewPanel />
    </div>
  );
}
