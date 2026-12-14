import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  addLocalImage,
  canArchiveImage,
  clearLocalImages,
  historyImageExtension,
  readLocalImages,
  removeLocalImage,
  type LocalImageEntry,
} from '../lib/image-local-history';

interface Props {
  owner: string;
  isCurrent: () => boolean;
  candidate?: LocalImageEntry;
  external: boolean;
  allowReuse: boolean;
  onUse: (prompt: string) => void;
}

function ArchivedImage({ entry }: { entry: LocalImageEntry }) {
  const { t } = useTranslation();
  const [url, setUrl] = useState('');
  useEffect(() => {
    const objectUrl = URL.createObjectURL(entry.blob);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [entry.blob]);

  if (!url) return null;
  return (
    <div className="image-local-history-preview">
      <img src={url} alt={t('已保存的图片')} />
      <a className="btn btn-outline btn-sm" href={url} download={`aigx-image.${historyImageExtension(entry.blob)}`}>
        {t('下载已保存的图片')}
      </a>
    </div>
  );
}

export default function ImageLocalHistory({ owner, isCurrent, candidate, external, allowReuse, onUse }: Props) {
  const { t, i18n } = useTranslation();
  const [entries, setEntries] = useState<LocalImageEntry[]>([]);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [includePrompt, setIncludePrompt] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [previewId, setPreviewId] = useState('');
  const operation = useRef(false);
  const stillMounted = useRef(false);
  useEffect(() => {
    stillMounted.current = true;
    return () => { stillMounted.current = false; };
  }, []);
  useEffect(() => { setIncludePrompt(false); }, [candidate?.id]);

  const preview = entries.find((row) => row.id === previewId);
  const alreadySaved = Boolean(candidate && entries.some((row) => row.id === candidate.id));
  const tooLarge = Boolean(candidate && !canArchiveImage(candidate.blob));

  async function change(request: (guard: () => boolean) => Promise<LocalImageEntry[]>) {
    if (operation.current || !isCurrent()) return;
    const guard = () => stillMounted.current && isCurrent();
    operation.current = true;
    setBusy(true);
    setError(false);
    try {
      const rows = await request(guard);
      if (!guard()) return;
      setEntries(rows);
      setReady(true);
      setConfirming(false);
      setPreviewId((id) => rows.some((row) => row.id === id) ? id : '');
    } catch { if (guard()) setError(true); }
    finally {
      operation.current = false;
      if (guard()) setBusy(false);
    }
  }

  return (
    <details className="card image-local-history" onToggle={(event) => {
      if (event.currentTarget.open) void change((guard) => readLocalImages(owner, guard));
      else { setPreviewId(''); setConfirming(false); }
    }}>
      <summary>{t('本机图片历史')}</summary>
      <p>{t('只在你选择保存后保留本机图片：最多 5 张，每张 4 MiB、合计 12 MiB。超限时移除最早保存的图片；不会同步到其他设备。')}</p>
      {busy && <p role="status">{t('正在读取或更新本机图片…')}</p>}
      {error && <p role="alert">{t('本机图片历史读取或保存失败。可以重试，或直接下载当前图片。')}</p>}
      {error && <button type="button" className="btn btn-outline btn-sm" disabled={busy} onClick={() => void change((guard) => readLocalImages(owner, guard))}>{t('重试')}</button>}
      {external && <p>{t('外部图片链接不保存到本机历史。')}</p>}
      {tooLarge && <p>{t('这张图片超过本机保存上限，仍可直接下载。')}</p>}
      {candidate && !tooLarge && (
        <div className="image-local-history-actions">
          {candidate.prompt && !alreadySaved && (
            <label><input type="checkbox" checked={includePrompt} disabled={busy} onChange={(event) => setIncludePrompt(event.currentTarget.checked)} />
              {' '}{t('同时保存提示词（不要保存敏感信息）')}</label>
          )}
          <button type="button" className="btn btn-outline btn-sm" disabled={busy || !ready || alreadySaved}
            onClick={() => {
              const { id, createdAt, blob, prompt } = candidate;
              void change((guard) => addLocalImage(owner, { id, createdAt, blob, ...(includePrompt && prompt ? { prompt } : {}) }, guard));
            }}>{t(alreadySaved ? '这张图片已保存' : '保存当前图片到本机')}</button>
        </div>
      )}
      {ready && entries.length === 0 && <p>{t('本机还没有保存的图片。')}</p>}
      {entries.length > 0 && (
        <>
          {!allowReuse && entries.some((entry) => entry.prompt) && <p>{t('清空当前草稿后，可填入已保存的提示词。')}</p>}
          <ul>
            {entries.map((entry) => (
              <li key={entry.id}>
                <time dateTime={new Date(entry.createdAt).toISOString()}>
                  {new Intl.DateTimeFormat(i18n.language || undefined, { dateStyle: 'short', timeStyle: 'short' }).format(entry.createdAt)}
                </time>
                {entry.prompt && <p>{entry.prompt}</p>}
                <div className="image-local-history-actions">
                  <button type="button" className="btn btn-outline btn-sm" aria-expanded={previewId === entry.id}
                    onClick={() => { if (isCurrent()) setPreviewId((id) => id === entry.id ? '' : entry.id); }}>{t('查看已保存的图片')}</button>
                  {entry.prompt && <button type="button" className="btn btn-outline btn-sm" disabled={!allowReuse || busy}
                    onClick={() => { if (entry.prompt && isCurrent()) onUse(entry.prompt); }}>{t('填入草稿')}</button>}
                  <button type="button" className="btn btn-outline btn-sm" disabled={busy}
                    onClick={() => void change((guard) => removeLocalImage(owner, entry.id, guard))}>{t('删除已保存的图片')}</button>
                </div>
                {preview?.id === entry.id && <ArchivedImage key={entry.id} entry={entry} />}
              </li>
            ))}
          </ul>
          {confirming ? <div className="image-local-history-actions">
            <p>{t('确认清空本账号在这台设备上保存的所有图片？已下载的文件不受影响。')}</p>
            <button type="button" className="btn btn-outline btn-sm" disabled={busy}
              onClick={() => void change((guard) => clearLocalImages(owner, guard))}>{t('确认清空图片')}</button>
            <button type="button" className="btn btn-outline btn-sm" disabled={busy} onClick={() => setConfirming(false)}>{t('取消')}</button>
          </div> : <button type="button" className="btn btn-outline btn-sm" disabled={busy} onClick={() => setConfirming(true)}>
            {t('清空本机图片历史')}
          </button>}
        </>
      )}
    </details>
  );
}
