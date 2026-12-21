import { useTranslation } from 'react-i18next';
import { Server } from 'lucide-react';
import type { ProviderGroup } from './mappers';
import './accounts.css';

export type RailValue = 'all' | string;

/**
 * 左侧提供商 rail（照 A2A accounts 页的动态 provider 分组）：
 * 「全部（n）」+ 每个插件 provider 一项，右侧显示账号数；窄屏横向滚动。
 */
export default function ProviderAccountRail({ groups, total, active, onChange, busy }: {
  groups: ProviderGroup[];
  total: number;
  active: RailValue;
  onChange: (value: RailValue) => void;
  busy?: boolean;
}) {
  const { t } = useTranslation();
  const item = (value: RailValue, label: string, count: number, sub?: string) => (
    <button
      key={value}
      type="button"
      className="pa-rail-item"
      aria-current={active === value ? 'true' : undefined}
      disabled={busy}
      onClick={() => onChange(value)}
    >
      <Server size={16} aria-hidden />
      <span className="pa-rail-label">
        {label}
        {sub && <small>{sub}</small>}
      </span>
      <span className="pa-rail-count" aria-hidden>{count}</span>
    </button>
  );
  return (
    <nav className="pa-rail" aria-label={t('插件提供商')}>
      {item('all', t('全部'), total)}
      {groups.map(group => item(
        group.provider,
        group.provider,
        group.total,
        group.pendingLogin > 0 ? `${group.pendingLogin} ${t('待登录')}` : undefined,
      ))}
    </nav>
  );
}
