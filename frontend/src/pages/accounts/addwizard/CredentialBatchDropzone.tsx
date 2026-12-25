import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Upload } from 'lucide-react';
import Button from '../../../components/ui/Button';
import type { BatchImportResult } from '../api';

export type BatchFileItem = {
  file: File;
  name: string;
  size: number;
  isBinary: boolean;
  isZsb: boolean;
};

export type BatchFileRunResult = {
  name: string;
  ok: boolean;
  error?: string;
  added?: number;
  skipped?: number;
  otherSkipped?: number;
};

const MAX_BATCH_FILES = 200;

export default function CredentialBatchDropzone({
  accept,
  binary,
  disabled,
  onRunBatch,
}: {
  accept?: string;
  binary?: boolean;
  disabled?: boolean;
  onRunBatch: (
    items: BatchFileItem[],
    bundlePassword: string,
    onProgress: (current: number, total: number) => void,
  ) => Promise<{ results: BatchFileRunResult[]; summary?: Partial<BatchImportResult> }>;
}) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [files, setFiles] = useState<BatchFileItem[]>([]);
  const [bundlePassword, setBundlePassword] = useState('');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ current: number; total: number } | null>(null);
  const [results, setResults] = useState<BatchFileRunResult[]>([]);
  const [error, setError] = useState('');

  const addFiles = (list: FileList | null) => {
    if (!list || list.length === 0) return;
    setError('');
    const picked = Array.from(list).slice(0, MAX_BATCH_FILES);
    const items: BatchFileItem[] = picked.map(file => ({
      file,
      name: file.name,
      size: file.size,
      isBinary: !!binary || (!/\.(json|txt|info|zsb|pem|key|pub|csv)$/i.test(file.name) && file.name.toLowerCase() === 'cookies'),
      isZsb: file.name.toLowerCase().endsWith('.zsb'),
    }));
    setFiles(items);
    setResults([]);
    if (list.length > MAX_BATCH_FILES) {
      setError(t('单次最多选择 {{n}} 个文件，已自动截取前 {{n}} 个。', { n: MAX_BATCH_FILES }));
    }
  };

  const execute = async (targets: BatchFileItem[]) => {
    if (targets.length === 0 || running || disabled) return;
    setRunning(true);
    setError('');
    setProgress({ current: 0, total: targets.length });
    try {
      const outcome = await onRunBatch(targets, bundlePassword, (current, total) => {
        setProgress({ current, total });
      });
      setResults(outcome.results);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('批量导入失败，请检查文件格式与口令后重试。'));
    } finally {
      setRunning(false);
    }
  };

  const hasZsb = files.some(f => f.isZsb);
  const failedNames = new Set(results.filter(r => !r.ok).map(r => r.name));
  const failedItems = files.filter(f => failedNames.has(f.name));
  const okCount = results.filter(r => r.ok).reduce((sum, r) => sum + (r.added ?? 1), 0);
  const failCount = results.filter(r => !r.ok).length;
  const skippedCount = results.reduce((sum, r) => sum + (r.skipped ?? 0), 0);
  const otherSkipped = results.reduce((sum, r) => sum + (r.otherSkipped ?? 0), 0);

  return (
    <div
      className="pa-file-dropzone"
      onDragOver={event => event.preventDefault()}
      onDrop={event => {
        event.preventDefault();
        addFiles(event.dataTransfer.files);
      }}
    >
      <input
        ref={inputRef}
        type="file"
        multiple
        accept={accept}
        hidden
        onChange={event => {
          addFiles(event.currentTarget.files);
          event.currentTarget.value = '';
        }}
      />
      <Upload size={16} aria-hidden />
      <p className="pa-login-hint">
        {files.length > 0
          ? t('已选择 {{n}} 个文件', { n: files.length })
          : t('拖拽或选择多个凭证文件 / 多账号导出 JSON / .zsb 加密包（最多 200 个）')}
      </p>
      <div className="pa-login-actions">
        <Button size="sm" variant="outline" disabled={disabled || running} onClick={() => inputRef.current?.click()}>
          {t('选择多个文件')}
        </Button>
        {files.length > 0 && (
          <Button
            size="sm"
            disabled={disabled || running || (hasZsb && !bundlePassword.trim())}
            loading={running}
            onClick={() => void execute(files)}
          >
            {running && progress
              ? t('导入中 ({{current}}/{{total}})…', progress)
              : t('开始批量导入')}
          </Button>
        )}
        {failedItems.length > 0 && !running && (
          <Button size="sm" variant="outline" disabled={disabled} onClick={() => void execute(failedItems)}>
            {t('仅重试失败项 ({{n}})', { n: failedItems.length })}
          </Button>
        )}
      </div>

      {hasZsb && (
        <label className="pa-field" style={{ width: '100%' }}>
          <span>{t('.zsb 加密包口令')}</span>
          <input
            className="pa-input"
            type="password"
            autoComplete="off"
            value={bundlePassword}
            disabled={disabled || running}
            onChange={event => setBundlePassword(event.currentTarget.value)}
          />
        </label>
      )}

      {error && <p role="alert" className="pa-wiz-error">{error}</p>}

      {results.length > 0 && (
        <div className="pa-wiz-batch-summary" role="status">
          <p>
            {t('汇总：新增 {{added}} · 跳过 {{skipped}} · 其他提供商跳过 {{other}} · 失败 {{failed}}', {
              added: okCount,
              skipped: skippedCount,
              other: otherSkipped,
              failed: failCount,
            })}
          </p>
          {failCount > 0 && (
            <ul className="pa-wiz-batch-errors">
              {results.filter(r => !r.ok).map(item => (
                <li key={item.name}>
                  <strong>{item.name}</strong>：{item.error || t('导入失败')}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
