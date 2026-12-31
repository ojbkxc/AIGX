import { useEffect, useRef, useState } from 'react';
import Badge from '../../../components/ui/Badge';
import Button from '../../../components/ui/Button';
import { authHeaders } from '../../../api/auth-session';
import { parsePoolItems, type ProxyPoolItemLite } from '../shared/ProxyForm';
import type { Account } from '../types';
import type { AccountProxyConfig, AccountProxyMode } from '../configTypes';
import { errorReason, useCellsT } from './utils';
import './cells.css';

export type AccountProxyCellProps = {
  account: Account;
  disabled?: boolean;
  /** 可选：由父级预加载的代理池节点；缺省时打开下拉才按需请求 /api/proxy-pool。 */
  poolNodes?: readonly ProxyPoolItemLite[];
  /** 由父组件调用 updateAccountConfig 持久化；直连模式传 null（清空代理）。 */
  onChangeProxy: (account: Account, proxy: AccountProxyConfig | null) => Promise<void>;
};

const MODES: AccountProxyMode[] = ['direct', 'pool', 'round-robin', 'custom'];

// Authenticated proxy URLs are editable, but must not appear in the account table or tooltip.
function proxyLabel(raw?: string | null) {
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (!url.hostname || !['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol)) return '';
    return url.protocol + '//' + url.host + (url.pathname === '/' ? '' : url.pathname);
  } catch {
    return '';
  }
}

export default function AccountProxyCell({ account, disabled = false, poolNodes, onChangeProxy }: AccountProxyCellProps) {
  const t = useCellsT();
  const [open, setOpen] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [customUrl, setCustomUrl] = useState('');
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState('');
  const [pendingProxy, setPendingProxy] = useState<{ value: AccountProxyConfig | null } | null>(null);
  const [loadedNodes, setLoadedNodes] = useState<ProxyPoolItemLite[] | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const propsProxy = account.proxy ?? null;
  const displayed: AccountProxyConfig | null = pendingProxy ? pendingProxy.value : propsProxy;

  useEffect(() => {
    setPendingProxy(null);
    setCustomUrl(account.proxy?.url ?? '');
  }, [account.proxy]);

  useEffect(() => {
    if (!open || poolNodes !== undefined || loadedNodes !== null) return;
    const controller = new AbortController();
    fetch('/api/proxy-pool', {
      method: 'GET',
      headers: { ...authHeaders(), Accept: 'application/json' },
      signal: controller.signal,
    })
      .then(async res => {
        if (!res.ok) return;
        const body: unknown = await res.json().catch(() => null);
        if (!controller.signal.aborted) {
          setLoadedNodes(parsePoolItems(body));
        }
      })
      .catch(() => {
        // 代理池接口不可用时静默回退，不阻塞或污染表格错误态。
      });
    return () => controller.abort();
  }, [open, poolNodes, loadedNodes]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
        setCustomOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        setCustomOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const effectiveNodes = poolNodes ?? loadedNodes ?? [];
  const enabledNodes = effectiveNodes.filter(node => node.enabled);
  const mode: AccountProxyMode = displayed?.mode ?? 'direct';
  const modeLabels: Record<AccountProxyMode, string> = {
    direct: t('直连'),
    pool: t('池'),
    'round-robin': t('轮询'),
    custom: t('自定义'),
  };
  const matchedNode = mode === 'pool' && displayed?.pool_id
    ? effectiveNodes.find(node => node.id === displayed.pool_id)
    : undefined;
  const nodeLabel = matchedNode?.name ?? displayed?.pool_id ?? '';
  const fullUrl = mode === 'custom' ? proxyLabel(displayed?.url) : '';
  const shortUrl = fullUrl.length > 20 ? `${fullUrl.slice(0, 17)}…` : fullUrl;

  const save = async (next: AccountProxyConfig | null) => {
    if (saving || disabled) return;
    setSaving(true);
    setErrorText('');
    setPendingProxy({ value: next });
    try {
      await onChangeProxy(account, next);
      setOpen(false);
      setCustomOpen(false);
    } catch (error) {
      setPendingProxy(null);
      setErrorText(t('代理保存失败：{{reason}}', { reason: errorReason(error) || t('未知错误') }));
    } finally {
      setSaving(false);
    }
  };

  const pickMode = (target: AccountProxyMode) => {
    if (saving || disabled) return;
    if (target === 'custom') {
      setCustomUrl(displayed?.url ?? '');
      setCustomOpen(true);
      return;
    }
    setCustomOpen(false);
    if (target === 'direct') {
      void save(null);
    } else if (target === 'pool') {
      void save({ mode: 'pool', pool_id: displayed?.pool_id ?? null });
    } else {
      void save({ mode: 'round-robin' });
    }
  };

  const titleText = mode === 'custom'
    ? `${modeLabels.custom}${fullUrl ? `：${fullUrl}` : ''}`
    : mode === 'pool' && nodeLabel
      ? `${modeLabels.pool}：${nodeLabel}`
      : modeLabels[mode];

  return (
    <div className="pa-cell-stack" ref={rootRef}>
      <div className="pa-dropdown">
        <button
          type="button"
          className="pa-dropdown-item pa-proxy-badge"
          style={{ border: '1px solid var(--border-color, #d1d5db)', borderRadius: 999, padding: '2px 10px' }}
          disabled={disabled || saving}
          title={titleText}
          aria-label={t('出网代理')}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen(value => !value)}
        >
          <Badge tone={mode === 'direct' ? 'neutral' : mode === 'custom' ? 'info' : 'success'}>
            {mode === 'custom' && shortUrl
              ? `${modeLabels.custom} · ${shortUrl}`
              : mode === 'pool' && nodeLabel
                ? `${modeLabels.pool} · ${nodeLabel}`
                : modeLabels[mode]}
          </Badge>
          {' ▾'}
        </button>
        {open ? (
          <div className="pa-dropdown-panel" role="menu" aria-label={t('代理模式')}>
            {MODES.map(item => (
              <button
                key={item}
                type="button"
                role="menuitem"
                className="pa-dropdown-item"
                disabled={disabled || saving || (item === mode && item !== 'custom')}
                onClick={() => pickMode(item)}
              >
                {item === mode ? `${modeLabels[item]} ✓` : modeLabels[item]}
              </button>
            ))}
            {enabledNodes.length > 0 ? (
              <div style={{ borderTop: '1px solid var(--border-color, #e5e7eb)', marginTop: 4, paddingTop: 4 }} role="group" aria-label={t('代理池节点')}>
                <div className="pa-cell-muted" style={{ padding: '2px 8px', fontSize: 11 }}>{t('代理池节点')}</div>
                <button
                  type="button"
                  role="menuitem"
                  className="pa-dropdown-item"
                  disabled={disabled || saving}
                  onClick={() => void save({ mode: 'pool', pool_id: null })}
                >
                  {mode === 'pool' && !displayed?.pool_id ? `${t('自动分配')} ✓` : t('自动分配')}
                </button>
                {enabledNodes.map(node => {
                  const selected = mode === 'pool' && displayed?.pool_id === node.id;
                  return (
                    <button
                      key={node.id}
                      type="button"
                      role="menuitem"
                      className="pa-dropdown-item"
                      disabled={disabled || saving}
                      onClick={() => void save({ mode: 'pool', pool_id: node.id })}
                    >
                      {selected ? `${node.name} ✓` : node.name}
                    </button>
                  );
                })}
              </div>
            ) : null}
            {customOpen ? (
              <div style={{ padding: 4 }} role="group" aria-label={t('自定义代理')}>
                <label className="pa-cell-muted" style={{ display: 'block', marginBottom: 4 }}>
                  {t('代理 URL（http/https/socks5）')}
                </label>
                <input
                  className="pa-input"
                  type="text"
                  value={customUrl}
                  disabled={saving || disabled}
                  placeholder="socks5://127.0.0.1:1080"
                  aria-label={t('代理 URL')}
                  onChange={event => setCustomUrl(event.target.value)}
                />
                <div className="pa-cell-box" style={{ marginTop: 6 }}>
                  <Button
                    size="xs"
                    variant="primary"
                    disabled={saving || disabled || !customUrl.trim()}
                    onClick={() => {
                      const url = customUrl.trim();
                      if (!url) return;
                      void save({ mode: 'custom', url });
                    }}
                  >
                    {t('确定')}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={saving}
                    onClick={() => {
                      setCustomOpen(false);
                      setCustomUrl(displayed?.url ?? '');
                    }}
                  >
                    {t('取消')}
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {saving ? <span className="pa-cell-muted">{t('保存中…')}</span> : null}
      {errorText ? <p role="alert" className="pa-cell-error">{errorText}</p> : null}
    </div>
  );
}
