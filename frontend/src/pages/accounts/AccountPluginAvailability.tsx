import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { listPluginInstalls, type PluginInstall } from '../../api/pluginCenter';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import type { Account } from './types';

type Reason = 'uninstalled' | 'disabled' | 'inactivePin';
export type Hidden = { account: Account; reason: Reason };
type VisibilityAccount = Pick<Account, 'id' | 'source_lock' | 'channel_id'>;
type Install = Pick<PluginInstall, 'plugin_id' | 'active_version' | 'state'> & {
  versions: Record<string, { archive_sha256: string; installed: boolean }>;
};

// Classify only direct plugin accounts. Historical channel/offline custody can have
// independent evidence; absence from the install index is not proof of absence.
export function hiddenReason(account: VisibilityAccount, installs: ReadonlyMap<string, Install>): Reason | null {
  if (account.channel_id) return null;
  const lock = account.source_lock;
  const install = installs.get(lock.id);
  if (!install) return null;
  if (install.state === 'uninstalled') return 'uninstalled';
  if (install.state === 'disabled') return 'disabled';
  if (install.state !== 'enabled' || !install.active_version) return null;
  const active = install.versions[install.active_version];
  if (!active?.installed) return null;
  // Mirror the runtime lease identity (ID, version and package SHA-256).
  // Catalog revision/name and a user's account status are not runtime identity.
  return install.active_version !== lock.version || active.archive_sha256.toLowerCase() !== lock.archive_sha256.toLowerCase()
    ? 'inactivePin' : null;
}

export function restoreHiddenQueueSlots(all: readonly { id: string }[], moved: readonly string[]): string[] {
  const shown = new Set(moved);
  let next = 0;
  return all.map(row => shown.has(row.id) ? moved[next++] : row.id);
}

export function useAccountPluginAvailability(accounts: readonly Account[]) {
  const hasAccounts = accounts.length > 0;
  const [snapshot, setSnapshot] = useState<ReadonlyMap<string, PluginInstall> | null>(null);
  const active = useRef<AbortController | null>(null);
  const readInstalls = useCallback(async (manual: boolean) => {
    if (!manual && (active.current || document.hidden)) return;
    active.current?.abort();
    const request = new AbortController();
    active.current = request;
    try {
      const installs = await listPluginInstalls(request.signal);
      if (request.signal.aborted) return;
      const byId = new Map(installs.map(row => [row.plugin_id, row]));
      if (byId.size !== installs.length) throw new Error('Duplicate plugin install');
      setSnapshot(byId);
    } catch (error) {
      if (request.signal.aborted) return;
      // 手动重试失败由抽屉标明上次结果，后台读取失败时仍按未知状态显示账号。
      if (manual) throw error;
      setSnapshot(null);
    } finally {
      if (active.current === request) active.current = null;
    }
  }, []);
  const refreshStatus = useCallback(() => readInstalls(true), [readInstalls]);
  useEffect(() => {
    if (!hasAccounts) {
      setSnapshot(null);
      return;
    }
    const refresh = () => { void readInstalls(false); };
    refresh();
    const timer = window.setInterval(refresh, 30_000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      active.current?.abort();
      active.current = null;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [hasAccounts, readInstalls]);
  return useMemo(() => {
    const shown: Account[] = [], hidden: Hidden[] = [];
    for (const account of accounts) {
      const reason = snapshot ? hiddenReason(account, snapshot) : null;
      if (reason) hidden.push({ account, reason });
      else shown.push(account);
    }
    return { shown, hidden, refreshStatus };
  }, [accounts, snapshot, refreshStatus]);
}

export default function AccountPluginAvailability({ hidden }: { hidden: readonly Hidden[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (!hidden.length && !open) return null;
  return <><Button size="sm" variant="outline" onClick={() => setOpen(true)}>
    {t('未显示的插件账号（{{n}}）', { n: hidden.length })}
  </Button><Modal open={open} onClose={() => setOpen(false)} size="md" title={t('未显示的插件账号')}>
    <p>{t('这些账号未被删除。插件状态恢复后，账号会自动回到列表。')}</p>
    <ul>{hidden.map(({ account, reason }) => <li key={account.id}>
      <strong>{account.label || account.provider}</strong> · <code>{account.source_lock.id}@{account.source_lock.version}</code> · {
        reason === 'disabled' ? t('来源插件已停用') : reason === 'uninstalled' ? t('来源插件已卸载') : t('当前启用的插件与账号绑定的原包不一致')}
    </li>)}</ul>
    {!hidden.length && <p>{t('当前没有已确认需隐藏的账号。')}</p>}
  </Modal></>;
}
