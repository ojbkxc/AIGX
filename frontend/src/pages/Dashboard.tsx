// Role dispatcher: the admin operations dashboard and the self-scoped
// customer home are separate lazy chunks, so a customer never downloads
// admin panels (and vice versa).
import { lazy, Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import { isAdmin } from '../lib/utils';

const AdminDashboard = lazy(() => import('../components/dashboard/AdminDashboard'));
const CustomerDashboard = lazy(() => import('../components/dashboard/CustomerDashboard'));

export default function Dashboard(): JSX.Element {
  const { t } = useTranslation();
  const Panel = isAdmin() ? AdminDashboard : CustomerDashboard;
  return <Suspense fallback={<div className="loading" role="status">{t('加载中…')}</div>}><Panel /></Suspense>;
}
