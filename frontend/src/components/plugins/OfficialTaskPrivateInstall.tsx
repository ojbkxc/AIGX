import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Review, Target } from '../../api/officialTaskCustody';
import { privateInstallAdapter, privateInstallInput, readPrivateInstallReview, verifyPrivateInstallReceipt, type InstallReview } from '../../api/officialTaskPrivateInstall';
import { Button } from '../ui';

// Mount only after an explicitly available
// admin adapter has been supplied and verified against the backend contract.
type Adapter = {
  review: (target: Target, signal: AbortSignal) => Promise<unknown>;
  install: (body: ReturnType<typeof privateInstallInput>, signal: AbortSignal) => Promise<unknown>;
};
type Props = { target: Target; approved: Review; enabled: boolean; adapter?: Adapter;
  initialReview?: InstallReview; onInvalidated?: (status: number) => void };
export default function OfficialTaskPrivateInstall(props: Props) {
  const { target, approved, enabled, adapter } = props;
  if (!enabled || !adapter || approved.revision !== 1) return null;
  return <Panel key={JSON.stringify([target, approved.stageHash, approved.permissionsHash])}
    target={target} approved={approved} adapter={adapter} initialReview={props.initialReview} onInvalidated={props.onInvalidated}/>;
}

function Panel({ target, approved, adapter, initialReview, onInvalidated }: {
  target: Target; approved: Review; adapter: Adapter; initialReview?: InstallReview;
  onInvalidated?: (status: number) => void;
}) {
  const { i18n } = useTranslation();
  const language = i18n?.language?.startsWith('en') ? 1 : 0;
  const t = (zh: string, en: string) => [zh, en][language];
  const [review, setReview] = useState<InstallReview | null>(initialReview ?? null);
  const [checked, setChecked] = useState(false);
  const [result, setResult] = useState('');
  const [error, setError] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => { pending.current?.abort(); pending.current = null; }, []);
  const eligible = review?.installRevision === 0 && review.permissions.uninspected_permission_fields === 0 &&
    review.permissions.additional_fields.length === 0;
  async function act(install: boolean) {
    if (pending.current || result || (install && (!eligible || !checked || !review))) return;
    const controller = new AbortController();
    pending.current = controller;
    setChecked(false);
    setReview(null);
    setError(null);
    setBusy(true);
    try {
      if (install && review) {
        const payload = await adapter.install(privateInstallInput(target, review), controller.signal);
        if (!controller.signal.aborted) setResult(verifyPrivateInstallReceipt(payload, target, review));
      } else {
        const payload = await adapter.review(target, controller.signal);
        if (!controller.signal.aborted) setReview(readPrivateInstallReview(payload, target, approved));
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        const status = (cause as { status?: number } | null)?.status ?? 0;
        setError(status);
        onInvalidated?.(status);
      }
    } finally {
      if (pending.current === controller) { pending.current = null; setBusy(false); }
    }
  }

  return <section aria-label={t('私有禁用安装', 'Private disabled installation')} aria-busy={busy} className="official-task-custody">
    <p>{t('只在本地建立禁用记录，不启用、不运行、不排程。', 'Records a disabled installation locally. Nothing is enabled, run, or scheduled.')}</p>
    <code>{target.candidate.plugin_id} / {target.candidate.version}</code>
    {!result && !initialReview && <div className="plugin-center-actions"><Button size="sm" variant="outline" disabled={busy}
      onClick={() => void act(false)}>{t('复核禁用安装', 'Review disabled installation')}</Button></div>}
    {error !== null && <p role="alert">{error === 409
      ? t('记录已变，请重新复核。不自动重试。', 'The record changed. Review again; nothing was retried.')
      : error === 503 ? t('此环境未开启私有禁用安装。', 'Private disabled installation is unavailable here.')
        : t('无法确认结果，请复核后再操作。', 'Could not confirm the result. Review before trying again.')}</p>}
    {review && <dl>
      {[[t('保管回执', 'Custody receipt'), review.receipt], [t('暂存摘要', 'Stage digest'), review.stageHash],
        [t('权限摘要', 'Permissions digest'), review.permissionsHash], [t('安装版本', 'Installation revision'), review.installRevision],
        [t('批准版本', 'Approval revision'), review.approvalRevision]].map(([name, value]) =>
        <div key={name}><dt>{name}</dt><dd className="plugin-center-digest"><code>{value}</code></dd></div>)}
    </dl>}
    {review?.installRevision === 1 && <p role="status">{t('已有私有禁用记录；运行未获授权。', 'A private disabled record already exists. Runtime is not authorized.')}</p>}
    {eligible && <><label className="plugin-center-check"><input type="checkbox" checked={checked}
      disabled={busy} onChange={e => setChecked(e.currentTarget.checked)}/>
      {t('我已核对回执，只建立禁用记录。', 'I checked this receipt and want only a disabled record.')}</label>
    <Button size="sm" disabled={busy || !checked} onClick={() => void act(true)}>
      {t('建立禁用记录', 'Record disabled installation')}</Button></>}
    {result && <p role="status">{t('已建立私有禁用记录。运行未获授权。', 'Private disabled record created. Runtime is not authorized.')} <code>{result}</code></p>}
  </section>;
}

// The selected version gets an explicitly requested, exact read-only review.
// Grouped directory listing does not imply availability; never prefetch for rows.
export function PrivateInstallEligibility(props: { target: Target; approved: Review }) {
  const { target, approved } = props;
  if (approved.revision !== 1) return null;
  return <Eligibility key={JSON.stringify([target, approved.stageHash, approved.permissionsHash])} {...props}/>;
}

function Eligibility({ target, approved }: { target: Target; approved: Review }) {
  const { i18n } = useTranslation();
  const en = i18n?.language?.startsWith('en');
  const [review, setReview] = useState<InstallReview | null>(null);
  const [error, setError] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => { pending.current?.abort(); pending.current = null; }, []);
  const adapter = privateInstallAdapter(target);
  async function confirmEligibility() {
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    setError(null);
    try {
      const data = await adapter.review(target, request.signal);
      if (!request.signal.aborted) setReview(readPrivateInstallReview(data, target, approved));
    } catch (cause) {
      if (!request.signal.aborted) setError((cause as { status?: number } | null)?.status ?? 0);
    } finally {
      if (pending.current === request) { pending.current = null; setBusy(false); }
    }
  }
  if (review) return <OfficialTaskPrivateInstall target={target} approved={approved}
    enabled={true} adapter={adapter} initialReview={review}
    onInvalidated={status => { setReview(null); setError(status); }}/>;
  return <div className="plugin-center-actions">
    <Button size="sm" variant="outline" disabled={busy} loading={busy} onClick={() => void confirmEligibility()}>
      {en ? 'Check private disabled install eligibility' : '核实私有禁用安装资格'}
    </Button>
    {error !== null && <p role="alert">{error === 409
      ? en ? 'The record changed. Review again; nothing was retried.' : '记录已变，请重新复核。不自动重试。'
      : en ? 'Private disabled installation is not available for this version.' : '此版本当前无法使用私有禁用安装。'}</p>}
  </div>;
}
