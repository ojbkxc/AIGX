import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../../components/ui/Button';
import type { LoginCaptchaChallenge } from '../types';

function makeNonce(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function buildCaptchaFrameDoc(challenge: LoginCaptchaChallenge, nonce: string): string {
  const cfg = JSON.stringify(challenge.config ?? {}).replace(/</g, '\\u003c');
  const type = challenge.type;
  const scriptSrc = type === 'geetest'
    ? 'https://static.geetest.com/static/tools/gt.js'
    : type === 'alicom4'
      ? 'https://static.alicaptcha.com/v4/ct4.js'
      : 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js';
  const connectHost = type === 'aliyun'
    ? 'https://*.aliyuncs.com https://*.aliyun.com https://*.alicdn.com'
    : type === 'alicom4'
      ? 'https://*.alicaptcha.com https://*.alicdn.com https://*.aliyuncs.com'
      : 'https://*.geetest.com https://*.geevisit.com';
  const extraScriptHost = type === 'alicom4' ? ' https://static.alicaptcha.com https://captcha.alicaptcha.com' : '';
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https://static.geetest.com https://o.alicdn.com https://g.alicdn.com${extraScriptHost}; style-src 'unsafe-inline' https://static.geetest.com https://o.alicdn.com https://g.alicdn.com${extraScriptHost}; img-src data: https:; connect-src ${connectHost}; frame-src https:;" />
<style>html,body{margin:0;padding:8px;font-family:system-ui,sans-serif;background:transparent;}#captcha-box{display:flex;justify-content:center;align-items:center;min-height:80px;}</style>
<script src="${scriptSrc}"></script>
</head>
<body>
<div id="captcha-box"></div>
<script>
(function(){
  var nonce = ${JSON.stringify(nonce)};
  var cfg = ${cfg};
  function send(kind, payload){ parent.postMessage({ source: 'aigx-captcha', nonce: nonce, kind: kind, payload: payload }, '*'); }
  try {
    if (${JSON.stringify(type)} === 'alicom4' && typeof initAlicom4 === 'function') {
      initAlicom4(Object.assign({ captchaId: cfg.captchaId, product: 'bind' }, cfg), function(c){
        c.onReady(function(){ send('ready', null); c.showCaptcha(); });
        c.onSuccess(function(){
          var v = c.getValidate() || {};
          if (v.lot_number && v.captcha_output && v.pass_token && v.gen_time) {
            send('success', v);
          } else {
            send('error', 'alicom4_incomplete_token');
          }
        });
        c.onError(function(e){ send('error', String(e && e.msg || 'error')); });
        c.onClose(function(){ send('close', null); });
      });
    } else if (${JSON.stringify(type)} === 'geetest' && typeof initGeetest === 'function') {
      initGeetest(Object.assign({ product: 'popup' }, cfg), function(c){
        c.appendTo('#captcha-box');
        c.onReady(function(){ send('ready', null); });
        c.onSuccess(function(){ send('success', c.getValidate()); });
        c.onError(function(e){ send('error', String(e && e.msg || 'error')); });
      });
    } else if (${JSON.stringify(type)} === 'aliyun' && typeof initAliyunCaptcha === 'function') {
      initAliyunCaptcha(Object.assign({
        element: '#captcha-box',
        button: '#captcha-box',
        mode: cfg.mode || 'popup',
        success: function(param){
          if (typeof param === 'string' && param && param.length <= 32768 && !/[\x00-\x1f]/.test(param)) {
            send('success', { engine: 'aliyun', param: param });
          } else {
            send('error', 'aliyun_invalid_token');
          }
        },
        fail: function(e){ send('error', String(e || 'error')); }
      }, cfg));
      send('ready', null);
    } else {
      send('error', 'captcha_sdk_unavailable');
    }
  } catch (err) {
    send('error', String(err && err.message || 'captcha_init_failed'));
  }
})();
</script>
</body>
</html>`;
}

export default function LoginCaptchaWidget({
  challenge,
  disabled,
  onVerified,
}: {
  challenge: LoginCaptchaChallenge;
  disabled?: boolean;
  onVerified: (payload: Record<string, unknown>) => void;
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<'idle' | 'verifying' | 'done' | 'error'>('idle');
  const [errorText, setErrorText] = useState('');
  const [attempt, setAttempt] = useState(0);
  const nonce = useMemo(() => makeNonce(), [challenge, attempt]); // eslint-disable-line react-hooks/exhaustive-deps
  const onVerifiedRef = useRef(onVerified);
  onVerifiedRef.current = onVerified;

  const externalUrl = challenge.type === 'external' && typeof challenge.config.url === 'string'
    ? challenge.config.url
    : '';

  useEffect(() => {
    if (challenge.type === 'external' || status !== 'verifying') return;
    const timeout = window.setTimeout(() => {
      setStatus('error');
      setErrorText(t('人机验证超时，请重试'));
    }, 180_000);
    const handler = (event: MessageEvent) => {
      const data = event.data as { source?: string; nonce?: string; kind?: string; payload?: unknown } | null;
      if (!data || data.source !== 'aigx-captcha' || data.nonce !== nonce) return;
      if (event.origin !== 'null' && event.origin !== window.location.origin) return;
      if (data.kind === 'success') {
        const result = data.payload && typeof data.payload === 'object'
          ? data.payload as Record<string, unknown>
          : { token: String(data.payload ?? '') };
        setStatus('done');
        setErrorText('');
        onVerifiedRef.current(result);
      } else if (data.kind === 'error') {
        setStatus('error');
        setErrorText(typeof data.payload === 'string' ? data.payload : t('人机验证失败，请重试'));
      } else if (data.kind === 'close') {
        setStatus('idle');
      }
    };
    window.addEventListener('message', handler);
    return () => {
      window.clearTimeout(timeout);
      window.removeEventListener('message', handler);
    };
  }, [challenge.type, nonce, status, t]);

  if (challenge.type === 'external') {
    return (
      <div className="pa-captcha-box">
        <p className="pa-login-hint">{t('请先完成外部人机验证，完成后返回继续操作。')}</p>
        {externalUrl && (
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => window.open(externalUrl, '_blank', 'noopener,noreferrer')}
          >
            {t('打开人机验证页')}
          </Button>
        )}
      </div>
    );
  }

  const labelByType: Record<'geetest' | 'alicom4' | 'aliyun', string> = {
    geetest: t('Geetest 人机验证'),
    alicom4: t('阿里云 Alicom4 人机验证'),
    aliyun: t('阿里云滑块人机验证'),
  };

  return (
    <div className="pa-captcha-box" data-captcha-type={challenge.type}>
      <div className="pa-captcha-header">
        <span>{labelByType[challenge.type]}</span>
        {status === 'done' && <span role="status" className="pa-captcha-ok">{t('已完成验证')}</span>}
        {status !== 'done' && (
          <Button
            size="sm"
            variant="outline"
            disabled={disabled || status === 'verifying'}
            onClick={() => {
              setErrorText('');
              setAttempt(a => a + 1);
              setStatus('verifying');
            }}
          >
            {status === 'verifying' ? t('验证中…') : status === 'error' ? t('重新验证') : t('开始人机验证')}
          </Button>
        )}
      </div>
      {errorText && <p role="alert" className="pa-login-hint">{errorText}</p>}
      {status === 'verifying' && (
        <iframe
          key={nonce}
          title={labelByType[challenge.type]}
          className="pa-captcha-frame"
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          srcDoc={buildCaptchaFrameDoc(challenge, nonce)}
        />
      )}
    </div>
  );
}
