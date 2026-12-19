import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Review, Target } from '../../api/officialTaskCustody';
import { privateInstallInput, readPrivateInstallReview, verifyPrivateInstallReceipt, type InstallReview } from '../../api/officialTaskPrivateInstall';
import { Button } from '../ui';

// Deliberately not wired to the app. Mount only after an explicitly available
// admin adapter has been supplied and verified against the backend contract.
type Adapter = {
  review: (target: Target, signal: AbortSignal) => Promise<unknown>;
  install: (body: ReturnType<typeof privateInstallInput>, signal: AbortSignal) => Promise<unknown>;
};
type Props = { target: Target; approved: Review; enabled: boolean; adapter?: Adapter };
export default function OfficialTaskPrivateInstall(props: Props) {
  const { target, approved, enabled, adapter } = props;
  if (!enabled || !adapter || approved.revision !== 1) return null;
  return <Panel key={JSON.stringify([target, approved.stageHash, approved.permissionsHash])}
    target={target} approved={approved} adapter={adapter}/>;
}

function Panel({ target, approved, adapter }: { target: Target; approved: Review; adapter: Adapter }) {
  const { i18n } = useTranslation();
  const language = i18n?.language?.startsWith('en') ? 1 : 0;
  const t = (zh: string, en: string) => [zh, en][language];
  const [review, setReview] = useState<InstallReview | null>(null);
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
      if (!controller.signal.aborted) setError((cause as { status?: number } | null)?.status ?? 0);
    } finally {
      if (pending.current === controller) { pending.current = null; setBusy(false); }
    }
  }

  return <section aria-label={t('私有禁用安装', 'Private disabled installation')} aria-busy={busy} className="official-task-custody">
    <p>{t('只在本地建立禁用记录，不启用、不运行、不排程。', 'Records a disabled installation locally. Nothing is enabled, run, or scheduled.')}</p>
    <code>{target.candidate.plugin_id} / {target.candidate.version}</code>
    {!result && <div className="plugin-center-actions"><Button size="sm" variant="outline" disabled={busy}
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
