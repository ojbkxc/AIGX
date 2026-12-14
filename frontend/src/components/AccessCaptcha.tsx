import { useTranslation } from 'react-i18next';
import type { useAltcha } from '../hooks/useAltcha';
import AltchaWidget from './AltchaWidget';
import TurnstileWidget from './TurnstileWidget';

/** Use only the challenge provider selected by the server. */
export default function AccessCaptcha({ challenge }: { challenge: ReturnType<typeof useAltcha> }): JSX.Element {
  const { t } = useTranslation();
  if (challenge.provider !== 'turnstile') {
    return <AltchaWidget state={challenge.state} onRetry={challenge.reset} />;
  }
  return (
    <div>
      <TurnstileWidget
        key={challenge.widgetKey}
        siteKey={challenge.siteKey}
        onToken={challenge.setTurnstileToken}
        onError={challenge.markError}
      />
      {challenge.state === 'error' && (
        <button type="button" onClick={challenge.reset} className="login-retry-btn">
          {t('机器人校验失败，点击重试')}
        </button>
      )}
    </div>
  );
}
