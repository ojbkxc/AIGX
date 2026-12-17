import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  canMatchPluginSource, matchPluginSource, type PluginSourceMatch, type PluginSourceSelection,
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
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  function update<K extends keyof PluginSourceSelection>(key: K, value: PluginSourceSelection[K]): void {
    request.current?.abort();
    request.current = null;
    setInput(previous => ({ ...previous, [key]: value }));
    setBusy(false);
    setError('');
    setResult(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (request.current || !canMatchPluginSource(input)) return;
    const current = new AbortController();
    request.current = current;
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const next = await matchPluginSource(input, current.signal);
      if (request.current === current && !current.signal.aborted) setResult(next);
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
        <Button type="submit" size="sm" loading={busy} disabled={busy || !canMatchPluginSource(input)}>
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
    </details>
  );
}
