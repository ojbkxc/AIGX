import { NavLink, Outlet } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import './OpsWorkspace.css';

/** Shared navigation only; each destination mounts independently under the admin guard. */
export default function OpsWorkspace(): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="ops-workspace">
      <nav className="ops-workspace-tabs" aria-label={t('运维工作区')}>
        <NavLink to="/agent" end>{t('AI 运维')}</NavLink>
        <NavLink to="/tools" end>{t('MCP & Skills')}</NavLink>
      </nav>
      <Outlet />
    </div>
  );
}
