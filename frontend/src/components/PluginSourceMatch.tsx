import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  canMatchPluginSource, listPluginSourceLocks, matchPluginSource, savePluginSourceLock,
  CODEARTS_PREVIEW_ID, CODEARTS_PREVIEW_VERSION, checkCodeArtsPreviewEvidence,
  type CodeArtsPreviewEvidence, type PluginSourceMatch, type PluginSourceSelection,
} from '../api/pluginPreview';
import { adminHttpStatus } from '../lib/admin-api-message';
import { Button } from './ui';

export default function PluginSourceMatch(): JSX.Element {
  const { t } = useTranslation();
  const id = useId();
  const [input, setInput] = useState<PluginSourceSelection>({
    catalog: null, archive: null, id: '', version: '', pin: '',
  });
  const [result, setResult] = useState<PluginSourceMatch | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const checked = useRef<{ input: PluginSourceSelection; result: PluginSourceMatch } | null>(null);
  const [lockBusy, setLockBusy] = useState<'save' | 'list' | null>(null);
  const [lockError, setLockError] = useState('');
  const [lockSaved, setLockSaved] = useState(false);
  const [locks, setLocks] = useState<PluginSourceMatch[] | null>(null);
  const [codeArts, setCodeArts] = useState<CodeArtsPreviewEvidence | 'idle' | 'loading' | 'error'>('idle');
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  function update<K extends keyof PluginSourceSelection>(key: K, value: PluginSourceSelection[K]): void {
    request.current?.abort();
    request.current = null;
    checked.current = null;
    setInput(previous => ({ ...previous, [key]: value }));
    setBusy(false);
    setError('');
    setResult(null);
    setLockBusy(null);
    setLockError('');
    setLockSaved(false);
    setLocks(null);
    setCodeArts('idle');
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (request.current || !canMatchPluginSource(input)) return;
    const current = new AbortController();
    request.current = current;
    setBusy(true);
    setError('');
    setResult(null);
    checked.current = null;
    setLockSaved(false);
    setLockError('');
    try {
      const next = await matchPluginSource(input, current.signal);
      if (request.current === current && !current.signal.aborted) {
        checked.current = { input, result: next };
        setResult(next);
      }
    } catch (failure) {
      if (request.current !== current || current.signal.aborted) return;
      switch (adminHttpStatus(failure)) {
        case 408: setError(t('上传超时，请重试。')); break;
        case 413: setError(t('文件超过服务器允许的上传大小。')); break;
        case 422: setError(t('未通过核对，请确认目录摘要、插件版本和 ZIP 文件。')); break;
        case 429: setError(t('已有 ZIP 检查正在进行，请稍后重试。')); break;
        default: setError(t('无法核对插件来源文件。'));
      }
    } finally {
      if (request.current === current) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  async function lockAction(action: 'save' | 'list'): Promise<void> {
    const snapshot = checked.current;
    if (request.current || (action === 'save' && !snapshot)) return;
    const current = new AbortController();
    request.current = current;
    setLockBusy(action);
    setLockError('');
    if (action === 'save') setLockSaved(false);
    else setLocks(null);
    try {
      if (action === 'save' && snapshot) {
        await savePluginSourceLock(snapshot.input, snapshot.result, current.signal);
        if (request.current === current && !current.signal.aborted) {
          setLockSaved(true);
          setLocks(null);
          setCodeArts('idle');
        }
      } else {
        const next = await listPluginSourceLocks(current.signal);
        if (request.current === current && !current.signal.aborted) setLocks(next);
      }
    } catch (failure) {
      if (request.current !== current || current.signal.aborted) return;
      switch (adminHttpStatus(failure)) {
        case 408: setLockError(t('上传超时，请重试。')); break;
        case 409: setLockError(t('该插件版本已有不同的固定记录。')); break;
        case 413: setLockError(t('文件超过服务器允许的上传大小。')); break;
        case 422: setLockError(t('未通过核对，请确认目录摘要、插件版本和 ZIP 文件。')); break;
        case 429: setLockError(t('已有 ZIP 检查正在进行，请稍后重试。')); break;
        case 501: setLockError(t('当前服务器不支持保存固定记录。')); break;
        case 507: setLockError(t('固定记录已达存储上限。')); break;
        default: setLockError(t('无法完成固定记录操作。'));
      }
    } finally {
      if (request.current === current) {
        request.current = null;
        setLockBusy(null);
      }
    }
  }

  async function checkCodeArts(): Promise<void> {
    if (request.current) return;
    const current = new AbortController();
    request.current = current;
    setCodeArts('loading');
    try {
      const status = await checkCodeArtsPreviewEvidence(current.signal);
      if (request.current === current && !current.signal.aborted) setCodeArts(status);
    } catch {
      if (request.current === current && !current.signal.aborted) setCodeArts('error');
    } finally {
      if (request.current === current) request.current = null;
    }
  }
  const checkingCodeArts = codeArts === 'loading';

  return (
    <details className="plugin-preview-result">
      <summary>{t('目录与安装包一致性检查')}</summary>
      <p className="form-hint">{t('只核对文件与指定版本是否一致。不验证发布者或运行兼容性，不批准或保存任何内容。')}</p>
      <form className="plugin-preview-form" onSubmit={submit}>
        <div className="form-group">
          <label htmlFor={`${id}-catalog`}>{t('目录 JSON 文件')}</label>
          <input id={`${id}-catalog`} type="file" accept=".json,application/json"
            onChange={e => update('catalog', e.currentTarget.files?.[0] ?? null)} />
        </div>
        <div className="form-group">
          <label htmlFor={`${id}-zip`}>{t('提供商 WASM ZIP 文件')}</label>
          <input id={`${id}-zip`} type="file" accept=".zip,application/zip"
            onChange={e => update('archive', e.currentTarget.files?.[0] ?? null)} />
          <p className="form-hint">{t('目录上限 4 MiB，ZIP 上限 24 MiB，且受服务器请求大小限制。')}</p>
        </div>
        <div className="form-group">
          <label htmlFor={`${id}-plugin`}>{t('插件标识')}</label>
          <input id={`${id}-plugin`} autoComplete="off" autoCapitalize="off" spellCheck={false}
            maxLength={64} value={input.id} onChange={e => update('id', e.currentTarget.value)} />
        </div>
        <div className="form-group">
          <label htmlFor={`${id}-version`}>{t('插件版本')}</label>
          <input id={`${id}-version`} autoComplete="off" autoCapitalize="off" spellCheck={false}
            maxLength={128} value={input.version} onChange={e => update('version', e.currentTarget.value)} />
        </div>
        <div className="form-group">
          <label htmlFor={`${id}-pin`}>{t('预期目录 SHA-256')}</label>
          <input id={`${id}-pin`} autoComplete="off" autoCapitalize="off" spellCheck={false}
            aria-describedby={`${id}-pin-hint`} maxLength={72} value={input.pin}
            onChange={e => update('pin', e.currentTarget.value)} />
          <p className="form-hint" id={`${id}-pin-hint`}>
            {t('请从独立可信渠道取得目录 SHA-256，不要用所选目录计算的值替代。')}
          </p>
        </div>
        <Button type="submit" size="sm" loading={busy} disabled={busy || !!lockBusy || checkingCodeArts || !canMatchPluginSource(input)}>
          {t('核对目录与安装包')}
        </Button>
      </form>
      {error && <p role="alert" className="plugin-preview-alert">{error}</p>}
      <div role="status" aria-live="polite">
        {result && <>
          <p>{t('文件与指定版本一致。未批准安装或运行。')}</p>
          <p><code>{result.id}</code> · <code>{result.version}</code> · <code>{result.target}</code></p>
          <p>{t('目录 SHA-256')} <code>{result.catalog_sha256}</code></p>
          <p>{t('ZIP SHA-256')} <code>{result.archive_sha256}</code></p>
          <p>{t('ZIP 大小：{{bytes}} 字节', { bytes: result.archive_bytes })}</p>
        </>}
      </div>
      <div className="plugin-preview-result">
        <h4>{t('离线来源固定记录')}</h4>
        <p className="form-hint">{t('固定记录不验证发布者，不授予安装或运行权限。若保存中断，可查看记录确认是否写入。')}</p>
        <div className="plugin-preview-badges">
          <Button type="button" size="sm" loading={lockBusy === 'save'} disabled={!result || busy || !!lockBusy || checkingCodeArts}
            onClick={() => void lockAction('save')}>{t('保存固定记录')}</Button>
          <Button type="button" size="sm" loading={lockBusy === 'list'} disabled={busy || !!lockBusy || checkingCodeArts}
            onClick={() => void lockAction('list')}>{t('查看固定记录')}</Button>
        </div>
        {lockError && <p className="plugin-preview-alert" role="alert">{lockError}</p>}
        {lockSaved && <p className="form-hint" role="status">{t('已保存离线固定记录。')}</p>}
        {locks && (locks.length === 0 ? <p>{t('暂无固定记录。')}</p> :
          <ul className="plugin-preview-list plugin-preview-entries" aria-label={t('离线来源固定记录')}>
            {locks.map(lock => <li key={`${lock.id}:${lock.version}:${lock.target}`}>
              <strong>{lock.id}</strong> <code>{lock.version}</code> · <code>{lock.target}</code>
              <br />{t('目录 SHA-256')} <code>{lock.catalog_sha256}</code>
              <br />{t('ZIP SHA-256')} <code>{lock.archive_sha256}</code>
            </li>)}
          </ul>)}
      </div>
      <section className="plugin-preview-result" aria-labelledby={id + '-codearts'}>
        <h4 id={id + '-codearts'}>{t('CodeArts 离线预览证据')}</h4>
        <p className="form-hint"><code>{CODEARTS_PREVIEW_ID}</code> · <code>{CODEARTS_PREVIEW_VERSION}</code></p>
        <p className="form-hint">{t('仅检查已保存的来源固定记录与包校验回执，不安装或运行插件。')}</p>
        <Button type="button" size="sm" loading={checkingCodeArts} disabled={busy || !!lockBusy}
          onClick={() => void checkCodeArts()}>{t('检查 CodeArts 预览证据')}</Button>
        <div role="status">
          {codeArts === 'loading' && <p>{t('正在检查 CodeArts 预览证据。')}</p>}
          {codeArts === 'missing_source_lock' && <p>{t('未找到匹配此版本的来源固定记录。')}</p>}
          {codeArts === 'missing_digest_matched_receipt' && <p>{t('来源固定记录已匹配，但缺少预期摘要匹配的包校验回执。')}</p>}
          {codeArts === 'evidence_verified_runner_unavailable' &&
            <p>{t('来源固定记录和包校验回执均已匹配，但运行器不可用，无法运行。')}</p>}
        </div>
        {codeArts === 'error' &&
          <p role="alert" className="plugin-preview-alert">{t('无法检查 CodeArts 预览证据，请重试。')}</p>}
      </section>
    </details>
  );
}
