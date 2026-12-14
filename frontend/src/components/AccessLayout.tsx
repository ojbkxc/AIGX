import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Globe2, Monitor, Moon, Sun } from 'lucide-react';
import { SUPPORTED_LANGS, setLanguage } from '../i18n';
import { cycleTheme, useThemeMode } from '../lib/theme';
import { useBranding } from '../hooks/useBranding';
import { usePublicLegal } from '../hooks/usePublicLegal';
import './AccessLayout.css';

interface Props {
  title: string;
  children: ReactNode;
}

export default function AccessLayout({ title, children }: Props) {
  const { t, i18n } = useTranslation();
  const { panel_name: name, logo_url: logo } = useBranding();
  const { state: legal, retry: retryLegal } = usePublicLegal();
  const showTerms = legal.status === 'ready' && legal.data.terms_enabled;
  const showPrivacy = legal.status === 'ready' && legal.data.privacy_enabled;
  const english = (i18n.resolvedLanguage ?? i18n.language ?? '').startsWith('en');
  const mode = useThemeMode();
  const ModeIcon = { light: Sun, dark: Moon, system: Monitor }[mode];
  const currentIndex = Math.max(0, SUPPORTED_LANGS.findIndex(({ code }) => code === (i18n.resolvedLanguage ?? i18n.language)));
  const current = SUPPORTED_LANGS[currentIndex];
  const next = SUPPORTED_LANGS[(currentIndex + 1) % SUPPORTED_LANGS.length];
  const switchLanguageLabel = `${t('切换语言')}: ${next.label}`;
  const wordmark = (
    <div className="access-wordmark">
      <img src={logo} alt="" width="36" height="36" />
      <span title={name}>{name}</span>
    </div>
  );
  return (
    <main className="login-page login-page--minimal">
      <header className="access-identity">{wordmark}</header>
      <div className="login-tools">
        <button type="button" className="login-tool-btn" onClick={() => void setLanguage(next.code)}
          title={switchLanguageLabel} aria-label={`${current.label}. ${switchLanguageLabel}`}>
          <Globe2 size={16} aria-hidden="true" /><span lang={current.code === 'zh' ? 'zh-CN' : 'en'}>{current.label}</span>
        </button>
        <button type="button" className="login-tool-btn" onClick={cycleTheme}
          title={t('切换主题')} aria-label={t('切换主题')}>
          <ModeIcon size={18} />
        </button>
      </div>
      <section className="login-card" aria-labelledby="access-title">
        <header className="login-brand">
          <h1 id="access-title">{title}</h1>
        </header>
        {children}
      </section>
      <footer className="access-footer">
        {showTerms && <a href="/terms" target="_blank" rel="noopener noreferrer">{t('使用条款')}</a>}
        {showTerms && showPrivacy && <span aria-hidden="true">·</span>}
        {showPrivacy && <a href="/privacy" target="_blank" rel="noopener noreferrer">{t('隐私政策')}</a>}
        {legal.status === 'error' && (
          <button type="button" className="access-legal-retry" onClick={retryLegal}>
            {english ? 'Retry loading policy links' : '重试加载政策链接'}
          </button>
        )}
      </footer>
    </main>
  );
}
