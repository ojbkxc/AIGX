import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { ImagePlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { getToken } from '../api/auth-session';
import ImagePromptHistory from '../components/ImagePromptHistory';
import ImageLocalHistory from '../components/ImageLocalHistory';
import { archivableImagePrompt, type LocalImageEntry } from '../lib/image-local-history';
import PageHeader from '../components/PageHeader';
import { Button, Select, Textarea } from '../components/ui';
import { generateOneImage, ImageStudioError, loadImageModels, loadImageQuote } from '../lib/image-studio';
import { isImageSize, type ImageSize } from '../lib/channel-image-sizes';
import { IMAGE_PROMPT_LIMIT, MAX_SAVED_IMAGE_PROMPTS, readImagePrompts, writeImagePrompts } from '../lib/image-prompt-history';
import { ownCopyTargets } from '../components/dashboard/CustomerKeyCopy';
import './ImageStudio.css';

type Result = { type: 'local'; url: string; filename: string; entry: LocalImageEntry } | { type: 'external'; url: string; host: string };

export default function ImageStudio() {
  const { t, i18n } = useTranslation();
  const [owner, setOwner] = useState<{ id: string; token: string } | null>(null);
  const ownerId = owner?.id ?? null;
  const [savedPrompts, setSavedPrompts] = useState<string[]>([]);
  const [lastGeneratedPrompt, setLastGeneratedPrompt] = useState<string | null>(null);
  const [promptStorageError, setPromptStorageError] = useState(false);
  const [keys, setKeys] = useState<ReturnType<typeof ownCopyTargets>>([]);
  const [keysState, setKeysState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [keyRefresh, setKeyRefresh] = useState(0);
  const [keyId, setKeyId] = useState('');
  const [models, setModels] = useState<string[] | null>(null);
  const [model, setModel] = useState('');
  const [size, setSize] = useState<ImageSize | ''>('');
  const [sizeOptions, setSizeOptions] = useState<ImageSize[]>([]);
  const [verifiedSize, setVerifiedSize] = useState<{ keyId: string; model: string; size: ImageSize } | null>(null);
  const sizeConfirmed = !size || (verifiedSize?.keyId === keyId && verifiedSize.model === model && verifiedSize.size === size);
  const [prompt, setPrompt] = useState('');
  const [quote, setQuote] = useState<{ state: 'loading' | 'unavailable' } | { state: 'known'; quota: string } | null>(null);
  // Prompt edits leave the selectable catalog and current quote unchanged.
  const keyOptions = useMemo(() => keys.map((key) => (
    <option key={key.id} value={key.id}>
      {key.name || t('未命名密钥')}{key.mask ? ' · ' + key.mask : ''}
    </option>
  )), [keys, t]);
  const modelOptions = useMemo(() => models?.map((id) => (
    <option key={id} value={id}>{id}</option>
  )), [models]);
  const quoteAmount = useMemo(() => quote?.state === 'known'
    ? new Intl.NumberFormat(i18n.language).format(BigInt(quote.quota))
    : '', [quote, i18n.language]);
  const quoteRequest = useRef<AbortController | null>(null);
  function clearQuote() {
    quoteRequest.current?.abort();
    quoteRequest.current = null;
    setQuote(null);
    setVerifiedSize(null);
  }
  function clearSize() {
    setSize('');
    setSizeOptions([]);
  }

  const [pending, setPending] = useState<'models' | 'generate' | null>(null);
  const [error, setError] = useState('');
  const [usageLink, setUsageLink] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [decodedEntryId, setDecodedEntryId] = useState('');
  const operation = useRef<AbortController | null>(null);
  const previewUrl = useRef<string | null>(null);
  const session = useRef(getToken());

  useEffect(() => {
    let live = true;
    const token = getToken();
    const current = () => live && Boolean(token) && token === getToken();
    const identity = api.getMe().then((me) => {
      if (!current() || !token || me.success !== true || typeof me.data?.id !== 'string' || !me.data.id) return null;
      setOwner({ id: me.data.id, token });
      try {
        setSavedPrompts(readImagePrompts(window.localStorage, me.data.id));
      } catch { /* storage can be unavailable */ }
      return me.data.id;
    });
    void Promise.all([identity, api.listTokens(false)]).then(([id, res]) => {
      if (!current()) return;
      if (!id || res?.success !== true || !Array.isArray(res.data)) {
        setKeysState('error');
        return;
      }
      setKeys(ownCopyTargets(res.data, id));
      setKeysState('ready');
    }).catch(() => { if (current()) setKeysState('error'); });
    return () => { live = false; };
  }, [keyRefresh]);

  useEffect(() => {
    const refreshIdentity = () => {
      const next = getToken();
      if (next === session.current) return;
      session.current = next;
      operation.current?.abort();
      operation.current = null;
      clearQuote();
      clearSize();
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
      previewUrl.current = null;
      setOwner(null);
      setSavedPrompts([]);
      setLastGeneratedPrompt(null);
      setPromptStorageError(false);
      setKeys([]);
      setKeysState('loading');
      setKeyRefresh((n) => n + 1);
      setKeyId('');
      setModels(null);
      setModel('');
      setPrompt('');
      setPending(null);
      setResult(null);
      setDecodedEntryId('');
      setError('');
      setUsageLink(null);
    };
    window.addEventListener('storage', refreshIdentity);
    window.addEventListener('focus', refreshIdentity);
    return () => {
      window.removeEventListener('storage', refreshIdentity);
      window.removeEventListener('focus', refreshIdentity);
      operation.current?.abort();
      quoteRequest.current?.abort();
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    };
  }, []);

  async function requestQuote() {
    const token = getToken();
    if (!token || token !== session.current || !keyId || !model ||
      !models?.includes(model) || !keys.some((key) => key.id === keyId)) return;
    quoteRequest.current?.abort();
    const controller = new AbortController();
    quoteRequest.current = controller;
    setVerifiedSize(null);
    setQuote({ state: 'loading' });
    const isCurrent = () => !controller.signal.aborted && quoteRequest.current === controller && getToken() === token;
    try {
      const response = await api.getTokenKey(keyId);
      if (!isCurrent()) return;
      const key = response?.data?.plain_key;
      if (response?.success !== true || response.data?.id !== keyId || typeof key !== 'string' || !key.trim()) {
        setQuote({ state: 'unavailable' });
        return;
      }
      const answer = await loadImageQuote(key, model, controller.signal, size);
      if (!isCurrent()) return;
      if (!size) setSizeOptions(answer?.sizes ?? []);
      if (size && answer?.selected === size) {
        setVerifiedSize({ keyId, model, size });
        setSizeOptions(answer.sizes);
      }
      setQuote(answer?.quota != null ? { state: 'known', quota: answer.quota } : { state: 'unavailable' });
    } catch {
      if (isCurrent()) setQuote({ state: 'unavailable' });
    } finally {
      if (quoteRequest.current === controller) quoteRequest.current = null;
    }
  }

  async function run(kind: 'models' | 'generate', description?: string) {
    if (operation.current || !keyId || (kind === 'generate' && (!model || !models?.includes(model) || !description || !sizeConfirmed))) return;
    const token = getToken();
    if (!token || token !== session.current || !keys.some((key) => key.id === keyId)) return;
    const controller = new AbortController();
    operation.current = controller;
    setPending(kind);
    if (kind === 'generate') {
      setLastGeneratedPrompt(null);
      clearQuote();
    }
    setError('');
    setUsageLink(null);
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
        clearSize();
        setModels(available);
        setModel(available.length === 1 ? available[0] : '');
      } else if (description) {
        if (size) {
          const exact = await loadImageQuote(key, model, controller.signal, size).catch(() => null);
          if (!stillCurrent()) return;
          if (exact?.selected !== size) throw new ImageStudioError('size');
        }
        dispatched = true;
        const image = await generateOneImage(key, model, description, controller.signal, size);
        if (!stillCurrent()) return;
        // Do not make the generated prompt savable if it contains this
        // request's API key or the current session token.
        const promptToKeep = archivableImagePrompt(description, [key, token]);
        setLastGeneratedPrompt(promptToKeep ?? null);
        if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
        if (image.kind === 'raster') {
          previewUrl.current = URL.createObjectURL(image.blob);
          const entry: LocalImageEntry = {
            id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`,
            createdAt: Date.now(),
            blob: image.blob,
            ...(promptToKeep ? { prompt: promptToKeep } : {}),
          };
          setResult({ type: 'local', url: previewUrl.current, filename: `aigx-image.${image.extension}`, entry });
        } else {
          previewUrl.current = null;
          setResult({ type: 'external', url: image.url, host: image.host });
        }
      }
    } catch (err) {
      if (!stillCurrent()) return;
      const failure = err instanceof ImageStudioError ? err.kind : undefined;
      if (failure === 'size') {
        clearQuote();
        setError(t('所选尺寸暂不可用，请核对尺寸或手动切回默认设置。'));
      } else if (failure === 'key' || (kind === 'generate' && !dispatched)) setError(t('无法使用这把 API Key，请检查状态和权限。'));
      else if (kind === 'models') setError(t('读取生图模型失败，请检查 API Key 后重试。'));
      else if (failure === 'rejected') setError(t('生图请求未通过，请检查模型、额度或频率限制。'));
      else {
        setError(failure === 'noImage'
          ? t('请求已返回，但没有可安全预览的图片。请先核对用量，不要重复提交。')
          : t('无法确认是否已出图。请先核对用量，不要直接重试。'));
        const requestId = err instanceof ImageStudioError ? err.requestId : null;
        setUsageLink(requestId ? `/logs?request=${encodeURIComponent(requestId)}` : '/logs');
      }
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        if (stillCurrent()) setPending(null);
      }
    }
  }

  function changeHistory(update: (current: string[]) => string[]) {
    const token = getToken();
    if (!token || token !== session.current || !ownerId || token !== owner?.token) return;
    try {
      const storage = window.localStorage;
      const prompts = update(readImagePrompts(storage, ownerId)).slice(0, MAX_SAVED_IMAGE_PROMPTS);
      writeImagePrompts(storage, ownerId, prompts);
      setSavedPrompts(prompts);
      setPromptStorageError(false);
    } catch {
      setPromptStorageError(true);
    }
  }

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const description = prompt.trim();
    if (description && description.length <= IMAGE_PROMPT_LIMIT) void run('generate', description);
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
                clearQuote();
                clearSize();
                setKeyId(e.target.value);
                setModels(null);
                setModel('');
                setError('');
                setUsageLink(null);
              }}>
                <option value="">{t('选择 API Key')}</option>
                {keyOptions}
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
            <Select label={t('选择模型')} value={model} disabled={pending !== null} onChange={(e) => {
              clearQuote();
              clearSize();
              setModel(e.target.value);
              setError('');
            }}>
              <option value="">{t('选择模型')}</option>
              {modelOptions}
            </Select>
          )}
          {sizeOptions.length > 0 && (
            <Select label={t('图片尺寸')} value={size} disabled={pending !== null} onChange={(event) => {
              const next = event.target.value;
              if (next !== '' && !isImageSize(next)) return;
              clearQuote();
              setSize(next);
              setError('');
            }}>
              <option value="">{t('默认尺寸')}</option>
              {sizeOptions.map((value) => <option value={value} key={value}>{value.replace('x', ' × ')}</option>)}
            </Select>
          )}
          <Textarea label={t('提示词')} rows={6} maxLength={IMAGE_PROMPT_LIMIT} value={prompt}
            hint={`${prompt.length} / ${IMAGE_PROMPT_LIMIT}`}
            placeholder={t('例如：一间雨夜亮着灯的书店，电影感构图。')} onChange={(e) => setPrompt(e.target.value)} />
          {ownerId && getToken() === owner?.token && (
            <ImagePromptHistory prompts={savedPrompts}
              savable={Boolean(lastGeneratedPrompt && !savedPrompts.includes(lastGeneratedPrompt))} allowReuse={!prompt.trim() && pending === null}
              error={promptStorageError}
              onSave={() => {
                if (lastGeneratedPrompt) changeHistory((current) => [lastGeneratedPrompt, ...current.filter((value) => value !== lastGeneratedPrompt)]);
              }}
              onUse={(value) => {
                if (getToken() === session.current) setPrompt((current) => current.trim() ? current : value);
              }}
              onDelete={(value) => changeHistory((current) => current.filter((item) => item !== value))}
              onClear={() => changeHistory(() => [])}
            />
          )}
          <p className="image-studio-hint">{t('每次生成一张，按所选模型的网关规则计费。图片不写入聊天记录。')}</p>
          {model && (
            <div className="image-studio-hint">
              <p>{size ? t('质量由上游使用默认设置。') : t('尺寸、比例和质量由上游使用默认设置。')}{' '}
                <Link to={`/pricing?model=${encodeURIComponent(model)}`}>{t('查看当前模型价格')}</Link></p>
              {quote?.state === 'loading' ? (
                <><span role="status">{t('正在估算单张费用…')}</span>{' '}
                  <Button type="button" variant="outline" size="sm" onClick={clearQuote}>{t('取消估价')}</Button></>
              ) : (
                <Button type="button" variant="outline" size="sm" disabled={pending !== null} onClick={() => void requestQuote()}>
                  {size ? t('核对所选尺寸') : t('查看单张估价')}
                </Button>
              )}
              {size && !sizeConfirmed && quote?.state !== 'loading' && pending === null && (
                <p role="status">{t('生成前请核对所选尺寸。')}</p>
              )}
              {quote?.state === 'known'  && (
                <p role="status">{t('单张预估 {{amount}} 额度，仅供参考，不代表最终扣费。', {
                  amount: quoteAmount,
                })}</p>
              )}
              {quote?.state === 'unavailable' && <p role="status">{t('暂时无法估价，不代表免费。')}</p>}
            </div>
          )}
          <Button type="submit" disabled={!model || !prompt.trim() || pending !== null || !sizeConfirmed} loading={pending === 'generate'}>
            {pending === 'generate' ? t('正在生成…') : t('生成图片')}
          </Button>
          {error && <p className="image-studio-error" role="alert">{error}</p>}
          {usageLink && <Link to={usageLink}>{usageLink === '/logs' ? t('用量日志') : t('查看此请求日志')}</Link>}
        </form>
        <section className="card image-studio-result" aria-label={t('生图结果')} aria-busy={pending === 'generate'}>
          {result?.type === 'local' ? (
            <>
              <img decoding="async" key={result.entry.id} src={result.url} alt={t('生成图片')} onLoad={() => setDecodedEntryId(result.entry.id)} />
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
      {owner && getToken() === owner.token && (
        <ImageLocalHistory
          key={owner.id}
          owner={owner.id}
          isCurrent={() => getToken() === owner.token && session.current === owner.token}
          candidate={result?.type === 'local' && decodedEntryId === result.entry.id ? result.entry : undefined}
          external={result?.type === 'external'}
          allowReuse={!prompt.trim() && pending === null}
          onUse={(value) => setPrompt((current) => current.trim() ? current : value)}
        />
      )}
    </div>
  );
}
