import { useCallback } from 'react';
import { pluginSection } from '../components/plugins/PluginRail';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { PLUGIN_PAGES } from '../lib/pluginStatus';
import PluginCenter from './PluginCenter';

export default function PluginInstallations(): JSX.Element {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const detailLock = location.state && typeof location.state === 'object' ? location.state.pluginSourceLock : undefined;
  const section = pluginSection(params);
  const scheduled = section === 'scheduled';
  const returnPath = section === 'providers' || section === 'sources' ? '/plugins' : '/plugins?rail=' + section;
  const ecosystem = params.get('ecosystem');
  const initialEcosystem = ecosystem === 'magpie' || ecosystem === 'a2a' || ecosystem === 'custom' ? ecosystem : 'all';
  // Keep this callback stable so PluginCenter's lock-resolution effect does
  // not re-run on every parent render.
  const onResolvedDetail = useCallback((target: { ecosystem: string; source: string; entry: string }) => {
    setParams(current => {
      const query = new URLSearchParams(current);
      query.set('ecosystem', target.ecosystem);
      query.set('source', target.source);
      query.set('entry', target.entry);
      return query;
    }, { replace: true, state: null });
  }, [setParams]);
  return (
    <>
      <header className="page-header">
        <div>
          <h1>{t('插件安装管理')}</h1>
          <p className="form-hint">{t('在这里管理插件来源和安装；账号、模型和路由仍在各自的页面配置。')}</p>
        </div>
        <nav className="flex flex-wrap gap-3" aria-label={t('插件页面导航')}>
          <Link to={returnPath}>{t('返回插件页')}</Link>
          {section === 'collectors' && <Link to="/plugins?rail=collectors&panel=sync">{t('目录与同步')}</Link>}
          {scheduled && <Link to={PLUGIN_PAGES.scheduledTasks}>{t('插件定时任务')}</Link>}
        </nav>
      </header>
      <PluginCenter autoOpen key={section} section={section} initialGroup={scheduled ? 'scheduled_task' : section === 'collectors' ? 'local_collector' : 'all'} initialEcosystem={initialEcosystem} onEcosystemChange={next => {
        setParams(current => {
          const query = new URLSearchParams(current);
          if (next === 'all') query.delete('ecosystem'); else query.set('ecosystem', next);
          query.delete('source');
          query.delete('entry');
          return query;
        });
      }} detailSource={params.get('source') ?? undefined} detailEntry={params.get('entry') ?? undefined}
        detailLock={detailLock} onResolvedDetail={onResolvedDetail} onDismissLinkedDetail={(source, entry) => {
          if (params.get('source') !== source || params.get('entry') !== entry) return;
          setParams(current => {
            const query = new URLSearchParams(current);
            query.delete('source');
            query.delete('entry');
            return query;
          }, { replace: true });
        }} />
    </>
  );
}
