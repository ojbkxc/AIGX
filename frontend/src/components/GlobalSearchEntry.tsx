import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type GlobalSearch from './GlobalSearch';
import type { SearchNavItem } from './GlobalSearch';

type Search = typeof GlobalSearch;
let loaded: Search | undefined;
let pending: Promise<Search> | undefined;

function load(): Promise<Search> {
  pending ??= import('./GlobalSearch').then(({ default: SearchDialog }) => {
    loaded = SearchDialog;
    return SearchDialog;
  }).catch((error: unknown) => {
    pending = undefined;
    throw error;
  });
  return pending;
}

/** Defer the search dialog and its index until the user opens it. A failed
 * search chunk never replaces the sidebar or the current page. */
export default function GlobalSearchEntry({ onClose, navItems }: {
  onClose: () => void;
  navItems: SearchNavItem[];
}): JSX.Element {
  const { t } = useTranslation();
  const [view, setView] = useState<{ Search?: Search; failed?: boolean }>(() => ({ Search: loaded }));
  useEffect(() => {
    if (loaded) return;
    let here = true;
    void load().then((SearchDialog) => {
      if (here) setView({ Search: SearchDialog });
    }).catch(() => {
      if (here) setView({ failed: true });
    });
    return () => { here = false; };
  }, []);
  useEffect(() => {
    if (view.Search) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [view.Search, onClose]);

  if (view.Search) return <view.Search open onClose={onClose} navItems={navItems} />;
  return (
    <div className="global-search-overlay" onClick={onClose} role="dialog" aria-modal="true" aria-label={t('全局搜索')}>
      <div className="global-search-panel" onClick={(event) => event.stopPropagation()}>
        <div className="global-search-input-row">
          <span role={view.failed ? 'alert' : 'status'}>{t(view.failed ? '搜索暂不可用' : '加载中…')}</span>
          <button type="button" className="global-search-close" onClick={onClose}>{t('关闭')}</button>
        </div>
      </div>
    </div>
  );
}
