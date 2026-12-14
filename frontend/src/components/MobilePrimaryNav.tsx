import { Home, KeyRound, MessageSquare, UserRound, Wallet } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { NavLink } from 'react-router-dom';
import './MobilePrimaryNav.css';

const destinations = [
  { href: '/', label: '首页', icon: Home },
  { href: '/chat', label: '聊天', icon: MessageSquare },
  { href: '/keys', label: '密钥', icon: KeyRound },
  { href: '/wallet', label: '钱包', icon: Wallet },
  { href: '/profile', label: '我的', icon: UserRound },
] as const;

export default function MobilePrimaryNav({ admin }: { admin: boolean }) {
  const { t } = useTranslation();
  if (admin) return null;
  return (
    <nav className="mobile-primary-nav" aria-label={t('移动端常用导航')}>
      {destinations.map(({ href, label, icon: Icon }) => (
        <NavLink key={href} to={href} end={href === '/'}>
          <Icon size={20} aria-hidden="true" />
          <span>{t(label)}</span>
        </NavLink>
      ))}
    </nav>
  );
}
