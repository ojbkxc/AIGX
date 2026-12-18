import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import pins from '../api/magpieSamplePins.json';
import { Button } from './ui';

type Result = 'match' | 'mismatch' | 'size' | 'unavailable' | 'failed';

export default function PluginMagpieSampleCheck(): JSX.Element {
  const { t } = useTranslation();
  const id = useId();
  const [provider, setProvider] = useState<File | null>(null);
  const [zod, setZod] = useState<File | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const epoch = useRef(0);
  const pending = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; epoch.current += 1; };
  }, []);

  function invalidate(): void {
    epoch.current += 1;
    setResult(null);
  }

  async function verify(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!provider || !zod || pending.current) return;
    const generation = ++epoch.current;
    setResult(null);
    if (!provider.size || provider.size > pins.provider.maxBytes || !zod.size || zod.size > pins.zod.maxBytes) {
      setResult('size');
      return;
    }
    const subtle = globalThis.crypto?.subtle;
    if (!subtle || typeof subtle.digest !== 'function') {
      setResult('unavailable');
      return;
    }
    pending.current = true;
    setBusy(true);
    const current = () => mounted.current && epoch.current === generation;
    async function matches(file: File, expected: string): Promise<boolean> {
      const bytes = await file.arrayBuffer();
      if (!current() || bytes.byteLength !== file.size) return false;
      const digest = new Uint8Array(await subtle.digest('SHA-256', bytes));
      return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') === expected;
    }
    try {
      const first = await matches(provider, pins.provider.sha256);
      if (!current()) return;
      const same = first && await matches(zod, pins.zod.sha256);
      if (current()) setResult(same ? 'match' : 'mismatch');
    } catch {
      if (current()) setResult('failed');
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <details className="plugin-preview-result">
      <summary>{t('喜鹊固定样本本地核对')}</summary>
      <p className="form-hint">{t('仅在浏览器内比对两份文件的 SHA-256，不上传、解包、安装或运行，不验证发布者身份。')}</p>
      <form onSubmit={event => void verify(event)}>
        <div className="form-group">
          <label htmlFor={id + '-provider'}>{t('提供商样本（最大 1 MiB）')}</label>
          <p><code>{pins.provider.name}@{pins.provider.version}</code></p>
          <input id={id + '-provider'} type="file" accept=".tgz,.tar.gz,application/gzip"
            onChange={event => { invalidate(); setProvider(event.currentTarget.files?.[0] ?? null); }} />
        </div>
        <div className="form-group">
          <label htmlFor={id + '-zod'}>{t('依赖样本（最大 2 MiB）')}</label>
          <p><code>{pins.zod.name}@{pins.zod.version}</code></p>
          <input id={id + '-zod'} type="file" accept=".tgz,.tar.gz,application/gzip"
            onChange={event => { invalidate(); setZod(event.currentTarget.files?.[0] ?? null); }} />
        </div>
        <Button type="submit" size="sm" loading={busy} disabled={busy || !provider || !zod}>{t('核对两份本地样本')}</Button>
      </form>
      <div role="status">
        {result === 'match' && <p>{t('两份文件均与离线回归使用的固定样本逐字节一致。')}</p>}
      </div>
      {result && result !== 'match' && <p role="alert" className="plugin-preview-alert">
        {result === 'size' ? t('请选择非空且未超过各自大小限制的文件。') :
          result === 'mismatch' ? t('至少一份文件的摘要不匹配。请核对文件和选择位置。') :
          result === 'unavailable' ? t('当前浏览环境不支持本地 SHA-256 核对。') : t('无法完成本地样本核对，请重试。')}
      </p>}
    </details>
  );
}
