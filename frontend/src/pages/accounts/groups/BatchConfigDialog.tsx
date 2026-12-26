import { batchAccountName, maskedBatchAccountName, readBatchAccountMask } from '../batchAccountIdentity';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldAlert } from 'lucide-react';
import Button from '../../../components/ui/Button';
import Modal from '../../../components/ui/Modal';
import Select from '../../../components/ui/Select';
import {
  batchAccounts, exportAccountFiles, listProviderAccounts, runAccountAction, updateAccountConfig,
} from '../api';
import type { Account } from '../types';
import type { AccountLimiterRule, AccountProxyConfig, AccountUsageQueryConfig } from '../configTypes';
import ProxyForm from '../shared/ProxyForm';
import { ensureGroupsI18n } from './groupsI18n';

ensureGroupsI18n();

export type BatchConfigAction =
  | 'enable' | 'disable' | 'revoke' | 'proxy' | 'concurrency' | 'usageQuery' | 'limiters' | 'renew' | 'export';

export type BatchItemResult = { id: string; name: string; ok: boolean; reason?: string };

export type BatchConfigDialogProps = {
  open: boolean;
  accounts: Account[];
  onClose: () => void;
  onDone?: () => void;
  /** 可选：全部账号列表（用于判断停用/撤销是否会清空全部启用账号）；不传则调用 listProviderAccounts 获取。 */
  allAccounts?: Account[];
};

const ACTIONS: Array<{ value: BatchConfigAction; label: string }> = [
  { value: 'enable', label: '批量启用' },
  { value: 'disable', label: '批量停用' },
  { value: 'revoke', label: '批量撤销' },
  { value: 'proxy', label: '修改代理' },
  { value: 'concurrency', label: '并发上限' },
  { value: 'usageQuery', label: '查询设置' },
  { value: 'limiters', label: '限流器规则' },
  { value: 'renew', label: '逐个续期' },
  { value: 'export', label: '导出选中账号' },
];

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === 'string' ? error : '未知错误';
}

