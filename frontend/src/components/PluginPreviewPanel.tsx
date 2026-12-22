import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  PLUGIN_DIGEST, PREVIEW_FILE_LIMITS, SCRIPT_MANIFEST_LIMIT_KIB, TASK_SCRIPT_LIMIT_KIB, isKibPreview, isZipPreview, previewPluginFile, type PluginPreview, type PreviewKind,
  listPluginReceipts, savePluginReceipt, type PluginReceipt, type ZipPreviewKind,
} from '../api/pluginPreview';
import { adminHttpStatus } from '../lib/admin-api-message';
import { Badge, Button } from './ui';
import PluginIcon from './plugins/PluginIcon';
import PluginSourceMatch from './PluginSourceMatch';
import PluginMagpieSampleCheck from './PluginMagpieSampleCheck';
import PluginBuiltinTrial from './PluginBuiltinTrial';
import './PluginPreviewPanel.css';

function CodeList({ values }: { values: string[] }): JSX.Element {
  return (
    <ul className="plugin-preview-list">
      {values.map((value, index) => <li key={index}><code>{value}</code></li>)}
    </ul>
  );
}

function PreviewResult({ result }: { result: PluginPreview }): JSX.Element {
  const { t } = useTranslation();
  if (result.kind === 'script_manifest') {
    const { preview } = result;
    return <div className="plugin-preview-result" role="region" aria-label={t('检查结果')}>
      <h4>{t('脚本清单预览')}</h4>
      <p><strong>{preview.name}</strong> <code>{preview.version}</code></p>
      <p>{t('未检查文件是否存在、提供商身份或运行兼容性。')}</p>
      <ol className="plugin-preview-entries">
        {preview.candidates.map((entry, index) => (
          <li key={index}>
            <code>{entry.path}</code> · {entry.source === 'conventional_name' ? t('推定惯用文件名') : t('清单声明的候选')}
          </li>
        ))}
      </ol>
    </div>;
  }
  if (result.kind === 'catalog') {
    const { catalog } = result;
    return (
      <div className="plugin-preview-result" role="region" aria-label={t('检查结果')}>
        <h4>{t('目录预览')}</h4>
        <div className="plugin-preview-badges">
          <Badge tone="neutral">{t('目录格式 v{{version}}', { version: catalog.schemaVersion })}</Badge>
          {!catalog.enabled && <Badge tone="warning">{t('目录声明已禁用')}</Badge>}
        </div>
        <p>{t('预览 {{count}} 项；资产未核验。', { count: catalog.entries.length })}</p>
        {catalog.omittedEntries > 0 && <p>{t('另有 {{count}} 项未纳入预览。', { count: catalog.omittedEntries })}</p>}
        <ul className="plugin-preview-entries">
          {catalog.entries.map(entry => (
            <li key={entry.index}>
              <details>
                <summary>{entry.id && <><PluginIcon pluginId={entry.id} label={entry.name} family={entry.category} size={18} />{' '}</>}{entry.name || entry.id || t('未命名条目')} {entry.category && <code>{entry.category}</code>}</summary>
                {entry.releases.length > 0 && (
                  <ul className="plugin-preview-list">
                    {entry.releases.map((release, index) => (
                      <li key={index}>
                        <code>{release.version}</code> · {release.channel === 'stable' ? t('稳定版') : t('预发布版')}
                      </li>
                    ))}
                  </ul>
                )}
                {entry.findings.length > 0 && <><p>{t('诊断代码')}</p><CodeList values={entry.findings} /></>}
              </details>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  const { inspection } = result;
  const rawTask = result.kind === 'scheduled_task_script';
  const mismatch = inspection.expectedDigest === 'mismatch';
  const permissions = inspection.permissions;
  return (
    <div className="plugin-preview-result" role="region" aria-label={t('检查结果')}>
      <h4>{rawTask ? t('单文件 JavaScript 检查') : t('ZIP 检查')}</h4>
      <div className="plugin-preview-badges">
        {inspection.expectedDigest === 'matched' && <Badge tone="success">{t('摘要匹配')}</Badge>}
        {inspection.expectedDigest === 'not_supplied' && <Badge tone="neutral">{t('未提供预期摘要')}</Badge>}
        {inspection.layout === 'recognized' && <Badge tone="neutral">{rawTask ? t('已识别任务声明') : t('已识别归档布局')}</Badge>}
        {inspection.layout === 'rejected' && <Badge tone="warning">{rawTask ? t('任务声明未通过检查') : t('归档布局未通过检查')}</Badge>}
      </div>
      {mismatch && (
        <p role="alert" className="plugin-preview-alert">
          {rawTask ? t('摘要不匹配。未检查脚本声明；请核对文件和预期摘要。') : t('摘要不匹配。未检查归档内容；请核对文件和预期摘要。')}
        </p>
      )}
      <p><strong>{t('文件 SHA-256')}</strong> <code>{inspection.sha256}</code></p>
      {inspection.pack && (
        <p>
          <PluginIcon pluginId={inspection.pack.id} size={20} />{' '}<strong>{inspection.pack.id}</strong> <code>{inspection.pack.version}</code>
          {' · '}{t('协议 {{version}}', { version: inspection.pack.protocol })}
        </p>
      )}
      {permissions && (
        <details>
          <summary>{t('权限声明')} · ABI {permissions.abi}</summary>
          <CodeList values={[...permissions.requires, ...permissions.origins, ...permissions.helpers, ...permissions.additional_fields]} />
        </details>
      )}
      {inspection.scheduledTask && (() => {
        const task = inspection.scheduledTask;
        return <details>
          <summary><PluginIcon pluginId={task.id} family="scheduled_task" size={18} />{' '}{t('定时任务声明')} · <code>{task.id}</code></summary>
          <p><code>{task.version}</code> · {t('字段 {{fields}}、动作 {{actions}}、状态 {{states}}', {
            fields: task.fieldCount, actions: task.actionCount, states: task.statusFieldCount,
          })}</p>
          {task.defaultCron && <p>{t('默认计划')} <code>{task.defaultCron}</code> {task.defaultTimezone && <code>{task.defaultTimezone}</code>}</p>}
          <p>{t('声明的通知和人机验证权限')}</p>
          <ul className="plugin-preview-list">
            <li>{task.permissions.notify ? t('声明通知') : t('未声明通知')}</li>
            <li>{task.permissions.captcha ? t('声明人机验证') : t('未声明人机验证')}</li>
          </ul>
          {task.permissions.domains.length > 0 && <CodeList values={task.permissions.domains} />}
        </details>;
      })()}
      {inspection.localCollector && (() => {
        const collector = inspection.localCollector;
        const categories = ['home', 'app_config', 'app_data', 'local_app_data', 'env_or_home'] as const;
        return <details>
          <summary><PluginIcon pluginId={collector.id} family="local_collector" size={18} />{' '}{t('本机采集器声明')} · <code>{collector.collectorId}</code></summary>
          <p><code>{collector.version}</code> · {t('协议 {{version}}', { version: collector.protocol })} · ABI {collector.abi}</p>
          {collector.declaredCapabilities.length > 0 && <CodeList values={collector.declaredCapabilities} />}
          <p>{t('根目录类别计数（无路径）')}</p>
          <ul className="plugin-preview-list">
            {categories.map(category => {
              const count = collector.rootCategoryCounts[category];
              return typeof count === 'number' && Number.isSafeInteger(count) && count > 0
                ? <li key={category}><code>{category}</code>: {count}</li> : null;
            })}
          </ul>
        </details>;
      })()}
      {inspection.findings.length > 0 && <><p>{t('诊断代码')}</p><CodeList values={inspection.findings} /></>}
      <p className="form-hint">{rawTask ? t('只检查任务声明；不执行脚本、不登记任务或保存回执。') : t('未验证发布者签名或运行兼容性，未授予权限。')}</p>
    </div>
  );
}

/** Manual file upload only; neither selecting a file nor opening this page sends it. */
export default function PluginPreviewPanel(): JSX.Element {
  const { t } = useTranslation();
  const id = useId();
  const [kind, setKind] = useState<PreviewKind>('catalog');
  const rawTask = kind === 'scheduled_task_script';
  const kibLimit = rawTask ? TASK_SCRIPT_LIMIT_KIB : SCRIPT_MANIFEST_LIMIT_KIB;
  const acceptsDigest = isZipPreview(kind) || rawTask;
  const [file, setFile] = useState<File | null>(null);
  const [digest, setDigest] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<PluginPreview | null>(null);
  const [accepted, setAccepted] = useState<{ kind: ZipPreviewKind; file: File; digest: string } | null>(null);
  const [receipts, setReceipts] = useState<PluginReceipt[] | null>(null);
  const [receiptBusy, setReceiptBusy] = useState<'save' | 'list' | null>(null);
  const [receiptError, setReceiptError] = useState('');
  const [receiptNotice, setReceiptNotice] = useState('');
  const actionPending = busy || receiptBusy !== null;
  const inFlight = useRef<AbortController | null>(null);

  useEffect(() => () => { inFlight.current?.abort(); }, []);

  function resetSelection(): void {
    setResult(null);
    setAccepted(null);
    setReceiptError('');
    setReceiptNotice('');
  }

  async function receiptAction(action: 'save' | 'list'): Promise<void> {
    if (inFlight.current || (action === 'save' && !accepted)) return;
    const snapshot = accepted;
    const controller = new AbortController();
    inFlight.current = controller;
    setReceiptBusy(action);
    setReceiptError('');
    setReceiptNotice('');
    if (action === 'list') setReceipts(null);
    try {
      if (action === 'save' && snapshot) {
        await savePluginReceipt(snapshot.kind, snapshot.file, snapshot.digest, controller.signal);
        if (!controller.signal.aborted) {
          setReceipts(null);
          setReceiptNotice(t('已保存待审核检查回执。'));
        }
      } else {
        const rows = await listPluginReceipts(controller.signal);
        if (!controller.signal.aborted) setReceipts(rows);
      }
    } catch (failure) {
      if (controller.signal.aborted) return;
      switch (adminHttpStatus(failure)) {
        case 409: setReceiptError(t('同一插件版本已有不同摘要的回执。')); break;
        case 422: setReceiptError(t('未保存：重新检查未通过或摘要不匹配。')); break;
        case 501: setReceiptError(t('当前服务器不支持事务回执存储。')); break;
        case 507: setReceiptError(t('检查回执已达存储上限。')); break;
        case 429: setReceiptError(t('已有 ZIP 检查正在进行，请稍后重试。')); break;
        default: setReceiptError(t('无法完成回执操作。'));
      }
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null;
        if (!controller.signal.aborted) setReceiptBusy(null);
      }
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!file || inFlight.current) return;
    resetSelection();
    const maxBytes = isKibPreview(kind) ? kibLimit * 1024 : PREVIEW_FILE_LIMITS[kind] * 1024 * 1024;
    if (file.size === 0 || file.size > maxBytes) {
      setError(isKibPreview(kind)
        ? t('请选择非空文件，且大小不超过 {{limit}} KiB。', { limit: kibLimit })
        : t('请选择非空文件，且大小不超过 {{limit}} MiB。', { limit: PREVIEW_FILE_LIMITS[kind] }));
      return;
    }
    const expected = digest.trim();
    if (acceptsDigest && expected && !PLUGIN_DIGEST.test(expected)) {
      setError(t('SHA-256 必须是 64 位十六进制字符。'));
      return;
    }
    const controller = new AbortController();
    inFlight.current = controller;
    setBusy(true);
    setError('');
    try {
      const data = await previewPluginFile(kind, file, expected, controller.signal);
      if (!controller.signal.aborted) {
        setResult(data);
        if (isZipPreview(kind) && data.kind === 'package' && data.inspection.layout === 'recognized'
            && data.inspection.expectedDigest !== 'mismatch' && data.inspection.findings.length === 0) {
          setAccepted({kind, file, digest: expected});
        }
      }
    } catch (failure) {
      if (controller.signal.aborted) return;
      switch (adminHttpStatus(failure)) {
        case 400: setError(t('文件格式无效。请核对所选检查类型与文件。')); break;
        case 403: setError(t('当前会话无权执行此检查。')); break;
        case 404: setError(t('当前服务器版本未提供此检查。')); break;
        case 408: setError(t('上传超时，请重试。')); break;
        case 413: setError(t('文件超过服务器的上传限制。')); break;
        case 415: setError(t('文件不是支持的上传类型。')); break;
        case 429: setError(t('已有 ZIP 检查正在进行，请稍后重试。')); break;
        default: setError(t('未能完成检查。请检查连接后重试。'));
      }
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null;
        if (!controller.signal.aborted) setBusy(false);
      }
    }
  }

  return (
    <section className="card plugin-preview-panel" aria-labelledby={`${id}-title`}>
      <div className="card-header"><h3 id={`${id}-title`}>{t('插件文件检查')}</h3></div>
      <div className="card-body">
        <p className="form-hint">{t('文件只在你提交后上传至当前 AIGX。不会访问外部源、安装或运行插件。')}</p>
        <form onSubmit={event => void submit(event)}>
          <div className="form-group">
            <label htmlFor={`${id}-kind`}>{t('检查类型')}</label>
            <select id={`${id}-kind`} value={kind} disabled={actionPending}
              onChange={event => {
                const value = event.currentTarget.value;
                setKind(value === 'script_manifest' || value === 'package' || value === 'scheduled_task' || value === 'scheduled_task_script' || value === 'local_collector' ? value : 'catalog');
                setFile(null); setDigest(''); setError(''); resetSelection();
              }}>
              <option value="catalog">{t('目录 JSON')}</option>
              <option value="script_manifest">{t('Magpie / OpenCode 清单 JSON')}</option>
              <option value="package">{t('提供商 WASM ZIP')}</option>
              <option value="scheduled_task">{t('定时任务 ZIP')}</option>
              <option value="scheduled_task_script">{t('定时任务 JavaScript（单文件）')}</option>
              <option value="local_collector">{t('本机采集器 ZIP')}</option>
            </select>
          </div>
          <div className="form-group">
            <label htmlFor={`${id}-file`}>{t('插件文件')}</label>
            <input id={`${id}-file`} key={kind} type="file" disabled={actionPending}
              accept={rawTask ? '.js,text/javascript,application/javascript' : isZipPreview(kind) ? '.zip,application/zip' : '.json,application/json'}
              aria-describedby={`${id}-limit`}
              onChange={event => {
                setFile(event.currentTarget.files?.[0] ?? null); setError(''); resetSelection();
              }} />
            <p className="form-hint" id={`${id}-limit`}>{isKibPreview(kind)
              ? t('最大 {{limit}} KiB，服务器可能设置更低的限制。', { limit: kibLimit })
              : t('最大 {{limit}} MiB，服务器可能设置更低的限制。', { limit: PREVIEW_FILE_LIMITS[kind] })}</p>
          </div>
          {acceptsDigest && (
            <div className="form-group">
              <label htmlFor={`${id}-digest`}>{t('预期 SHA-256（可选）')}</label>
              <input id={`${id}-digest`} type="text" value={digest} disabled={actionPending}
                autoComplete="off" autoCapitalize="off" spellCheck={false}
                onChange={event => { setDigest(event.currentTarget.value); setError(''); resetSelection(); }} />
            </div>
          )}
          <Button type="submit" size="sm" loading={busy} disabled={!file || actionPending}>{t('检查文件')}</Button>
        </form>
        <p className="form-hint" role="status">
          {busy ? t('正在上传并检查…') : result ? t('文件检查已返回结果。') : ''}
        </p>
        {error && <p className="plugin-preview-alert" role="alert">{error}</p>}
        {result && <PreviewResult result={result} />}
        {kind === 'script_manifest' && <PluginMagpieSampleCheck />}
        {!rawTask && <div className="plugin-preview-result">
          <h4>{t('插件检查回执')}</h4>
          <p className="form-hint">{t('检查回执仅待审核，不表示插件已安装、运行或通过来源验证。')}</p>
          <div className="plugin-preview-badges">
            {isZipPreview(kind) && <Button type="button" size="sm" disabled={!accepted || actionPending}
              loading={receiptBusy === 'save'} onClick={() => void receiptAction('save')}>{t('保存检查回执')}</Button>}
            <Button type="button" size="sm" disabled={actionPending}
              loading={receiptBusy === 'list'} onClick={() => void receiptAction('list')}>{t('查看检查回执')}</Button>
          </div>
          {receiptNotice && <p className="form-hint" role="status">{receiptNotice}</p>}
          {receiptError && <p className="plugin-preview-alert" role="alert">{receiptError}</p>}
          {receipts && (receipts.length === 0 ? <p>{t('暂无检查回执。')}</p> :
            <ul className="plugin-preview-list plugin-preview-entries" aria-label={t('插件检查回执')}>
              {receipts.map(row => <li key={`${row.kind}:${row.id}:${row.version}`}>
                <strong>{row.id}</strong> <code>{row.version}</code> · <code>{row.kind}</code>
                <br /><code>{row.sha256}</code>
              </li>)}
            </ul>)}
        </div>}
        <PluginSourceMatch />
        <PluginBuiltinTrial />
      </div>
    </section>
  );
}
