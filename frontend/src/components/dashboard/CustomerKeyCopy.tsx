import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Copy } from 'lucide-react';
import { api } from '../../api';
import { getToken } from '../../api/auth-session';
import type { TokenItem } from '../../types';
import { Button, Select } from '../ui';

type CopyTarget = { id: string; name: string; mask: string; expires: number | null };

export function ownCopyTargets(rows: TokenItem[], owner: string, now = Math.floor(Date.now() / 1000)): CopyTarget[] {
  return rows.flatMap((row) => {
    if (!row || row.user_id !== owner || row.status !== 'active' || row.is_active !== true ||
      typeof row.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(row.id)) return [];
    const expires = row.expires_at;
    if (expires != null && (typeof expires !== 'number' || !Number.isFinite(expires) || expires <= now)) return [];
    const caps = row.quota_limit;
    if (caps != null && (typeof caps !== 'number' || !Number.isFinite(caps) ||
      typeof row.used_quota !== 'number' || row.used_quota >= caps)) return [];
    if (row.usage?.exceeded === true || (row.usageLimit && row.usage?.exceeded !== false)) return [];
    // Accept only the server's known masked representation; an unexpected
    // unmasked value never enters React or query state.
    const mask = typeof row.key === 'string' && /^[a-zA-Z0-9_-]{8}\.\.\.$/.test(row.key) ? row.key : '';
    const name = typeof row.name === 'string' && !/\bsk-[a-zA-Z0-9_-]{16,}/i.test(row.name)
      ? row.name.trim().slice(0, 120) : '';
    return [{ id: row.id, name, mask, expires: typeof expires === 'number' ? expires : null }];
  });
}

/**
 * 当前用户可用密钥的共享查询：首页的密钥复制与「新手任务」卡片共用同一个
 * queryKey，并发挂载时 TanStack Query 会合并成一次 listTokens 请求。
 */
export function useCopyableKeys(owner: string) {
  return useQuery({
    queryKey: ['dashboard', 'copyable-keys', owner],
    queryFn: async () => {
      const session = getToken();
      const res = await api.listTokens(false);
      if (!session || session !== getToken() || res.success !== true || !Array.isArray(res.data)) throw new Error();
      return ownCopyTargets(res.data, owner);
    },
    gcTime: 0,
    enabled: Boolean(owner),
    retry: false,
  });
}

export default function CustomerKeyCopy({ owner }: { owner: string }): JSX.Element {
  const { t } = useTranslation();
  const [chosen, setChosen] = useState('');
  const [status, setStatus] = useState<'working' | 'copied' | 'blocked' | 'failed' | 'ineligible'>();
  const mounted = useRef(false);
  const pending = useRef(false);
  const identity = useRef(owner);
  identity.current = owner;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const keys = useCopyableKeys(owner);
  const choices = keys.isSuccess ? keys.data : [];
  const current = choices.length === 1 ? choices[0] : choices.find((row) => row.id === chosen);

  const copy = async () => {
    if (!current || pending.current) return;
    if (current.expires !== null && current.expires <= Math.floor(Date.now() / 1000)) {
      setStatus('ineligible');
      void keys.refetch();
      return;
    }
    const session = getToken();
    if (!session || !window.isSecureContext || !navigator.clipboard?.writeText) {
      setStatus('blocked');
      return;
    }
    const isCurrent = () => mounted.current && identity.current === owner && getToken() === session;
    pending.current = true;
    setStatus('working');
    try {
      const res = await api.getTokenKey(current.id);
      if (!isCurrent()) return;
      const key = res.data?.plain_key;
      if (res.success !== true || res.data?.id !== current.id || typeof key !== 'string' || !key.trim()) {
        setStatus('failed');
        return;
      }
      try {
        // No DOM fallback for a credential. The plaintext stays local to this
        // handler; the secure clipboard is its only destination.
        await navigator.clipboard.writeText(key);
      } catch {
        if (isCurrent()) setStatus('blocked');
        return;
      }
      if (isCurrent()) setStatus('copied');
    } catch {
      if (isCurrent()) setStatus('failed');
    } finally {
      pending.current = false;
    }
  };

  const label = (target: CopyTarget) => {
    const name = target.name || t('未命名密钥');
    return target.mask ? `${name} · ${target.mask}` : name;
  };

  return (
    <div className="customer-key-copy">
      {keys.isPending && <p role="status">{t('正在读取我的密钥…')}</p>}
      {keys.isError && <p role="alert">{t('无法读取我的密钥。')}{' '}
        <Button type="button" variant="outline" size="sm" onClick={() => void keys.refetch()}>{t('重试')}</Button>
      </p>}
      {keys.isSuccess && choices.length === 0 && <p>{t('没有可用的密钥，可前往密钥管理新建或检查状态。')}</p>}
      {choices.length === 1 && <p className="customer-key-label">{label(choices[0])}</p>}
      {choices.length > 1 && (
        <Select label={t('选择要复制的密钥')} value={current?.id ?? ''}
          disabled={status === 'working'}
          onChange={(event) => { setChosen(event.target.value); setStatus(undefined); }}>
          <option value="" disabled>{t('请选择密钥')}</option>
          {choices.map((target) => <option key={target.id} value={target.id}>{label(target)}</option>)}
        </Select>
      )}
      <div className="customer-home-actions">
        {choices.length > 0 && (
          <Button type="button" size="sm" variant="outline" disabled={!current || status === 'working'} onClick={() => void copy()}>
            <Copy size={15} aria-hidden="true" />{status === 'working' ? t('复制中…') : t('复制密钥')}
          </Button>
        )}
        <Link to="/keys">{t(keys.isSuccess && choices.length === 0 ? '创建或管理密钥' : '管理 API 密钥')}</Link>
      </div>
      {status === 'copied' && <p role="status">{t('密钥已复制，请妥善保管。')}</p>}
      {status === 'failed' && <p role="alert">{t('无法获取这把密钥，请到密钥管理确认状态。')}</p>}
      {status === 'ineligible' && <p role="alert">{t('这把密钥已过期，请选择其他密钥。')}</p>}
      {status === 'blocked' && <p role="alert">{t('浏览器没有允许安全复制，请检查 HTTPS 和剪贴板权限。')}</p>}
    </div>
  );
}
