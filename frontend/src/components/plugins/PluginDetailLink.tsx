import { useTranslation } from 'react-i18next';
import { Link, useInRouterContext } from 'react-router-dom';
import type { PluginSourceMatch } from '../../api/pluginPreview';
import { PLUGIN_PAGES } from '../../lib/pluginStatus';

export default function PluginDetailLink({ lock }: { lock: PluginSourceMatch }) {
  const { t } = useTranslation();
  const routed = useInRouterContext();
  const { id, version, target, catalog_sha256, archive_sha256, archive_bytes } = lock;
  return routed ? <Link to={PLUGIN_PAGES.center} state={{
    pluginSourceLock: { id, version, target, catalog_sha256, archive_sha256, archive_bytes },
  }}>{t('查看插件详情')}</Link> : null;
}