function downloadJson(filename: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function BatchConfigDialog({ open, accounts, onClose, onDone, allAccounts }: BatchConfigDialogProps) {
  const { t } = useTranslation();
  const [action, setAction] = useState<BatchConfigAction>('enable');
  const [proxy, setProxy] = useState<AccountProxyConfig>({ mode: 'direct' });
  const [concurrency, setConcurrency] = useState('0');
  const [intervalSeconds, setIntervalSeconds] = useState('60');
  const [timeoutSeconds, setTimeoutSeconds] = useState('15');
  const [retryCount, setRetryCount] = useState('0');
  const [limiterThreshold, setLimiterThreshold] = useState('100000');
  const [limiterWindow, setLimiterWindow] = useState('3600');
  const [limiterKind, setLimiterKind] = useState<AccountLimiterRule['kind']>('token');
  const [limiterMode, setLimiterMode] = useState<'replace' | 'append' | 'clear'>('replace');

  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [results, setResults] = useState<BatchItemResult[]>([]);
  const [formError, setFormError] = useState('');
  const [confirmKind, setConfirmKind] = useState<'' | 'all-disabled' | 'revoke'>('');

  const masked = readBatchAccountMask();
  const ordinals = useMemo(() => new Map(accounts.map((account, i) => [account.id, i + 1])), [accounts]);
  const accountName = (account: Account) => batchAccountName(account, masked, ordinals.get(account.id));
  const selectedIds = useMemo(() => new Set(accounts.map(account => account.id)), [accounts]);

  const checkAllEnabledDisappear = async (): Promise<boolean> => {
    let universe: Array<Pick<Account, 'id' | 'status'>> = allAccounts ?? [];
    if (!allAccounts) {
      try {
        const listed = await listProviderAccounts(new AbortController().signal);
        universe = listed.accounts.filter((row): row is Account => Boolean(row && typeof (row as Account).id === 'string'))
          .map(row => ({ id: row.id, status: row.status }));
      } catch {
        universe = accounts;
      }
    }
    const remainingActive = universe.filter(account => account.status === 'active' && !selectedIds.has(account.id));
    const selectedActive = accounts.filter(account => account.status === 'active').length;
    return remainingActive.length === 0 && (selectedActive > 0 || universe.length > 0);
  };

  const runSequential = async (
    fn: (account: Account) => Promise<void>,
  ): Promise<BatchItemResult[]> => {
    const out: BatchItemResult[] = [];
    setProgress({ done: 0, total: accounts.length });
    for (const account of accounts) {
      try {
        await fn(account);
        out.push({ id: account.id, name: accountName(account), ok: true });
      } catch (error) {
        out.push({ id: account.id, name: accountName(account), ok: false, reason: errorText(error) });
      }
      setProgress({ done: out.length, total: accounts.length });
      setResults([...out]);
    }
    return out;
  };

  const execute = async () => {
    setFormError('');
    setResults([]);
    if (accounts.length === 0) return;

    if ((action === 'disable' || action === 'revoke') && confirmKind === '') {
      if (action === 'revoke') {
        setConfirmKind('revoke');
        return;
      }
      const wipesAll = await checkAllEnabledDisappear();
      if (wipesAll) {
        setConfirmKind('all-disabled');
        return;
      }
    }
    if (action === 'limiters' && limiterMode === 'clear' && confirmKind === '') {
      setConfirmKind('all-disabled');
      return;
    }

    setBusy(true);
    setConfirmKind('');
    let collected: BatchItemResult[] = [];
    try {
      if (action === 'enable' || action === 'disable' || action === 'revoke') {
        const outcomes = await batchAccounts(new AbortController().signal, action,
          accounts.map(account => ({ id: account.id, expectedRevision: account.revision })));
        const byId = new Map(outcomes.map(outcome => [outcome.id, outcome]));
        collected = accounts.map(account => {
          const outcome = byId.get(account.id);
          if (!outcome) return { id: account.id, name: accountName(account), ok: false, reason: t('批量接口未返回该账号结果') };
          return outcome.ok
            ? { id: account.id, name: accountName(account), ok: true }
            : { id: account.id, name: accountName(account), ok: false, reason: outcome.error || t('未知错误') };
        });
      } else if (action === 'proxy') {
        collected = await runSequential(async account => {
          await updateAccountConfig(new AbortController().signal, account, { proxy });
        });
      } else if (action === 'concurrency') {
        const value = Number(concurrency);
        if (!concurrency.trim() || !Number.isInteger(value) || value < 0 || value > 999) {
          setFormError(t('并发上限必须是 0~999 的整数'));
          setBusy(false);
          return;
        }
        collected = await runSequential(async account => {
          await updateAccountConfig(new AbortController().signal, account, { maxConcurrent: value });
        });
      } else if (action === 'usageQuery') {
        const interval = Number(intervalSeconds);
        const timeout = Number(timeoutSeconds);
        const retries = Number(retryCount);
        if (!Number.isInteger(interval) || interval < 0 || !Number.isInteger(timeout) || timeout <= 0 ||
            !Number.isInteger(retries) || retries < 0 || retries > 10) {
          setFormError(t('请检查查询设置：间隔为非负整数秒、超时为正整数秒、重试为 0~10 的整数'));
          setBusy(false);
          return;
        }
        const patch: AccountUsageQueryConfig = { interval_seconds: interval, timeout_seconds: timeout, retry_count: retries };
        collected = await runSequential(async account => {
          await updateAccountConfig(new AbortController().signal, account, { usageQuery: patch });
        });
      } else if (action === 'limiters') {
        const threshold = Number(limiterThreshold);
        const windowSeconds = Number(limiterWindow);
        if (limiterMode !== 'clear' && (!Number.isFinite(threshold) || threshold <= 0 || !Number.isFinite(windowSeconds) || windowSeconds < 0)) {
          setFormError(t('请填写有效的限流阈值与窗口秒数'));
          setBusy(false);
          return;
        }
        const newRule: AccountLimiterRule = {
          id: `batch-${Date.now()}`,
          enabled: true,
          kind: limiterKind,
          threshold,
          window_seconds: limiterKind === 'low_balance' ? 0 : windowSeconds,
        };
        collected = await runSequential(async account => {
          let rules: AccountLimiterRule[] = [];
          if (limiterMode === 'replace') rules = [newRule];
          else if (limiterMode === 'append') rules = [...(account.limiters ?? []), newRule];
          await updateAccountConfig(new AbortController().signal, account, { limiters: rules });
        });
      } else if (action === 'renew') {
        collected = await runSequential(async account => {
          await runAccountAction(new AbortController().signal, account, 'renew');
        });
      } else if (action === 'export') {
        collected = await runSequential(async account => {
          const exported = await exportAccountFiles(new AbortController().signal, { id: account.id });
          const records = exported.accounts.map(file => ({
            id: file.id, provider: file.provider, credential: file.credential, exported_at_ms: file.exported_at_ms,
          }));
          downloadJson(`aigx-account-${account.id.slice(0, 8)}.json`, records.length === 1 ? records[0] : records);
        });
      }
      setResults(collected);
      onDone?.();
    } catch (error) {
      setFormError(t('批量操作失败：{{error}}', { error: errorText(error) }));
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  const okCount = results.filter(item => item.ok).length;
  const failCount = results.length - okCount;

  return (
    <Modal open={open} onClose={() => { if (!busy) onClose(); }} disabledClose={busy} size="lg"
      title={t('批量操作 · 已选 {{count}} 个账号', { count: accounts.length })}
      footer={<>
        <Button variant="outline" disabled={busy} onClick={onClose}>{t('关闭')}</Button>
        <Button variant={action === 'disable' || action === 'revoke' ? 'danger' : 'primary'}
          disabled={busy || accounts.length === 0}
          onClick={() => { setConfirmKind(''); void execute(); }}>
          {busy ? t('执行中…') : t('确认执行')}
        </Button>
      </>}>
      <div className="pa-batch-config">
        <div role="radiogroup" aria-label={t('批量操作类型')} style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '12px' }}>
          {ACTIONS.map(item => (
            <label key={item.value} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', cursor: busy ? 'not-allowed' : 'pointer' }}>
              <input type="radio" name="batch-config-action" value={item.value} checked={action === item.value}
                disabled={busy} onChange={() => { setAction(item.value); setConfirmKind(''); setFormError(''); setResults([]); }} />
              {t(item.label)}
            </label>
          ))}
        </div>

        <p className="pa-muted">{t('目标账号：{{names}}', { names: accounts.map(accountName).join('、') })}</p>

        {action === 'proxy' && (
          <div data-testid="batch-proxy-form">
            <ProxyForm value={proxy} onChange={next => setProxy(next)} disabled={busy} showTest />
          </div>
        )}

        {action === 'concurrency' && (
          <label style={{ display: 'block', margin: '8px 0' }}>
            {t('并发上限（0 = 不限，0~999）')}
            <input type="number" min={0} max={999} step={1} aria-label={t('并发上限数值')} value={concurrency}
              disabled={busy} onChange={event => setConcurrency(event.target.value)} />
          </label>
        )}

        {action === 'usageQuery' && (
          <div data-testid="batch-usage-form" style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
            <label>{t('查询间隔（秒，0 为关闭自动查询）')}
              <input type="number" min={0} step={1} aria-label={t('查询间隔秒数')} value={intervalSeconds}
                onChange={event => setIntervalSeconds(event.target.value)} disabled={busy} />
            </label>
            <label>{t('超时（秒）')}
              <input type="number" min={1} step={1} aria-label={t('超时秒数')} value={timeoutSeconds}
                onChange={event => setTimeoutSeconds(event.target.value)} disabled={busy} />
            </label>
            <label>{t('失败重试次数')}
              <input type="number" min={0} max={10} step={1} aria-label={t('重试次数')} value={retryCount}
                onChange={event => setRetryCount(event.target.value)} disabled={busy} />
            </label>
          </div>
        )}

        {action === 'limiters' && (
          <div data-testid="batch-limiter-form">
            <label>{t('规则应用方式')}
              <Select aria-label={t('限流规则模式')} value={limiterMode}
                onChange={event => { setLimiterMode(event.target.value as 'replace' | 'append' | 'clear'); setConfirmKind(''); }}>
                <option value="replace">{t('替换全部规则')}</option>
                <option value="append">{t('追加规则')}</option>
                <option value="clear">{t('清空全部规则')}</option>
              </Select>
            </label>
            {limiterMode !== 'clear' && (
              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                <Select aria-label={t('限流类型')} value={limiterKind}
                  onChange={event => setLimiterKind(event.target.value as AccountLimiterRule['kind'])}>
                  <option value="token">{t('Token 用量窗口')}</option>
                  <option value="request">{t('请求次数窗口')}</option>
                  <option value="low_balance">{t('低余额停用')}</option>
                </Select>
                <label>{t('阈值')}
                  <input type="number" min={0} aria-label={t('限流阈值')} value={limiterThreshold}
                    onChange={event => setLimiterThreshold(event.target.value)} disabled={busy} />
                </label>
                {limiterKind !== 'low_balance' && (
                  <label>{t('窗口秒数')}
                    <input type="number" min={1} aria-label={t('限流窗口秒数')} value={limiterWindow}
                      onChange={event => setLimiterWindow(event.target.value)} disabled={busy} />
                  </label>
                )}
              </div>
            )}
          </div>
        )}

        {confirmKind && (
          <div role="alertdialog" aria-label={t('二次确认')} className="pa-batch-warning"
            style={{ border: '1px solid var(--danger-color, #dc2626)', padding: '10px', margin: '10px 0' }}>
            <ShieldAlert size={16} aria-hidden />
            {confirmKind === 'all-disabled' && action !== 'limiters' && (
              <p>{t('警告：此操作会停用/撤销所有当前启用的账号，导致全部启用账号消失、转发不可用。确认继续？')}</p>
            )}
            {confirmKind === 'all-disabled' && action === 'limiters' && (
              <p>{t('确认清空所选账号的全部限流器规则？')}</p>
            )}
            {confirmKind === 'revoke' && (
              <p>{t('批量撤销将永久销毁服务端凭据，此操作不可恢复。确认撤销所选账号？')}</p>
            )}
            <div style={{ display: 'flex', gap: '8px' }}>
              <Button size="sm" variant="danger" onClick={() => { setConfirmKind(''); void execute(); }}>{t('确认继续')}</Button>
              <Button size="sm" variant="outline" onClick={() => setConfirmKind('')}>{t('取消')}</Button>
            </div>
          </div>
        )}

        {progress && <p role="status">{t('进度：已完成 {{done}} / {{total}}', { done: progress.done, total: progress.total })}</p>}
        {formError && <p role="alert">{formError}</p>}

        {results.length > 0 && (
          <div className="pa-batch-results" style={{ marginTop: '12px' }}>
            <p role="status">{t('成功 {{ok}} / 失败 {{fail}}', { ok: okCount, fail: failCount })}</p>
            <ul style={{ maxHeight: '180px', overflowY: 'auto', listStyle: 'none', padding: 0 }}>
              {results.map(item => (
                <li key={item.id} data-testid={`batch-result-${item.id}`} data-ok={item.ok}
                  style={{ color: item.ok ? undefined : 'var(--danger-color, #b91c1c)', padding: '2px 0' }}>
                  {item.ok
                    ? t('{{name}}：成功', { name: masked ? maskedBatchAccountName(ordinals.get(item.id)) : item.name })
                    : t('{{name}}：失败（{{reason}}）', { name: masked ? maskedBatchAccountName(ordinals.get(item.id)) : item.name, reason: item.reason || t('未知错误') })}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Modal>
  );
}
