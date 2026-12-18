import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { getToken } from '../api/auth-session';
import { Button } from '../components/ui';
import { supportsChatTrial } from './chat-model-trial';
import { streamChat } from './chat-state';

async function allowed(model: string, owner: string | null) {
  if (!owner || getToken() !== owner || !model || model.length > 256) return false;
  try {
    const { success, data } = await api.listModels();
    if (getToken() !== owner || success !== true || !Array.isArray(data)) return false;
    const matches = data.filter(row => row?.id === model);
    return matches.length === 1 && supportsChatTrial(model, matches[0].capabilities);
  } catch {
    return false;
  }
}

/** No regular Chat component mounts in this view: no account config, history, or session writes. */
export default function ChatModelTrial({ model }: { model: string }) {
  const { t } = useTranslation();
  const [owner] = useState(getToken);
  const [revoked, setRevoked] = useState(false);
  const [check, setCheck] = useState(0);
  const [availability, setAvailability] = useState<'checking' | 'allowed' | 'blocked'>('checking');
  const [draft, setDraft] = useState('');
  const [answer, setAnswer] = useState('');
  const [failed, setFailed] = useState(false);
  const [sending, setSending] = useState(false);
  const operation = useRef<AbortController | null>(null);

  useEffect(() => {
    const onStorage = () => {
      if (getToken() === owner) return;
      operation.current?.abort();
      setRevoked(true);
      setDraft('');
      setAnswer('');
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
      operation.current?.abort();
    };
  }, [owner]);

  useEffect(() => {
    if (revoked) return;
    let disposed = false;
    setAvailability('checking');
    void allowed(model, owner).then(ok => {
      if (!disposed) setAvailability(ok ? 'allowed' : 'blocked');
    });
    return () => { disposed = true; };
  }, [model, owner, check, revoked]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const message = draft.trim();
    if (!message || availability !== 'allowed' || operation.current || revoked) return;
    const controller = new AbortController();
    operation.current = controller;
    setSending(true);
    setFailed(false);
    setAnswer('');
    const current = () => !controller.signal.aborted && getToken() === owner;
    try {
      if (!await allowed(model, owner) || !current()) {
        if (!controller.signal.aborted) setAvailability('blocked');
        return;
      }
      let received = false;
      await streamChat({
        channel_id: '',
        protocol: 'openai',
        chat_surface: 'web_chat',
        model,
        message,
        history: [],
        stream: true,
      }, (delta) => {
        if (!current()) return;
        if (delta.kind === 'error') {
          setFailed(true);
        } else if ((!delta.kind || delta.kind === 'content') && delta.content) {
          received = true;
          setAnswer(previous => previous + delta.content);
        }
      }, controller.signal);
      if (current() && !received) setFailed(true);
    } catch {
      if (current()) setFailed(true);
    } finally {
      if (operation.current === controller) operation.current = null;
      if (current()) setSending(false);
    }
  }

  const ready = availability === 'allowed' && !revoked && getToken() === owner;
  return <section className="asst-trial" aria-label={t('试用此模型')}>
    <h1>{t('试用此模型')}</h1>
    <p><code>{model || '—'}</code></p>
    <p>{t('这是临时试用，不会保存为聊天会话或更改默认模型。手动发送按账户规则计费，记录可在用量日志查看。')}</p>
    {!ready && (revoked || availability !== 'checking') && (
      <p role="alert">{t('无法确认该模型可用于聊天试用。不会自动选择其他对外模型 ID。')}</p>
    )}
    {!ready && !revoked && getToken() === owner && model && (
      <Button variant="outline" onClick={() => setCheck(n => n + 1)} disabled={availability === 'checking'}>
        {t(availability === 'checking' ? '加载中…' : '重试')}
      </Button>
    )}
    {ready && <form className="asst-trial-form" onSubmit={event => void submit(event)}>
      <label>{t('输入试用消息')}
        <textarea className="form-input" value={draft} onChange={event => setDraft(event.target.value)} disabled={sending} />
      </label>
      <div>
        <Button type="submit" disabled={sending || !draft.trim()}>{t('发送')}</Button>
        {sending && <Button variant="outline" onClick={() => { operation.current?.abort(); setSending(false); }}>{t('停止')}</Button>}
      </div>
      {answer && <p className="asst-trial-answer" aria-live="polite">{answer}</p>}
      {failed && <p role="alert">{t('试用未完成。没有切换到其他模型。')}</p>}
    </form>}
    <Link to={model ? `/pricing?model=${encodeURIComponent(model)}` : '/pricing'}>{t('返回模型价格')}</Link>
  </section>;
}
