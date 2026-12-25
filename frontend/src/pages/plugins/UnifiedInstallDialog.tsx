/**
 * 统一插件安装弹窗（对齐 A2A UnifiedPluginInstallDialog）：
 * - 本地文件：.zip 真安装（权限预览 + 未签名/权限差确认 + 批准启用）；保留离线检查与检查回执；
 *   .js/.mjs/.txt 定时脚本解析后导入停用草稿
 * - 在线地址：.json 目录注册为插件源；.zip 直链 / GitHub 仓库或 release URL / owner/repo 直接预览安装
 */
import { useId, useRef, useState, type DragEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Upload } from 'lucide-react';
import { Badge, Button, Modal } from '../../components/ui';
import {
  refreshPluginSource,
  savePluginSource,
  SOURCE_SIGNATURE_FORMATS,
  type SourceSignatureFormat,
} from '../../api/pluginCenter';
import { patchPluginSourceMeta } from '../../api/pluginExtras';
import {
  previewLocalZip,
  previewRemotePackage,
  type LocalInstallResult,
  type LocalPackagePreviewResult,
} from '../../api/localInstall';
import {
  previewPluginFile,
  savePluginReceipt,
  type PackagePreview,
  type ZipPreviewKind,
} from '../../api/pluginPreview';
import {
  importTaskPluginDraft,
  parseTaskPluginScript,
  type TaskScriptParseResult,
} from '../../api/taskPlugins';
import { LocalInstallPreviewPanel } from './LocalInstallPreviewPanel';

export type UnifiedInstallTab = 'local' | 'remote';
type RemoteIntent = 'auto' | 'package' | 'source';

type QueuedFile = {
  key: string;
  file: File;
  kind: 'zip' | 'script';
  status: 'idle' | 'working' | 'done' | 'error';
  message?: string;
  inspection?: PackagePreview;
  parsed?: TaskScriptParseResult;
  localPreview?: LocalPackagePreviewResult;
  installedResult?: LocalInstallResult;
};

function errorStatusOf(error: unknown): number {
  return typeof error === 'object' && error !== null && 'status' in error
    ? Number((error as { status?: unknown }).status)
    : NaN;
}

function slugFromUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const cleaned = `${u.hostname}-${u.pathname}`.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    return cleaned.slice(0, 48) || 'custom-source';
  } catch {
    return 'custom-source';
  }
}

