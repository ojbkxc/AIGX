import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Globe2, Monitor, Moon, Sun } from 'lucide-react';
import { SUPPORTED_LANGS, setLanguage } from '../i18n';
import { cycleTheme, useThemeMode } from '../lib/theme';
import { useBranding } from '../hooks/useBranding';
import './AccessLayout.css';

interface Props {
  title: string;
  register?: boolean;
  children: ReactNode;
}

export default function AccessLayout({ title, register, children }: Props) {
  const { t, i18n } = useTranslation();
  const { panel_name: name, logo_url: logo } = useBranding();
  const mode = useThemeMode();
  const ModeIcon = { light: Sun, dark: Moon, system: Monitor }[mode];
  const next = SUPPORTED_LANGS[(SUPPORTED_LANGS.findIndex(l => l.code === i18n.language) + 1) % SUPPORTED_LANGS.length];
  return (
    <main className="login-page">
      <div className="access-art">
        <div className="access-wordmark">
          <img src={logo} alt="" width="36" height="36" />
          <span title={name}>{name}</span>
        </div>
        <div className="access-caption">
          <span>AI GATEWAY</span>
          <p>{t('一个网关，连接多种模型')}</p>
        </div>
      </div>
      <div className="login-tools">
        <button type="button" className="login-tool-btn" onClick={() => void setLanguage(next.code)} title={t('切换语言')}>
          <Globe2 size={16} />{next.label}
        </button>
        <button type="button" className="login-tool-btn" onClick={cycleTheme}
          title={t('切换主题')} aria-label={t('切换主题')}>
          <ModeIcon size={18} />
        </button>
      </div>
      <section className="login-card" aria-labelledby="access-title">
        <header className="login-brand">
          <h1 id="access-title">{title}</h1>
          <p>{register ? t('注册 {{name}} 账号', { name }) : t('登录 {{name}} 控制台', { name })}</p>
        </header>
        {children}
      </section>
    </main>
  );
}
