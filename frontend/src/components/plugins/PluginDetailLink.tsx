import { useTranslation } from 'react-i18next';
import { useInRouterContext, useNavigate } from 'react-router-dom';
import type { PluginSourceMatch } from '../../api/pluginPreview';
import { PLUGIN_PAGES } from '../../lib/pluginStatus';

function PluginDetailButton({ lock }: { lock: PluginSourceMatch }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { id, version, target, catalog_sha256, archive_sha256, archive_bytes } = lock;

  // This view only has the package lock, not the current catalog/source ID.
  // Use an action instead of a fake shareable href; the destination will
  // expose its exact URL only if its loaded catalog identifies a unique entry.
  return <button type="button" className="text-start underline" onClick={() => navigate(PLUGIN_PAGES.center, { state: {
    pluginSourceLock: { id, version, target, catalog_sha256, archive_sha256, archive_bytes },
  } })}>{t('查看插件详情')}</button>;
}

export default function PluginDetailLink({ lock }: { lock: PluginSourceMatch }) {
  return useInRouterContext() ? <PluginDetailButton lock={lock} /> : null;
}