export function UnifiedInstallDialog({
  open,
  initialTab = 'local',
  onClose,
  onReload,
}: {
  open: boolean;
  initialTab?: UnifiedInstallTab;
  onClose: () => void;
  onReload: () => void;
}): JSX.Element | null {
  const { t } = useTranslation();
  const [tab, setTab] = useState<UnifiedInstallTab>(initialTab);
  const [dragActive, setDragActive] = useState(false);
  const [zipKind, setZipKind] = useState<ZipPreviewKind>('package');
  const [sha256Pin, setSha256Pin] = useState('');
  const [queue, setQueue] = useState<QueuedFile[]>([]);
  const [rawScript, setRawScript] = useState('');
  const [parsingScript, setParsingScript] = useState(false);
  const [importingScript, setImportingScript] = useState(false);
  const [parsedText, setParsedText] = useState<TaskScriptParseResult | null>(null);
  const [scriptMsg, setScriptMsg] = useState<{ tone: 'status' | 'alert'; text: string } | null>(null);

  // Remote tab
  const [remoteUrl, setRemoteUrl] = useState('');
  const [remoteIntent, setRemoteIntent] = useState<RemoteIntent>('auto');
  const [remotePin, setRemotePin] = useState('');
  const [remotePreview, setRemotePreview] = useState<LocalPackagePreviewResult | null>(null);
  const [remoteName, setRemoteName] = useState('');
  const [remoteId, setRemoteId] = useState('');
  const [remoteFormat, setRemoteFormat] = useState<SourceSignatureFormat>('detached_zip_sha256');
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteFeedback, setRemoteFeedback] = useState<{ tone: 'status' | 'alert'; text: string } | null>(null);

  const prefix = useId();
  const localTabRef = useRef<HTMLButtonElement>(null);
  const remoteTabRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  if (!open) return null;

  const selectTab = (next: UnifiedInstallTab, moveFocus = false) => {
    setTab(next);
    if (moveFocus) (next === 'local' ? localTabRef : remoteTabRef).current?.focus();
  };

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      selectTab(tab === 'local' ? 'remote' : 'local', true);
    }
  };

  const enqueueFiles = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const additions: QueuedFile[] = [];
    for (const file of Array.from(fileList)) {
      const lower = file.name.toLowerCase();
      const kind: 'zip' | 'script' = lower.endsWith('.zip') ? 'zip' : 'script';
      additions.push({
        key: `${file.name}:${file.size}:${file.lastModified}:${Math.random().toString(36).slice(2, 7)}`,
        file,
        kind,
        status: 'idle',
      });
    }
    setQueue((prev) => [...prev, ...additions]);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    enqueueFiles(event.dataTransfer.files);
  };

  const inspectQueueItem = async (item: QueuedFile) => {
    setQueue((prev) => prev.map((q) => (q.key === item.key ? { ...q, status: 'working', message: undefined } : q)));
    try {
      if (item.kind === 'zip') {
        const res = await previewPluginFile(zipKind, item.file, '', new AbortController().signal);
        if (res.kind === 'package' || res.kind === 'scheduled_task_script') {
          setQueue((prev) => prev.map((q) => (q.key === item.key ? {
            ...q,
            status: 'done',
            inspection: res.inspection,
            message: t('离线包检查完成，未安装、未执行。'),
          } : q)));
        } else {
          setQueue((prev) => prev.map((q) => (q.key === item.key ? {
            ...q,
            status: 'error',
            message: t('返回的检查结果格式不匹配。'),
          } : q)));
        }
      } else {
        const text = await item.file.text();
        const parsed = await parseTaskPluginScript(text);
        setQueue((prev) => prev.map((q) => (q.key === item.key ? {
          ...q,
          status: 'done',
          parsed,
          message: t('脚本头部解析成功，请核对权限后导入。'),
        } : q)));
      }
    } catch (error) {
      const status = errorStatusOf(error);
      setQueue((prev) => prev.map((q) => (q.key === item.key ? {
        ...q,
        status: 'error',
        message: status === 413 ? t('插件包超出大小限制。') : t('检查失败，请确认文件格式有效。'),
      } : q)));
    }
  };

  const updateQueueItem = (key: string, patch: Partial<QueuedFile>) => {
    setQueue((prev) => prev.map((q) => (q.key === key ? { ...q, ...patch } : q)));
  };

  const handleLocalInstallPreview = async (item: QueuedFile) => {
    updateQueueItem(item.key, { status: 'working', message: undefined, installedResult: undefined });
    try {
      const res = await previewLocalZip(item.file, sha256Pin, new AbortController().signal);
      updateQueueItem(item.key, {
        status: 'done',
        localPreview: res,
        message: undefined,
      });
    } catch (error) {
      const detail = error instanceof Error && error.message ? error.message : t('包预览失败');
      setQueue((prev) => prev.map((q) => (q.key === item.key ? {
        ...q,
        status: 'error',
        localPreview: undefined,
        message: `${t('预览未通过：')}${detail}（${t('可点击「离线检查」查看逐项结果')}）`,
      } : q)));
    }
  };

  const handleSaveReceiptFor = (item: QueuedFile) => {
    if (!item.inspection) return;
    setQueue((prev) => prev.map((q) => (q.key === item.key ? { ...q, status: 'working' } : q)));
    savePluginReceipt(zipKind, item.file, item.inspection.sha256, new AbortController().signal).then(
      (receipt) => {
        setQueue((prev) => prev.map((q) => (q.key === item.key ? {
          ...q,
          status: 'done',
          message: t('已保存检查回执：{{id}} v{{version}}', { id: receipt.id, version: receipt.version }),
        } : q)));
      },
      () => {
        setQueue((prev) => prev.map((q) => (q.key === item.key ? {
          ...q,
          status: 'error',
          message: t('保存检查回执失败。'),
        } : q)));
      },
    );
  };

  const handleImportDraftFor = (item: QueuedFile) => {
    if (!item.parsed) return;
    setQueue((prev) => prev.map((q) => (q.key === item.key ? { ...q, status: 'working' } : q)));
    importTaskPluginDraft(item.parsed.rawScript).then(
      (draft) => {
        setQueue((prev) => prev.map((q) => (q.key === item.key ? {
          ...q,
          status: 'done',
          message: t('已导入为停用草稿：{{id}}', { id: draft.id }),
        } : q)));
        onReload();
      },
      () => {
        setQueue((prev) => prev.map((q) => (q.key === item.key ? {
          ...q,
          status: 'error',
          message: t('导入定时脚本草稿失败。'),
        } : q)));
      },
    );
  };

  const handleParseText = () => {
    if (!rawScript.trim() || parsingScript) return;
    setParsingScript(true);
    setParsedText(null);
    setScriptMsg(null);
    parseTaskPluginScript(rawScript).then(
      (res) => {
        setParsedText(res);
        setScriptMsg({ tone: 'status', text: t('脚本头部解析成功，请核对权限后导入。') });
      },
      () => setScriptMsg({ tone: 'alert', text: t('脚本解析失败，请检查声明头部格式。') }),
    ).finally(() => setParsingScript(false));
  };

  const handleImportText = () => {
    if (!parsedText || importingScript) return;
    setImportingScript(true);
    setScriptMsg(null);
    importTaskPluginDraft(parsedText.rawScript).then(
      (draft) => {
        setScriptMsg({ tone: 'status', text: t('已导入为停用草稿：{{id}}', { id: draft.id }) });
        onReload();
      },
      (error: unknown) => {
        setScriptMsg({
          tone: 'alert',
          text: errorStatusOf(error) === 409
            ? t('插件草稿已存在或修订冲突（未自动覆盖）。')
            : t('导入定时脚本草稿失败。'),
        });
      },
    ).finally(() => setImportingScript(false));
  };

  function isCatalogJsonUrl(raw: string): boolean {
    if (!raw.toLowerCase().startsWith('https://')) return false;
    try {
      return new URL(raw).pathname.toLowerCase().endsWith('.json');
    } catch {
      return false;
    }
  }

  const runRemotePreview = async () => {
    const raw = remoteUrl.trim();
    if (!raw || remoteBusy) return;
    setRemoteBusy(true);
    setRemoteFeedback(null);
    try {
      const res = await previewRemotePackage(raw, remotePin, new AbortController().signal);
      setRemotePreview(res);
      setRemoteFeedback({ tone: 'status', text: t('包已下载并通过预览校验，请核对权限后确认安装。') });
    } catch (error) {
      setRemotePreview(null);
      const detail = error instanceof Error && error.message ? error.message : t('远程包下载或预览失败');
      setRemoteFeedback({ tone: 'alert', text: `${t('远程包预览失败：')}${detail}` });
    } finally {
      setRemoteBusy(false);
    }
  };

  const handleRemoteSubmit = (event: FormEvent) => {
    event.preventDefault();
    const raw = remoteUrl.trim();
    if (!raw || remoteBusy) return;
    const wantPackage = remoteIntent === 'package' || (remoteIntent === 'auto' && !isCatalogJsonUrl(raw));
    if (wantPackage) {
      void runRemotePreview();
      return;
    }
    if (!raw.startsWith('https://')) {
      setRemoteFeedback({ tone: 'alert', text: t('插件源地址必须以 https:// 开头。') });
      return;
    }
    const slug = (remoteId.trim() || slugFromUrl(raw)).toLowerCase();
    setRemoteBusy(true);
    setRemoteFeedback(null);
    savePluginSource(slug, {
      url: raw,
      trusted_keys: [],
      expected_revision: 0,
      signature_format: remoteFormat,
    }, new AbortController().signal).then(
      async (saved) => {
        if (remoteName.trim()) {
          await patchPluginSourceMeta(slug, { displayName: remoteName.trim(), enabled: true }).catch(() => null);
        }
        await refreshPluginSource(slug, saved.revision, new AbortController().signal).catch(() => null);
        setRemoteFeedback({ tone: 'status', text: t('已添加并尝试刷新插件源：{{id}}', { id: slug }) });
        setRemoteUrl('');
        setRemoteName('');
        setRemoteId('');
        onReload();
      },
      (error: unknown) => {
        setRemoteFeedback({
          tone: 'alert',
          text: errorStatusOf(error) === 409
            ? t('该插件源标识已存在，请更换标识或前往设置页刷新。')
            : t('添加远程插件源失败，请检查地址与格式后重试。'),
        });
      },
    ).finally(() => setRemoteBusy(false));
  };

  return (
    <Modal open onClose={onClose} title={t('安装插件 / 本地导入')} size="md">
      <div className="plugins-dialog-tabs" role="tablist" aria-label={t('安装模式')} data-testid="unified-install-dialog">
        <button
          ref={localTabRef}
          id={`${prefix}-local`}
          type="button"
          role="tab"
          aria-selected={tab === 'local'}
          aria-controls={`${prefix}-panel-local`}
          tabIndex={tab === 'local' ? 0 : -1}
          className="plugins-dialog-tab"
          onClick={() => selectTab('local')}
          onKeyDown={handleTabKeyDown}
        >
          {t('本地文件')}
        </button>
        <button
          ref={remoteTabRef}
          id={`${prefix}-remote`}
          type="button"
          role="tab"
          aria-selected={tab === 'remote'}
          aria-controls={`${prefix}-panel-remote`}
          tabIndex={tab === 'remote' ? 0 : -1}
          className="plugins-dialog-tab"
          onClick={() => selectTab('remote')}
          onKeyDown={handleTabKeyDown}
        >
          {t('在线地址')}
        </button>
      </div>

      {tab === 'local' ? (
        <div id={`${prefix}-panel-local`} className="plugins-verify-box" role="tabpanel" aria-labelledby={`${prefix}-local`}>
          <div className="plugins-verify-row">
            <label className="plugins-install-filter">
              <span className="plugins-install-filter-label">{t('ZIP 包类型')}</span>
              <select aria-label={t('包类型')} value={zipKind} onChange={(e) => setZipKind(e.target.value as ZipPreviewKind)}>
                <option value="package">provider_wasm</option>
                <option value="scheduled_task">scheduled_task</option>
                <option value="local_collector">local_collector</option>
              </select>
            </label>
          </div>

          <div className="plugins-verify-row">
            <label className="plugins-install-filter" style={{ flex: 1 }}>
              <span className="plugins-install-filter-label">{t('SHA-256 摘要钉住（可选）')}</span>
              <input
                type="text"
                className="plugins-search"
                aria-label={t('预期 SHA-256 摘要')}
                placeholder={t('留空按包自身摘要钉住；填入 64 位十六进制做严格校验')}
                value={sha256Pin}
                onChange={(e) => setSha256Pin(e.target.value)}
              />
            </label>
          </div>

          <div
            className={`plugins-dropzone${dragActive ? ' is-drag-active' : ''}`}
            onDragOver={(e) => { e.preventDefault(); setDragActive(true); }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
            onClick={() => inputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inputRef.current?.click(); } }}
          >
            <Upload size={20} aria-hidden="true" />
            <span>{t('拖拽或点击选择 .zip / .js 插件文件（支持多选）')}</span>
            <input
              ref={inputRef}
              type="file"
              multiple
              accept=".zip,.js,.mjs,.txt,application/zip,text/javascript"
              style={{ display: 'none' }}
              onChange={(e) => { enqueueFiles(e.target.files); e.target.value = ''; }}
            />
          </div>

          {queue.length > 0 && (
            <ul className="plugins-queue-list">
              {queue.map((item) => (
                <li key={item.key} className="plugins-queue-item">
                  <div className="plugins-queue-head">
                    <span className="plugins-badges">
                      <strong>{item.file.name}</strong>
                      <Badge tone="neutral">{item.kind === 'zip' ? 'ZIP' : 'JS'}</Badge>
                      <Badge tone={item.status === 'done' ? 'success' : item.status === 'error' ? 'danger' : 'neutral'}>
                        {item.status === 'done' ? t('就绪') : item.status === 'error' ? t('失败') : item.status === 'working' ? t('处理中…') : t('待检查')}
                      </Badge>
                    </span>
                    <div className="plugins-badges">
                      {item.kind === 'zip' && (
                        <Button
                          size="xs"
                          variant="primary"
                          loading={item.status === 'working' && !item.localPreview}
                          onClick={() => void handleLocalInstallPreview(item)}
                        >
                          {item.localPreview ? t('重新预览安装') : t('预览并安装')}
                        </Button>
                      )}
                      {!item.inspection && !item.parsed && (
                        <Button size="xs" variant="outline" loading={item.status === 'working'} onClick={() => void inspectQueueItem(item)}>
                          {item.kind === 'zip' ? t('离线检查') : t('解析脚本')}
                        </Button>
                      )}
                      {item.inspection && item.inspection.layout === 'recognized' && (
                        <Button size="xs" variant="outline" loading={item.status === 'working'} onClick={() => handleSaveReceiptFor(item)}>
                          {t('保存检查回执')}
                        </Button>
                      )}
                      {item.parsed && (
                        <Button size="xs" variant="primary" loading={item.status === 'working'} onClick={() => handleImportDraftFor(item)}>
                          {t('导入为停用草稿')}
                        </Button>
                      )}
                      <Button size="xs" variant="ghost" onClick={() => setQueue((prev) => prev.filter((q) => q.key !== item.key))}>
                        {t('移除')}
                      </Button>
                    </div>
                  </div>
                  {item.message && <p className={item.status === 'error' ? 'plugins-card-reason' : 'form-hint'} style={{ margin: 0 }}>{item.message}</p>}
                  {item.inspection && (
                    <p className="plugins-source-url" style={{ margin: 0 }}>SHA-256: <code>{item.inspection.sha256}</code></p>
                  )}
                  {item.parsed && (
                    <p className="form-hint" style={{ margin: 0 }}>
                      {item.parsed.plugin.id} v{item.parsed.plugin.version} · {item.parsed.plugin.defaultCron}
                    </p>
                  )}
                  {item.localPreview && (
                    <LocalInstallPreviewPanel
                      result={item.localPreview}
                      onRetryPreview={() => void handleLocalInstallPreview(item)}
                      onClose={() => updateQueueItem(item.key, { localPreview: undefined })}
                      onInstalled={(res) => {
                        updateQueueItem(item.key, { installedResult: res, status: 'done' });
                        onReload();
                      }}
                    />
                  )}
                </li>
              ))}
            </ul>
          )}

          <details className="plugins-perm-details">
            <summary className="plugins-perm-heading">{t('粘贴定时脚本源码导入 (.js)')}</summary>
            <textarea
              className="plugins-script-textarea"
              aria-label={t('定时脚本源码')}
              placeholder={t('粘贴 QuickJS 定时任务脚本源码…')}
              rows={5}
              value={rawScript}
              onChange={(e) => { setRawScript(e.target.value); setParsedText(null); }}
            />
            <div className="plugins-badges" style={{ marginTop: 6 }}>
              <Button size="xs" variant="outline" loading={parsingScript} disabled={!rawScript.trim()} onClick={handleParseText}>
                {t('解析脚本')}
              </Button>
              <Button size="xs" variant="primary" loading={importingScript} disabled={!parsedText} onClick={handleImportText}>
                {t('导入为停用草稿')}
              </Button>
            </div>
            {scriptMsg && (
              <p role={scriptMsg.tone} className={scriptMsg.tone === 'alert' ? 'plugins-detail-note' : 'form-hint'} style={{ margin: '6px 0 0' }}>
                {scriptMsg.text}
              </p>
            )}
          </details>
        </div>
      ) : (
        <div id={`${prefix}-panel-remote`} role="tabpanel" aria-labelledby={`${prefix}-remote`} className="plugins-verify-box">
          <form className="plugins-verify-box" style={{ border: 'none', padding: 0 }} onSubmit={handleRemoteSubmit}>
            <p className="form-hint" style={{ margin: 0 }}>
              {remoteIntent === 'source'
                ? t('输入第三方 HTTPS 插件目录地址（catalog.json），将自动添加并刷新为插件源。')
                : t('输入 GitHub owner/repo、Release 地址或 ZIP 直链直接安装插件；输入 catalog.json 地址则注册插件源。')}
            </p>
            <div className="plugins-verify-row">
              <label className="plugins-install-filter">
                <span className="plugins-install-filter-label">{t('远程操作类型')}</span>
                <select
                  aria-label={t('远程操作类型')}
                  value={remoteIntent}
                  disabled={remoteBusy}
                  onChange={(e) => { setRemoteIntent(e.target.value as RemoteIntent); setRemotePreview(null); setRemoteFeedback(null); }}
                >
                  <option value="auto">{t('自动识别（.zip/仓库直接装，.json 注册源）')}</option>
                  <option value="package">{t('直接安装插件包（.zip / GitHub 仓库）')}</option>
                  <option value="source">{t('注册目录源（catalog.json）')}</option>
                </select>
              </label>
            </div>
            <input
              type="text"
              className="plugins-search"
              aria-label={t('在线目录地址')}
              placeholder={remoteIntent === 'source' ? 'https://example.com/catalog.json' : 'owner/repo 或 https://.../package.zip'}
              value={remoteUrl}
              disabled={remoteBusy}
              onChange={(e) => { setRemoteUrl(e.target.value); setRemotePreview(null); }}
            />
            {remoteIntent !== 'source' && (
              <input
                type="text"
                className="plugins-search"
                aria-label={t('远程包预期 SHA-256')}
                placeholder={t('预期 SHA-256（可选，64 位十六进制）')}
                value={remotePin}
                disabled={remoteBusy}
                onChange={(e) => setRemotePin(e.target.value)}
              />
            )}
            <div className="plugins-verify-row">
              <input
                type="text"
                className="plugins-search"
                aria-label={t('来源名称')}
                placeholder={t('来源名称（可选）')}
                value={remoteName}
                disabled={remoteBusy}
                onChange={(e) => setRemoteName(e.target.value)}
              />
              <input
                type="text"
                className="plugins-search"
                aria-label={t('源标识')}
                placeholder={t('源标识（留空自动生成）')}
                value={remoteId}
                disabled={remoteBusy}
                onChange={(e) => setRemoteId(e.target.value)}
              />
            </div>
            <div className="plugins-verify-row">
              <select
                aria-label={t('签名格式')}
                value={remoteFormat}
                disabled={remoteBusy}
                onChange={(e) => setRemoteFormat(e.target.value as SourceSignatureFormat)}
              >
                {SOURCE_SIGNATURE_FORMATS.map((fmt) => (
                  <option key={fmt} value={fmt}>{fmt}</option>
                ))}
              </select>
              <Button type="submit" size="sm" variant="primary" loading={remoteBusy} disabled={!remoteUrl.trim()}>
                {remoteIntent === 'source' || (remoteIntent === 'auto' && isCatalogJsonUrl(remoteUrl.trim()))
                  ? t('添加并刷新')
                  : t('预览远程安装包')}
              </Button>
            </div>
            {remoteFeedback && (
              <p role={remoteFeedback.tone} className={remoteFeedback.tone === 'alert' ? 'plugins-detail-note' : 'form-hint'} style={{ margin: 0 }}>
                {remoteFeedback.text}
              </p>
            )}
          </form>
          {remotePreview && (
            <LocalInstallPreviewPanel
              result={remotePreview}
              onRetryPreview={() => void runRemotePreview()}
              onClose={() => setRemotePreview(null)}
              onInstalled={(res) => {
                setRemoteFeedback({
                  tone: res.enabled && res.runner_attached && res.runtime_authorized ? 'status' : 'alert',
                  text: res.enabled
                    ? t('安装已批准并请求启用：{{id}} v{{version}}（运行器挂载：{{attached}}）', {
                      id: res.install.plugin_id,
                      version: res.install.active_version ?? remotePreview.preview.version,
                      attached: res.runner_attached ? t('是') : t('否'),
                    })
                    : t('已批准安装（未启用）：{{id}}', { id: res.install.plugin_id }),
                });
                onReload();
              }}
            />
          )}
        </div>
      )}
    </Modal>
  );
}
