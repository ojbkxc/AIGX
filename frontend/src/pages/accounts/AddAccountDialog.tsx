import { useTranslation } from 'react-i18next';
import { useEffect, useMemo, useState } from 'react';
import { Search } from 'lucide-react';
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
 * 「添加账号」弹窗 —— 照 A2A add-account 向导的两步形态：
 * 第一步选提供商（卡片 + 搜索，显示现有账号数），第二步选渠道 / 原包来源 /
 * 完全匹配的模型目录预登记 / 可选租户。保存只创建一条「待登录」账号，
 * 随后在账号行点「登录」完成授权。
 */
export default function AddAccountDialog({ open, accounts, onClose, onCreated }: {
  open: boolean;
  accounts: Account[];
  onClose: () => void;
  onCreated: (notice: string) => void;
}) {
  const { t } = useTranslation();
  const [options, setOptions] = useState<Options>({ kind: 'loading' });
  const [provider, setProvider] = useState<string | null>(null);
  const [providerQuery, setProviderQuery] = useState('');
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
    setProvider(null);
    setProviderQuery('');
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
  const providerCards = useMemo(() => {
    if (!ready) return [];
    const existing = new Map<string, number>();
    for (const account of accounts) {
      existing.set(account.provider, (existing.get(account.provider) ?? 0) + 1);
    }
    const byProvider = new Map<string, { id: string; provider: string }[]>();
    for (const channel of ready.channels) {
      const list = byProvider.get(channel.provider);
      if (list) list.push(channel);
      else byProvider.set(channel.provider, [channel]);
    }
    const providers = new Set([...byProvider.keys()]);
    const query = providerQuery.trim().toLowerCase();
    return [...providers]
      .sort((a, b) => a.localeCompare(b))
      .filter(name => query === '' || name.toLowerCase().includes(query))
      .map(name => ({
        provider: name,
        channels: byProvider.get(name) ?? [],
        accountCount: existing.get(name) ?? 0,
      }));
  }, [ready, accounts, providerQuery]);

  const channelsOfProvider = ready && provider !== null
    ? ready.channels.filter(channel => channel.provider === provider)
    : [];
  const channel = ready && channelIndex !== '' ? channelsOfProvider[Number(channelIndex)] : undefined;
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
      title={provider === null ? t('添加插件账号') : `${t('添加插件账号')} · ${provider}`}
      size="lg"
      disabledClose={pending}
      footer={
        provider === null ? undefined : (
          <>
            <Button variant="ghost" disabled={pending} onClick={() => { setProvider(null); setChannelIndex(''); setLockIndex(''); setPreEnrollId(''); }}>
              {t('返回选择提供商')}
            </Button>
            <Button variant="ghost" onClick={onClose} disabled={pending}>{t('取消')}</Button>
            <Button onClick={() => void submit()} loading={pending} disabled={!channel || !lock || !preEnrollment}>
              {t('创建账号')}
            </Button>
          </>
        )
      }
    >
      {options.kind === 'loading' && <Skeleton />}
      {options.kind === 'error' && (
        <p role="alert">{t('无法读取可绑定的渠道、来源或模型目录预登记。')}</p>
      )}
      {ready && provider === null && (
        <div className="pa-pick">
          <label className="pa-search">
            <Search size={14} aria-hidden />
            <input
              value={providerQuery}
              placeholder={t('搜索提供商…')}
              aria-label={t('搜索提供商')}
              onChange={event => setProviderQuery(event.target.value)}
            />
          </label>
          {providerCards.length === 0
            ? <p>{ready.channels.length === 0 ? t('当前没有插件类型的供应渠道，请先创建渠道。') : t('没有匹配的提供商')}</p>
            : (
              <ul className="pa-cards">
                {providerCards.map(card => (
                  <li key={card.provider}>
                    <button type="button" className="pa-card"
                      onClick={() => { setProvider(card.provider); setChannelIndex(''); }}>
                      <strong>{card.provider}</strong>
                      <small>
                        {t('{{n}} 个渠道', { n: card.channels.length })}
                        {card.accountCount > 0 ? ` · ${t('{{n}} 个账号', { n: card.accountCount })}` : ''}
                      </small>
                    </button>
                  </li>
                ))}
              </ul>
            )}
        </div>
      )}
      {ready && provider !== null && (
        <div className="pa-add-form">
          <Select
            label={t('插件供应渠道')}
            value={channelIndex}
            disabled={pending}
            onChange={event => { setChannelIndex(event.target.value); setPreEnrollId(''); }}
          >
            <option value="">{t('选择插件供应渠道')}</option>
            {channelsOfProvider.map((item, index) => (
              <option key={item.id} value={String(index)}>{item.id} · {item.provider}</option>
            ))}
          </Select>
          {channelsOfProvider.length === 0 && <p>{t('当前没有插件类型的供应渠道，请先创建渠道。')}</p>}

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
