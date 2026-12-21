import { useTranslation } from 'react-i18next';
import { useEffect, useMemo, useState } from 'react';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import Select from '../../components/ui/Select';
import Skeleton from '../../components/ui/Skeleton';
import { sameEvidence } from '../../api/pluginPreview';
import { createProviderAccount, loadCreateOptions } from './api';
import { sourceLabel } from './mappers';
import type { Account, CreateOptions, PreEnrollment } from './types';
import './accounts.css';

type Options = { kind: 'loading' | 'error' } | { kind: 'ready'; value: CreateOptions };

/**
 * 「添加账号」弹窗 —— 照 A2A accounts 页的添加账号向导，但只暴露 AIGX 真有的路径：
 * 选插件供应渠道 → 选已记录的原包来源 → 选完全匹配的模型目录预登记 → 可选租户。
 * 保存只创建一条「待登录」账号，随后在账号行点「登录」完成授权。
 */
export default function AddAccountDialog({ open, accounts, onClose, onCreated }: {
  open: boolean;
  accounts: Account[];
  onClose: () => void;
  onCreated: (notice: string) => void;
}) {
  const { t } = useTranslation();
  const [options, setOptions] = useState<Options>({ kind: 'loading' });
  const [channelIndex, setChannelIndex] = useState('');
  const [lockIndex, setLockIndex] = useState('');
  const [preEnrollId, setPreEnrollId] = useState('');
  const [tenant, setTenant] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setOptions({ kind: 'loading' });
    setChannelIndex('');
    setLockIndex('');
    setPreEnrollId('');
    setTenant('');
    setError('');
    loadCreateOptions(controller.signal).then(
      value => { if (!controller.signal.aborted) setOptions({ kind: 'ready', value }); },
      () => { if (!controller.signal.aborted) setOptions({ kind: 'error' }); },
    );
    return () => controller.abort();
  }, [open]);

  const ready = options.kind === 'ready' ? options.value : null;
  const channel = ready && channelIndex !== '' ? ready.channels[Number(channelIndex)] : undefined;
  const lock = ready && lockIndex !== '' ? ready.locks[Number(lockIndex)] : undefined;
  const used = useMemo(() => new Set(accounts.map(account => account.pre_enroll_account_id)), [accounts]);
  const eligible: PreEnrollment[] = ready && lock
    ? ready.preEnrollments.filter(pre =>
        pre.status === 'pre_enrolled' && !used.has(pre.id) && sameEvidence(pre.source_lock, lock))
    : [];
  const preEnrollment = eligible.find(pre => pre.id === preEnrollId);

  const submit = async () => {
    if (!channel || !lock || !preEnrollment || pending) return;
    setPending(true);
    setError('');
    const controller = new AbortController();
    try {
      await createProviderAccount(controller.signal, {
        channelId: channel.id, lock, preEnrollment, tenant,
      });
      onCreated(t('账号已创建，尚未完成授权登录。'));
      onClose();
    } catch {
      setError(t('无法创建账号，请核对渠道、来源与预登记后重试。'));
    } finally {
      setPending(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('添加插件账号')}
      size="lg"
      disabledClose={pending}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={pending}>{t('取消')}</Button>
          <Button onClick={() => void submit()} loading={pending} disabled={!channel || !lock || !preEnrollment}>
            {t('创建账号')}
          </Button>
        </>
      }
    >
      <p>{t('账号绑定到插件供应渠道，凭据只保存在服务端。创建后仍需在本页完成授权登录。')}</p>
      {options.kind === 'loading' && <Skeleton />}
      {options.kind === 'error' && (
        <p role="alert">{t('无法读取可绑定的渠道、来源或模型目录预登记。')}</p>
      )}
      {ready && (
        <div className="pa-add-form">
          <Select
            label={t('插件供应渠道')}
            value={channelIndex}
            disabled={pending}
            onChange={event => { setChannelIndex(event.target.value); setPreEnrollId(''); }}
          >
            <option value="">{t('选择插件供应渠道')}</option>
            {ready.channels.map((item, index) => (
              <option key={item.id} value={String(index)}>{item.id} · {item.provider}</option>
            ))}
          </Select>
          {ready.channels.length === 0 && <p>{t('当前没有插件类型的供应渠道，请先创建渠道。')}</p>}

          <Select
            label={t('已记录的原包来源')}
            value={lockIndex}
            disabled={pending}
            onChange={event => { setLockIndex(event.target.value); setPreEnrollId(''); }}
          >
            <option value="">{t('选择已记录的来源')}</option>
            {ready.locks.map((item, index) => (
              <option key={`${item.id}:${item.version}:${item.archive_sha256}`} value={String(index)}>
                {sourceLabel(item)} · {item.archive_sha256.slice(0, 12)}
              </option>
            ))}
          </Select>
          {ready.locks.length === 0 && <p>{t('还没有记录原包来源，请先在插件预览中校验原包。')}</p>}

          <Select
            label={t('模型目录预登记')}
            value={preEnrollId}
            disabled={pending || !eligible.length}
            onChange={event => setPreEnrollId(event.target.value)}
          >
            <option value="">{t('选择要关联的预登记')}</option>
            {eligible.map(pre => (
              <option key={pre.id} value={pre.id}>{pre.id} · {sourceLabel(pre.source_lock)}</option>
            ))}
          </Select>
          {channel && lock && !eligible.length && (
            <p role="status">
              {t('没有未关联且与选定原包完全匹配的预登记。')}{' '}
              <a href="/channels?tab=plugin-accounts">{t('前往模型审核')}</a>
            </p>
          )}

          <label className="pa-add-tenant">
            <span>{t('租户标识（可选）')}</span>
            <input
              className="pa-input"
              value={tenant}
              maxLength={64}
              disabled={pending}
              placeholder="default"
              onChange={event => { setTenant(event.target.value); setPreEnrollId(''); }}
            />
          </label>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </Modal>
  );
}
