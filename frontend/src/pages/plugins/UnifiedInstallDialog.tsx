/**
 * 统一插件安装弹窗（对齐 A2A UnifiedPluginInstallDialog）：
 * - 本地文件：.zip 真安装（权限预览 + 未签名/权限差确认 + 批准启用）；保留离线检查与检查回执；
 *   .js/.mjs/.txt 定时脚本解析后导入停用草稿
 * - 在线地址：.json 目录注册为插件源；.zip 直链 / GitHub 仓库或 release URL / owner/repo 直接预览安装
 */
import { useId, useRef, useState, type DragEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { resolvePluginDetailTarget } from '../../lib/pluginDetailNavigation';
import { PLUGIN_PAGES } from '../../lib/plugin-routes';
import { Upload } from 'lucide-react';
import { Badge, Button, Modal } from '../../components/ui';
import {
  listPluginSources, refreshPluginSource,
  savePluginSource,
  SOURCE_SIGNATURE_FORMATS,
  type SourceSignatureFormat, type PluginSource,
} from '../../api/pluginCenter';
import { getPluginSourcesMeta, patchPluginSourceMeta } from '../../api/pluginExtras';
import {
  previewLocalZip,
  previewRemotePackage,
  type LocalInstallResult,
  type LocalPackagePreviewResult,
} from '../../api/localInstall';
import {
  PREVIEW_FILE_LIMITS, listPluginSourceLocks, type PluginSourceMatch,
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
import { matchesSourceSnapshot, parseSourceKeys, sameSourcePolicy } from './sourcePolicy';
import { LocalInstallPreviewPanel } from './LocalInstallPreviewPanel';

type SourceOutcome = {
  saved: PluginSource;
  name: string;
  named: boolean;
  refreshed: boolean;
};

export type UnifiedInstallTab = 'local' | 'remote';
type RemoteIntent = 'auto' | 'package' | 'source';

type QueuedFile = {
  key: string;
  file: File;
  kind: ZipPreviewKind | 'script' | 'unknown';
  rejected?: boolean;
  saved?: boolean;
  status: 'idle' | 'working' | 'done' | 'error';
  message?: string;
  inspection?: PackagePreview;
  parsed?: TaskScriptParseResult;
  localPreview?: LocalPackagePreviewResult;
  installedResult?: LocalInstallResult;
  sourceMatch?: PluginSourceMatch;
  sourceMessage?: string;
};

// Same raw single-file cap (header + body) as task_plugins::types::MAX_RAW_FILE_BYTES.
// The parser independently enforces the smaller 256 KiB script-body limit.
const MAX_RAW_TASK_BYTES = 320 * 1024;

function DeclaredScript({ result }: { result: TaskScriptParseResult }): JSX.Element {
  const { t } = useTranslation();
  const p = result.plugin;
  return (
    <div className="form-hint">
      <strong>{p.id} v{p.version}</strong> · {p.defaultCron}
      <dl aria-label={t('权限声明')}>
        <dt>{t('域名')}</dt><dd>{p.domains.length ? p.domains.join(', ') : t('无')}</dd>
        <dt>{t('通知')}</dt><dd>{p.declaresNotify ? t('是') : t('否')}</dd>
        <dt>{t('验证码')}</dt><dd>{p.declaresCaptcha ? t('是') : t('否')}</dd>
      </dl>
    </div>
  );
}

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
  const [remoteKeys, setRemoteKeys] = useState('');
  const [remoteFormat, setRemoteFormat] = useState<SourceSignatureFormat>('detached_zip_sha256');
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteFeedback, setRemoteFeedback] = useState<{ tone: 'status' | 'alert'; text: string } | null>(null);

  const [outcome, setOutcome] = useState<SourceOutcome | null>(null);
  const remoteLock = useRef(false);
  const parseGeneration = useRef(0);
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
      const kind = lower.endsWith('.zip') ? zipKind : /\.(js|mjs|txt)$/.test(lower) ? 'script' : 'unknown';
      const max = kind === 'script' ? MAX_RAW_TASK_BYTES : kind === 'unknown' ? 0 : PREVIEW_FILE_LIMITS[kind] * 1024 * 1024;
      const issue = kind === 'unknown' ? t('检查失败，请确认文件格式有效。')
        : file.size === 0 ? t('请选择非空且未超过各自大小限制的文件。')
        : file.size > max ? t('文件大小超出限制（最大 {{n}} KB）', { n: max / 1024 }) : undefined;
      additions.push({
        key: `${file.name}:${file.size}:${file.lastModified}:${Math.random().toString(36).slice(2, 7)}`,
        file,
        kind,
        status: issue ? 'error' : 'idle', rejected: Boolean(issue), message: issue,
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
    if (item.rejected || item.kind === 'unknown') return;
    setQueue((prev) => prev.map((q) => (q.key === item.key ? { ...q, status: 'working', message: undefined } : q)));
    try {
      if (item.kind !== 'script') {
        const res = await previewPluginFile(item.kind, item.file, '', new AbortController().signal);
        if (res.kind === 'package') {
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
    if (!item.inspection || item.saved || item.kind === 'script' || item.kind === 'unknown') return;
    const digest = item.inspection.sha256;
    const expectedKind = item.kind === 'package' ? 'provider_wasm' : item.kind;
    setQueue((prev) => prev.map((q) => (q.key === item.key ? { ...q, status: 'working' } : q)));
    savePluginReceipt(item.kind, item.file, digest, new AbortController().signal).then(
      (receipt) => {
        const manifest = item.kind === 'package' ? item.inspection?.pack
          : item.kind === 'scheduled_task' ? item.inspection?.scheduledTask : item.inspection?.localCollector;
        if (!manifest || receipt.id !== manifest.id || receipt.version !== manifest.version || receipt.sha256.toLowerCase() !== digest.toLowerCase() || receipt.kind !== expectedKind || !receipt.expected_digest_matched) {
          throw new Error('Receipt does not match inspected package');
        }
        setQueue((prev) => prev.map((q) => (q.key === item.key ? {
          ...q,
          status: 'done',
          saved: true,
          message: t('已保存检查回执：{{id}} v{{version}}', { id: receipt.id, version: receipt.version }),
        } : q)));
      },
    ).catch(() => {
      setQueue((prev) => prev.map((q) => (q.key === item.key ? {
        ...q,
        status: 'error',
        message: t('保存检查回执失败。'),
      } : q)));
    });
  };

  const findReceiptSource = async (item: QueuedFile) => {
    const manifest = item.inspection?.pack;
    if (!item.saved || item.status === 'working' || item.kind !== 'package' || !manifest) return;
    const update = (patch: Partial<QueuedFile>) => setQueue(list => list.map(q => q.key === item.key ? { ...q, ...patch } : q));
    update({ status: 'working', sourceMatch: undefined, sourceMessage: undefined });
    const signal = new AbortController().signal;
    try {
      const locks = (await listPluginSourceLocks(signal)).filter(l => l.id === manifest.id && l.version === manifest.version
        && l.archive_sha256 === item.inspection?.sha256.toLowerCase() && l.archive_bytes === item.file.size);
      const lock = locks.length === 1 ? locks[0] : undefined;
      const target = lock && resolvePluginDetailTarget(lock, await listPluginSources(signal));
      update({ status: 'done', sourceMatch: target ? lock : undefined,
        sourceMessage: target ? undefined : t('没有与此来源和归档匹配的记录') });
    } catch {
      update({ status: 'done', sourceMessage: t('来源与安装状态接口不可用，无法核对') });
    }
  };

  const handleImportDraftFor = (item: QueuedFile) => {
    if (!item.parsed || item.saved) return;
    setQueue((prev) => prev.map((q) => (q.key === item.key ? { ...q, status: 'working' } : q)));
    importTaskPluginDraft(item.parsed.rawScript).then(
      (draft) => {
        setQueue((prev) => prev.map((q) => (q.key === item.key ? {
          ...q,
          status: 'done',
          saved: true,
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
    const generation = ++parseGeneration.current;
    if (new Blob([rawScript]).size > MAX_RAW_TASK_BYTES) {
      setScriptMsg({ tone: 'alert', text: t('文件大小超出限制（最大 {{n}} KB）', { n: MAX_RAW_TASK_BYTES / 1024 }) });
      return;
    }
    setParsingScript(true);
    setParsedText(null);
    setScriptMsg(null);
    parseTaskPluginScript(rawScript).then(
      (res) => {
        if (generation !== parseGeneration.current) return;
        setParsedText(res);
        setScriptMsg({ tone: 'status', text: t('脚本头部解析成功，请核对权限后导入。') });
      },
      () => { if (generation === parseGeneration.current) setScriptMsg({ tone: 'alert', text: t('脚本解析失败，请检查声明头部格式。') }); },
    ).finally(() => { if (generation === parseGeneration.current) setParsingScript(false); });
  };

  const handleImportText = () => {
    if (!parsedText || importingScript) return;
    setImportingScript(true);
    setScriptMsg(null);
    importTaskPluginDraft(parsedText.rawScript).then(
      (draft) => {
        setParsedText(null);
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

  const registerSource = remoteIntent === 'source' || (remoteIntent === 'auto' && isCatalogJsonUrl(remoteUrl.trim()));
  const runRemotePreview = async () => {
    const raw = remoteUrl.trim();
    if (!raw || remoteBusy || remoteLock.current) return;
    setRemoteBusy(true);
    setRemotePreview(null);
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

  const refreshSnapshot = async (source: PluginSource, signal: AbortSignal) => {
    const result = await refreshPluginSource(source.id, source.revision, signal);
    if (!matchesSourceSnapshot(result, source)) throw new Error('Unexpected snapshot');
  };

  const handleRetry = async (step: 'name' | 'refresh') => {
    if (!outcome || remoteLock.current) return;
    remoteLock.current = true;
    setRemoteBusy(true);
    setRemoteFeedback(null);
    const signal = new AbortController().signal;
    try {
      const matches = (await listPluginSources(signal)).filter(s => s.id === outcome.saved.id);
      const current = matches[0];
      if (matches.length !== 1 || !sameSourcePolicy(current, outcome.saved)) {
        throw new Error('Source changed');
      }
      if (step === 'name') {
        const meta = (await getPluginSourcesMeta(signal))[current.id];
        if (meta?.displayName !== outcome.name) {
          if (meta?.displayName) throw new Error('Name changed');
          const renamed = await patchPluginSourceMeta(current.id, { displayName: outcome.name }, signal);
          if (renamed.displayName !== outcome.name) throw new Error('Unexpected display name');
        }
        setOutcome({ ...outcome, named: true });
      } else {
        await refreshSnapshot(current, signal);
        setOutcome({ ...outcome, refreshed: true });
      }
      onReload();
    } catch {
      setRemoteFeedback({ tone: 'alert', text: t('操作结果未确认，请刷新后核对。') });
    } finally {
      remoteLock.current = false;
      setRemoteBusy(false);
    }
  };

  const handleRemoteSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const raw = remoteUrl.trim();
    if (!registerSource) {
      if (remoteBusy || remoteLock.current) return;
      await runRemotePreview();
      return;
    }
    if (!raw || remoteLock.current) return;
    if (!raw.startsWith('https://')) {
      setRemoteFeedback({ tone: 'alert', text: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)
        ? t('检测到 GitHub 仓库简写。请填写该仓库发布的 HTTPS catalog.json 目录地址以注册为插件源。')
        : t('插件源地址必须以 https:// 开头。') });
      return;
    }
    const trustedKeys = parseSourceKeys(remoteKeys);
    if (!trustedKeys) {
      setRemoteFeedback({ tone: 'alert', text: t('可信公钥格式无效。') });
      return;
    }
    if (remoteFormat === 'a2a_task_v1' && !trustedKeys.length) {
      setRemoteFeedback({ tone: 'alert', text: t('a2a_task_v1 需要至少一个可信公钥，且创建后不可更改。') });
      return;
    }
    const slug = (remoteId.trim() || slugFromUrl(raw)).toLowerCase();
    const name = remoteName.trim();
    const signal = new AbortController().signal;
    remoteLock.current = true;
    setRemoteBusy(true);
    setRemoteFeedback(null);
    setOutcome(null);
    try {
      const saved = await savePluginSource(slug, {
        url: raw, trusted_keys: trustedKeys, expected_revision: 0, signature_format: remoteFormat,
      }, signal);
      if (!Number.isSafeInteger(saved.revision) || saved.revision < 1
        || !sameSourcePolicy(saved, { id: slug, url: raw, trusted_keys: trustedKeys, signature_format: remoteFormat })) {
        setRemoteFeedback({ tone: 'alert', text: t('核对返回了异常结果，请刷新后核对。') });
        return;
      }
      let named = !name;
      if (name) {
        try { named = (await patchPluginSourceMeta(slug, { displayName: name }, signal)).displayName === name; }
        catch { named = false; }
      }
      let refreshed = false;
      try { await refreshSnapshot(saved, signal); refreshed = true; }
      catch { /* Retain the successful create and independent name outcome. */ }
      setOutcome({ saved, name, named, refreshed });
      setRemoteUrl('');
      setRemoteName('');
      setRemoteId('');
      setRemoteKeys('');
      setRemoteFormat('detached_zip_sha256');
      onReload();
    } catch (error) {
      setRemoteFeedback({ tone: 'alert', text: errorStatusOf(error) === 409
        ? t('该插件源标识已存在，请更换标识或前往设置页刷新。')
        : t('未能确认是否保存，请先刷新状态。') });
    } finally {
      remoteLock.current = false;
      setRemoteBusy(false);
    }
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
                      <Badge tone="neutral">{item.kind === 'script' ? 'JS' : item.kind === 'unknown' ? '—' : item.kind === 'package' ? 'provider_wasm' : item.kind}</Badge>
                      <Badge tone={item.status === 'done' ? 'success' : item.status === 'error' ? 'danger' : 'neutral'}>
                        {item.status === 'done' ? t('就绪') : item.status === 'error' ? t('失败') : item.status === 'working' ? t('处理中…') : t('待检查')}
                      </Badge>
                    </span>
                    <div className="plugins-badges">
                      {item.kind === 'package' && !item.rejected && (
                        <Button
                          size="xs"
                          variant="primary"
                          loading={item.status === 'working' && !item.localPreview}
                          onClick={() => void handleLocalInstallPreview(item)}
                        >
                          {item.localPreview ? t('重新预览安装') : t('预览并安装')}
                        </Button>
                      )}
                      {!item.rejected && !item.inspection && !item.parsed && (
                        <Button size="xs" variant="outline" loading={item.status === 'working'} onClick={() => void inspectQueueItem(item)}>
                          {item.kind === 'script' ? t('解析脚本') : t('离线检查')}
                        </Button>
                      )}
                      {item.inspection && item.inspection.layout === 'recognized' && (
                        <Button size="xs" variant="outline" disabled={item.saved} loading={item.status === 'working'} onClick={() => handleSaveReceiptFor(item)}>
                          {t('保存检查回执')}
                        </Button>
                      )}
                      {item.parsed && (
                        <Button size="xs" variant="primary" disabled={item.saved} loading={item.status === 'working'} onClick={() => handleImportDraftFor(item)}>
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
                  {item.saved && item.inspection && <>
                    <p className="form-hint">{t('检查回执仅待审核，不表示插件已安装、运行或通过来源验证。')}</p>
                    {item.kind === 'package' && (item.sourceMatch
                      ? <Link to={PLUGIN_PAGES.center} state={{ pluginSourceLock: item.sourceMatch }}>{t('查看插件详情')}</Link>
                      : <Button size="xs" variant="outline" loading={item.status === 'working'}
                          onClick={() => void findReceiptSource(item)}>{t('匹配来源')}</Button>)}
                    {item.sourceMessage && <p role="status" className="form-hint">{item.sourceMessage}</p>}
                  </>}
                  {item.parsed && <DeclaredScript result={item.parsed} />}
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
              disabled={importingScript}
              onChange={(e) => { parseGeneration.current++; setParsingScript(false); setRawScript(e.target.value); setParsedText(null); setScriptMsg(null); }}
            />
            {parsedText && <DeclaredScript result={parsedText} />}
            <div className="plugins-badges" style={{ marginTop: 6 }}>
              <Button size="xs" variant="outline" loading={parsingScript} disabled={!rawScript.trim() || importingScript} onClick={handleParseText}>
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
            {registerSource && (
              <label className="form-hint">
                {t('可信公钥（每行 key_id=公钥，十六进制或 Base64）')}
                <textarea className="plugins-script-textarea" rows={3} aria-label={t('源信任公钥列表')}
                  value={remoteKeys} disabled={remoteBusy} onChange={(event) => setRemoteKeys(event.target.value)} />
              </label>
            )}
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
              <Button type="submit" size="sm" variant="primary" loading={remoteBusy}
                disabled={!remoteUrl.trim() || (registerSource && remoteFormat === 'a2a_task_v1' && !remoteKeys.trim())}>
                {registerSource
                  ? t('添加并刷新')
                  : t('预览远程安装包')}
              </Button>
            </div>
            {registerSource && remoteFormat === 'a2a_task_v1' && (
              <p className="form-hint">{t('a2a_task_v1 需要至少一个可信公钥，且创建后不可更改。')} <Link to={PLUGIN_PAGES.center}>{t('前往安装管理')}</Link></p>
            )}
            {outcome && <div role={outcome.named && outcome.refreshed ? 'status' : 'alert'}>
              <strong>{t('已添加插件源：{{id}}', { id: outcome.saved.id })}</strong>
              {outcome.name && <p>{t('来源名称')}：{outcome.name} · {outcome.named ? t('已保存') : t('未确认')}
                {!outcome.named && <Button type="button" variant="outline" size="xs" disabled={remoteBusy}
                  onClick={() => void handleRetry('name')}>{t('重试保存')}</Button>}</p>}
              <p>{outcome.refreshed ? t('已刷新目录快照：{{id}}', { id: outcome.saved.id })
                : t('刷新插件源目录失败：{{id}}', { id: outcome.saved.id })}
                {!outcome.refreshed && <Button type="button" variant="outline" size="xs" disabled={remoteBusy}
                  onClick={() => void handleRetry('refresh')}>{t('刷新目录')}</Button>}</p>
            </div>}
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
