import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { ImagePlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { getToken } from '../api/auth-session';
import PageHeader from '../components/PageHeader';
import { Button, Select, Textarea } from '../components/ui';
import { generateOneImage, ImageStudioError, loadImageModels } from '../lib/image-studio';
import { ownCopyTargets } from '../components/dashboard/CustomerKeyCopy';
import './ImageStudio.css';

type Result = { type: 'local'; url: string; filename: string } | { type: 'external'; url: string; host: string };
const PROMPT_LIMIT = 4000;

export default function ImageStudio() {
  const { t } = useTranslation();
  const [keys, setKeys] = useState<ReturnType<typeof ownCopyTargets>>([]);
  const [keysState, setKeysState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [keyRefresh, setKeyRefresh] = useState(0);
  const [keyId, setKeyId] = useState('');
  const [models, setModels] = useState<string[] | null>(null);
  const [model, setModel] = useState('');
  const [prompt, setPrompt] = useState('');
  const [pending, setPending] = useState<'models' | 'generate' | null>(null);
  const [error, setError] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const operation = useRef<AbortController | null>(null);
  const previewUrl = useRef<string | null>(null);
  const session = useRef(getToken());

  useEffect(() => {
    let live = true;
    const token = getToken();
    void Promise.all([api.getMe(), api.listTokens(false)]).then(([me, res]) => {
      if (!live || token !== getToken()) return;
      if (typeof me?.data?.id !== 'string' || me.success !== true ||
          res?.success !== true || !Array.isArray(res.data)) {
        setKeysState('error');
        return;
      }
      setKeys(ownCopyTargets(res.data, me.data.id));
      setKeysState('ready');
    }).catch(() => { if (live) setKeysState('error'); });
    return () => { live = false; };
  }, [keyRefresh]);

  useEffect(() => {
    const refreshIdentity = () => {
      const next = getToken();
      if (next === session.current) return;
      session.current = next;
      operation.current?.abort();
      operation.current = null;
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
      previewUrl.current = null;
      setKeys([]);
      setKeysState('loading');
      setKeyRefresh((n) => n + 1);
      setKeyId('');
      setModels(null);
      setModel('');
      setPrompt('');
      setPending(null);
      setResult(null);
      setError('');
    };
    window.addEventListener('storage', refreshIdentity);
    return () => {
      window.removeEventListener('storage', refreshIdentity);
      operation.current?.abort();
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    };
  }, []);

  async function run(kind: 'models' | 'generate', description?: string) {
    if (operation.current || !keyId || (kind === 'generate' && (!model || !models?.includes(model) || !description))) return;
    const token = getToken();
    if (!token || token !== session.current || !keys.some((key) => key.id === keyId)) return;
    const controller = new AbortController();
    operation.current = controller;
    setPending(kind);
    setError('');
    const stillCurrent = () => !controller.signal.aborted && token === getToken();
    let dispatched = false;
    try {
      const response = await api.getTokenKey(keyId);
      if (!stillCurrent()) return;
      const key = response?.data?.plain_key;
      if (response?.success !== true || response.data?.id !== keyId || typeof key !== 'string' || !key.trim()) throw new ImageStudioError('key');
      if (kind === 'models') {
        const available = await loadImageModels(key, controller.signal);
        if (!stillCurrent()) return;
        setModels(available);
        setModel(available.length === 1 ? available[0] : '');
      } else if (description) {
        dispatched = true;
        const image = await generateOneImage(key, model, description, controller.signal);
        if (!stillCurrent()) return;
        if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
        if (image.kind === 'raster') {
          previewUrl.current = URL.createObjectURL(image.blob);
          setResult({ type: 'local', url: previewUrl.current, filename: `aigx-image.${image.extension}` });
        } else {
          previewUrl.current = null;
          setResult({ type: 'external', url: image.url, host: image.host });
        }
      }
    } catch (err) {
      if (!stillCurrent()) return;
      const failure = err instanceof ImageStudioError ? err.kind : undefined;
      if (failure === 'key' || (kind === 'generate' && !dispatched)) setError(t('无法使用这把 API Key，请检查状态和权限。'));
      else if (kind === 'models') setError(t('读取生图模型失败，请检查 API Key 后重试。'));
      else if (failure === 'rejected') setError(t('生图请求未通过，请检查模型、额度或频率限制。'));
      else if (failure === 'noImage') setError(t('请求已返回，但没有可安全预览的图片。请先核对用量，不要重复提交。'));
      else setError(t('无法确认是否已出图。请先核对用量，不要直接重试。'));
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        if (stillCurrent()) setPending(null);
      }
    }
  }

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const description = prompt.trim();
    if (description && description.length <= PROMPT_LIMIT) void run('generate', description);
  }

  return (
    <div className="image-studio">
      <PageHeader title={t('图片生成')} subtitle={t('描述你想画的画，用自己的 AIGX 密钥生成并保存。')}
        actions={<Link to="/chat" className="btn btn-outline">{t('返回对话')}</Link>} />
      <div className="image-studio-grid">
        <form className="card image-studio-controls" onSubmit={submit} aria-label={t('图片生成')}>
          {keysState === 'loading' && <p role="status">{t('加载中…')}</p>}
          {keysState === 'error' && (
            <p role="alert">
              {t('读取 API Key 失败。')}{' '}
              <Button variant="outline" onClick={() => { setKeysState('loading'); setKeyRefresh((n) => n + 1); }}>{t('重新加载')}</Button>
            </p>
          )}
          {keysState === 'ready' && !keys.length && <p>{t('暂无可用的 API Key。')} <Link to="/keys">{t('前往 API 密钥')}</Link></p>}
          {keysState === 'ready' && keys.length > 0 && (
            <div className="image-studio-key">
              <Select label={t('API Key')} value={keyId} disabled={pending !== null} onChange={(e) => {
                setKeyId(e.target.value);
                setModels(null);
                setModel('');
                setError('');
              }}>
                <option value="">{t('选择 API Key')}</option>
                {keys.map((key) => <option key={key.id} value={key.id}>{key.name || t('未命名密钥')}{key.mask ? ' · ' + key.mask : ''}</option>)}
              </Select>
              {models === null && <Button variant="outline" disabled={!keyId || pending !== null}
                loading={pending === 'models'} onClick={() => void run('models')}>{t('读取生图模型')}</Button>}
            </div>
          )}
          {models?.length === 0 && (
            <p role="status">
              {t('这把密钥没有可用的生图模型。请确认渠道已启用、模型已定价并标为图片生成。')}{' '}
              <Button variant="outline" loading={pending === 'models'} onClick={() => void run('models')}>{t('重新加载')}</Button>
            </p>
          )}
          {models && models.length > 0 && (
            <Select label={t('选择模型')} value={model} disabled={pending !== null} onChange={(e) => setModel(e.target.value)}>
              <option value="">{t('选择模型')}</option>
              {models.map((id) => <option key={id} value={id}>{id}</option>)}
            </Select>
          )}
          <Textarea label={t('提示词')} rows={6} maxLength={PROMPT_LIMIT} value={prompt}
            placeholder={t('例如：一间雨夜亮着灯的书店，电影感构图。')} onChange={(e) => setPrompt(e.target.value)} />
          <p className="image-studio-hint">{t('每次生成一张，按所选模型的网关规则计费。图片不写入聊天记录。')}</p>
          <Button type="submit" disabled={!model || !prompt.trim() || pending !== null} loading={pending === 'generate'}>
            {pending === 'generate' ? t('正在生成…') : t('生成图片')}
          </Button>
          {error && <p className="image-studio-error" role="alert">{error}</p>}
        </form>
        <section className="card image-studio-result" aria-label={t('生图结果')} aria-busy={pending === 'generate'}>
          {result?.type === 'local' ? (
            <>
              <img src={result.url} alt={t('生成图片')} />
              <a className="btn btn-outline" href={result.url} download={result.filename}>{t('下载')}</a>
            </>
          ) : result?.type === 'external' ? (
            <div className="image-studio-placeholder">
              <ImagePlus aria-hidden="true" size={28} />
              <p>{t('供应商返回了外部图片链接，不会自动加载。')}</p>
              <a href={result.url} target="_blank" rel="noopener noreferrer" className="btn btn-outline">
                {t('打开图片')} · {result.host}
              </a>
            </div>
          ) : (
            <div className="image-studio-placeholder">
              <ImagePlus aria-hidden="true" size={28} />
              <p role="status">{pending === 'generate' ? t('正在生成…') : t('生成的图片会显示在这里。')}</p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
