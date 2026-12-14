import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowRight } from 'lucide-react';
import { CONFIG_INDEX, type ConfigCategory } from '../lib/config-index';
import { isAdmin } from '../lib/utils';
import './SettingsOverview.css';

const GROUPS: ReadonlyArray<{ key: ConfigCategory; label: string }> = [
  { key: 'payment', label: '支付与计价' },
  { key: 'auth', label: '登录与账号' },
  { key: 'gateway', label: '网关与上游' },
  { key: 'security', label: '安全与准入' },
  { key: 'limits', label: '限额与请求约束' },
  { key: 'ops', label: '运维与信息' },
];

/** Browse destinations; search stays in the page header. */
export default function SettingsOverview(): JSX.Element {
  const { t } = useTranslation();
  const admin = isAdmin();
  return (
    <div className="card-body">
      {GROUPS.map((group) => {
        const items = CONFIG_INDEX.filter((entry) => entry.category === group.key && (admin || !entry.adminOnly));
        return items.length ? (
          <section key={group.key} className="config-overview-group">
            <h3>{t(group.label)}</h3>
            <ul>
              {items.map((entry) => (
                <li key={entry.id}>
                  <Link className="config-overview-row" to={entry.path}>
                    <span className="config-overview-name">{t(entry.label)}</span>
                    <span className="config-overview-where">{entry.hint}</span>
                    <ArrowRight size={14} className="config-overview-go" aria-hidden />
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ) : null;
      })}
    </div>
  );
}
